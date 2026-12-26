// End-to-end release upgrade and signed lightweight-update verification gate.
//
// Unlike scripts/desktop-update-smoke.mjs (which tests UI/recovery logic against synthetic
// repacked fixtures), this script exercises the exact final installer and signed .nxupdate
// artifacts intended for users, upgrading from the previous published stable release into the
// candidate release on clean environments with sample project data.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { once } from "node:events"
import {
  appendFile,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import updates from "../desktop/core-update.cjs"
import { REPO_SLUG, normalizeVersion, rpmVersionParts } from "../desktop/updater-core.mjs"
import { projectSettingIds } from "../src/project.js"
import {
  CHECK_MODES,
  SAMPLE_DIALOGUE_TEXT,
  SAMPLE_PREFERENCE_KEY,
  SAMPLE_PREFERENCE_VALUE,
  boolFlag,
  buildGitHubReleasePayload,
  buildSampleProjectBytes,
  checkInstalledLinuxPermissions,
  findInstallerAssetName,
  hashFileSha256,
  isPrereleaseVersion,
  selectPreviousStableRelease,
  verifyAllCoreAssets,
  verifyAssetChecksums,
  verifySignedCoreAsset,
} from "./lib/release-upgrade.mjs"

const { CoreUpdate } = updates
const root = fileURLToPath(new URL("..", import.meta.url))
const defaultFedoraImage = process.env.NIXIO_FEDORA_IMAGE || "fedora:42"

// Lazy-load Playwright so metadata, checksum, signature, and permission checks run in minimal
// environments (such as stage-release) without needing npm dependencies installed.
let cachedPlaywright = null
async function loadPlaywright() {
  if (!cachedPlaywright) cachedPlaywright = await import("playwright")
  return cachedPlaywright
}

function parseArgs(argv) {
  const [command, ...rest] = argv
  const flags = {}
  const positionals = []
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]
    if (!token.startsWith("--")) {
      positionals.push(token)
      continue
    }
    const eq = token.indexOf("=")
    if (eq !== -1) {
      flags[token.slice(2, eq)] = token.slice(eq + 1)
    } else if (i + 1 < rest.length && !rest[i + 1].startsWith("--")) {
      flags[token.slice(2)] = rest[++i]
    } else {
      flags[token.slice(2)] = true
    }
  }
  return { command, flags, positionals }
}

function requiredFlag(flags, name) {
  const value = flags[name]
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Missing required option --${name}`)
  }
  return value.trim()
}

function runSync(executable, args, options = {}) {
  const result = spawnSync(executable, args, { encoding: "utf8", ...options })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const details = [result.stdout, result.stderr].filter(Boolean).join("\n").trim()
    throw new Error(`${executable} ${args.join(" ")} exited with code ${result.status}${details ? `:\n${details}` : ""}`)
  }
  return result
}

async function waitFor(read, description, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await delay(100)
  }
  throw new Error("Timed out waiting for " + description)
}

async function writeReport(reportPath, report) {
  if (!reportPath) return
  await mkdir(path.dirname(reportPath), { recursive: true })
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
}

async function fetchGitHubJson(apiPath) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || ""
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "Nixio-Release-Upgrade-Gate",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
  const response = await fetch(`https://api.github.com${apiPath}`, { headers })
  if (!response.ok) {
    throw new Error(`GitHub API ${apiPath} failed with HTTP ${response.status}: ${await response.text()}`)
  }
  return response.json()
}

async function resolvePreviousRelease({ candidateVersion, previousTag = "", repo = REPO_SLUG }) {
  if (previousTag) {
    const payload = await fetchGitHubJson(`/repos/${repo}/releases/tags/${encodeURIComponent(previousTag)}`)
    const tagName = String(payload.tag_name || previousTag).trim()
    return {
      tagName,
      version: normalizeVersion(tagName),
      name: String(payload.name || tagName),
      publishedAt: String(payload.published_at || ""),
      assets: Array.isArray(payload.assets) ? payload.assets : [],
    }
  }
  const releases = await fetchGitHubJson(`/repos/${repo}/releases?per_page=50`)
  const previous = selectPreviousStableRelease(releases, candidateVersion)
  if (!previous) {
    throw new Error(`No published stable release strictly older than ${candidateVersion} was found in ${repo}.`)
  }
  return previous
}

async function downloadReleaseAsset({ release, assetName, outDir }) {
  const asset = release.assets.find((item) => item?.name === assetName)
  if (!asset?.browser_download_url) {
    throw new Error(`Release ${release.tagName} does not contain asset ${assetName}.`)
  }
  await mkdir(outDir, { recursive: true })
  const target = path.join(outDir, assetName)
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || ""
  const headers = {
    "User-Agent": "Nixio-Release-Upgrade-Gate",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
  const response = await fetch(asset.browser_download_url, { headers, redirect: "follow" })
  if (!response.ok) {
    throw new Error(`Failed to download ${assetName} from ${release.tagName} (HTTP ${response.status}).`)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  if (Number.isSafeInteger(asset.size) && asset.size > 0 && bytes.length !== asset.size) {
    throw new Error(`Downloaded size mismatch for ${assetName}: expected ${asset.size}, got ${bytes.length}.`)
  }
  await writeFile(target, bytes)
  const actualSha = await hashFileSha256(target)
  if (typeof asset.digest === "string" && /^sha256:[a-f0-9]{64}$/i.test(asset.digest)) {
    const expected = asset.digest.slice(7).toLowerCase()
    if (actualSha !== expected) {
      throw new Error(`SHA-256 mismatch for downloaded ${assetName}: expected ${expected}, got ${actualSha}.`)
    }
  }
  return { file: target, name: assetName, size: bytes.length, sha256: actualSha }
}

function electronLaunchArgs(userDataDir) {
  const args = ["--no-sandbox", "--disable-gpu", `--user-data-dir=${userDataDir}`]
  if (process.platform === "linux" && !process.env.DISPLAY) {
    args.push("--ozone-platform=headless")
  }
  return args
}

function cleanElectronEnv() {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

async function closeElectronCleanly(app, page) {
  if (!app) return
  const proc = app.process()
  const exited = once(proc, "exit", { signal: AbortSignal.timeout(15000) }).catch(() => null)
  if (page) {
    await page.evaluate(() => {
      window.khungThoaiDesktop?.closeWindow?.().catch(() => {})
    }).catch(() => {})
  }
  const result = await exited
  if (!result) {
    await app.close().catch(() => {})
  }
  // Windows can retain file locks briefly after Electron exits while child processes unwind.
  if (process.platform === "win32") await delay(500)
}

async function readPageProjectSettings(page) {
  return page.evaluate(
    (ids) => Object.fromEntries(ids.map((id) => [id, document.getElementById(id)?.value ?? ""])),
    projectSettingIds,
  )
}

async function runAppSeed({
  executable,
  userDataDir,
  projectFile,
  expectedVersion,
  dialogueText = SAMPLE_DIALOGUE_TEXT,
}) {
  await mkdir(userDataDir, { recursive: true })
  await mkdir(path.dirname(projectFile), { recursive: true })

  let app
  let page
  const pageErrors = []
  try {
    const { _electron } = await loadPlaywright()
    app = await _electron.launch({
      executablePath: executable,
      args: electronLaunchArgs(userDataDir),
      env: cleanElectronEnv(),
      timeout: 45000,
    })
    app.on("window", (win) => win.on("pageerror", (error) => pageErrors.push(error.message)))
    page = await app.firstWindow()
    page.on("dialog", (dialog) => dialog.accept())
    // #autosave-status switches to the desktop cadence only after the C# native worker confirms
    // capabilities and RecoveryCatalog finishes loading (works even when optional Tesseract OCR is absent).
    await page.waitForFunction(() => document.getElementById("autosave-status")?.textContent?.includes("Tự lưu mỗi 20 giây"), null, { timeout: 30000 })

    const info = await page.evaluate(() => window.khungThoaiDesktop.appInfo())
    assert.equal(info.isPackaged, true, "seed app must run as packaged")
    if (expectedVersion) {
      assert.equal(info.version, normalizeVersion(expectedVersion), "seed app version mismatch")
    }

    const settings = await readPageProjectSettings(page)
    const sample = await buildSampleProjectBytes({ dialogueText, settings })
    await writeFile(projectFile, sample.buffer)

    await page.locator("#project-file").setInputFiles({
      name: path.basename(projectFile),
      mimeType: "application/octet-stream",
      buffer: sample.buffer,
    })
    await page.getByText(dialogueText, { exact: true }).first().waitFor({ state: "attached", timeout: 20000 })

    const seeded = await page.evaluate(async ({ bytes, projectId, prefKey, prefVal }) => {
      const desktop = window.khungThoaiDesktop
      localStorage.setItem(prefKey, prefVal)
      const writer = await desktop.projectBegin("autosave", "UpgradeSample", projectId)
      await desktop.projectWrite(writer.id, "fileAppend", {}, new Uint8Array(bytes))
      await desktop.projectWrite(writer.id, "fileCommit")
      const projects = await desktop.projectList()
      const matched = projects.find((entry) => entry.id === projectId)
      return {
        projectId,
        snapshotCount: matched?.snapshots?.length ?? 0,
        projectCount: projects.length,
      }
    }, {
      bytes: [...sample.buffer],
      projectId: sample.projectId,
      prefKey: SAMPLE_PREFERENCE_KEY,
      prefVal: SAMPLE_PREFERENCE_VALUE,
    })

    assert.ok(seeded.snapshotCount >= 1, "seed step must record at least one RecoveryCatalog autosave snapshot")
    assert.deepEqual(pageErrors, [], `unexpected page errors during seed: ${pageErrors.join("; ")}`)

    await closeElectronCleanly(app, page)
    app = null
    return {
      uid: typeof process.getuid === "function" ? process.getuid() : null,
      version: info.version,
      projectId: sample.projectId,
      projectFile,
      snapshotCount: seeded.snapshotCount,
    }
  } finally {
    await app?.close().catch(() => {})
  }
}

async function runAppVerify({
  executable,
  userDataDir,
  projectFile,
  expectedVersion,
  expectedProjectId = "",
  expectedInstallKind = "",
  expectedPackageKind = "",
  requireNonRoot = false,
  dialogueText = SAMPLE_DIALOGUE_TEXT,
}) {
  if (requireNonRoot && typeof process.getuid === "function") {
    assert.ok(process.getuid() > 0, `expected non-root user, got uid=${process.getuid()}`)
  }
  const expectedProjectBytes = await readFile(projectFile)

  let app
  let page
  const pageErrors = []
  try {
    const { _electron } = await loadPlaywright()
    app = await _electron.launch({
      executablePath: executable,
      args: electronLaunchArgs(userDataDir),
      env: cleanElectronEnv(),
      timeout: 45000,
    })
    app.on("window", (win) => win.on("pageerror", (error) => pageErrors.push(error.message)))
    page = await app.firstWindow()
    page.on("dialog", (dialog) => dialog.accept())
    // #autosave-status switches to the desktop cadence only after the C# native worker confirms
    // capabilities and RecoveryCatalog finishes loading (works even when optional Tesseract OCR is absent).
    await page.waitForFunction(() => document.getElementById("autosave-status")?.textContent?.includes("Tự lưu mỗi 20 giây"), null, { timeout: 30000 })

    const info = await page.evaluate(() => window.khungThoaiDesktop.appInfo())
    assert.equal(info.isPackaged, true, "verified app must run as packaged")
    assert.equal(info.version, normalizeVersion(expectedVersion), "upgraded app version mismatch")
    if (expectedInstallKind) {
      assert.equal(info.updateTarget?.installKind, expectedInstallKind, "unexpected installKind after upgrade")
    }
    if (expectedPackageKind) {
      assert.equal(info.updateTarget?.packageKind, expectedPackageKind, "unexpected packageKind after upgrade")
    }

    const capabilities = await page.evaluate(async () => (await window.khungThoaiDesktop.native("capabilities")).result)
    for (const op of ["mask", "inpaint", "preprocess", "ocr", "png"]) {
      assert.ok(capabilities?.operations?.includes(op), `native worker missing operation ${op}`)
    }

    const persisted = await page.evaluate(async ({ projectId, prefKey }) => {
      const desktop = window.khungThoaiDesktop
      const preference = localStorage.getItem(prefKey)
      const projects = await desktop.projectList()
      const matched = projectId ? projects.find((entry) => entry.id === projectId) : projects[0]
      const snapshot = matched?.snapshots?.[0]
      let recoveredBytes = null
      if (matched && snapshot) {
        const opened = await desktop.projectOpen({ projectId: matched.id, snapshotId: snapshot.id })
        const chunks = []
        let total = 0
        while (total < opened.size) {
          const chunk = new Uint8Array(await desktop.projectRead(opened.id))
          chunks.push(chunk)
          total += chunk.byteLength
        }
        const merged = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
          merged.set(chunk, offset)
          offset += chunk.byteLength
        }
        recoveredBytes = [...merged]
      }
      return {
        preference,
        projectFound: Boolean(matched),
        snapshotId: snapshot?.id ?? null,
        recoveredBytes,
      }
    }, { projectId: expectedProjectId, prefKey: SAMPLE_PREFERENCE_KEY })

    assert.equal(persisted.preference, SAMPLE_PREFERENCE_VALUE, "localStorage preference did not survive upgrade")
    assert.equal(persisted.projectFound, true, "RecoveryCatalog project did not survive upgrade")
    assert.ok(persisted.recoveredBytes, "RecoveryCatalog snapshot could not be read after upgrade")
    assert.deepEqual(Buffer.from(persisted.recoveredBytes), expectedProjectBytes, "RecoveryCatalog snapshot bytes differed after upgrade")

    await page.locator("#project-file").setInputFiles({
      name: path.basename(projectFile),
      mimeType: "application/octet-stream",
      buffer: expectedProjectBytes,
    })
    await page.getByText(dialogueText, { exact: true }).first().waitFor({ state: "attached", timeout: 20000 })
    assert.deepEqual(pageErrors, [], `unexpected page errors after upgrade: ${pageErrors.join("; ")}`)

    await closeElectronCleanly(app, page)
    app = null
    return {
      uid: typeof process.getuid === "function" ? process.getuid() : null,
      version: info.version,
      updateTarget: info.updateTarget ?? null,
      nativeOperationsCount: capabilities.operations.length,
      recoveryVerified: true,
      projectFileVerified: true,
      preferencePreserved: true,
    }
  } finally {
    await app?.close().catch(() => {})
  }
}

async function connectRelaunchedApp(profile) {
  const { chromium } = await loadPlaywright()
  const devtools = path.join(profile, "DevToolsActivePort")
  const port = await waitFor(
    async () => (await readFile(devtools, "utf8").catch(() => "")).split("\n")[0]?.trim(),
    "relaunched app DevToolsActivePort",
    30000,
  )
  return chromium.connectOverCDP(`http://127.0.0.1:${port}`)
}

async function writeUpdateBackup(page, projectBytes, projectId, title = "UpgradeSample") {
  return page.evaluate(async ({ bytes, projectId, title }) => {
    const desktop = window.khungThoaiDesktop
    const projects = await desktop.projectList()
    const id = projectId || projects[0]?.id
    if (!id) throw new Error("No active project in catalog for update backup")
    await desktop.projectActivate(id)
    const writer = await desktop.projectBegin("update-backup", title, id, bytes.length)
    await desktop.projectWrite(writer.id, "fileAppend", {}, new Uint8Array(bytes))
    const committed = await desktop.projectWrite(writer.id, "fileCommit")
    return committed.backupId
  }, { bytes: [...projectBytes], projectId, title })
}

async function verifyLightweightUpgrade({
  assetsDir,
  candidateTag,
  candidateVersion,
  previousTag = "",
  previousTar = "",
  repo = REPO_SLUG,
  requireSigned = true,
  reportPath = "",
}) {
  if (typeof process.getuid === "function") {
    assert.ok(process.getuid() > 0, "lightweight core update requires a non-root user (CoreUpdate refuses uid 0)")
  }
  const normalizedCandidate = normalizeVersion(candidateVersion)
  const { checksums } = await verifyAssetChecksums(assetsDir)
  const allAssets = (await readdir(assetsDir)).sort()
  const linuxCoreNames = allAssets.filter((name) => /^Nixio-.*-linux-x64-core-e.+\.nxupdate$/.test(name))
  assert.equal(linuxCoreNames.length, 1, `expected exactly one linux-x64 .nxupdate in ${assetsDir}, found ${linuxCoreNames.length}`)

  const coreAsset = await verifySignedCoreAsset({
    assetsDir,
    fileName: linuxCoreNames[0],
    expectedVersion: normalizedCandidate,
    checksums,
    requireSigned,
  })

  const tempDir = await mkdtemp(path.join(os.tmpdir(), "nixio-lightweight-gate-"))
  let app
  let restarted
  try {
    let prevTarPath = previousTar
    let prevVersion
    if (!prevTarPath) {
      const previous = await resolvePreviousRelease({ candidateVersion: normalizedCandidate, previousTag, repo })
      prevVersion = previous.version
      const tarName = findInstallerAssetName(previous.assets.map((a) => a.name), "linux-tar", previous.version, "x64")
      assert.ok(tarName, `Previous release ${previous.tagName} has no linux-x64 .tar.gz asset`)
      const downloaded = await downloadReleaseAsset({ release: previous, assetName: tarName, outDir: tempDir })
      prevTarPath = downloaded.file
    }

    const extractDir = path.join(tempDir, "previous-app")
    await mkdir(extractDir, { recursive: true })
    runSync("tar", ["-xzf", prevTarPath, "-C", extractDir])
    const extractedEntries = await readdir(extractDir)
    assert.equal(extractedEntries.length, 1, "expected a single top-level directory in previous Linux tarball")
    const prevBundleDir = path.join(extractDir, extractedEntries[0])
    const prevExecutable = path.join(prevBundleDir, "Nixio")
    const prevElectron = (await readFile(path.join(prevBundleDir, "version"), "utf8")).trim().replace(/^v/, "")

    const releasePayload = await buildGitHubReleasePayload({
      tagName: candidateTag,
      version: normalizedCandidate,
      assetsDir,
      checksums,
      repoSlug: repo,
    })

    const profile = path.join(tempDir, "profile")
    await mkdir(profile, { recursive: true })
    const devtools = path.join(profile, "DevToolsActivePort")

    const { _electron } = await loadPlaywright()
    app = await _electron.launch({
      executablePath: prevExecutable,
      args: electronLaunchArgs(profile),
      env: cleanElectronEnv(),
      timeout: 45000,
    })
    const page = await app.firstWindow()
    page.on("dialog", (dialog) => dialog.accept())
    await page.waitForFunction(() => document.getElementById("autosave-status")?.textContent?.includes("Tự lưu mỗi 20 giây"), null, { timeout: 30000 })

    const prevInfo = await page.evaluate(() => window.khungThoaiDesktop.appInfo())
    prevVersion = prevInfo.version
    assert.equal(prevInfo.isPackaged, true)
    const sample = await buildSampleProjectBytes({
      dialogueText: SAMPLE_DIALOGUE_TEXT,
      settings: await readPageProjectSettings(page),
    })

    // Intercept ONLY DNS lookup and HTTPS transport so the previous stable app runs its own
    // unmodified checkForUpdates, verifiedAssets, embedded release-key.pub Ed25519 signature check,
    // streaming SHA-256 downloadPackage, project update-backup, and CoreUpdate.stage!
    await app.evaluate(async (_electron, { releasePayload, assetsDir, candidateTag, repoSlug }) => {
      const dns = process.getBuiltinModule("node:dns")
      const https = process.getBuiltinModule("node:https")
      const fs = process.getBuiltinModule("node:fs")
      const pathMod = process.getBuiltinModule("node:path")
      const { EventEmitter } = process.getBuiltinModule("node:events")
      const { Readable } = process.getBuiltinModule("node:stream")

      const originalLookup = dns.promises.lookup.bind(dns.promises)
      dns.promises.lookup = async (hostname, options) => {
        if (hostname === "api.github.com" || hostname === "github.com") {
          return options?.all ? [{ address: "140.82.121.4", family: 4 }] : { address: "140.82.121.4", family: 4 }
        }
        return originalLookup(hostname, options)
      }

      const downloadPrefix = `/${repoSlug}/releases/download/${candidateTag}/`
      const apiPath = `/repos/${repoSlug}/releases/latest`
      const serveLocal = (options, callback) => {
        const host = String(options?.servername || options?.headers?.Host || options?.hostname || "").toLowerCase()
        const reqPath = String(options?.path || "")
        const req = new EventEmitter()
        req.setTimeout = () => req
        req.destroy = (err) => { if (err) req.emit("error", err) }
        req.end = () => {
          queueMicrotask(() => {
            if (host === "api.github.com" && reqPath === apiPath) {
              const body = Buffer.from(JSON.stringify(releasePayload), "utf8")
              const res = Readable.from([body])
              res.statusCode = 200
              res.headers = { "content-type": "application/json", "content-length": String(body.length), "content-encoding": "identity" }
              if (callback) callback(res)
              req.emit("response", res)
              return
            }
            if (host === "github.com" && reqPath.startsWith(downloadPrefix)) {
              const rawName = decodeURIComponent(reqPath.slice(downloadPrefix.length).split("?", 1)[0])
              const safeName = pathMod.basename(rawName)
              const full = pathMod.join(assetsDir, safeName)
              if (safeName === rawName && fs.existsSync(full)) {
                const size = fs.statSync(full).size
                const res = fs.createReadStream(full)
                res.statusCode = 200
                res.headers = { "content-length": String(size), "content-encoding": "identity" }
                if (callback) callback(res)
                req.emit("response", res)
                return
              }
            }
            const res = Readable.from([])
            res.statusCode = 404
            res.headers = {}
            if (callback) callback(res)
            req.emit("response", res)
          })
        }
        return req
      }

      const origRequest = https.request.bind(https)
      const origGet = https.get.bind(https)
      https.request = (options, callback) => {
        const host = String(options?.servername || options?.headers?.Host || options?.hostname || "").toLowerCase()
        if (host === "api.github.com" || host === "github.com") return serveLocal(options, callback)
        return origRequest(options, callback)
      }
      https.get = (options, callback) => {
        const host = String(options?.servername || options?.headers?.Host || options?.hostname || "").toLowerCase()
        if (host === "api.github.com" || host === "github.com") {
          const req = serveLocal(options, callback)
          req.end()
          return req
        }
        return origGet(options, callback)
      }
    }, { releasePayload, assetsDir, candidateTag, repoSlug: repo })

    // Load sample project into the running previous stable app before updating.
    await page.locator("#project-file").setInputFiles({
      name: "UpgradeSample.khungthoai",
      mimeType: "application/octet-stream",
      buffer: sample.buffer,
    })
    await page.getByText(SAMPLE_DIALOGUE_TEXT, { exact: true }).first().waitFor({ state: "attached", timeout: 20000 })
    await page.evaluate(async ({ bytes, projectId }) => {
      const desktop = window.khungThoaiDesktop
      await desktop.projectActivate(projectId)
      const writer = await desktop.projectBegin("autosave", "UpgradeSample", projectId)
      await desktop.projectWrite(writer.id, "fileAppend", {}, new Uint8Array(bytes))
      await desktop.projectWrite(writer.id, "fileCommit")
    }, { bytes: [...sample.buffer], projectId: sample.projectId })

    const checkResult = await page.evaluate(() => window.khungThoaiDesktop.checkUpdate(true))
    assert.equal(checkResult.ok, true, `previous stable checkUpdate failed: ${checkResult.error || "unknown"}`)
    assert.equal(checkResult.hasUpdate, true, "previous stable did not detect candidate as newer")
    assert.equal(checkResult.latestVersion, normalizedCandidate)

    const electronMatches = prevElectron === coreAsset.manifest.electron
    if (!electronMatches) {
      assert.equal(checkResult.verifiedPackages.includes(coreAsset.name), false,
        "previous stable must not offer a core package built for a different Electron version")
      assert.ok(checkResult.verifiedPackages.some((name) => /\.(deb|rpm|tar\.gz)$/.test(name)),
        "previous stable should fall back to a verified full Linux installer when Electron changes")
      await closeElectronCleanly(app, page)
      app = null
      const report = {
        checkMode: CHECK_MODES.finalArtifact,
        previousVersion: prevVersion,
        previousElectron: prevElectron,
        candidateVersion: normalizedCandidate,
        candidateElectron: coreAsset.manifest.electron,
        coreAssetName: coreAsset.name,
        coreAssetSha256: coreAsset.sha256,
        signed: coreAsset.signed,
        lightweightApplyMode: "electron-mismatch-installer-fallback-verified",
        fallbackInstallersVerified: checkResult.verifiedPackages,
      }
      await writeReport(reportPath, report)
      return report
    }

    if (!coreAsset.signed) {
      assert.equal(checkResult.verifiedPackages.includes(coreAsset.name), false,
        "unsigned core package must be rejected by previous stable")
      assert.equal(checkResult.coreUnverified, true)
      await closeElectronCleanly(app, page)
      app = null
      const report = {
        checkMode: CHECK_MODES.finalArtifact,
        previousVersion: prevVersion,
        candidateVersion: normalizedCandidate,
        coreAssetName: coreAsset.name,
        coreAssetSha256: coreAsset.sha256,
        signed: false,
        lightweightApplyMode: "unsigned-core-rejected-verified",
      }
      await writeReport(reportPath, report)
      return report
    }

    // Signed core update with matching Electron: previous stable MUST verify the Ed25519 signature
    // using its own embedded desktop/release-key.pub and offer the exact candidate .nxupdate.
    if (checkResult.coreUpdateSupported !== undefined) {
      assert.equal(checkResult.coreUpdateSupported, true, "previous stable reported coreUpdateSupported=false")
    }
    assert.ok(
      checkResult.verifiedPackages.includes(coreAsset.name),
      `previous stable rejected final signed core asset ${coreAsset.name} (coreUnverified=${checkResult.coreUnverified}, verified=${JSON.stringify(checkResult.verifiedPackages)})`,
    )

    const staged = await page.evaluate((name) => window.khungThoaiDesktop.stageUpdate(name), coreAsset.name)
    assert.equal(staged.name, coreAsset.name)

    const backupId = await writeUpdateBackup(page, sample.buffer, sample.projectId)
    assert.ok(backupId, "failed to create verified update backup before applying core update")

    const manager = new CoreUpdate(profile, { platform: process.platform, arch: process.arch, electron: prevElectron }, prevVersion)
    await rm(devtools, { force: true })
    const applyExit = once(app.process(), "exit", { signal: AbortSignal.timeout(30000) })
    const invokeApply = page.evaluate(({ name, id }) => window.khungThoaiDesktop.applyUpdate(name, id), {
      name: coreAsset.name,
      id: backupId,
    }).catch((error) => {
      if (!/closed|destroyed|target/i.test(error.message)) throw error
    })
    const [[applyExitCode]] = await Promise.all([applyExit, invokeApply])
    assert.equal(applyExitCode, 0, `applyUpdate exited with code ${applyExitCode}`)
    app = null

    await waitFor(
      () => manager.state().active === normalizedCandidate && manager.state().booting === null,
      "candidate core confirmation by renderer and native worker",
      35000,
    )
    restarted = await connectRelaunchedApp(profile)
    const [updatedPage] = restarted.contexts()[0].pages()
    await updatedPage.getByText(SAMPLE_DIALOGUE_TEXT, { exact: true }).first().waitFor({ state: "attached", timeout: 25000 })
    const updatedInfo = await updatedPage.evaluate(() => window.khungThoaiDesktop.appInfo())
    assert.equal(updatedInfo.version, normalizedCandidate, "relaunched app did not report candidate version")
    const updatedCaps = await updatedPage.evaluate(async () => (await window.khungThoaiDesktop.native("capabilities")).result)
    assert.ok(updatedCaps?.operations?.includes("inpaint"), "candidate native worker failed capabilities check")
    await waitFor(() => manager.state().recovery === null, "candidate recovery acknowledgement", 20000)

    const stateAfterApply = await updatedPage.evaluate(() => window.khungThoaiDesktop.updateState())
    assert.equal(stateAfterApply.canRollback, true, "candidate app must allow rollback after lightweight apply")

    // Roll back from the running candidate core to previous stable and verify sample data survives!
    const rollbackBackupId = await writeUpdateBackup(updatedPage, sample.buffer, sample.projectId)
    assert.ok(rollbackBackupId, "failed to create update backup before rollback")
    await rm(devtools, { force: true })
    const disconnected = once(restarted, "disconnected", { signal: AbortSignal.timeout(30000) })
    await updatedPage.evaluate((id) => window.khungThoaiDesktop.rollbackUpdate(id), rollbackBackupId).catch((error) => {
      if (!/closed|destroyed|target/i.test(error.message)) throw error
    })
    await disconnected
    restarted = null

    await waitFor(
      () => manager.state().active === null && manager.state().booting === null && manager.state().recovery === null,
      "rollback to previous stable and project recovery",
      35000,
    )
    restarted = await connectRelaunchedApp(profile)
    const [rolledBackPage] = restarted.contexts()[0].pages()
    await rolledBackPage.getByText(SAMPLE_DIALOGUE_TEXT, { exact: true }).first().waitFor({ state: "attached", timeout: 25000 })
    const rolledBackInfo = await rolledBackPage.evaluate(() => window.khungThoaiDesktop.appInfo())
    assert.equal(rolledBackInfo.version, prevVersion, "rolled-back app did not return to previous stable version")
    const finalDisconnect = once(restarted, "disconnected", { signal: AbortSignal.timeout(20000) }).catch(() => null)
    await rolledBackPage.evaluate(() => { window.khungThoaiDesktop.closeWindow().catch(() => {}) }).catch(() => {})
    await finalDisconnect
    await restarted.close().catch(() => {})
    restarted = null

    const report = {
      checkMode: CHECK_MODES.finalArtifact,
      previousVersion: prevVersion,
      previousElectron: prevElectron,
      candidateVersion: normalizedCandidate,
      candidateElectron: coreAsset.manifest.electron,
      coreAssetName: coreAsset.name,
      coreAssetSha256: coreAsset.sha256,
      signed: true,
      signatureVerifiedByPreviousApp: true,
      checksumVerified: true,
      lightweightApplyMode: "signed-apply-and-rollback-verified",
      applyVerified: true,
      rollbackVerified: true,
      dataSurvivedApply: true,
      dataSurvivedRollback: true,
    }
    await writeReport(reportPath, report)
    return report
  } finally {
    await restarted?.close().catch(() => {})
    await app?.close().catch(() => {})
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

function detectContainerRuntime() {
  if (process.env.NIXIO_CONTAINER_RUNTIME) return process.env.NIXIO_CONTAINER_RUNTIME
  for (const runtime of ["docker", "podman"]) {
    const probe = spawnSync(runtime, ["--version"], { encoding: "utf8" })
    if (probe.status === 0) return runtime
  }
  throw new Error("Neither docker nor podman is available to run the Fedora RPM container gate.")
}

async function verifyFedoraRpm({
  assetsDir,
  candidateVersion,
  previousTag = "",
  previousRpm = "",
  repo = REPO_SLUG,
  image = defaultFedoraImage,
  reportPath = "",
}) {
  const normalizedCandidate = normalizeVersion(candidateVersion)
  const { checksums } = await verifyAssetChecksums(assetsDir)
  const candidateRpmName = findInstallerAssetName(await readdir(assetsDir), "rpm", normalizedCandidate, "x64")
  assert.ok(candidateRpmName, `Candidate RPM for ${normalizedCandidate} not found in ${assetsDir}`)
  const candidateRpmPath = path.join(assetsDir, candidateRpmName)
  const candidateRpmSha = checksums.get(candidateRpmName) || await hashFileSha256(candidateRpmPath)

  const workDir = await mkdtemp(path.join(os.tmpdir(), "nixio-fedora-rpm-gate-"))
  await chmod(workDir, 0o755)
  try {
    let prevRpmPath = previousRpm
    let prevVersion = ""
    let prevRpmName = ""
    if (prevRpmPath) {
      prevRpmName = path.basename(prevRpmPath)
      const copied = path.join(workDir, prevRpmName)
      await cp(prevRpmPath, copied)
      prevRpmPath = copied
      prevVersion = normalizeVersion(previousTag || prevRpmName.match(/nixio-([^-]+)-/)?.[1] || "")
    } else {
      const previous = await resolvePreviousRelease({ candidateVersion: normalizedCandidate, previousTag, repo })
      prevVersion = previous.version
      prevRpmName = findInstallerAssetName(previous.assets.map((a) => a.name), "rpm", previous.version, "x64")
      assert.ok(prevRpmName, `Previous release ${previous.tagName} has no x86_64 .rpm asset`)
      const downloaded = await downloadReleaseAsset({ release: previous, assetName: prevRpmName, outDir: workDir })
      prevRpmPath = downloaded.file
    }
    const candidateWorkRpm = path.join(workDir, candidateRpmName)
    await cp(candidateRpmPath, candidateWorkRpm)
    await chmod(prevRpmPath, 0o644)
    await chmod(candidateWorkRpm, 0o644)

    const { version: expectedRpmVer, release: expectedRpmRel } = rpmVersionParts(normalizedCandidate)
    const containerScript = [
      "set -euo pipefail",
      'trap "chmod -R a+rwX /work/out /work/linux-perms.json /work/prev-launch-mode.txt 2>/dev/null || true; chown -R 0:0 /work/out 2>/dev/null || true" EXIT',
      "dnf install -y --setopt=install_weak_deps=False nodejs xorg-x11-server-Xvfb",
      `dnf install -y --setopt=install_weak_deps=False "/work/${prevRpmName}"`,
      "useradd -m -s /bin/bash nixiotest",
      "mkdir -p /work/out && chown nixiotest:nixiotest /work/out",
      "PREV_LAUNCH_MODE=installed-binary",
      'SEED_EXEC="/usr/bin/nixio"',
      'if ! runuser -u nixiotest -- test -x /opt/nixio/Nixio; then',
      '  echo "Notice: previous RPM /opt/nixio is not traversable by non-root (pre-#191); leaving /opt/nixio untouched so dnf upgrade must repair it."',
      "  PREV_LAUNCH_MODE=extracted-copy-due-to-pre-191-permissions",
      "  cp -a /opt/nixio /tmp/prev-seed",
      "  chmod -R a+rX /tmp/prev-seed",
      '  SEED_EXEC="/tmp/prev-seed/Nixio"',
      "fi",
      'runuser -u nixiotest -- env HOME=/home/nixiotest XDG_CONFIG_HOME=/home/nixiotest/.config xvfb-run -a node /repo/scripts/verify-release-upgrade.mjs app-seed --executable "$SEED_EXEC" --user-data-dir /home/nixiotest/.config/Nixio --project-file /home/nixiotest/sample-project.khungthoai --expected-version ' + JSON.stringify(prevVersion) + " --output /work/out/seed-result.json",
      "rm -rf /tmp/prev-seed",
      `dnf upgrade -y --setopt=install_weak_deps=False "/work/${candidateRpmName}"`,
      `INSTALLED_RPM=$(rpm -q --qf '%{VERSION}-%{RELEASE}' nixio)`,
      `test "$INSTALLED_RPM" = "${expectedRpmVer}-${expectedRpmRel}"`,
      'node /repo/scripts/verify-release-upgrade.mjs check-linux-perms --opt-dir /opt/nixio --launcher /usr/bin/nixio --report /work/linux-perms.json',
      'PROJECT_ID=$(node -e "console.log(JSON.parse(require(\'node:fs\').readFileSync(\'/work/out/seed-result.json\', \'utf8\')).projectId)")',
      'runuser -u nixiotest -- env HOME=/home/nixiotest XDG_CONFIG_HOME=/home/nixiotest/.config xvfb-run -a node /repo/scripts/verify-release-upgrade.mjs app-verify --require-non-root --executable /usr/bin/nixio --user-data-dir /home/nixiotest/.config/Nixio --project-file /home/nixiotest/sample-project.khungthoai --expected-version ' + JSON.stringify(normalizedCandidate) + ' --expected-project-id "$PROJECT_ID" --expected-install-kind installed --expected-package-kind rpm --output /work/out/verify-result.json',
      'echo "$PREV_LAUNCH_MODE" > /work/prev-launch-mode.txt',
    ].join("\n")

    const runtime = detectContainerRuntime()
    const containerArgs = [
      "run", "--rm",
      ...(runtime === "podman" ? ["--security-opt", "label=disable"] : []),
      "-v", `${root}:/repo:ro`,
      "-v", `${workDir}:/work:rw`,
      image,
      "bash", "-c", containerScript,
    ]
    runSync(runtime, containerArgs, { stdio: "inherit" })

    const seedResult = JSON.parse(await readFile(path.join(workDir, "out", "seed-result.json"), "utf8"))
    const permsResult = JSON.parse(await readFile(path.join(workDir, "linux-perms.json"), "utf8"))
    const verifyResult = JSON.parse(await readFile(path.join(workDir, "out", "verify-result.json"), "utf8"))
    const previousLaunchMode = (await readFile(path.join(workDir, "prev-launch-mode.txt"), "utf8")).trim()

    const report = {
      checkMode: CHECK_MODES.finalArtifact,
      platform: "fedora-rpm",
      containerRuntime: runtime,
      containerImage: image,
      previousVersion: prevVersion,
      previousAsset: prevRpmName,
      previousLaunchMode,
      candidateVersion: normalizedCandidate,
      candidateAsset: candidateRpmName,
      candidateSha256: candidateRpmSha,
      permissions: permsResult,
      seed: seedResult,
      verify: verifyResult,
    }
    await writeReport(reportPath, report)
    return report
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function verifyDebianDeb({
  assetsDir,
  candidateVersion,
  previousTag = "",
  previousDeb = "",
  repo = REPO_SLUG,
  reportPath = "",
}) {
  if (typeof process.getuid === "function") {
    assert.ok(process.getuid() > 0, "Debian upgrade gate must launch the installed app as a non-root user")
  }
  const normalizedCandidate = normalizeVersion(candidateVersion)
  const { checksums } = await verifyAssetChecksums(assetsDir)
  const candidateDebName = findInstallerAssetName(await readdir(assetsDir), "deb", normalizedCandidate, "x64")
  assert.ok(candidateDebName, `Candidate .deb for ${normalizedCandidate} not found in ${assetsDir}`)
  const candidateDebPath = path.join(assetsDir, candidateDebName)
  const candidateDebSha = checksums.get(candidateDebName) || await hashFileSha256(candidateDebPath)

  const workDir = await mkdtemp(path.join(os.tmpdir(), "nixio-debian-deb-gate-"))
  try {
    let prevDebPath = previousDeb
    let prevVersion = ""
    let prevDebName = ""
    if (prevDebPath) {
      prevDebName = path.basename(prevDebPath)
      prevVersion = normalizeVersion(previousTag || prevDebName.match(/nixio_([^_]+)_/)?.[1] || "")
    } else {
      const previous = await resolvePreviousRelease({ candidateVersion: normalizedCandidate, previousTag, repo })
      prevVersion = previous.version
      prevDebName = findInstallerAssetName(previous.assets.map((a) => a.name), "deb", previous.version, "x64")
      assert.ok(prevDebName, `Previous release ${previous.tagName} has no amd64 .deb asset`)
      const downloaded = await downloadReleaseAsset({ release: previous, assetName: prevDebName, outDir: workDir })
      prevDebPath = downloaded.file
    }

    runSync("sudo", ["apt-get", "install", "-y", "--allow-downgrades", prevDebPath], { stdio: "inherit" })
    const userDataDir = path.join(workDir, "profile")
    const projectFile = path.join(workDir, "sample-project.khungthoai")

    let seedExecutable = "/usr/bin/nixio"
    let previousLaunchMode = "installed-binary"
    const canExec = spawnSync("test", ["-x", "/opt/nixio/Nixio"]).status === 0
    const tempSeedDir = path.join(workDir, "prev-seed")
    if (!canExec) {
      // Leave /opt/nixio untouched at 0700 so the candidate .deb upgrade proves it repairs permissions.
      previousLaunchMode = "extracted-copy-due-to-pre-191-permissions"
      runSync("sudo", ["cp", "-a", "/opt/nixio", tempSeedDir], { stdio: "inherit" })
      runSync("sudo", ["chmod", "-R", "a+rX", tempSeedDir], { stdio: "inherit" })
      seedExecutable = path.join(tempSeedDir, "Nixio")
    }

    const seedResult = await runAppSeed({
      executable: seedExecutable,
      userDataDir,
      projectFile,
      expectedVersion: prevVersion,
    })
    if (!canExec) {
      runSync("sudo", ["rm", "-rf", tempSeedDir])
    }

    runSync("sudo", ["apt-get", "install", "-y", candidateDebPath], { stdio: "inherit" })
    const installedVer = runSync("dpkg-query", ["-W", "-f=${Version}", "nixio"]).stdout.trim()
    assert.equal(installedVer, normalizedCandidate, `dpkg reports ${installedVer}, expected ${normalizedCandidate}`)

    const permsResult = await checkInstalledLinuxPermissions("/opt/nixio", "/usr/bin/nixio")
    assert.equal(permsResult.ok, true, `Installed Debian permissions invalid:\n${permsResult.failures.join("\n")}`)

    const verifyResult = await runAppVerify({
      executable: "/usr/bin/nixio",
      userDataDir,
      projectFile,
      expectedVersion: normalizedCandidate,
      expectedProjectId: seedResult.projectId,
      expectedInstallKind: "installed",
      expectedPackageKind: "deb",
      requireNonRoot: true,
    })

    const report = {
      checkMode: CHECK_MODES.finalArtifact,
      platform: "debian-deb",
      previousVersion: prevVersion,
      previousAsset: prevDebName,
      previousLaunchMode,
      candidateVersion: normalizedCandidate,
      candidateAsset: candidateDebName,
      candidateSha256: candidateDebSha,
      permissions: permsResult,
      seed: seedResult,
      verify: verifyResult,
    }
    await writeReport(reportPath, report)
    return report
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function verifyWindowsSetup({
  assetsDir,
  candidateVersion,
  previousTag = "",
  previousSetup = "",
  repo = REPO_SLUG,
  reportPath = "",
}) {
  assert.equal(process.platform, "win32", "verify-windows-setup must run on Windows")
  const normalizedCandidate = normalizeVersion(candidateVersion)
  const { checksums } = await verifyAssetChecksums(assetsDir)
  const candidateSetupName = findInstallerAssetName(await readdir(assetsDir), "win-setup", normalizedCandidate, "x64")
  assert.ok(candidateSetupName, `Candidate Windows setup .exe for ${normalizedCandidate} not found in ${assetsDir}`)
  const candidateSetupPath = path.join(assetsDir, candidateSetupName)
  const candidateSha = checksums.get(candidateSetupName) || await hashFileSha256(candidateSetupPath)

  const workDir = await mkdtemp(path.join(os.tmpdir(), "nixio-win-upgrade-"))
  const installDir = path.join(workDir, "Install")
  const userDataDir = path.join(workDir, "Profile")
  const projectFile = path.join(workDir, "sample-project.khungthoai")
  try {
    let prevSetupPath = previousSetup
    let prevVersion = ""
    let prevSetupName = ""
    if (prevSetupPath) {
      prevSetupName = path.basename(prevSetupPath)
      prevVersion = normalizeVersion(previousTag || prevSetupName.match(/Nixio-([^-]+(?:-[^-\s]+)?)-win-/)?.[1] || "")
    } else {
      const previous = await resolvePreviousRelease({ candidateVersion: normalizedCandidate, previousTag, repo })
      prevVersion = previous.version
      prevSetupName = findInstallerAssetName(previous.assets.map((a) => a.name), "win-setup", previous.version, "x64")
      assert.ok(prevSetupName, `Previous release ${previous.tagName} has no win-x64 setup .exe asset`)
      const downloaded = await downloadReleaseAsset({ release: previous, assetName: prevSetupName, outDir: workDir })
      prevSetupPath = downloaded.file
    }

    const silentArgs = ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/CURRENTUSER", `/DIR=${installDir}`]
    runSync(prevSetupPath, silentArgs, { stdio: "inherit" })
    const executable = path.join(installDir, "Nixio.exe")
    await stat(executable)

    const seedResult = await runAppSeed({
      executable,
      userDataDir,
      projectFile,
      expectedVersion: prevVersion,
    })

    runSync(candidateSetupPath, silentArgs, { stdio: "inherit" })
    await stat(executable)

    const verifyResult = await runAppVerify({
      executable,
      userDataDir,
      projectFile,
      expectedVersion: normalizedCandidate,
      expectedProjectId: seedResult.projectId,
      expectedInstallKind: "installed",
      expectedPackageKind: "setup",
    })

    const report = {
      checkMode: CHECK_MODES.finalArtifact,
      platform: "windows-setup",
      previousVersion: prevVersion,
      previousAsset: prevSetupName,
      candidateVersion: normalizedCandidate,
      candidateAsset: candidateSetupName,
      candidateSha256: candidateSha,
      seed: seedResult,
      verify: verifyResult,
    }
    await writeReport(reportPath, report)
    return report
  } finally {
    const uninstaller = path.join(installDir, "unins000.exe")
    if (await stat(uninstaller).catch(() => null)) {
      spawnSync(uninstaller, ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"], { stdio: "ignore" })
    }
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function installMacAppFromDmg(dmgPath, applicationsDir, mountPoint) {
  await mkdir(mountPoint, { recursive: true })
  runSync("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mountPoint, dmgPath], { stdio: "inherit" })
  try {
    const sourceApp = path.join(mountPoint, "Nixio.app")
    await stat(sourceApp)
    const destApp = path.join(applicationsDir, "Nixio.app")
    await rm(destApp, { recursive: true, force: true })
    runSync("ditto", [sourceApp, destApp], { stdio: "inherit" })
    // Downloaded unsigned releases may carry a quarantine attribute in isolated CI runs.
    spawnSync("xattr", ["-dr", "com.apple.quarantine", destApp], { stdio: "ignore" })
    return destApp
  } finally {
    spawnSync("hdiutil", ["detach", mountPoint, "-force"], { stdio: "ignore" })
  }
}

async function verifyMacosDmg({
  assetsDir,
  candidateVersion,
  arch = process.arch,
  previousTag = "",
  previousDmg = "",
  repo = REPO_SLUG,
  reportPath = "",
}) {
  assert.equal(process.platform, "darwin", "verify-macos-dmg must run on macOS")
  const normalizedCandidate = normalizeVersion(candidateVersion)
  const { checksums } = await verifyAssetChecksums(assetsDir)
  const candidateDmgName = findInstallerAssetName(await readdir(assetsDir), "mac-dmg", normalizedCandidate, arch)
  assert.ok(candidateDmgName, `Candidate macOS .dmg (${arch}) for ${normalizedCandidate} not found in ${assetsDir}`)
  const candidateDmgPath = path.join(assetsDir, candidateDmgName)
  const candidateSha = checksums.get(candidateDmgName) || await hashFileSha256(candidateDmgPath)

  const workDir = await mkdtemp(path.join(os.tmpdir(), "nixio-mac-upgrade-"))
  // Keep /Applications/Nixio.app in the path so detectDesktopTarget classifies it as installed.
  const applicationsDir = path.join(workDir, "Applications")
  const userDataDir = path.join(workDir, "Profile")
  const projectFile = path.join(workDir, "sample-project.khungthoai")
  await mkdir(applicationsDir, { recursive: true })

  try {
    let prevDmgPath = previousDmg
    let prevVersion = ""
    let prevDmgName = ""
    if (prevDmgPath) {
      prevDmgName = path.basename(prevDmgPath)
      prevVersion = normalizeVersion(previousTag || prevDmgName.match(/Nixio-([^-]+(?:-[^-\s]+)?)-mac-/)?.[1] || "")
    } else {
      const previous = await resolvePreviousRelease({ candidateVersion: normalizedCandidate, previousTag, repo })
      prevVersion = previous.version
      prevDmgName = findInstallerAssetName(previous.assets.map((a) => a.name), "mac-dmg", previous.version, arch)
      assert.ok(prevDmgName, `Previous release ${previous.tagName} has no mac-${arch} .dmg asset`)
      const downloaded = await downloadReleaseAsset({ release: previous, assetName: prevDmgName, outDir: workDir })
      prevDmgPath = downloaded.file
    }

    const prevApp = await installMacAppFromDmg(prevDmgPath, applicationsDir, path.join(workDir, "mnt-prev"))
    const executable = path.join(prevApp, "Contents", "MacOS", "Nixio")

    const seedResult = await runAppSeed({
      executable,
      userDataDir,
      projectFile,
      expectedVersion: prevVersion,
    })

    const candApp = await installMacAppFromDmg(candidateDmgPath, applicationsDir, path.join(workDir, "mnt-cand"))
    const verifyResult = await runAppVerify({
      executable: path.join(candApp, "Contents", "MacOS", "Nixio"),
      userDataDir,
      projectFile,
      expectedVersion: normalizedCandidate,
      expectedProjectId: seedResult.projectId,
      expectedInstallKind: "installed",
      expectedPackageKind: "dmg",
    })

    const report = {
      checkMode: CHECK_MODES.finalArtifact,
      platform: `macos-${arch}-dmg`,
      previousVersion: prevVersion,
      previousAsset: prevDmgName,
      candidateVersion: normalizedCandidate,
      candidateAsset: candidateDmgName,
      candidateSha256: candidateSha,
      seed: seedResult,
      verify: verifyResult,
    }
    await writeReport(reportPath, report)
    return report
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2))
  if (command === "resolve-previous") {
    const candidateVersion = requiredFlag(flags, "candidate-version")
    const previous = await resolvePreviousRelease({
      candidateVersion,
      previousTag: typeof flags["previous-tag"] === "string" ? flags["previous-tag"] : "",
      repo: typeof flags.repo === "string" ? flags.repo : REPO_SLUG,
    })
    const isPrerelease = isPrereleaseVersion(candidateVersion)
    const output = {
      previousTag: previous.tagName,
      previousVersion: previous.version,
      candidateVersion: normalizeVersion(candidateVersion),
      isPrerelease,
    }
    if (typeof flags["github-output"] === "string" && flags["github-output"]) {
      await appendFile(
        flags["github-output"],
        `previous_tag=${previous.tagName}\nprevious_version=${previous.version}\nis_prerelease=${isPrerelease}\n`,
        "utf8",
      )
    }
    console.log(JSON.stringify(output, null, 2))
    return
  }

  if (command === "verify-assets") {
    const assetsDir = requiredFlag(flags, "assets-dir")
    const version = typeof flags.version === "string" ? normalizeVersion(flags.version) : null
    const requireSigned = boolFlag(flags, "require-signed")
    const result = await verifyAllCoreAssets(assetsDir, { expectedVersion: version, requireSigned })
    const report = {
      checkMode: CHECK_MODES.finalArtifact,
      assetsDir: path.resolve(assetsDir),
      checksumCount: result.checksumCount,
      requireSigned,
      corePackages: result.corePackages.map((item) => ({
        name: item.name,
        version: item.manifest.version,
        platform: item.manifest.platform,
        arch: item.manifest.arch,
        electron: item.manifest.electron,
        sha256: item.sha256,
        signed: item.signed,
      })),
    }
    await writeReport(typeof flags.report === "string" ? flags.report : "", report)
    console.log(JSON.stringify(report, null, 2))
    return
  }

  if (command === "check-linux-perms") {
    const optDir = typeof flags["opt-dir"] === "string" ? flags["opt-dir"] : "/opt/nixio"
    const launcher = typeof flags.launcher === "string" ? flags.launcher : "/usr/bin/nixio"
    const result = await checkInstalledLinuxPermissions(optDir, launcher)
    await writeReport(typeof flags.report === "string" ? flags.report : "", result)
    if (!result.ok) {
      throw new Error(`Installed Linux permissions check failed:\n${result.failures.join("\n")}`)
    }
    console.log(JSON.stringify(result, null, 2))
    return
  }

  if (command === "app-seed") {
    const result = await runAppSeed({
      executable: requiredFlag(flags, "executable"),
      userDataDir: requiredFlag(flags, "user-data-dir"),
      projectFile: requiredFlag(flags, "project-file"),
      expectedVersion: typeof flags["expected-version"] === "string" ? flags["expected-version"] : "",
      dialogueText: typeof flags["dialogue-text"] === "string" ? flags["dialogue-text"] : SAMPLE_DIALOGUE_TEXT,
    })
    await writeReport(typeof flags.output === "string" ? flags.output : "", result)
    console.log(JSON.stringify(result))
    return
  }

  if (command === "app-verify") {
    const result = await runAppVerify({
      executable: requiredFlag(flags, "executable"),
      userDataDir: requiredFlag(flags, "user-data-dir"),
      projectFile: requiredFlag(flags, "project-file"),
      expectedVersion: requiredFlag(flags, "expected-version"),
      expectedProjectId: typeof flags["expected-project-id"] === "string" ? flags["expected-project-id"] : "",
      expectedInstallKind: typeof flags["expected-install-kind"] === "string" ? flags["expected-install-kind"] : "",
      expectedPackageKind: typeof flags["expected-package-kind"] === "string" ? flags["expected-package-kind"] : "",
      requireNonRoot: boolFlag(flags, "require-non-root"),
      dialogueText: typeof flags["dialogue-text"] === "string" ? flags["dialogue-text"] : SAMPLE_DIALOGUE_TEXT,
    })
    await writeReport(typeof flags.output === "string" ? flags.output : "", result)
    console.log(JSON.stringify(result))
    return
  }

  if (command === "verify-lightweight") {
    const result = await verifyLightweightUpgrade({
      assetsDir: requiredFlag(flags, "assets-dir"),
      candidateTag: requiredFlag(flags, "candidate-tag"),
      candidateVersion: requiredFlag(flags, "candidate-version"),
      previousTag: typeof flags["previous-tag"] === "string" ? flags["previous-tag"] : "",
      previousTar: typeof flags["previous-tar"] === "string" ? flags["previous-tar"] : "",
      repo: typeof flags.repo === "string" ? flags.repo : REPO_SLUG,
      requireSigned: boolFlag(flags, "require-signed"),
      reportPath: typeof flags.report === "string" ? flags.report : "",
    })
    console.log(JSON.stringify(result, null, 2))
    return
  }

  if (command === "verify-fedora-rpm") {
    const result = await verifyFedoraRpm({
      assetsDir: requiredFlag(flags, "assets-dir"),
      candidateVersion: requiredFlag(flags, "candidate-version"),
      previousTag: typeof flags["previous-tag"] === "string" ? flags["previous-tag"] : "",
      previousRpm: typeof flags["previous-rpm"] === "string" ? flags["previous-rpm"] : "",
      repo: typeof flags.repo === "string" ? flags.repo : REPO_SLUG,
      image: typeof flags.image === "string" ? flags.image : defaultFedoraImage,
      reportPath: typeof flags.report === "string" ? flags.report : "",
    })
    console.log(JSON.stringify(result, null, 2))
    return
  }

  if (command === "verify-debian-deb") {
    const result = await verifyDebianDeb({
      assetsDir: requiredFlag(flags, "assets-dir"),
      candidateVersion: requiredFlag(flags, "candidate-version"),
      previousTag: typeof flags["previous-tag"] === "string" ? flags["previous-tag"] : "",
      previousDeb: typeof flags["previous-deb"] === "string" ? flags["previous-deb"] : "",
      repo: typeof flags.repo === "string" ? flags.repo : REPO_SLUG,
      reportPath: typeof flags.report === "string" ? flags.report : "",
    })
    console.log(JSON.stringify(result, null, 2))
    return
  }

  if (command === "verify-windows-setup") {
    const result = await verifyWindowsSetup({
      assetsDir: requiredFlag(flags, "assets-dir"),
      candidateVersion: requiredFlag(flags, "candidate-version"),
      previousTag: typeof flags["previous-tag"] === "string" ? flags["previous-tag"] : "",
      previousSetup: typeof flags["previous-setup"] === "string" ? flags["previous-setup"] : "",
      repo: typeof flags.repo === "string" ? flags.repo : REPO_SLUG,
      reportPath: typeof flags.report === "string" ? flags.report : "",
    })
    console.log(JSON.stringify(result, null, 2))
    return
  }

  if (command === "verify-macos-dmg") {
    const result = await verifyMacosDmg({
      assetsDir: requiredFlag(flags, "assets-dir"),
      candidateVersion: requiredFlag(flags, "candidate-version"),
      arch: typeof flags.arch === "string" ? flags.arch : process.arch,
      previousTag: typeof flags["previous-tag"] === "string" ? flags["previous-tag"] : "",
      previousDmg: typeof flags["previous-dmg"] === "string" ? flags["previous-dmg"] : "",
      repo: typeof flags.repo === "string" ? flags.repo : REPO_SLUG,
      reportPath: typeof flags.report === "string" ? flags.report : "",
    })
    console.log(JSON.stringify(result, null, 2))
    return
  }

  console.error(
    "Usage: node scripts/verify-release-upgrade.mjs <resolve-previous|verify-assets|check-linux-perms|app-seed|app-verify|verify-lightweight|verify-fedora-rpm|verify-debian-deb|verify-windows-setup|verify-macos-dmg> [options]",
  )
  process.exit(2)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.stack || error?.message || String(error))
    process.exit(1)
  })
}
