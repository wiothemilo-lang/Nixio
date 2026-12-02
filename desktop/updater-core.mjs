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
