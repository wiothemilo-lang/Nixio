import { EventEmitter } from "node:events"
import https from "node:https"
import test from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import {
  APP_VERSION,
  RELEASES_PAGE_URL,
  checkAppUpdate,
  classifyReleaseAsset,
  compareSemver,
  describeReleaseAsset,
  describeUpdateTarget,
  dismissUpdateVersion,
  formatBytes,
  installCommandForAsset,
  isCoreAsset,
  isInstallerAsset,
  normalizeReleasePayload,
  parseLinuxOsRelease,
  parseReleaseNotesBlocks,
  parseSemver,
  rankInstallersForTarget,
  readUpdatePrefs,
  recommendUpdate,
  updateOptions,
  writeUpdatePrefs,
} from "../src/updater.js"
import { createTranslator } from "../src/i18n.js"
import { detectWebUpdateTarget } from "../src/updater.js"
import { hasCoreForOtherElectron } from "../desktop/updater-core.mjs"

const require = createRequire(import.meta.url)
const desktopUpdater = require("../desktop/updater.cjs")
const corePackage = require("../desktop/core-package.cjs")
const { version: packagedVersion } = require("../package.json")

test("a desktop cooldown response preserves the last real check and the automatic download preference", async () => {
  const storage = memoryStorage()
  assert.equal(readUpdatePrefs(storage).autoDownloadCore, false)
  writeUpdatePrefs({ lastCheckedAt: 1000, autoDownloadCore: true }, storage)
  dismissUpdateVersion("2.0.0", storage)
  const result = await checkAppUpdate({
    storage,
    now: 1000 + 25 * 60 * 60 * 1000,
    desktopBridge: { checkUpdate: async () => ({ ok: true, skipped: true }) },
  })
  assert.equal(result.skipped, true)
  assert.deepEqual(readUpdatePrefs(storage), {
    lastCheckedAt: 1000,
    dismissedVersion: "2.0.0",
    autoDownloadCore: true,
  })
})
const release = (tag, extra = {}) => ({
  tag_name: "v" + tag,
  name: "Nixio " + tag,
  html_url: `https://github.com/wiothemilo-lang/Nixio/releases/tag/v${tag}`,
  published_at: "2026-12-01T00:00:00Z",
  body: "Release " + tag,
  assets: [],
  ...extra,
})

function memoryStorage() {
  const map = new Map()
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  }
}

test("parseSemver and compareSemver handle standard versions, v-prefix, and prereleases", () => {
  assert.deepEqual(parseSemver("v1.2.3"), { major: 1, minor: 2, patch: 3, prerelease: [] })
  assert.deepEqual(parseSemver("2.0.0-beta.2+build42"), { major: 2, minor: 0, patch: 0, prerelease: ["beta", "2"] })
  assert.equal(parseSemver("not-a-version"), null)

  assert.equal(compareSemver("1.2.0", "1.1.9"), 1)
  assert.equal(compareSemver("1.0.0", "1.0.0"), 0)
  assert.equal(compareSemver("1.0.0", "1.0.1"), -1)
  assert.equal(compareSemver("1.1.0-rc.1", "1.1.0"), -1)
  assert.equal(compareSemver("1.1.0-beta.10", "1.1.0-beta.2"), 1)
  assert.equal(desktopUpdater.compareSemver("v2.0.0", "1.9.9"), 1)
})

test("normalizeReleasePayload sanitizes non-GitHub URLs and detects update", () => {
  const result = normalizeReleasePayload(
    {
      tag_name: "v1.3.0",
      name: "Nixio 1.3.0",
      html_url: "https://evil.example/phish",
      published_at: "2026-11-26T00:00:00Z",
      body: "New features",
      assets: [
        { name: "Nixio-win-x64.zip", size: 1234567, browser_download_url: "https://github.com/wiothemilo-lang/Nixio/releases/download/v1.3.0/app.zip" },
        { name: "bad.exe", size: 100, browser_download_url: "http://127.0.0.1/bad.exe" },
      ],
    },
    "1.0.0",
  )

  assert.equal(result.ok, true)
  assert.equal(result.hasUpdate, true)
  assert.equal(result.latestVersion, "1.3.0")
  assert.equal(result.release.url, RELEASES_PAGE_URL)
  assert.equal(result.release.assets[0].downloadUrl, "https://github.com/wiothemilo-lang/Nixio/releases/download/v1.3.0/app.zip")
  assert.equal(result.release.assets[1].downloadUrl, RELEASES_PAGE_URL)
})

test("the renderer and main normalise a release with one shared rule set", () => {
  const installer = "Nixio-1.4.2-win-x64-setup.exe"
  const core = corePackage.coreAssetName("1.4.2", { platform: "win32", arch: "x64", electron: "45.5.0" })
  const installerOnly = "Nixio-1.4.2-massive.bin"
  const assetFor = (name, index) => ({
    name,
    size: index + 1,
    browser_download_url: `https://github.com/wiothemilo-lang/Nixio/releases/download/v1.4.2/${name}`,
  })
  const signed = { ...assetFor(installerOnly, 2), digest: "sha256:" + "a".repeat(64) }

  // Same input, same output: no field may exist on only one side.
  const payload = release("1.4.2", { assets: [assetFor(installer, 0), signed] })
  const web = normalizeReleasePayload(payload, "1.4.1")
  const desktop = desktopUpdater.normalizeReleasePayload(payload, "1.4.1")
  assert.deepEqual({ ...web, checkedAt: null }, { ...desktop, checkedAt: null })
  assert.equal(web.release.assets[1].digest, "sha256:" + "a".repeat(64))
  assert.equal(web.release.assets[0].digest, undefined)

  // Only main can install a core package, so the web build must not offer it as a plain download.
  const withCore = release("1.4.2", { assets: [assetFor(installer, 0), assetFor(core, 1)] })
  assert.deepEqual(normalizeReleasePayload(withCore, "1.4.1").release.assets.map((asset) => asset.name), [installer])
  assert.deepEqual(desktopUpdater.normalizeReleasePayload(withCore, "1.4.1").release.assets.map((asset) => asset.name), [installer, core])
  assert.equal(isCoreAsset(core), true)
  assert.equal(core.endsWith(corePackage.extension), true)
})

test("the asset cap keeps every installer and core package a release can carry", () => {
  const assets = Array.from({ length: 45 }, (_, index) => ({
    name: `Nixio-1.4.2-part-${index}.zip`,
    size: index + 1,
    browser_download_url: `https://github.com/wiothemilo-lang/Nixio/releases/download/v1.4.2/Nixio-1.4.2-part-${index}.zip`,
  }))
  const web = normalizeReleasePayload(release("1.4.2", { assets }), "1.4.1")
  const desktop = desktopUpdater.normalizeReleasePayload(release("1.4.2", { assets }), "1.4.1")
  assert.equal(web.release.assets.length, 40)
  assert.equal(desktop.release.assets.length, 40)
  assert.equal(web.release.assets[39].name, "Nixio-1.4.2-part-39.zip")
})

test("only installable artifacts are offered as downloads", () => {
  for (const name of ["Nixio-1.4.2-win-x64-setup.exe", "nixio_1.4.2_amd64.deb", "Nixio-1.4.2-mac-arm64.dmg", "nixio-1.4.2-1.x86_64.rpm", "nixio-1.4.2-linux-x64.tar.gz", "portable.ZIP"]) {
    assert.equal(isInstallerAsset(name), true, name)
  }
  for (const name of ["Nixio-1.4.2-win-x64-core-e45.5.0.nxupdate.sig", "SHA256SUMS.txt", "release-manifest.json", "reproducibility-report.json", "Nixio-1.4.2-linux-x64-core-e45.5.0.nxupdate", undefined]) {
    assert.equal(isInstallerAsset(name), false, name)
  }
})

test("the packaged version is the updater's only version source", () => {
  assert.equal(APP_VERSION, packagedVersion)
  assert.equal(normalizeReleasePayload(release("1.4.2")).currentVersion, packagedVersion)
})

test("checkAppUpdate respects cooldown, dismissed version, force override, and offline errors", async () => {
  const storage = memoryStorage()
  let calls = 0
  const mockFetch = async () => {
    calls++
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          tag_name: "v1.4.0",
          name: "v1.4.0",
          html_url: "https://github.com/wiothemilo-lang/Nixio/releases/tag/v1.4.0",
          body: "Highlights",
          assets: [],
        }
      },
    }
  }

  const first = await checkAppUpdate({
    force: false,
    currentVersion: "1.0.0",
    fetchImpl: mockFetch,
    desktopBridge: null,
    storage,
    now: 100000,
  })
  assert.equal(first.ok, true)
  assert.equal(first.hasUpdate, true)
  assert.equal(first.dismissed, false)
  assert.equal(calls, 1)

  const withinCooldown = await checkAppUpdate({
    force: false,
    currentVersion: "1.0.0",
    fetchImpl: mockFetch,
    desktopBridge: null,
    storage,
    now: 100500,
  })
  assert.equal(withinCooldown.skipped, true)
  assert.equal(calls, 1)

  dismissUpdateVersion("1.4.0", storage)
  const afterCooldown = await checkAppUpdate({
    force: false,
    currentVersion: "1.0.0",
    fetchImpl: mockFetch,
    desktopBridge: null,
    storage,
    now: 100000 + 25 * 60 * 60 * 1000,
  })
  assert.equal(afterCooldown.hasUpdate, true)
  assert.equal(afterCooldown.dismissed, true)
  assert.equal(calls, 2)

  // Storage written while the clock was ahead must not freeze the cooldown.
  const skewedStorage = memoryStorage()
  skewedStorage.setItem("khung-thoai-update-state", JSON.stringify({ lastCheckedAt: 5_000_000_000_000 }))
  const skewed = await checkAppUpdate({
    force: false,
    currentVersion: "1.0.0",
    fetchImpl: mockFetch,
    desktopBridge: null,
    storage: skewedStorage,
    now: 1000,
  })
  assert.equal(skewed.skipped, undefined)
  assert.equal(calls, 3)

  const forced = await checkAppUpdate({
    force: true,
    currentVersion: "1.0.0",
    fetchImpl: mockFetch,
    desktopBridge: null,
    storage,
    now: 100000 + 25 * 60 * 60 * 1000,
  })
  assert.equal(forced.dismissed, false)
  assert.equal(calls, 4)

  const offline = await checkAppUpdate({
    force: true,
    currentVersion: "1.0.0",
    fetchImpl: async () => { throw new Error("network down") },
    desktopBridge: null,
    storage,
  })
  assert.equal(offline.ok, false)
  assert.match(offline.error, /network down/)
})

test("desktop checkForUpdates handles 404 (no public releases yet) cleanly", async () => {
  const res = await desktopUpdater.checkForUpdates("1.0.0", {
    request: async () => ({ status: 404 }),
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
  })
  assert.equal(res.ok, true)
  assert.equal(res.hasUpdate, false)
  assert.equal(res.latestVersion, "1.0.0")
  assert.equal(formatBytes(2048), "2.0 KB")
})

test("desktop normalization keeps trusted GitHub asset links and falls back for disallowed URLs", () => {
  const trustedHtmlUrl = "https://github.com/wiothemilo-lang/Nixio/releases/tag/v1.3.1"
  const trustedAsset = "https://github.com/wiothemilo-lang/Nixio/releases/download/v1.3.1/Nixio-1.3.1-win-x64.zip"
  const signedAsset = "https://objects.githubusercontent.com/github-production-release-asset-2e65be/123?X-Amz-Signature=abc"
  const result = desktopUpdater.normalizeReleasePayload({
    tag_name: "v1.3.1",
    name: "Nixio 1.3.1",
    html_url: trustedHtmlUrl,
    published_at: "2026-11-27T00:00:00Z",
    body: "Bản phát hành mới",
    assets: [
      { name: "Nixio-1.3.1-win-x64.zip", size: 4096, browser_download_url: trustedAsset },
      { name: "Nixio-1.3.1-mac-arm64.zip", size: 8192, browser_download_url: signedAsset },
      { name: "Nixio-1.3.1-linux-x64.zip", size: 2048, browser_download_url: "https://mirror.example.net/Nixio-1.3.1-linux-x64.zip" },
      { name: "Nixio-1.3.1-insecure.zip", size: 1024, browser_download_url: "http://github.com/wiothemilo-lang/Nixio/releases/download/v1.3.1/insecure.zip" },
    ],
  }, "1.3.0")

  assert.equal(result.ok, true)
  assert.equal(result.hasUpdate, true)
  assert.equal(result.latestVersion, "1.3.1")
  assert.equal(result.release.url, trustedHtmlUrl)
  assert.deepEqual(result.release.assets.map((asset) => asset.downloadUrl), [
    trustedAsset,
    signedAsset,
    desktopUpdater.RELEASES_PAGE_URL,
    desktopUpdater.RELEASES_PAGE_URL,
  ])

  // A host that merely contains "github.com" is never trusted.
  const impostor = desktopUpdater.normalizeReleasePayload({
    tag_name: "v1.3.1",
    html_url: "https://github.com.example/releases/tag/v1.3.1",
    assets: [{ name: "app.zip", size: 1, browser_download_url: "https://github.com.example/app.zip" }],
  }, "1.3.0")
  assert.equal(impostor.release.url, desktopUpdater.RELEASES_PAGE_URL)
  assert.equal(impostor.release.assets[0].downloadUrl, desktopUpdater.RELEASES_PAGE_URL)
})

test("desktop checkForUpdates pins the release API and validates every redirect hop", async () => {
  const apiUrl = desktopUpdater.RELEASES_API_URL
  const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }]
  const payload = JSON.stringify({
    tag_name: "v1.3.1",
    name: "Nixio 1.3.1",
    html_url: "https://github.com/wiothemilo-lang/Nixio/releases/tag/v1.3.1",
    body: "Ghi chú phát hành",
    assets: [{
      name: "Nixio-1.3.1-win-x64.zip",
      size: 4096,
      browser_download_url: "https://github.com/wiothemilo-lang/Nixio/releases/download/v1.3.1/Nixio-1.3.1-win-x64.zip",
    }],
  })
  const requests = []
  const request = async (url, options) => {
    requests.push({ url, ...options })
    if (url === apiUrl) return { status: 200, location: null, text: payload }
    if (url === "https://api.github.com/releases/redirected") {
      return { status: 302, location: "https://api.github.com/releases/redirected/final" }
    }
    if (url === "https://api.github.com/releases/redirected/final") return { status: 200, location: null, text: payload }
    if (url === "https://api.github.com/off-policy") {
      return { status: 302, location: "https://mirror.example.net/releases/latest" }
    }
    if (url === "https://api.github.com/downgrade") {
      return { status: 307, location: "http://api.github.com/repos/wiothemilo-lang/Nixio/releases/latest" }
    }
    if (url === "https://api.github.com/internal-hop") {
      return { status: 301, location: "https://10.0.0.1/latest" }
    }
    if (url === "https://api.github.com/loop") return { status: 302, location: "https://api.github.com/loop" }
    if (url === "https://api.github.com/missing") return { status: 404, location: null, text: "" }
    if (url === "https://api.github.com/limited") return { status: 403, location: null, text: "" }
    if (url === "https://api.github.com/not-json") return { status: 200, location: null, text: "<html>oops</html>" }
    return { status: 200, location: null, text: payload }
  }

  const accepted = await desktopUpdater.checkForUpdates("1.3.0", { request, lookup: publicLookup })
  assert.equal(accepted.ok, true)
  assert.equal(accepted.hasUpdate, true)
  assert.deepEqual(accepted.release.assets.map((asset) => asset.downloadUrl), [
    "https://github.com/wiothemilo-lang/Nixio/releases/download/v1.3.1/Nixio-1.3.1-win-x64.zip",
  ])
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, apiUrl)
  assert.equal(requests[0].address, "93.184.216.34")
  assert.equal(requests[0].headers.Accept, "application/vnd.github+json")
  assert.equal(requests[0].headers["User-Agent"], "Nixio/1.3.0")
  assert.ok(requests[0].signal instanceof AbortSignal)

  // A same-host redirect is followed, re-resolved and re-pinned with the same headers.
  requests.length = 0
  const redirected = await desktopUpdater.checkForUpdates("1.3.0", {
    request,
    lookup: publicLookup,
    apiUrl: "https://api.github.com/releases/redirected",
  })
  assert.equal(redirected.ok, true)
  assert.deepEqual(requests.map((entry) => [entry.url, entry.address]), [
    ["https://api.github.com/releases/redirected", "93.184.216.34"],
    ["https://api.github.com/releases/redirected/final", "93.184.216.34"],
  ])
  assert.equal(requests[1].headers["User-Agent"], "Nixio/1.3.0")

  // Off-policy, downgraded and internal hops are refused before any request is sent.
  for (const [url, apiPath] of [
    ["https://api.github.com/off-policy", "https://mirror.example.net/releases/latest"],
    ["https://api.github.com/downgrade", "http://api.github.com/repos/wiothemilo-lang/Nixio/releases/latest"],
    ["https://api.github.com/internal-hop", "https://10.0.0.1/latest"],
  ]) {
    requests.length = 0
    const blocked = await desktopUpdater.checkForUpdates("1.3.0", { request, lookup: publicLookup, apiUrl: url })
    assert.equal(blocked.ok, false)
    assert.match(blocked.error, /chuyển hướng không hợp lệ/)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, url)
    assert.ok(!requests.some((entry) => entry.url === apiPath))
  }

  // The redirect chain is bounded.
  requests.length = 0
  const looped = await desktopUpdater.checkForUpdates("1.3.0", {
    request,
    lookup: publicLookup,
    apiUrl: "https://api.github.com/loop",
  })
  assert.equal(looped.ok, false)
  assert.match(looped.error, /số lần chuyển hướng/)
  assert.equal(requests.length, 6)

  // Not-found, rate-limit and malformed-payload results keep their existing shapes.
  const missing = await desktopUpdater.checkForUpdates("1.0.0", {
    request,
    lookup: publicLookup,
    apiUrl: "https://api.github.com/missing",
  })
  assert.equal(missing.ok, true)
  assert.equal(missing.hasUpdate, false)
  assert.equal(missing.release.name, "Chưa có bản phát hành công khai")
  assert.equal(missing.release.url, desktopUpdater.RELEASES_PAGE_URL)

  const limited = await desktopUpdater.checkForUpdates("1.0.0", {
    request,
    lookup: publicLookup,
    apiUrl: "https://api.github.com/limited",
  })
  assert.equal(limited.ok, false)
  assert.equal(limited.status, 403)
  assert.match(limited.error, /giới hạn tốc độ/)

  const notJson = await desktopUpdater.checkForUpdates("1.0.0", {
    request,
    lookup: publicLookup,
    apiUrl: "https://api.github.com/not-json",
  })
  assert.equal(notJson.ok, false)
  assert.match(notJson.error, /không hợp lệ/)

  // An injected apiUrl outside the release API host never leaves the process.
  requests.length = 0
  const offPolicy = await desktopUpdater.checkForUpdates("1.0.0", {
    request,
    lookup: publicLookup,
    apiUrl: "https://mirror.example.net/releases/latest",
  })
  assert.equal(offPolicy.ok, false)
  assert.match(offPolicy.error, /URL kiểm tra cập nhật không hợp lệ/)
  assert.equal(requests.length, 0)

  // The default transport is the pinned https one, never global fetch, and a DNS answer in
  // a private range is refused before the socket is opened.
  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = async () => {
    fetchCalls += 1
    throw new Error("global fetch must not be used by the desktop updater")
  }
  try {
    const internalDns = await desktopUpdater.checkForUpdates("1.0.0", {
      lookup: async () => [{ address: "10.0.0.5", family: 4 }],
    })
    assert.equal(internalDns.ok, false)
    assert.match(internalDns.error, /IP nội bộ/)
    assert.equal(fetchCalls, 0)
    assert.equal(requests.length, 0)
  } finally {
    globalThis.fetch = originalFetch
  }

  // Timeouts stay readable instead of surfacing a raw abort.
  const timedOut = await desktopUpdater.checkForUpdates("1.0.0", {
    request: async () => {
      const error = new Error("The operation was aborted")
      error.name = "AbortError"
      throw error
    },
    lookup: publicLookup,
  })
  assert.equal(timedOut.ok, false)
  assert.match(timedOut.error, /Hết thời gian/)

})

test("desktop updater uses a single deadline across DNS and redirect hops", async () => {
  let finishLookup
  let sendCount = 0
  const result = await desktopUpdater.checkForUpdates("1.0.0", {
    timeoutMs: 10,
    lookup: () => new Promise((resolve) => { finishLookup = resolve }),
    request: async () => { sendCount++ },
  })
  assert.equal(result.ok, false)
  assert.match(result.error, /Hết thời gian/)
  finishLookup([{ address: "93.184.216.34", family: 4 }])
  await new Promise(setImmediate)
  assert.equal(sendCount, 0)

  const signals = []
  const redirected = await desktopUpdater.checkForUpdates("1.0.0", {
    timeoutMs: 1000,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    request: async (_url, { signal }) => {
      signals.push(signal)
      return signals.length === 1 ? { status: 302, location: "/next" } : { status: 404 }
    },
  })
  assert.equal(redirected.ok, true)
  assert.equal(signals.length, 2)
  assert.equal(signals[0], signals[1])
})

test("desktop updater accepts only the release API origin with no credentials", async () => {
  for (const apiUrl of [
    "https://api.github.com:8443/releases/latest",
    "https://fixture@api.github.com/releases/latest",
  ]) {
    const response = await desktopUpdater.checkForUpdates("1.0.0", {
      apiUrl,
      lookup: async () => assert.fail("origin validation must precede DNS"),
      request: async () => assert.fail("origin validation must precede requests"),
    })
    assert.equal(response.ok, false)
    assert.match(response.error, /URL kiểm tra cập nhật không hợp lệ/)
  }
})


test("desktop updater uses the pinned HTTPS transport for the release API", async (t) => {
  const host = "api.github.com"
  const addresses = ["93.184.216.34", "93.184.216.35"]
  const requests = []
  let lookups = 0
  t.mock.method(https, "request", (options, onResponse) => {
    requests.push(options)
    const req = new EventEmitter()
    req.end = () => {
      const res = new EventEmitter()
      res.destroy = () => {}
      res.statusCode = requests.length === 1 ? 302 : 200
      res.headers = res.statusCode === 302 ? { location: "/next" } : {}
      onResponse(res)
      if (res.statusCode === 200) {
        res.emit("data", Buffer.from(JSON.stringify({ tag_name: "v1.4.0" })))
        res.emit("end")
      }
    }
    return req
  })
  const result = await desktopUpdater.checkForUpdates("1.3.0", {
    lookup: async (name) => {
      assert.equal(name, host)
      return [{ address: addresses[lookups++], family: 4 }]
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.latestVersion, "1.4.0")
  assert.equal(lookups, 2)
  assert.deepEqual(requests.map(({ host }) => host), addresses)
  for (const { port, servername, headers } of requests) {
    assert.equal(port, 443)
    assert.equal(servername, host)
    assert.equal(headers.Host, host)
  }
})

test("the update dialog exposes one verified lightweight action and only this desktop's verified installers", () => {
  const core = { name: "Nixio-2.0.0-linux-x64-core-e45.5.0.nxupdate", size: 100 }
  const installer = { name: "nixio_2.0.0_amd64.deb" }
  const foreign = { name: "Nixio-2.0.0-mac-arm64.dmg" }
  const unsigned = { name: "Nixio-2.0.0-win-x64-core-e45.5.0.nxupdate" }
  const result = {
    ok: true, hasUpdate: true, latestVersion: "2.0.0",
    verifiedPackages: [core.name, installer.name],
    release: { assets: [foreign, core, installer, unsigned, { name: core.name + ".sig" }] },
  }
  const bridge = { stageUpdate() {}, applyUpdate() {} }
  assert.deepEqual(updateOptions(result, bridge), { core, installers: [installer], reason: "lightweightHint" })
  assert.equal(updateOptions({ ...result, verifiedPackages: [installer.name] }, bridge).core, null)
  assert.equal(updateOptions({ ...result, verifiedPackages: [installer.name] }, bridge).reason, "coreUnavailable")
  assert.equal(updateOptions({ ...result, coreUnverified: true }, bridge).reason, "coreUnverified")
  assert.equal(updateOptions({ ...result, coreUnverified: true }, bridge).core, null)
  assert.equal(updateOptions({ ...result, coreUpdateFailed: true }, bridge).reason, "coreUpdateFailed")
  assert.equal(updateOptions({ ...result, coreUpdateFailed: true }, bridge).core, null)
  assert.equal(updateOptions({ ...result, coreUpdateSupported: false }, bridge).reason, "coreUnsupported")
  assert.equal(updateOptions(result, { stageUpdate() {} }).reason, "coreUnsupported")
  assert.equal(updateOptions({ ok: false }, bridge).reason, "checkOffline")
  assert.deepEqual(updateOptions({ ...result, hasUpdate: false }, bridge), { core: null, installers: [], reason: null })
  assert.deepEqual(updateOptions(result), { core: null, installers: [foreign, installer], reason: "coreDesktopOnly" })
})

test("a mixed release keeps the exact core and only a genuine mismatch falls back", () => {
  const runtime = { platform: "linux", arch: "x64", electron: "45.5.0" }
  const exact = { name: "Nixio-2.0.0-linux-x64-core-e45.5.0.nxupdate" }
  const other = { name: "Nixio-2.0.0-linux-x64-core-e46.0.0.nxupdate" }
  const installer = { name: "nixio_2.0.0_amd64.deb" }
  const bridge = { stageUpdate() {}, applyUpdate() {} }
  const mixed = {
    ok: true, hasUpdate: true, latestVersion: "2.0.0",
    release: { assets: [exact, other, installer] },
    verifiedPackages: [exact.name, installer.name],
    detectedTarget: runtime,
  }
  assert.equal(hasCoreForOtherElectron(mixed, runtime), false)
  assert.deepEqual(updateOptions(mixed, bridge), { core: exact, installers: [installer], reason: "lightweightHint" })

  const mismatched = {
    ...mixed,
    release: { assets: [other, installer] },
    verifiedPackages: [installer.name],
    coreElectronMismatch: true,
  }
  assert.equal(hasCoreForOtherElectron(mismatched, runtime), true)
  assert.equal(updateOptions(mismatched, bridge).core, null)
  assert.equal(updateOptions(mismatched, bridge).reason, "coreElectronMismatch")

  // The verified exact core wins even if a stale presentation flag arrives with it.
  assert.equal(updateOptions({ ...mixed, coreElectronMismatch: true }, bridge).core, exact)
  assert.equal(updateOptions({ ...mixed, coreElectronMismatch: true }, bridge).reason, "lightweightHint")

  // The unsigned guard still suppresses a core that did not pass verification.
  assert.equal(updateOptions({ ...mixed, coreUnverified: true }, bridge).core, null)
})

test("release ordering preserves large numeric prerelease identifiers", () => {
  const older = "1.4.4-9007199254740992"
  const newer = "1.4.4-9007199254740993"
  assert.equal(compareSemver(newer, older), 1)
  assert.equal(compareSemver(older, newer), -1)
  assert.equal(corePackage.newerVersion(newer, older), true)
})

test("invalid SemVer identifiers cannot become release or core versions", () => {
  for (const version of ["01.4.4", "1.04.4", "1.4.04", "1.4.4-beta..1", "1.4.4-01", "1.4.4+build..7"]) {
    assert.equal(parseSemver(version), null, version)
    assert.equal(corePackage.validVersion(version), false, version)
    assert.equal(normalizeReleasePayload(release(version), "1.4.3").hasUpdate, false, version)
  }
  assert.notEqual(parseSemver("1.4.4-beta-1.0+build.007"), null)
})

test("classifyReleaseAsset and parseLinuxOsRelease identify platforms, architectures, and Linux families", () => {
  assert.deepEqual(classifyReleaseAsset("Nixio-1.4.4-linux-x64-core-e45.5.0.nxupdate"), {
    kind: "core", platform: "linux", arch: "x64", electron: "45.5.0", packageKind: "core",
  })
  assert.deepEqual(classifyReleaseAsset("nixio_1.4.4_amd64.deb"), {
    kind: "installer", platform: "linux", arch: "x64", packageKind: "deb",
  })
  assert.deepEqual(classifyReleaseAsset("nixio-1.4.4-0.1.beta.1.x86_64.rpm"), {
    kind: "installer", platform: "linux", arch: "x64", packageKind: "rpm",
  })
  assert.deepEqual(classifyReleaseAsset("nixio-1.4.4-linux-x64.tar.gz"), {
    kind: "installer", platform: "linux", arch: "x64", packageKind: "tar.gz",
  })
  assert.deepEqual(classifyReleaseAsset("Nixio-1.4.4-mac-arm64.dmg"), {
    kind: "installer", platform: "darwin", arch: "arm64", packageKind: "dmg",
  })
  assert.deepEqual(classifyReleaseAsset("Nixio-1.4.4-win-x64-portable.zip"), {
    kind: "installer", platform: "win32", arch: "x64", packageKind: "portable-zip",
  })
  assert.equal(classifyReleaseAsset("Nixio-1.4.4-linux-x64-core-e45.5.0.nxupdate.sig").kind, "auxiliary")

  assert.deepEqual(parseLinuxOsRelease('ID="linuxmint"\nID_LIKE="ubuntu debian"\n'), { distroFamily: "debian", packageKind: "deb" })
  assert.deepEqual(parseLinuxOsRelease("ID=rocky\nID_LIKE=\"rhel centos fedora\"\n"), { distroFamily: "rpm", packageKind: "rpm" })
  assert.deepEqual(parseLinuxOsRelease("ID=cachyos\nID_LIKE=arch\n"), { distroFamily: "portable", packageKind: "tar.gz" })
  assert.deepEqual(parseLinuxOsRelease(""), { distroFamily: "portable", packageKind: "tar.gz" })
})

test("detectWebUpdateTarget and recommendUpdate pick the suitable package across web and desktop", () => {
  const winNav = { platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }
  assert.deepEqual(detectWebUpdateTarget(winNav), {
    platform: "win32", arch: "x64", runningArch: "x64", packageKind: "setup", installKind: "browser", rosetta: false,
  })

  // Safari/Chrome without high-entropy architecture must not assume Intel for MacIntel.
  const macSafariNav = { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" }
  assert.equal(detectWebUpdateTarget(macSafariNav).platform, "darwin")
  assert.equal(detectWebUpdateTarget(macSafariNav).arch, null)

  const macArmEntropy = { platform: "macOS", architecture: "arm", bitness: "64" }
  assert.equal(detectWebUpdateTarget(macSafariNav, macArmEntropy).arch, "arm64")

  const linuxArchNav = { platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64; Arch)" }
  assert.deepEqual(detectWebUpdateTarget(linuxArchNav), {
    platform: "linux", arch: "x64", runningArch: "x64", packageKind: "tar.gz", installKind: "browser", rosetta: false,
  })

  const mobileNav = { platform: "Linux aarch64", userAgent: "Mozilla/5.0 (Linux; Android 14)" }
  assert.equal(detectWebUpdateTarget(mobileNav).platform, null)

  const allAssets = [
    { name: "Nixio-1.4.4-win-x64-setup.exe", size: 120 },
    { name: "Nixio-1.4.4-win-x64-portable.zip", size: 160 },
    { name: "Nixio-1.4.4-mac-arm64.dmg", size: 145 },
    { name: "Nixio-1.4.4-mac-x64.dmg", size: 153 },
    { name: "nixio_1.4.4_amd64.deb", size: 108 },
    { name: "nixio-1.4.4-1.x86_64.rpm", size: 108 },
    { name: "nixio-1.4.4-linux-x64.tar.gz", size: 136 },
  ]
  const webResult = { ok: true, hasUpdate: true, latestVersion: "1.4.4", release: { assets: allAssets } }
  const mobileRec = recommendUpdate(webResult, { navigator: mobileNav })
  assert.equal(mobileRec.recommendedKind, null)
  assert.equal(mobileRec.recommendedInstaller, null)
  assert.deepEqual(mobileRec.matchingInstallers, allAssets)
  const unknownMac = recommendUpdate(webResult, { navigator: macSafariNav })
  assert.equal(unknownMac.recommendedInstaller, null)
  assert.deepEqual(unknownMac.matchingInstallers, allAssets.slice(2, 4))
  const armMac = recommendUpdate(webResult, { target: detectWebUpdateTarget(macSafariNav, macArmEntropy) })
  assert.equal(armMac.recommendedInstaller.name, "Nixio-1.4.4-mac-arm64.dmg")
  const intelMac = recommendUpdate(webResult, { target: detectWebUpdateTarget(macSafariNav, { architecture: "x86" }) })
  assert.equal(intelMac.recommendedInstaller.name, "Nixio-1.4.4-mac-x64.dmg")
  const linuxWebRec = recommendUpdate(webResult, { navigator: linuxArchNav })
  assert.equal(linuxWebRec.recommendedKind, "installer")
  assert.equal(linuxWebRec.recommendedInstaller.name, "nixio-1.4.4-linux-x64.tar.gz")
  assert.deepEqual(linuxWebRec.matchingInstallers.map((a) => a.name), [
    "nixio-1.4.4-linux-x64.tar.gz", "nixio_1.4.4_amd64.deb", "nixio-1.4.4-1.x86_64.rpm",
  ])
  assert.equal(linuxWebRec.otherInstallers.length, 4)

  // If the release has no package for the detected OS, never falsely recommend a foreign OS asset.
  const windowsOnly = { ok: true, hasUpdate: true, latestVersion: "1.4.4", release: { assets: [allAssets[0]] } }
  const unmatched = recommendUpdate(windowsOnly, { navigator: linuxArchNav })
  assert.equal(unmatched.recommendedInstaller, null)
  assert.deepEqual(unmatched.matchingInstallers, [])
  assert.deepEqual(unmatched.otherInstallers.map((a) => a.name), ["Nixio-1.4.4-win-x64-setup.exe"])

  // On Desktop with a verified core package, lightweight update stays primary while the best installer is preserved.
  const core = { name: "Nixio-1.4.4-linux-x64-core-e45.5.0.nxupdate", size: 24 }
  const desktopResult = {
    ok: true,
    hasUpdate: true,
    latestVersion: "1.4.4",
    detectedTarget: { platform: "linux", arch: "x64", packageKind: "tar.gz", installKind: "portable", rosetta: false },
    verifiedPackages: [core.name, "nixio-1.4.4-linux-x64.tar.gz", "nixio_1.4.4_amd64.deb", "nixio-1.4.4-1.x86_64.rpm"],
    release: { assets: [core, ...allAssets.slice(4)] },
  }
  const bridge = { stageUpdate() {}, applyUpdate() {} }
  const desktopRec = recommendUpdate(desktopResult, { desktopBridge: bridge })
  assert.equal(desktopRec.recommendedKind, "core")
  assert.equal(desktopRec.recommendedAsset.name, core.name)
  assert.equal(desktopRec.recommendedInstaller.name, "nixio-1.4.4-linux-x64.tar.gz")

  const rankFallback = rankInstallersForTarget(allAssets, null)
  assert.equal(rankFallback.matching.length, allAssets.length)
  assert.deepEqual(rankFallback.others, [])
})

test("Linux updater honors ARM client hints over a generic x86_64 user agent", () => {
  const nav = { platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64)" }
  const arm = { platform: "Linux", architecture: "arm", bitness: "64" }
  const arm64Target = detectWebUpdateTarget(nav, arm)
  const x64 = { name: "nixio-1.4.5-linux-x64.tar.gz" }
  const arm64 = { name: "nixio-1.4.5-linux-arm64.tar.gz" }
  const release = assets => ({ ok: true, hasUpdate: true, release: { assets } })

  assert.equal(arm64Target.arch, "arm64")
  assert.equal(recommendUpdate(release([x64, arm64]), { target: arm64Target }).recommendedInstaller, arm64)
  const x64Only = recommendUpdate(release([x64]), { target: arm64Target })
  assert.equal(x64Only.recommendedInstaller, null)
  assert.deepEqual(x64Only.otherInstallers, [x64])

  for (const hints of [{ ...arm, bitness: "32" }, { ...arm, bitness: "" }]) {
    const unconfirmed = detectWebUpdateTarget(nav, hints)
    assert.equal(unconfirmed.arch, null)
    const manual = recommendUpdate(release([x64, arm64]), { target: unconfirmed })
    assert.equal(manual.recommendedInstaller, null)
    assert.deepEqual(manual.matchingInstallers, [x64, arm64])
  }
  assert.equal(detectWebUpdateTarget({ platform: "Linux aarch64", userAgent: "Linux" }).arch, "arm64")
  assert.equal(detectWebUpdateTarget(nav, { ...arm, architecture: "x86" }).arch, "x64")
})

test("describeUpdateTarget, describeReleaseAsset, and parseReleaseNotesBlocks render safe localized output", () => {
  const { t } = createTranslator("vi")
  assert.equal(
    describeUpdateTarget({ platform: "linux", arch: "x64", packageKind: "tar.gz" }, t),
    "Linux x64 · Linux Portable (.tar.gz)",
  )
  assert.equal(
    describeReleaseAsset({ name: "nixio_1.4.4_amd64.deb" }, t),
    "Debian / Ubuntu (.deb)",
  )
  assert.equal(
    describeReleaseAsset({ name: "Nixio-1.4.4-mac-arm64.dmg" }, t),
    "Apple Silicon · Ảnh đĩa macOS (.dmg)",
  )

  const blocks = parseReleaseNotesBlocks([
    "# Nixio v1.4.4",
    "",
    "Bản **chính thức** với `C#/.NET 10` và [tài liệu](https://github.com/wiothemilo-lang/Nixio) cùng [bỏ qua](javascript:alert(1)).",
    "",
    "| Hệ điều hành | Gói |",
    "|---|---|",
    "| Linux | `nixio-1.4.4-linux-x64.tar.gz` |",
    "",
    "- Mục đầu tiên",
    "- Mục thứ hai",
  ].join("\n"))
  assert.equal(blocks[0].type, "heading")
  assert.equal(blocks[1].type, "paragraph")
  assert.equal(blocks[1].spans.some((s) => s.type === "strong" && s.text === "chính thức"), true)
  assert.equal(blocks[1].spans.some((s) => s.type === "link" && s.href === "https://github.com/wiothemilo-lang/Nixio"), true)
  assert.equal(blocks[1].spans.some((s) => s.type === "link" && s.href.startsWith("javascript:")), false)
  assert.equal(blocks[2].type, "table")
  assert.equal(blocks[2].rows[0][1][0].type, "code")
  assert.equal(blocks[3].type, "list")
  assert.equal(blocks[3].items.length, 2)
})

test("installCommandForAsset returns safe Linux install commands and rejects unsafe or non-Linux names", () => {
  assert.equal(
    installCommandForAsset("nixio-1.4.4-1.x86_64.rpm"),
    "sudo dnf upgrade ./nixio-1.4.4-1.x86_64.rpm",
  )
  assert.equal(
    installCommandForAsset("nixio_1.4.4_amd64.deb"),
    "sudo apt install ./nixio_1.4.4_amd64.deb",
  )
  assert.equal(
    installCommandForAsset("nixio-1.4.4-linux-x64.tar.gz"),
    "tar -xzf nixio-1.4.4-linux-x64.tar.gz",
  )
  assert.equal(installCommandForAsset("Nixio-1.4.4-win-x64-Setup.exe"), "")
  assert.equal(installCommandForAsset("Nixio-1.4.4-mac-arm64.dmg"), "")
  assert.equal(installCommandForAsset("Nixio-1.4.4-linux-x64-core-e45.5.0.nxupdate"), "")
  assert.equal(installCommandForAsset("nixio-1.4.4.rpm; rm -rf /"), "")
  assert.equal(installCommandForAsset("../nixio-1.4.4-1.x86_64.rpm"), "")
  assert.equal(installCommandForAsset(""), "")
})
