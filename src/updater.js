import {
  APP_VERSION,
  RELEASES_API_URL,
  RELEASES_PAGE_URL,
  REPO_SLUG,
  compareSemver,
  isCoreAsset,
  isInstallerAsset,
  normalizeReleasePayload as normalizeRelease,
  parseSemver,
} from "../desktop/updater-core.mjs"

export {
  APP_VERSION,
  RELEASES_API_URL,
  RELEASES_PAGE_URL,
  REPO_SLUG,
  compareSemver,
  isCoreAsset,
  isInstallerAsset,
  parseSemver,
}

const STORAGE_KEY = "khung-thoai-update-state"
const CHECK_COOLDOWN_MS = 24 * 60 * 60 * 1000

// The browser cannot install a core package, so the web build hides those assets instead of
// offering a download that does nothing there. The desktop bridge result is already normalised
// by main, which keeps them for the in-app update.
export function normalizeReleasePayload(payload, currentVersion = APP_VERSION) {
  const normalized = normalizeRelease(payload, currentVersion)
  return {
    ...normalized,
    release: {
      ...normalized.release,
      assets: normalized.release.assets.filter((asset) => !isCoreAsset(asset.name)),
    },
  }
}

// Main decides which release assets passed platform and signature checks. Presentation only
// chooses among that allowlist, so a visible button can never authorize an unverified core.
export function updateOptions(result, desktopBridge) {
  if (!result?.ok || !result.hasUpdate) {
    return { core: null, installers: [], reason: result?.ok ? null : "checkOffline" }
  }
  const assets = Array.isArray(result.release?.assets) ? result.release.assets : []
  const verified = new Set(result.verifiedPackages ?? [])
  const canStage = typeof desktopBridge?.stageUpdate === "function"
  const canApply = canStage && typeof desktopBridge?.applyUpdate === "function" && result.coreUpdateSupported !== false
  const core = canApply && !result.coreUpdateFailed && !result.coreUnverified ? assets.find((asset) => isCoreAsset(asset.name) && verified.has(asset.name)) ?? null : null
  const installers = assets.filter((asset) => isInstallerAsset(asset.name) && (!canStage || verified.has(asset.name)))
  let reason = "lightweightHint"
  if (!desktopBridge) reason = "coreDesktopOnly"
  else if (!canApply) reason = "coreUnsupported"
  else if (result.coreUpdateFailed) reason = "coreUpdateFailed"
  else if (result.coreUnverified) reason = "coreUnverified"
  else if (!core) reason = "coreUnavailable"
  return { core, installers, reason }
}

export function readUpdatePrefs(storage = globalThis.localStorage) {
  try {
    const raw = JSON.parse(storage?.getItem(STORAGE_KEY) || "null")
    if (!raw || typeof raw !== "object") return { lastCheckedAt: 0, dismissedVersion: "" }
    return {
      lastCheckedAt: Number(raw.lastCheckedAt) || 0,
      dismissedVersion: typeof raw.dismissedVersion === "string" ? raw.dismissedVersion : "",
    }
  } catch {
    return { lastCheckedAt: 0, dismissedVersion: "" }
  }
}

export function writeUpdatePrefs(patch, storage = globalThis.localStorage) {
  try {
    const next = { ...readUpdatePrefs(storage), ...patch }
    storage?.setItem(STORAGE_KEY, JSON.stringify(next))
    return next
  } catch {
    return { lastCheckedAt: 0, dismissedVersion: "", ...patch }
  }
}

export function dismissUpdateVersion(version, storage = globalThis.localStorage) {
  return writeUpdatePrefs({ dismissedVersion: String(version || "").trim() }, storage)
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

export async function openExternalUrl(url, desktopBridge = globalThis.window?.khungThoaiDesktop) {
  const clean = String(url || "").trim()
  if (!clean.startsWith("https://")) return false
  if (desktopBridge?.openExternal) {
    await desktopBridge.openExternal(clean)
    return true
  }
  globalThis.window?.open?.(clean, "_blank", "noopener,noreferrer")
  return true
}

export async function checkAppUpdate({
  force = false,
  currentVersion,
  fetchImpl = globalThis.fetch,
  desktopBridge = globalThis.window?.khungThoaiDesktop,
  storage = globalThis.localStorage,
  now = Date.now(),
  cooldownMs = CHECK_COOLDOWN_MS,
  apiUrl = RELEASES_API_URL,
} = {}) {
  const prefs = readUpdatePrefs(storage)
  // A timestamp in the future (clock moved back, restored storage) must not hold the cooldown until
  // the machine catches up. Main keeps the same rule for its own timestamp.
  const elapsed = now - prefs.lastCheckedAt
  if (!force && prefs.lastCheckedAt && elapsed >= 0 && elapsed < cooldownMs) {
    return { ok: true, skipped: true, reason: "cooldown", currentVersion: currentVersion || APP_VERSION, hasUpdate: false }
  }

  let version = currentVersion || APP_VERSION
  let result

  if (desktopBridge?.checkUpdate) {
    try {
      result = await desktopBridge.checkUpdate(force)
      if (result?.currentVersion) version = result.currentVersion
    } catch (error) {
      return {
        ok: false,
        currentVersion: version,
        error: error?.message || "Không thể kiểm tra cập nhật.",
        checkedAt: new Date(now).toISOString(),
      }
    }
  } else {
    try {
      const response = await fetchImpl(apiUrl, {
        method: "GET",
        headers: { Accept: "application/vnd.github+json" },
        credentials: "omit",
        signal: AbortSignal.timeout(10000),
      })
      if (response.status === 404) {
        result = {
          ok: true,
          currentVersion: version,
          latestVersion: version,
          hasUpdate: false,
          release: {
            tagName: "v" + version,
            name: "Chưa có bản phát hành công khai",
            url: RELEASES_PAGE_URL,
            publishedAt: "",
            notes: "",
            assets: [],
          },
          checkedAt: new Date(now).toISOString(),
        }
      } else if (!response.ok) {
        return {
          ok: false,
          currentVersion: version,
          status: response.status,
          error: response.status === 403
            ? "GitHub API tạm giới hạn tốc độ, hãy thử lại sau."
            : `Không thể kiểm tra cập nhật (HTTP ${response.status}).`,
          checkedAt: new Date(now).toISOString(),
        }
      } else {
        result = normalizeReleasePayload(await response.json(), version)
      }
    } catch (error) {
      return {
        ok: false,
        currentVersion: version,
        error: error?.name === "TimeoutError"
          ? "Hết thời gian kết nối máy chủ cập nhật."
          : (error?.message || "Không có kết nối mạng để kiểm tra cập nhật."),
        checkedAt: new Date(now).toISOString(),
      }
    }
  }

  if (result?.ok) {
    writeUpdatePrefs({ lastCheckedAt: now }, storage)
  }

  const dismissed = Boolean(!force && result?.hasUpdate && prefs.dismissedVersion && prefs.dismissedVersion === result.latestVersion)
  return { ...result, dismissed }
}
