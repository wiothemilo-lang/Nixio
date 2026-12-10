import {
  APP_VERSION,
  RELEASES_API_URL,
  RELEASES_PAGE_URL,
  REPO_SLUG,
  classifyReleaseAsset,
  compareSemver,
  isCoreAsset,
  isInstallerAsset,
  normalizeReleasePayload as normalizeRelease,
  parseLinuxOsRelease,
  parseSemver,
  rankInstallersForTarget,
} from "../desktop/updater-core.mjs"

export {
  APP_VERSION,
  RELEASES_API_URL,
  RELEASES_PAGE_URL,
  REPO_SLUG,
  classifyReleaseAsset,
  compareSemver,
  isCoreAsset,
  isInstallerAsset,
  parseLinuxOsRelease,
  parseSemver,
  rankInstallersForTarget,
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
  // Main verifies the exact core for this runtime, so a verified core is compatible even when the
  // release also carries packages for another Electron. The mismatch flag only explains a fallback.
  const core = canApply && !result.coreUpdateFailed && !result.coreUnverified
    ? assets.find((asset) => isCoreAsset(asset.name) && verified.has(asset.name)) ?? null
    : null
  const installers = assets.filter((asset) => isInstallerAsset(asset.name) && (!canStage || verified.has(asset.name)))
  let reason = "lightweightHint"
  if (!desktopBridge) reason = "coreDesktopOnly"
  else if (!canApply) reason = "coreUnsupported"
  else if (result.coreUpdateFailed) reason = "coreUpdateFailed"
  else if (result.coreUnverified) reason = "coreUnverified"
  else if (!core && result.coreElectronMismatch) reason = "coreElectronMismatch"
  else if (!core) reason = "coreUnavailable"
  return { core, installers, reason }
}

function inferLinuxWebPackageKind(ua) {
  if (/ubuntu|debian|linuxmint|pop!_os|elementary|zorin|kali/i.test(ua)) return "deb"
  if (/fedora|rhel|centos|rocky|almalinux|opensuse|suse/i.test(ua)) return "rpm"
  if (/arch|manjaro|endeavouros|garuda|cachyos|nixos/i.test(ua)) return "tar.gz"
  return null
}

export function detectWebUpdateTarget(nav = globalThis.navigator, highEntropy = null) {
  const ua = String(nav?.userAgent || "")
  const navPlatform = String(nav?.platform || "")
  const uaPlatform = String(highEntropy?.platform || nav?.userAgentData?.platform || "")
  const uaArch = String(highEntropy?.architecture || nav?.userAgentData?.architecture || "")
  const mobile = Boolean(nav?.userAgentData?.mobile || /Android|iPhone|iPad|iPod/i.test(ua))
  if (mobile || (!ua && !navPlatform && !uaPlatform)) {
    return { platform: null, arch: null, runningArch: null, packageKind: null, installKind: "browser", rosetta: false }
  }
  const combinedPlatform = `${uaPlatform} ${navPlatform} ${ua}`
  if (/^win/i.test(uaPlatform) || /\b(win32|win64|windows|wow64)\b/i.test(combinedPlatform)) {
    const arch = /arm|aarch64/i.test(`${uaArch} ${ua}`) ? "arm64" : "x64"
    return { platform: "win32", arch, runningArch: arch, packageKind: "setup", installKind: "browser", rosetta: false }
  }
  if (/^mac/i.test(uaPlatform) || /\b(macintosh|macintel|mac os x|macos)\b/i.test(combinedPlatform)) {
    let arch = null
    if (/arm|aarch64/i.test(uaArch)) arch = "arm64"
    else if (uaArch && /x86|amd64|x64/i.test(uaArch)) arch = "x64"
    return { platform: "darwin", arch, runningArch: arch, packageKind: "dmg", installKind: "browser", rosetta: false }
  }
  if (/^linux/i.test(uaPlatform) || /\b(linux|x11)\b/i.test(combinedPlatform)) {
    const bitness = String(highEntropy?.bitness ?? "")
    const legacyPlatform = `${navPlatform} ${ua}`
    // Chromium reports ARM and bitness separately; the legacy UA may still say x86_64.
    const arm64 = /^(?:arm64|aarch64)$/i.test(uaArch) ||
      (/^arm$/i.test(uaArch) && bitness === "64") ||
      /\b(?:arm64|aarch64)\b/i.test(legacyPlatform)
    const uncertainArm = /^arm$/i.test(uaArch) || /\barm(?:v[5-8]l?|hf|el)?\b/i.test(legacyPlatform)
    const arch = bitness === "32" ? null : arm64 ? "arm64" : uncertainArm ? null : "x64"
    return {
      platform: "linux",
      arch,
      runningArch: arch,
      packageKind: inferLinuxWebPackageKind(ua),
      installKind: "browser",
      rosetta: false,
    }
  }
  return { platform: null, arch: null, runningArch: null, packageKind: null, installKind: "browser", rosetta: false }
}

export function recommendUpdate(result, { desktopBridge, target = null, navigator: nav = globalThis.navigator } = {}) {
  const options = updateOptions(result, desktopBridge)
  const detected = target ?? result?.detectedTarget ?? (!desktopBridge ? detectWebUpdateTarget(nav) : null)
  const ranked = rankInstallersForTarget(options.installers, detected)
  const recommendedInstaller = ranked.recommended
  const recommendedKind = options.core ? "core" : (recommendedInstaller ? "installer" : null)
  return {
    ...options,
    target: detected,
    recommendedKind,
    recommendedAsset: options.core ?? recommendedInstaller,
    recommendedInstaller,
    matchingInstallers: ranked.matching,
    otherInstallers: ranked.others,
  }
}

function packageKindLabel(packageKind, t) {
  if (!packageKind) return ""
  const key = {
    setup: "update.package.setup",
    "portable-zip": "update.package.portableZip",
    dmg: "update.package.dmg",
    zip: "update.package.macZip",
    deb: "update.package.deb",
    rpm: "update.package.rpm",
    "tar.gz": "update.package.tarGz",
  }[packageKind]
  return key ? t(key) : ""
}

export function describeUpdateTarget(target, t) {
  if (!target?.platform) return ""
  const osLabel = {
    win32: "Windows",
    darwin: "macOS",
    linux: "Linux",
  }[target.platform] || target.platform
  const archLabel = target.platform === "darwin" && target.arch === "arm64"
    ? "Apple Silicon (arm64)"
    : target.platform === "darwin" && target.arch === "x64"
      ? "Intel (x64)"
      : (target.arch || "")
  const pkgLabel = packageKindLabel(target.packageKind, t)
  const base = archLabel ? `${osLabel} ${archLabel}` : osLabel
  return pkgLabel ? `${base} · ${pkgLabel}` : base
}

export function describeReleaseAsset(asset, t) {
  const info = classifyReleaseAsset(asset?.name)
  const pkgLabel = packageKindLabel(info.packageKind, t)
  if (!info.platform) return pkgLabel
  if (info.platform === "darwin" && info.arch) {
    const archLabel = info.arch === "arm64" ? "Apple Silicon" : "Intel x64"
    return pkgLabel ? `${archLabel} · ${pkgLabel}` : archLabel
  }
  if (pkgLabel) return pkgLabel
  return info.arch ? `${info.platform} ${info.arch}` : info.platform
}

export function installCommandForAsset(name) {
  if (typeof name !== "string" || !/^[A-Za-z0-9._-]+$/.test(name)) return ""
  const info = classifyReleaseAsset(name)
  if (info.kind !== "installer" || info.platform !== "linux") return ""
  if (info.packageKind === "rpm") return `sudo dnf upgrade ./${name}`
  if (info.packageKind === "deb") return `sudo apt install ./${name}`
  if (info.packageKind === "tar.gz") return `tar -xzf ${name}`
  return ""
}

export function parseInlineMarkdown(text) {
  const spans = []
  const source = String(text || "")
  let cursor = 0
  const pattern = /(\[([^\]\n]+)\]\((https:\/\/[^\s)]+)\)|\*\*([^*\n]+?)\*\*|`([^`\n]+?)`)/g
  let match
  while ((match = pattern.exec(source)) !== null) {
    if (match.index > cursor) spans.push({ type: "text", text: source.slice(cursor, match.index) })
    if (match[2] !== undefined) spans.push({ type: "link", text: match[2], href: match[3] })
    else if (match[4] !== undefined) spans.push({ type: "strong", text: match[4] })
    else spans.push({ type: "code", text: match[5] })
    cursor = match.index + match[0].length
  }
  if (cursor < source.length) spans.push({ type: "text", text: source.slice(cursor) })
  return spans.length ? spans : [{ type: "text", text: source }]
}

function isTableRow(line) {
  const trimmed = line.trim()
  return trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length > 2
}

function splitTableRow(line) {
  return line.trim().slice(1, -1).split("|").map((cell) => cell.trim())
}

function isTableSeparator(line) {
  if (!isTableRow(line)) return false
  return splitTableRow(line).every((cell) => /^:?-{2,}:?$/.test(cell))
}

export function parseReleaseNotesBlocks(markdown) {
  const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n")
  const blocks = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) {
      i++
      continue
    }
    const heading = /^(#{1,3})\s+(.+)$/.exec(trimmed)
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, spans: parseInlineMarkdown(heading[2]) })
      i++
      continue
    }
    if (isTableRow(trimmed) && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(trimmed).map(parseInlineMarkdown)
      i += 2
      const rows = []
      while (i < lines.length && isTableRow(lines[i])) {
        rows.push(splitTableRow(lines[i]).map(parseInlineMarkdown))
        i++
      }
      blocks.push({ type: "table", headers, rows })
      continue
    }
    if (/^[-*]\s+/.test(trimmed)) {
      const items = []
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(parseInlineMarkdown(lines[i].trim().replace(/^[-*]\s+/, "")))
        i++
      }
      blocks.push({ type: "list", items })
      continue
    }
    const para = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^#{1,3}\s+/.test(lines[i].trim()) &&
      !/^[-*]\s+/.test(lines[i].trim()) &&
      !(isTableRow(lines[i]) && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      para.push(lines[i].trim())
      i++
    }
    blocks.push({ type: "paragraph", spans: parseInlineMarkdown(para.join(" ")) })
  }
  return blocks
}

export function readUpdatePrefs(storage = globalThis.localStorage) {
  try {
    const raw = JSON.parse(storage?.getItem(STORAGE_KEY) || "null")
    return {
      lastCheckedAt: Number(raw?.lastCheckedAt) || 0,
      dismissedVersion: typeof raw?.dismissedVersion === "string" ? raw.dismissedVersion : "",
      autoDownloadCore: raw?.autoDownloadCore === true,
    }
  } catch {
    return { lastCheckedAt: 0, dismissedVersion: "", autoDownloadCore: false }
  }
}

export function writeUpdatePrefs(patch, storage = globalThis.localStorage) {
  try {
    const next = { ...readUpdatePrefs(storage), ...patch }
    storage?.setItem(STORAGE_KEY, JSON.stringify(next))
    return next
  } catch {
    return { lastCheckedAt: 0, dismissedVersion: "", autoDownloadCore: false, ...patch }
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
      const highEntropy = await globalThis.navigator?.userAgentData
        ?.getHighEntropyValues?.(["platform", "architecture", "bitness"])
        ?.catch(() => null)
      result = {
        ...result,
        detectedTarget: detectWebUpdateTarget(globalThis.navigator, highEntropy),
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

  if (result?.ok && !result.skipped) {
    writeUpdatePrefs({ lastCheckedAt: now }, storage)
  }

  const dismissed = Boolean(!force && result?.hasUpdate && prefs.dismissedVersion && prefs.dismissedVersion === result.latestVersion)
  return { ...result, dismissed }
}
