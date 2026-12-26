import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, open, readdir, readFile, stat } from "node:fs/promises"
import path from "node:path"
import corePackage from "../../desktop/core-package.cjs"
import signature from "../../desktop/release-signature.cjs"
import {
  REPO_SLUG,
  classifyReleaseAsset,
  compareSemver,
  normalizeVersion,
  parseSemver,
  rpmVersionParts,
} from "../../desktop/updater-core.mjs"
import { projectSettingIds, writeProject } from "../../src/project.js"

export const CHECK_MODES = Object.freeze({
  finalArtifact: "final-release-artifact",
  fixture: "synthetic-fixture",
})

export const SAMPLE_DIALOGUE_TEXT = "Upgrade sample dialogue - preserved across versions"
export const SAMPLE_PREFERENCE_KEY = "nixio-upgrade-gate-marker"
export const SAMPLE_PREFERENCE_VALUE = "preserved-across-upgrade"

export function isPrereleaseVersion(raw) {
  const parsed = parseSemver(raw)
  return Boolean(parsed && parsed.prerelease.length > 0)
}

// Interprets a parsed CLI flag as a boolean. "--flag=false" and "--flag false" arrive as the
// string "false", which Boolean() would treat as true; explicit false spellings must win.
export function boolFlag(flags, name) {
  const value = flags?.[name]
  if (value === undefined || value === null) return false
  if (typeof value === "boolean") return value
  const text = String(value).trim()
  // An explicitly empty value ("--flag=") keeps the old Boolean("") = false behavior.
  if (!text) return false
  return !/^(false|0|no|off)$/i.test(text)
}

export function selectPreviousStableRelease(releases, candidateVersion) {
  const candidate = parseSemver(candidateVersion)
  if (!candidate) throw new Error(`Invalid candidate version: ${candidateVersion}`)
  let best = null
  for (const item of Array.isArray(releases) ? releases : []) {
    if (!item || item.draft || item.prerelease) continue
    const tagName = String(item.tag_name ?? item.tagName ?? "").trim()
    const parsed = parseSemver(tagName)
    if (!parsed || parsed.prerelease.length > 0) continue
    if (compareSemver(parsed, candidate) >= 0) continue
    if (!best || compareSemver(parsed, best.parsed) > 0) {
      best = {
        parsed,
        tagName,
        version: normalizeVersion(tagName),
        name: String(item.name || tagName),
        publishedAt: String(item.published_at ?? item.publishedAt ?? ""),
        assets: Array.isArray(item.assets) ? item.assets : [],
      }
    }
  }
  if (!best) return null
  const { parsed: _parsed, ...selected } = best
  return selected
}

export function parseSha256Sums(content) {
  const checksums = new Map()
  const lines = String(content ?? "").split(/\r?\n/)
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim()
    if (!line) continue
    const match = /^([a-f0-9]{64})\s+\*?([^\s/\\][^\r\n]*)$/i.exec(line)
    if (!match) {
      throw new Error(`Malformed SHA256SUMS entry at line ${index + 1}: ${line}`)
    }
    const digest = match[1].toLowerCase()
    const fileName = match[2].trim()
    if (fileName.includes("/") || fileName.includes("\\") || fileName === "." || fileName === "..") {
      throw new Error(`Invalid asset name in SHA256SUMS at line ${index + 1}: ${fileName}`)
    }
    if (checksums.has(fileName) && checksums.get(fileName) !== digest) {
      throw new Error(`Conflicting SHA256SUMS entries for ${fileName}`)
    }
    checksums.set(fileName, digest)
  }
  return checksums
}

export async function hashFileSha256(filePath) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest("hex")
}

export async function verifyAssetChecksums(assetsDir, { checksumFile = "SHA256SUMS.txt", requiredFiles = [] } = {}) {
  const checksumPath = path.join(assetsDir, checksumFile)
  const raw = await readFile(checksumPath, "utf8")
  const checksums = parseSha256Sums(raw)
  if (!checksums.size) throw new Error(`${checksumFile} contains no checksums.`)

  for (const [fileName, expected] of checksums) {
    const target = path.join(assetsDir, fileName)
    let actual
    try {
      actual = await hashFileSha256(target)
    } catch (error) {
      throw new Error(`Missing release asset listed in ${checksumFile}: ${fileName}`, { cause: error })
    }
    if (actual !== expected) {
      throw new Error(`SHA-256 mismatch for ${fileName}: expected ${expected}, got ${actual}`)
    }
  }

  for (const name of requiredFiles) {
    if (!checksums.has(name)) {
      throw new Error(`Required release asset is missing from ${checksumFile}: ${name}`)
    }
  }
  return { count: checksums.size, checksums }
}

async function hashSlice(handle, start, size) {
  const hash = createHash("sha256")
  let remaining = size
  let position = start
  const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(remaining, 1)))
  while (remaining > 0) {
    const chunkSize = Math.min(buffer.length, remaining)
    const { bytesRead } = await handle.read(buffer, 0, chunkSize, position)
    if (bytesRead <= 0) throw new Error("Unexpected end of core package while verifying payload parts.")
    hash.update(buffer.subarray(0, bytesRead))
    position += bytesRead
    remaining -= bytesRead
  }
  return hash.digest("hex")
}

// Verifies the exact .nxupdate archive, its embedded manifest/parts, its .sig signature against
// the committed release public key, and its SHA256SUMS.txt entries before any release can publish.
export async function verifySignedCoreAsset({
  assetsDir,
  fileName,
  expectedVersion = null,
  checksums = null,
  publicKey = signature.publicKey(),
  requireSigned = true,
}) {
  const classified = classifyReleaseAsset(fileName)
  if (classified.kind !== "core") {
    throw new Error(`Not a lightweight core asset: ${fileName}`)
  }
  const file = path.join(assetsDir, fileName)
  const fileStat = await stat(file)
  const runtime = { platform: classified.platform, arch: classified.arch, electron: classified.electron }

  const handle = await open(file, "r")
  let manifest
  try {
    const parsed = corePackage.readPackage(handle.fd, expectedVersion || undefined, runtime)
    manifest = parsed.manifest
    let offset = parsed.offset
    for (const part of corePackage.parts) {
      const partDigest = await hashSlice(handle, offset, manifest[part].size)
      if (partDigest !== manifest[part].sha256) {
        throw new Error(`Core package ${fileName} part "${part}" digest mismatch.`)
      }
      offset += manifest[part].size
    }
    if (offset !== fileStat.size) {
      throw new Error(`Core package ${fileName} has trailing bytes (${fileStat.size - offset} bytes).`)
    }
  } finally {
    await handle.close()
  }

  const expectedName = corePackage.coreAssetName(manifest.version, manifest)
  if (expectedName !== fileName) {
    throw new Error(`Core package ${fileName} disagrees with embedded manifest (${expectedName}).`)
  }
  const sha256 = await hashFileSha256(file)
  if (checksums) {
    const listed = checksums.get(fileName)
    if (!listed) throw new Error(`${fileName} is not listed in SHA256SUMS.txt.`)
    if (listed !== sha256) throw new Error(`${fileName} does not match SHA256SUMS.txt.`)
  }

  const signatureName = fileName + ".sig"
  const signatureFile = path.join(assetsDir, signatureName)
  let encodedSignature = null
  try {
    encodedSignature = (await readFile(signatureFile, "utf8")).trim()
  } catch (error) {
    if (error?.code !== "ENOENT") throw error
  }

  if (!encodedSignature) {
    if (requireSigned) {
      throw new Error(`Missing signature file for core package: ${signatureName}`)
    }
    return {
      name: fileName,
      file,
      size: fileStat.size,
      sha256,
      digest: "sha256:" + sha256,
      manifest,
      signatureFile: null,
      signature: null,
      signed: false,
    }
  }

  if (checksums) {
    const listedSig = checksums.get(signatureName)
    const actualSigSha = await hashFileSha256(signatureFile)
    if (!listedSig) throw new Error(`${signatureName} is not listed in SHA256SUMS.txt.`)
    if (listedSig !== actualSigSha) throw new Error(`${signatureName} does not match SHA256SUMS.txt.`)
  }
  if (!publicKey) {
    throw new Error("Committed desktop/release-key.pub is missing; cannot verify core package signature.")
  }
  const payload = signature.corePayload({
    version: manifest.version,
    platform: manifest.platform,
    arch: manifest.arch,
    electron: manifest.electron,
    sha256,
  })
  if (!signature.verifyPayload(publicKey, payload, encodedSignature)) {
    throw new Error(`Invalid Ed25519 signature for ${fileName} against committed release public key.`)
  }

  return {
    name: fileName,
    file,
    size: fileStat.size,
    sha256,
    digest: "sha256:" + sha256,
    manifest,
    signatureFile,
    signature: encodedSignature,
    signed: true,
  }
}

export async function verifyAllCoreAssets(assetsDir, {
  expectedVersion = null,
  requireSigned = true,
  publicKey = signature.publicKey(),
  verifyChecksums = true,
} = {}) {
  const entries = (await readdir(assetsDir)).sort()
  const coreNames = entries.filter((name) => name.endsWith(corePackage.extension))
  let checksums = null
  if (verifyChecksums) {
    const required = [...coreNames, ...(requireSigned ? coreNames.map((name) => name + ".sig") : [])]
    ;({ checksums } = await verifyAssetChecksums(assetsDir, { requiredFiles: required }))
  }
  const verified = []
  for (const fileName of coreNames) {
    verified.push(await verifySignedCoreAsset({
      assetsDir,
      fileName,
      expectedVersion,
      checksums,
      publicKey,
      requireSigned,
    }))
  }
  return { checksumCount: checksums?.size ?? 0, corePackages: verified }
}

export function findInstallerAssetName(availableNames, kind, version, arch = "x64") {
  const normalized = normalizeVersion(version)
  const names = new Set(availableNames)
  if (kind === "rpm") {
    const rpmArch = arch === "arm64" ? "aarch64" : "x86_64"
    const { version: rpmVer, release: rpmRel } = rpmVersionParts(normalized)
    const exact = `nixio-${rpmVer}-${rpmRel}.${rpmArch}.rpm`
    return names.has(exact) ? exact : null
  }
  if (kind === "deb") {
    const debArch = arch === "arm64" ? "arm64" : "amd64"
    const exact = `nixio_${normalized}_${debArch}.deb`
    return names.has(exact) ? exact : null
  }
  if (kind === "linux-tar") {
    const exact = `nixio-${normalized}-linux-${arch}.tar.gz`
    return names.has(exact) ? exact : null
  }
  if (kind === "win-setup") {
    const exact = `Nixio-${normalized}-win-${arch}-setup.exe`
    return names.has(exact) ? exact : null
  }
  if (kind === "win-zip") {
    const exact = `Nixio-${normalized}-win-${arch}-portable.zip`
    return names.has(exact) ? exact : null
  }
  if (kind === "mac-dmg") {
    const exact = `Nixio-${normalized}-mac-${arch}.dmg`
    return names.has(exact) ? exact : null
  }
  if (kind === "mac-zip") {
    const exact = `Nixio-${normalized}-mac-${arch}.zip`
    return names.has(exact) ? exact : null
  }
  throw new Error(`Unknown installer kind: ${kind}`)
}

export async function buildGitHubReleasePayload({
  tagName,
  version,
  assetsDir,
  checksums = null,
  repoSlug = REPO_SLUG,
}) {
  const entries = (await readdir(assetsDir)).sort()
  const assets = []
  for (const name of entries) {
    const full = path.join(assetsDir, name)
    const info = await stat(full)
    if (!info.isFile()) continue
    const sha256 = checksums?.get(name) ?? await hashFileSha256(full)
    assets.push({
      name,
      size: info.size,
      digest: "sha256:" + sha256,
      browser_download_url: `https://github.com/${repoSlug}/releases/download/${tagName}/${name}`,
    })
  }
  return {
    tag_name: tagName,
    name: `Nixio ${tagName}`,
    html_url: `https://github.com/${repoSlug}/releases/tag/${tagName}`,
    published_at: new Date().toISOString(),
    body: `Release candidate ${version}`,
    assets,
  }
}

// Replicates the real-world non-root launch requirements caught in #191: /opt/nixio and every
// directory below it must be world-readable and traversable (o+rx), every payload file must be
// world-readable (o+r), and the launcher and worker binaries must be world-executable (o+rx).
export async function checkInstalledLinuxPermissions(optDir = "/opt/nixio", launcherPath = "/usr/bin/nixio") {
  const failures = []
  let checkedDirs = 0
  let checkedFiles = 0
  let chromeSandboxMode = null

  const requireMode = async (target, mask, label) => {
    let info
    try {
      info = await stat(target)
    } catch {
      failures.push(`Missing ${label}: ${target}`)
      return null
    }
    const mode = info.mode & 0o7777
    if ((mode & mask) !== mask) {
      failures.push(`${label} (${target}) has mode ${mode.toString(8)}, expected bits ${mask.toString(8)}`)
    }
    return info
  }

  await requireMode(optDir, 0o005, "install directory")
  await requireMode(launcherPath, 0o005, "launcher")
  await requireMode(path.join(optDir, "Nixio"), 0o005, "Nixio binary")
  await requireMode(path.join(optDir, "resources", "app.asar"), 0o004, "app.asar")
  await requireMode(path.join(optDir, "resources", "native-worker", "KhungThoai.Redraw"), 0o005, "native worker")

  const walk = async (dir) => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      failures.push(`Cannot read directory ${dir}: ${error.message}`)
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      const info = await lstat(full)
      if (info.isSymbolicLink()) continue
      const mode = info.mode & 0o7777
      if (info.isDirectory()) {
        checkedDirs++
        if ((mode & 0o005) !== 0o005) {
          failures.push(`Directory ${full} is not world-readable/traversable (mode ${mode.toString(8)})`)
        }
        await walk(full)
      } else if (info.isFile()) {
        checkedFiles++
        if (entry.name === "chrome-sandbox") {
          chromeSandboxMode = mode.toString(8)
        }
        if ((mode & 0o004) !== 0o004) {
          failures.push(`File ${full} is not world-readable (mode ${mode.toString(8)})`)
        }
        if ((mode & 0o100) !== 0 && (mode & 0o001) === 0) {
          failures.push(`Executable ${full} is not world-executable (mode ${mode.toString(8)})`)
        }
      }
    }
  }
  await walk(optDir)

  return {
    ok: failures.length === 0,
    failures,
    checkedDirs,
    checkedFiles,
    chromeSandboxMode,
  }
}

export async function buildSampleProjectBytes({
  projectId = randomUUID(),
  dialogueText = SAMPLE_DIALOGUE_TEXT,
  settings = null,
  imageBytes = null,
  imagePath = new URL("../../test/fixtures/comic/english.png", import.meta.url),
} = {}) {
  const bytes = imageBytes ?? await readFile(imagePath)
  const resolvedSettings = settings ?? Object.fromEntries(projectSettingIds.map((id) => [id, ""]))
  const blob = writeProject({
    projectId,
    currentPage: 0,
    fit: false,
    settings: resolvedSettings,
    queue: [],
    pages: [{
      file: new File([bytes], "upgrade-sample.png", { type: "image/png" }),
      name: "upgrade-sample.png",
      unplaced: [],
      boxes: [{
        x: 0.1,
        y: 0.1,
        w: 0.35,
        h: 0.2,
        text: dialogueText,
        size: 24,
        font: "Arial",
        color: "#111111",
        align: "center",
        rotation: 0,
        fill: false,
      }],
    }],
  })
  return {
    projectId,
    dialogueText,
    buffer: Buffer.from(await blob.arrayBuffer()),
  }
}
