const { createHash, randomUUID } = require("node:crypto")
const { createReadStream, createWriteStream, readdirSync, readFileSync } = require("node:fs")
const { mkdir, readdir, rename, stat, unlink } = require("node:fs/promises")
const https = require("node:https")
const path = require("node:path")
const { Transform } = require("node:stream")
const { pipeline } = require("node:stream/promises")
const { resolvePublicAddress } = require("./web-search.cjs")
const { coreAssetName, extension, maxCoreSize, validVersion } = require("./core-package.cjs")
const signature = require("./release-signature.cjs")
const { parseLinuxOsRelease, parseSemver, rankInstallersForTarget, rpmVersionParts } = require("./updater-core.mjs")
const { REPO_SLUG } = require("./updater.cjs")

const maxPackageBytes = 512 * 1024 * 1024
const maxSignatureBytes = 256
const cdnHosts = new Set(["release-assets.githubusercontent.com", "objects.githubusercontent.com"])
const redirects = new Set([301, 302, 303, 307, 308])
// Leftovers of a crashed download: a partial file, and any core package that is not the one being
// staged. Installer downloads are kept until their own version is replaced.
const partialDownload = /\.[a-f0-9-]+\.part$/
const staleCore = new RegExp(extension.replace(/\./g, "\\.") + "$")

function detectDesktopTarget({
  platform = process.platform,
  arch = process.arch,
  execPath = process.execPath,
  isPackaged = false,
  runningUnderARM64Translation = false,
  readFileSyncImpl = readFileSync,
  readdirSyncImpl = readdirSync,
} = {}) {
  const safePath = typeof execPath === "string" ? execPath : ""
  if (platform === "linux") {
    const normalizedPath = safePath.replace(/\\/g, "/")
    const installKind = !isPackaged
      ? "unpackaged"
      : (normalizedPath.startsWith("/opt/nixio/") ? "installed" : "portable")
    let osRelease = ""
    for (const candidate of ["/etc/os-release", "/usr/lib/os-release"]) {
      try {
        osRelease = String(readFileSyncImpl(candidate, "utf8") || "")
        if (osRelease) break
      } catch {
        // Try the next os-release location.
      }
    }
    const { packageKind: osPackageKind } = parseLinuxOsRelease(osRelease)
    return Object.freeze({
      platform: "linux",
      arch,
      runningArch: arch,
      packageKind: installKind === "portable" ? "tar.gz" : osPackageKind,
      installKind,
      rosetta: false,
    })
  }
  if (platform === "win32") {
    let hasUninstaller = false
    if (isPackaged && safePath) {
      try {
        const entries = readdirSyncImpl(path.win32.dirname(safePath))
        hasUninstaller = Array.isArray(entries) && entries.some((entry) => /^unins\d+\.exe$/i.test(String(entry)))
      } catch {
        hasUninstaller = false
      }
    }
    const installKind = !isPackaged ? "unpackaged" : (hasUninstaller ? "installed" : "portable")
    return Object.freeze({
      platform: "win32",
      arch,
      runningArch: arch,
      packageKind: installKind === "portable" ? "portable-zip" : "setup",
      installKind,
      rosetta: false,
    })
  }
  if (platform === "darwin") {
    const rosetta = Boolean(arch === "x64" && runningUnderARM64Translation)
    const preferredArch = rosetta ? "arm64" : arch
    const normalizedPath = safePath.replace(/\\/g, "/")
    const installKind = !isPackaged
      ? "unpackaged"
      : (/(?:^|\/)Applications\/[^/]+\.app\//.test(normalizedPath) ? "installed" : "portable")
    return Object.freeze({
      platform: "darwin",
      arch: preferredArch,
      runningArch: arch,
      packageKind: installKind === "portable" ? "zip" : "dmg",
      installKind,
      rosetta,
    })
  }
  return Object.freeze({
    platform,
    arch,
    runningArch: arch,
    packageKind: null,
    installKind: isPackaged ? "installed" : "unpackaged",
    rosetta: false,
  })
}

function releasePackageNames(version, platform, arch, target = null) {
  if (!validVersion(version)) return []
  // An RPM name splits a prerelease version into version and release, and the packager names the
  // file the same way, so the rule is shared instead of guessed here.
  const { version: rpmVersion, release: rpmRelease } = rpmVersionParts(version)
  let names = []
  if (platform === "win32" && arch === "x64") {
    names = [`Nixio-${version}-win-x64-setup.exe`, `Nixio-${version}-win-x64-portable.zip`]
  } else if (platform === "darwin" && ["x64", "arm64"].includes(arch)) {
    names = [`Nixio-${version}-mac-${arch}.dmg`, `Nixio-${version}-mac-${arch}.zip`]
    if (target?.rosetta && arch === "x64") {
      names.unshift(`Nixio-${version}-mac-arm64.dmg`, `Nixio-${version}-mac-arm64.zip`)
    }
  } else if (platform === "linux" && arch === "x64") {
    names = [
      `nixio_${version}_amd64.deb`, `nixio-${rpmVersion}-${rpmRelease}.x86_64.rpm`, `nixio-${version}-linux-x64.tar.gz`,
    ]
  }
  if (!names.length || !target?.platform) return names
  return rankInstallersForTarget(names.map((name) => ({ name })), target).matching.map((item) => item.name)
}

function releaseUrl(tagName, name) {
  // Compare the same normalised form the release parser produced, so a name GitHub encodes
  // differently is matched instead of silently dropped.
  return new URL(`https://github.com/${REPO_SLUG}/releases/download/${tagName}/${name}`).toString()
}

// The signature is small and read before anything is installed, so it goes through the same pinned
// transport and redirect allowlist as the package itself.
async function readSignature(url, { request, lookup, signal }) {
  const response = await packageResponse({ url }, signal, request, lookup)
  if (response.statusCode !== 200) {
    response.destroy()
    throw new Error("updateSignatureFailed")
  }
  const chunks = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > maxSignatureBytes) {
      response.destroy()
      throw new Error("updateSignatureFailed")
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8").trim()
}

// A core package is code the app starts instead of the installed one, so a matching SHA-256 is not
// enough: the digest also has to be signed by the release key. An unsigned or foreign release key
// falls back to the installer, which the user still gets verified by digest.
async function verifiedAssets(result, platform, arch, core, failed, {
  request = requestPackage, lookup = resolvePublicAddress, key = signature.publicKey(),
  signal = AbortSignal.timeout(10000), target = null,
} = {}) {
  // Prefixes and build metadata identify the release URL; package versions track SemVer precedence.
  const tag = result?.release?.tagName
  if (!result?.hasUpdate || !parseSemver(tag) || tag.replace(/^v/i, "").split("+", 1)[0] !== result.latestVersion) return []
  const names = releasePackageNames(result.latestVersion, platform, arch, target)
  const preferred = core && failed !== result.latestVersion && coreAssetName(result.latestVersion, core)
  if (preferred) names.unshift(preferred)
  const verified = []
  for (const name of names) {
    const asset = result.release.assets.find((item) => item.name === name)
    const url = releaseUrl(result.release.tagName, name)
    const encodedUrl = releaseUrl(encodeURIComponent(result.release.tagName), encodeURIComponent(name))
    if ((asset?.downloadUrl !== url && asset?.downloadUrl !== encodedUrl) || !/^sha256:[a-f0-9]{64}$/.test(asset.digest ?? "") ||
        !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > (name === preferred ? maxCoreSize : maxPackageBytes)) continue
    const candidate = { ...asset, url, ...(name === preferred && { version: result.latestVersion }) }
    if (name === preferred) {
      const digest = asset.digest.slice(7)
      const signed = result.release.assets.some((item) => item.name === name + ".sig" && item.size <= maxSignatureBytes)
      if (!key || !signed) continue
      try {
        const encoded = await readSignature(releaseUrl(result.release.tagName, name + ".sig"), { request, lookup, signal })
        const payload = signature.corePayload({ version: result.latestVersion, platform, arch, electron: core.electron, sha256: digest })
        if (!signature.verifyPayload(key, payload, encoded)) continue
      } catch {
        continue
      }
      candidate.signed = true
    }
    verified.push(candidate)
  }
  return verified
}

function requestPackage(url, address, signal) {
  return new Promise((resolve, reject) => {
    const request = https.get({
      host: address, port: 443, servername: url.hostname,
      path: url.pathname + url.search, agent: false, signal,
      headers: { Host: url.host, "User-Agent": "Nixio updater", "Accept-Encoding": "identity" },
    }, resolve)
    request.on("error", reject)
    request.setTimeout(45000, () => request.destroy(new Error("updateDownloadFailed")))
  })
}

function resolveAddress(host, signal, lookup) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    Promise.resolve().then(() => lookup(host)).then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", abort)
    })
  })
}

async function packageResponse(asset, signal, request, lookup) {
  let url = new URL(asset.url)
  for (let hop = 0; hop <= 4; hop++) {
    signal.throwIfAborted()
    const address = await resolveAddress(url.hostname, signal, lookup)
    signal.throwIfAborted()
    const response = await request(url, address, signal)
    if (!redirects.has(response.statusCode)) return response
    const location = response.headers.location
    response.destroy()
    if (!location) break
    url = new URL(location, url)
    if (url.protocol !== "https:" || url.port || url.username || url.password || !cdnHosts.has(url.hostname)) break
  }
  throw new Error("updateDownloadFailed")
}

async function fileDigest(file) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest("hex")
}

async function downloadPackage(asset, directory, {
  signal, progress = () => {}, request = requestPackage, lookup = resolvePublicAddress,
}) {
  signal.throwIfAborted()
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const destination = path.join(directory, asset.name)
  if ((await stat(destination).catch(() => null))?.size === asset.size &&
      "sha256:" + await fileDigest(destination).catch(() => "") === asset.digest) {
    signal.throwIfAborted()
    progress(100)
    return destination
  }
  const temporary = destination + "." + randomUUID() + ".part"
  try {
    const response = await packageResponse(asset, signal, request, lookup)
    const length = response.headers["content-length"]
    if (response.statusCode !== 200 || (length !== undefined && Number(length) !== asset.size) ||
        (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")) {
      response.destroy()
      throw new Error("updateDownloadFailed")
    }
    let received = 0
    let lastPercent = -1
    const hash = createHash("sha256")
    const verify = new Transform({
      transform(chunk, _encoding, next) {
        received += chunk.length
        if (received > asset.size) return next(new Error("updateIntegrityFailed"))
        hash.update(chunk)
        const percent = Math.floor(received * 100 / asset.size)
        if (percent !== lastPercent) {
          lastPercent = percent
          progress(percent)
        }
        next(null, chunk)
      },
    })
    await pipeline(response, verify, createWriteStream(temporary, { flags: "wx", mode: 0o600 }), { signal })
    if (received !== asset.size || "sha256:" + hash.digest("hex") !== asset.digest) throw new Error("updateIntegrityFailed")
    signal.throwIfAborted()
    await rename(temporary, destination)
    return destination
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

class UpdateDownload {
  constructor(directory, {
    platform = process.platform, arch = process.arch, core, target = null, progress,
    download = downloadPackage, verify = verifiedAssets,
  } = {}) {
    this.directory = path.join(directory, "updates")
    this.platform = platform
    this.arch = arch
    this.core = core
    this.target = target
    this.progress = progress
    this.download = download
    this.verify = verify
    this.available = []
    this.selection = 0
    this.staged = null
    this.active = null
    this.handingOff = false
  }

  async select(result, failed) {
    if (!result?.ok) return this.available.map(({ name }) => name)
    const selection = ++this.selection
    const options = this.target ? { target: this.target } : undefined
    const available = await this.verify(result, this.platform, this.arch, this.core, failed, options)
    // A destroyed renderer can leave a signature check in flight while its replacement checks again.
    if (selection === this.selection) this.available = available
    return available.map(({ name }) => name)
  }

  async stage(name) {
    const asset = this.available.find((candidate) => candidate.name === name)
    if (!asset || this.active || this.handingOff) throw new Error("updateUnavailable")
    const controller = new AbortController()
    this.active = controller
    this.staged = null
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60 * 1000)])
      const file = await this.download(asset, this.directory, { signal, progress: this.progress })
      await this.pruneCoreDownloads(name)
      signal.throwIfAborted()
      this.staged = { file, asset }
      return { name }
    } catch (error) {
      if (controller.signal.aborted) throw new Error("updateCanceled")
      throw new Error(error?.message === "updateIntegrityFailed" ? "updateIntegrityFailed" : "updateDownloadFailed")
    } finally {
      this.active = null
    }
  }

  cancel() { this.active?.abort() }

  async handoff(name, useFile) {
    const staged = this.staged
    const stillAvailable = () => this.available.some((asset) => asset.name === name && asset.digest === staged?.asset.digest)
    if (this.active || this.handingOff || staged?.asset.name !== name || !stillAvailable()) throw new Error("updateUnavailable")
    this.handingOff = true
    try {
      const { file, asset } = staged
      // Core extraction verifies the original release digest on the same byte stream it installs.
      if (!name.endsWith(extension) && ((await stat(file).catch(() => null))?.size !== asset.size ||
          "sha256:" + await fileDigest(file).catch(() => "") !== asset.digest)) {
        this.staged = null
        throw new Error("updateIntegrityFailed")
      }
      if (!stillAvailable()) throw new Error("updateUnavailable")
      await useFile(file, asset)
    } finally {
      this.handingOff = false
    }
  }

  async revealInstaller(name, backupId, backupReady, showInFolder) {
    if (typeof name !== "string" || name.endsWith(extension)) throw new Error("updateUnavailable")
    // Explicit null means the user chose to reveal the file only, not run or install it.
    if (backupId !== null && !(await backupReady(backupId))) throw new Error("updateBackupFailed")
    await this.handoff(name, (file) => showInFolder(file))
  }

  async pruneCoreDownloads(keep) {
    const files = await readdir(this.directory).catch(() => [])
    await Promise.all(files.filter((file) => file !== keep && (partialDownload.test(file) || staleCore.test(file)))
      .map((file) => unlink(path.join(this.directory, file)).catch(() => {})))
  }

  async discard(file) {
    if (this.staged?.file === file) this.staged = null
    await unlink(file).catch(() => {})
  }
}

module.exports = { UpdateDownload, verifiedAssets, downloadPackage, fileDigest, detectDesktopTarget }
