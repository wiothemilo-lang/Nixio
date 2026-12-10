// Release parsing shared verbatim by the renderer and the desktop main process (which requires
// this ESM file). A second copy drifted once — one capped the asset list at 12, the other at 40,
// and only the desktop one kept the release digest — so the rules live here and nowhere else.
import pkg from "../package.json" with { type: "json" }

// The packaged version is the only source of truth: the renderer and main both read it, so a
// release bump cannot leave the two halves of the updater comparing against different numbers.
export const APP_VERSION = pkg.version
export const REPO_SLUG = "wiothemilo-lang/Nixio"
export const RELEASES_API_URL = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`
export const RELEASES_PAGE_URL = `https://github.com/${REPO_SLUG}/releases`
export const coreExtension = ".nxupdate"

// A release now carries installers for every platform plus one core package per OS, so the cap
// only bounds the rendered list; it must never truncate a package the updater can install.
const releaseAssetLimit = 40
const releaseNoteLimit = 4000
const assetNameLimit = 180
const releaseNameLimit = 200
const digestPattern = /^sha256:[a-f0-9]{64}$/

export const isCoreAsset = (name) => typeof name === "string" && name.endsWith(coreExtension)

// What a person can actually install. The release also carries the signature of every core package,
// the checksum list and the build manifest; listing those as download buttons only adds noise.
const installerPattern = /\.(?:exe|zip|dmg|deb|rpm|tar\.gz)$/i

export const isInstallerAsset = (name) => typeof name === "string" && installerPattern.test(name)

const platformByAssetWord = Object.freeze({ win: "win32", mac: "darwin", linux: "linux" })
const debianDistroIds = new Set([
  "debian", "ubuntu", "linuxmint", "pop", "elementary", "zorin", "kali", "neon", "raspbian", "mx", "deepin", "devuan", "parrot",
])
const rpmDistroIds = new Set([
  "fedora", "rhel", "centos", "rocky", "almalinux", "nobara", "ol", "opensuse", "opensuse-leap", "opensuse-tumbleweed", "sles", "suse", "mageia",
])

export function classifyReleaseAsset(name) {
  if (typeof name !== "string" || !name) {
    return { kind: "auxiliary", platform: null, arch: null, packageKind: null }
  }
  const core = /^Nixio-.+-(win|mac|linux)-(x64|arm64)-core-e(.+)\.nxupdate$/.exec(name)
  if (core) {
    return { kind: "core", platform: platformByAssetWord[core[1]], arch: core[2], electron: core[3], packageKind: "core" }
  }
  if (!isInstallerAsset(name)) {
    return { kind: "auxiliary", platform: null, arch: null, packageKind: null }
  }
  const win = /^Nixio-.+-win-(x64|arm64)-(setup\.exe|portable\.zip)$/i.exec(name)
  if (win) {
    return {
      kind: "installer",
      platform: "win32",
      arch: win[1].toLowerCase(),
      packageKind: win[2].toLowerCase() === "setup.exe" ? "setup" : "portable-zip",
    }
  }
  const mac = /^Nixio-.+-mac-(x64|arm64)\.(dmg|zip)$/i.exec(name)
  if (mac) {
    return {
      kind: "installer",
      platform: "darwin",
      arch: mac[1].toLowerCase(),
      packageKind: mac[2].toLowerCase(),
    }
  }
  const deb = /^nixio_[^_]+_(amd64|arm64)\.deb$/i.exec(name)
  if (deb) {
    return {
      kind: "installer",
      platform: "linux",
      arch: deb[1].toLowerCase() === "arm64" ? "arm64" : "x64",
      packageKind: "deb",
    }
  }
  const rpm = /^nixio-.+\.(x86_64|aarch64)\.rpm$/i.exec(name)
  if (rpm) {
    return {
      kind: "installer",
      platform: "linux",
      arch: rpm[1].toLowerCase() === "aarch64" ? "arm64" : "x64",
      packageKind: "rpm",
    }
  }
  const linuxTar = /^nixio-.+-linux-(x64|arm64)\.tar\.gz$/i.exec(name)
  if (linuxTar) {
    return {
      kind: "installer",
      platform: "linux",
      arch: linuxTar[1].toLowerCase(),
      packageKind: "tar.gz",
    }
  }

  let platform = null
  if (/\.exe$/i.test(name) || /(?:^|[-_])win(?:32|64)?(?:[-_.]|$)/i.test(name)) platform = "win32"
  else if (/\.dmg$/i.test(name) || /(?:^|[-_])(mac|darwin|osx)(?:[-_.]|$)/i.test(name)) platform = "darwin"
  else if (/\.(?:deb|rpm|tar\.gz)$/i.test(name) || /(?:^|[-_])linux(?:[-_.]|$)/i.test(name)) platform = "linux"

  let arch = null
  if (/(?:^|[-_.])(arm64|aarch64)(?:[-_.]|$)/i.test(name)) arch = "arm64"
  else if (/(?:^|[-_.])(x64|amd64|x86_64)(?:[-_.]|$)/i.test(name)) arch = "x64"

  let packageKind = null
  if (/\.deb$/i.test(name)) packageKind = "deb"
  else if (/\.rpm$/i.test(name)) packageKind = "rpm"
  else if (/\.tar\.gz$/i.test(name)) packageKind = "tar.gz"
  else if (/\.dmg$/i.test(name)) packageKind = "dmg"
  else if (/-setup\.exe$/i.test(name) || /\.exe$/i.test(name)) packageKind = "setup"
  else if (/-portable\.zip$/i.test(name)) packageKind = "portable-zip"
  else if (/\.zip$/i.test(name)) packageKind = "zip"

  return { kind: "installer", platform, arch, packageKind }
}

// A core package pins the Electron runtime. Only when the release carries a core for this platform
// and architecture but none for the running Electron is the installer the only path; a mixed release
// that also ships an exact match must keep its lightweight update.
export function hasCoreForOtherElectron(result, runtime) {
  if (!result?.hasUpdate || !runtime?.platform || !runtime?.arch || !runtime?.electron) return false
  const assets = Array.isArray(result.release?.assets) ? result.release.assets : []
  const cores = assets
    .map((asset) => classifyReleaseAsset(asset?.name))
    .filter((info) => info.kind === "core" && info.platform === runtime.platform && info.arch === runtime.arch)
  return cores.length > 0 && !cores.some((info) => info.electron === runtime.electron)
}

export function parseLinuxOsRelease(text) {
  if (typeof text !== "string" || !text.trim()) {
    return { distroFamily: "portable", packageKind: "tar.gz" }
  }
  const fields = {}
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const eq = trimmed.indexOf("=")
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let value = trimmed.slice(eq + 1).trim()
    if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    fields[key] = value.toLowerCase()
  }
  const tokens = [
    ...(fields.ID ? fields.ID.split(/\s+/) : []),
    ...(fields.ID_LIKE ? fields.ID_LIKE.split(/\s+/) : []),
  ].filter(Boolean)
  for (const token of tokens) {
    if (debianDistroIds.has(token)) return { distroFamily: "debian", packageKind: "deb" }
    if (rpmDistroIds.has(token)) return { distroFamily: "rpm", packageKind: "rpm" }
  }
  return { distroFamily: "portable", packageKind: "tar.gz" }
}

const packagePreferenceScore = Object.freeze({
  win32: { setup: 20, "portable-zip": 10 },
  darwin: { dmg: 20, zip: 10 },
  linux: { "tar.gz": 20, deb: 10, rpm: 5 },
})

export function rankInstallersForTarget(assets, target) {
  const list = Array.isArray(assets) ? assets.filter((asset) => isInstallerAsset(asset?.name)) : []
  if (!target?.platform) {
    return { recommended: null, matching: list, others: [] }
  }
  const scored = []
  const others = []
  for (let index = 0; index < list.length; index++) {
    const asset = list[index]
    const info = classifyReleaseAsset(asset.name)
    const platformMatches = info.platform === target.platform
    const archMatches = !target.arch || !info.arch || info.arch === target.arch ||
      Boolean(target.rosetta && target.platform === "darwin" && info.arch === "x64")
    if (!platformMatches || !archMatches) {
      others.push(asset)
      continue
    }
    let score = 0
    if (target.arch && info.arch === target.arch) score += 1000
    if (target.packageKind && info.packageKind === target.packageKind) score += 500
    score += packagePreferenceScore[target.platform]?.[info.packageKind] ?? 0
    scored.push({ asset, score, index })
  }
  scored.sort((a, b) => (b.score - a.score) || (a.index - b.index))
  const matching = scored.map((entry) => entry.asset)
  return {
    // Keep manual options when the CPU architecture is unknown; do not endorse a potentially wrong package.
    recommended: !target.arch && ["darwin", "linux"].includes(target.platform) ? null : (matching[0] ?? null),
    matching,
    others,
  }
}

// One version shape for the whole update path: release parsing, core package names and the state
// file that remembers what was installed all have to agree, prerelease suffix included.
const versionPattern = /^(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})(?:-[0-9A-Za-z.-]+)?$/

export const validVersion = (version) => typeof version === "string" && version.length <= 40 &&
  versionPattern.test(version) && parseSemver(version) !== null

export function newerVersion(version, current) {
  if (!validVersion(version) || !validVersion(current)) return false
  return compareSemver(version, current) > 0
}

export function normalizeVersion(raw) {
  const clean = String(raw || APP_VERSION).trim().replace(/^v/i, "")
  if (!validVersion(clean)) throw new Error(`Invalid release version: ${raw}`)
  return clean
}

// An RPM file name splits a prerelease version into version and release, so the package the notes
// advertise and the package the updater expects are built from the same rule.
export function rpmVersionParts(version) {
  const [base, pre] = normalizeVersion(version).split("-", 2)
  const release = pre ? `0.1.${pre.replace(/[^0-9A-Za-z.]/g, "_")}` : "1"
  return { version: base, release }
}

export function parseSemver(raw) {
  const cleaned = String(raw || "").trim().replace(/^v/i, "")
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(cleaned)
  if (!match || !match.slice(1, 4).every((part) => Number.isSafeInteger(Number(part)))) return null
  const prerelease = match[4] ? match[4].split(".") : []
  if (prerelease.some((part) => /^0\d+$/.test(part))) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  }
}

export function compareSemver(a, b) {
  const va = typeof a === "string" ? parseSemver(a) : a
  const vb = typeof b === "string" ? parseSemver(b) : b
  if (!va || !vb) return 0
  if (va.major !== vb.major) return va.major > vb.major ? 1 : -1
  if (va.minor !== vb.minor) return va.minor > vb.minor ? 1 : -1
  if (va.patch !== vb.patch) return va.patch > vb.patch ? 1 : -1
  const pa = va.prerelease
  const pb = vb.prerelease
  if (!pa.length && !pb.length) return 0
  if (!pa.length) return 1
  if (!pb.length) return -1
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    if (i >= pa.length) return -1
    if (i >= pb.length) return 1
    const ia = pa[i]
    const ib = pb[i]
    if (ia === ib) continue
    const numericA = /^\d+$/.test(ia)
    const numericB = /^\d+$/.test(ib)
    if (numericA && numericB) {
      // Numeric prerelease identifiers have no SemVer length bound and can exceed Number precision.
      if (ia.length !== ib.length) return ia.length > ib.length ? 1 : -1
      return ia > ib ? 1 : -1
    }
    if (numericA) return -1
    if (numericB) return 1
    return ia > ib ? 1 : -1
  }
  return 0
}

// Only HTTPS links on a GitHub host without a port or credentials survive; anything else is a
// link the app refuses to hand to shell.openExternal, so it falls back to the releases page.
export function safeGitHubUrl(rawUrl, fallback = RELEASES_PAGE_URL) {
  try {
    const parsed = new URL(String(rawUrl || "").trim())
    if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password) return fallback
    const host = parsed.hostname.toLowerCase()
    if (host === "github.com" || host.endsWith(".github.com") || host.endsWith(".githubusercontent.com")) {
      return parsed.toString()
    }
  } catch {
    // Fall back to releases page.
  }
  return fallback
}

export function normalizeReleasePayload(payload, currentVersion = APP_VERSION) {
  const tagName = String(payload?.tag_name || "").trim()
  const parsedLatest = parseSemver(tagName)
  const latestVersion = parsedLatest
    ? `${parsedLatest.major}.${parsedLatest.minor}.${parsedLatest.patch}${parsedLatest.prerelease.length ? "-" + parsedLatest.prerelease.join(".") : ""}`
    : tagName.replace(/^v/i, "")
  const parsedCurrent = parseSemver(currentVersion)
  const hasUpdate = Boolean(parsedLatest && parsedCurrent && compareSemver(parsedLatest, parsedCurrent) > 0)
  const rawBody = String(payload?.body || "").trim()
  const notes = rawBody.length > releaseNoteLimit ? rawBody.slice(0, releaseNoteLimit) + "…" : rawBody
  const assets = Array.isArray(payload?.assets)
    ? payload.assets
      .filter((asset) => asset && typeof asset.name === "string" && asset.browser_download_url)
      .slice(0, releaseAssetLimit)
      .map((asset) => ({
        name: asset.name.slice(0, assetNameLimit),
        size: Number(asset.size) || 0,
        downloadUrl: safeGitHubUrl(asset.browser_download_url, RELEASES_PAGE_URL),
        ...(digestPattern.test(asset.digest ?? "") && { digest: asset.digest }),
      }))
    : []

  return {
    ok: true,
    currentVersion: String(currentVersion || APP_VERSION),
    latestVersion: latestVersion || String(currentVersion || APP_VERSION),
    hasUpdate,
    release: {
      tagName,
      name: String(payload?.name || tagName || latestVersion).slice(0, releaseNameLimit),
      url: safeGitHubUrl(payload?.html_url, RELEASES_PAGE_URL),
      publishedAt: typeof payload?.published_at === "string" ? payload.published_at : "",
      notes,
      assets,
    },
    checkedAt: new Date().toISOString(),
  }
}
