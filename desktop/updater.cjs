const { isSafePublicHttpsUrl, requestOnce, resolvePublicAddress } = require("./web-search.cjs")
const {
  RELEASES_API_URL, RELEASES_PAGE_URL, REPO_SLUG,
  compareSemver, normalizeReleasePayload, parseSemver,
} = require("./updater-core.mjs")

const TIMEOUT_MS = 10000
const MAX_REDIRECTS = 5
const MAX_PAYLOAD_BYTES = 512 * 1024
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
// The updater only ever needs the release API host. A redirect or an injected apiUrl that
// leaves this set is refused instead of followed.
const TRUSTED_RELEASE_ORIGIN = new URL(RELEASES_API_URL).origin

function trustedReleaseUrl(rawUrl) {
  const safeHref = isSafePublicHttpsUrl(rawUrl)
  if (!safeHref) return null
  const url = new URL(safeHref)
  return url.origin === TRUSTED_RELEASE_ORIGIN && !url.username && !url.password ? url : null
}

async function fetchReleasePayload(rawUrl, { version, request, lookup, signal }) {
  let current = trustedReleaseUrl(rawUrl)
  if (!current) throw new Error("URL kiểm tra cập nhật không hợp lệ.")
  const headers = { Accept: "application/vnd.github+json", "User-Agent": `Nixio/${version}` }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    signal.throwIfAborted()
    const address = await resolvePublicAddress(current.hostname, { lookup })
    signal.throwIfAborted()
    const response = await request(current.href, { address, headers, maxBytes: MAX_PAYLOAD_BYTES, signal })
    signal.throwIfAborted()
    if (!REDIRECT_STATUSES.has(response.status)) {
      return { status: response.status, text: String(response.text ?? "") }
    }
    if (hop === MAX_REDIRECTS) throw new Error("Đã vượt quá số lần chuyển hướng cho phép.")
    try {
      current = response.location && trustedReleaseUrl(new URL(response.location, current))
    } catch {
      current = null
    }
    if (!current) throw new Error("Đường dẫn chuyển hướng không hợp lệ hoặc không an toàn.")
  }
}

async function checkForUpdates(currentVersion, {
  request = requestOnce,
  lookup,
  apiUrl = RELEASES_API_URL,
  timeoutMs = TIMEOUT_MS,
} = {}) {
  const checkedAt = new Date().toISOString()
  const version = String(currentVersion || "1.0.0")
  const controller = new AbortController()
  let timer
  try {
    const expired = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new DOMException("Update request timed out.", "TimeoutError")
        controller.abort(error)
        reject(error)
      }, timeoutMs)
    })
    const response = await Promise.race([
      expired,
      fetchReleasePayload(apiUrl, { version, request, lookup, signal: controller.signal }),
    ])
    if (response.status === 404) {
      return {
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
        checkedAt,
      }
    }
    if (response.status < 200 || response.status >= 300) {
      return {
        ok: false,
        currentVersion: version,
        status: response.status,
        error: response.status === 403
          ? "GitHub API tạm giới hạn tốc độ, hãy thử lại sau."
          : `Không thể kiểm tra cập nhật (HTTP ${response.status}).`,
        checkedAt,
      }
    }
    let payload
    try {
      payload = JSON.parse(response.text)
    } catch {
      return { ok: false, currentVersion: version, error: "Phản hồi cập nhật không hợp lệ.", checkedAt }
    }
    return normalizeReleasePayload(payload, version)
  } catch (error) {
    return {
      ok: false,
      currentVersion: version,
      error: error?.name === "TimeoutError" || error?.name === "AbortError"
        ? "Hết thời gian kết nối tới máy chủ cập nhật."
        : (error?.message || "Không thể kết nối máy chủ cập nhật."),
      checkedAt,
    }
  } finally {
    clearTimeout(timer)
  }
}

module.exports = {
  REPO_SLUG,
  RELEASES_API_URL,
  RELEASES_PAGE_URL,
  parseSemver,
  compareSemver,
  normalizeReleasePayload,
  checkForUpdates,
}
