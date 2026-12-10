import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { cp, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { _electron, chromium } from "playwright"
import { packageCoreUpdate, sha256File } from "./package-release.mjs"
import updates from "../desktop/core-update.cjs"
import { projectSettingIds, writeProject } from "../src/project.js"

const { CoreUpdate } = updates
const require = createRequire(import.meta.url)
const { extractAll, createPackage } = createRequire(require.resolve("@electron/packager"))("@electron/asar")
const { version: embedded } = require("../package.json")
const [major, minor, patch] = embedded.split(".").map(Number)
const next = `${major}.${minor}.${patch + 1}`
const broken = `${major}.${minor}.${patch + 2}`
const bundle = path.resolve(import.meta.dirname, "../desktop-dist/Nixio-linux-x64")
const resources = path.join(bundle, "resources")
const executablePath = path.join(bundle, "Nixio")
const electron = (await readFile(path.join(bundle, "version"), "utf8")).trim()
const runtime = { platform: process.platform, arch: process.arch, electron }
const profile = await mkdtemp(path.join(os.tmpdir(), "nixio-update-smoke-"))
const manager = new CoreUpdate(profile, runtime, embedded)
const args = ["--no-sandbox", "--disable-gpu", "--user-data-dir=" + profile]
if (!process.env.DISPLAY) args.push("--ozone-platform=headless")
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE

async function asset(version, source) {
  const file = await packageCoreUpdate({ version, runtime, resources: source, outDir: profile })
  return { file, name: path.basename(file), version, size: (await stat(file)).size, digest: "sha256:" + await sha256File(file) }
}

async function waitFor(read, description) {
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await delay(100)
  }
  throw new Error("Timed out waiting for " + description)
}

const devtools = path.join(profile, "DevToolsActivePort")
async function connectRelaunch() {
  const port = await waitFor(async () => (await readFile(devtools, "utf8").catch(() => "")).split("\n")[0], "relaunched app devtools port")
  return chromium.connectOverCDP(`http://127.0.0.1:${port}`)
}

// Attach the handler before awaiting the action, so a slow window close cannot turn the timeout
// into an unhandled rejection that hides which phase actually hung.
function exited(emitter, description) {
  return once(emitter, "exit", { signal: AbortSignal.timeout(20000) }).then(
    ([code]) => code,
    (error) => { throw new Error("Timed out waiting for " + description, { cause: error }) },
  )
}

// A CDP connection can outlive the process long enough to miss its close frame, so the removed
// DevToolsActivePort file is the exit signal and the connection is closed defensively.
async function closed(connection, description) {
  let disconnected = false
  once(connection, "disconnected").then(() => { disconnected = true }, () => { disconnected = true })
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    const portGone = (await readFile(devtools, "utf8").catch(() => null)) === null
    const lockGone = (await stat(path.join(profile, "SingletonLock")).catch(() => null)) === null
    if (disconnected || (portGone && lockGone)) {
      await connection.close().catch(() => {})
      return
    }
    await delay(100)
  }
  throw new Error("Timed out waiting for " + description)
}

let app
let child
let restarted
try {
  const source = path.join(profile, "payload")
  const unpacked = path.join(profile, "unpacked")
  await cp(path.join(resources, "native-worker"), path.join(source, "native-worker"), { recursive: true })
  extractAll(path.join(resources, "app.asar"), unpacked)
  const metadata = path.join(unpacked, "package.json")
  const pkg = JSON.parse(await readFile(metadata, "utf8"))
  await writeFile(metadata, JSON.stringify({ ...pkg, version: next }))
  await createPackage(unpacked, path.join(source, "app.asar"))
  const nextAsset = await asset(next, source)
  app = await _electron.launch({ executablePath, args, env, timeout: 30000 })
  assert.equal(await app.evaluate(({ app }) => app.getPath("userData")), profile)
  const page = await app.firstWindow()
  await page.waitForFunction(() => document.getElementById("autosave-status").textContent.includes("Tự lưu mỗi 20 giây"))
  // Replace release metadata and its download transport with a local artifact. The renderer's
  // buttons, staging, verified project backup, apply and restart all use their normal handlers.
  await app.evaluate(({ app, ipcMain }, asset) => {
    const path = process.getBuiltinModule("path")
    const { createRequire } = process.getBuiltinModule("module")
    const require = createRequire(path.join(app.getAppPath(), "package.json"))
    const { UpdateDownload } = require("./desktop/update-download.cjs")
    const stage = UpdateDownload.prototype.stage
    UpdateDownload.prototype.stage = function (name) {
      if (globalThis.updateSmokeDownloadFails) throw new Error("updateDownloadFailed")
      this.available = [asset]
      this.download = async (_asset, _directory, { progress }) => {
        progress(45)
        progress(100)
        return asset.file
      }
      return stage.call(this, name)
    }
    const installer = { name: "nixio_" + asset.version + "_amd64.deb", size: 400, downloadUrl: "https://github.com/wiothemilo-lang/Nixio/releases" }
    globalThis.updateSmokeResult = {
      ok: true, currentVersion: app.getVersion(), latestVersion: asset.version,
      hasUpdate: true, coreUpdateSupported: true,
      release: { assets: [{ name: asset.name, size: asset.size }, installer] },
      verifiedPackages: [asset.name, installer.name],
    }
    ipcMain.removeHandler("khung-thoai:check-update")
    ipcMain.handle("khung-thoai:check-update", () => ({ value: globalThis.updateSmokeResult }))
  }, nextAsset)

  // Start offline, then retry the same dialog through unavailable, unsigned and supported states.
  console.log("phase: dialog states")
  const fixture = await app.evaluate(() => globalThis.updateSmokeResult)
  await app.evaluate(() => {
    globalThis.updateSmokeResult = { ok: false, currentVersion: globalThis.updateSmokeResult.currentVersion }
  })
  await page.locator("#menu-help-trigger").click()
  await page.locator("#check-update").click()
  await page.locator("#update-dialog").waitFor({ state: "visible" })
  assert.match(await page.locator("#update-guidance").textContent(), /Chưa kiểm tra/)
  assert.equal(await page.locator("#update-recheck").isEnabled(), true)
  await app.evaluate((_electron, fixture) => {
    globalThis.updateSmokeResult = { ...fixture, hasUpdate: false, latestVersion: fixture.currentVersion }
  }, fixture)
  await page.locator("#update-recheck").click()
  await page.waitForFunction(() => document.getElementById("update-dialog-title").textContent.includes("mới nhất"))
  assert.equal(await page.locator("#update-light").isVisible(), false)

  await app.evaluate((_electron, fixture) => {
    globalThis.updateSmokeResult = { ...fixture, coreUpdateSupported: false }
  }, fixture)
  await page.locator("#update-recheck").click()
  await page.waitForFunction(() => document.getElementById("update-guidance").textContent.includes("không áp dụng được gói nhẹ"))
  assert.equal(await page.locator("#update-light").isVisible(), false)
  await app.evaluate((_electron, fixture) => {
    globalThis.updateSmokeResult = { ...fixture, verifiedPackages: [fixture.verifiedPackages[1]] }
  }, fixture)
  await page.locator("#update-recheck").click()
  await page.waitForFunction(() => document.getElementById("update-guidance").textContent.includes("không có gói nhẹ tương thích"))
  assert.equal(await page.locator("#update-light").isVisible(), false)
  assert.equal(await page.locator("#update-installers").getAttribute("open") !== null, true)

  await app.evaluate((_electron, fixture) => {
    globalThis.updateSmokeResult = { ...fixture, coreUnverified: true, verifiedPackages: [fixture.verifiedPackages[1]] }
  }, fixture)
  await page.locator("#update-recheck").click()
  await page.waitForFunction(() => document.getElementById("update-guidance").textContent.includes("chữ ký"))
  assert.equal(await page.locator("#update-light").isVisible(), false)

  await app.evaluate((_electron, fixture) => { globalThis.updateSmokeResult = fixture }, fixture)
  await page.locator("#update-recheck").click()
  await page.waitForFunction(() => !document.getElementById("update-light").hidden)
  assert.equal(await page.locator("#update-installers").getAttribute("open"), null)
  assert.equal(await page.locator("#update-light-size").textContent() !== "", true)
  console.log("phase: download failure retry")
  await app.evaluate(() => { globalThis.updateSmokeDownloadFails = true })
  await page.locator("#update-light").click()
  await page.waitForFunction(() => document.getElementById("update-progress").textContent.includes("Không thể chuẩn bị"))
  assert.equal(await page.locator("#update-light").isEnabled(), true)
  assert.equal(await page.locator("#update-auto-download").isChecked(), false)
  await app.evaluate(() => { globalThis.updateSmokeDownloadFails = false })
  await page.locator("#update-recheck").click()
  await page.waitForFunction(() => document.getElementById("update-light-label").dataset.i18n === "update.updateAndRestart")
  await page.locator("#update-close").click()
  assert.equal(await page.locator("#update-dialog").isVisible(), false)

  const settings = await page.evaluate((ids) => Object.fromEntries(ids.map((id) => [id, document.getElementById(id).value])), projectSettingIds)
  const projectId = randomUUID()
  const image = await readFile(new URL("../test/fixtures/comic/english.png", import.meta.url))
  const project = writeProject({
    projectId, currentPage: 0, fit: false, settings, queue: [], pages: [{
      file: new File([image], "first.png", { type: "image/png" }), name: "first.png", unplaced: [],
      boxes: [{
        x: .1, y: .1, w: .25, h: .25, text: "Draft before update",
        size: 24, font: "Arial", color: "#111111", align: "center", rotation: 0, fill: false,
      }],
    }],
  })
  page.on("dialog", (dialog) => dialog.accept())
  await page.locator("#project-file").setInputFiles({
    name: "Draft.khungthoai", mimeType: "application/octet-stream",
    buffer: Buffer.from(await project.arrayBuffer()),
  })
  await page.getByText("Draft before update", { exact: true }).first().waitFor({ state: "attached" })

  // One click authorizes download, verification, backup and restart. The first backup reference
  // check is corrupted to prove a failed backup keeps the app open and the verified download
  // available for a retry.
  console.log("phase: project backup retry")
  await app.evaluate(({ app }) => {
    const path = process.getBuiltinModule("path")
    const fs = process.getBuiltinModule("fs")
    const { createRequire } = process.getBuiltinModule("module")
    const require = createRequire(path.join(app.getAppPath(), "package.json"))
    const { ProjectFiles } = require("./desktop/project-files.cjs")
    const reference = ProjectFiles.prototype.updateBackupReference
    let corruptOnce = true
    ProjectFiles.prototype.updateBackupReference = async function (id) {
      if (corruptOnce) {
        corruptOnce = false
        const file = this.updateBackup.file
        const bytes = fs.readFileSync(file)
        bytes[0] ^= 0xff
        fs.writeFileSync(file, bytes)
      }
      return reference.call(this, id)
    }
  })
  await page.locator("#menu-help-trigger").click()
  await page.locator("#check-update").click()
  await page.locator("#update-light").waitFor({ state: "visible" })
  assert.match(await page.locator("#update-light").textContent(), /Cập nhật và khởi động lại/)
  await page.locator("#update-light").click()
  await page.waitForFunction(() => document.getElementById("update-reveal").dataset.i18n === "update.retryBackup")
  assert.match(await page.locator("#update-progress").textContent(), /Không sao lưu được dự án/)
  assert.equal(manager.state().pending, null)
  await assert.rejects(page.evaluate((name) => window.khungThoaiDesktop.applyUpdate(name, null), nextAsset.name),
    { message: /updateBackupFailed/ })
  assert.equal(manager.state().pending, null)
  await rm(devtools, { force: true })
  const exit = exited(app.process(), "the embedded app to restart")
  const invoke = page.locator("#update-reveal").click().catch((error) => {
    if (!/closed|destroyed/i.test(error.message)) throw error
  })
  const [code] = await Promise.all([exit, invoke])
  assert.equal(code, 0)
  app = null

  console.log("phase: apply and relaunch")
  await waitFor(() => manager.state().active === next && manager.state().booting === null, "confirmation by renderer and worker")
  restarted = await connectRelaunch()
  const [updated] = restarted.contexts()[0].pages()
  await updated.getByText("Draft before update", { exact: true }).first().waitFor({ state: "attached" })
  assert.equal(await updated.evaluate(async () => (await window.khungThoaiDesktop.appInfo()).version), next)
  await waitFor(() => manager.state().recovery === null, "acknowledgement after loading the project")
  const disconnected = closed(restarted, "the updated app to close")
  // The renderer may be torn down before the IPC reply arrives, so never await the evaluate;
  // the bounded disconnect wait is the exit signal.
  updated.evaluate(() => { window.khungThoaiDesktop.closeWindow().catch(() => {}) }).catch(() => {})
  await disconnected
  restarted = null

  // A verified envelope can still contain an app that fails to start. The actual packaged
  // bootstrap must exit that process, relaunch itself and confirm the preceding worker and UI.
  console.log("phase: broken core recovery")
  await writeFile(path.join(source, "app.asar"), "Could not load this application archive")
  const brokenAsset = await asset(broken, source)
  await manager.stage(brokenAsset.file, brokenAsset)
  await rm(devtools, { force: true })
  child = spawn(executablePath, [...args, "--remote-debugging-port=0"], { env, detached: true, stdio: "ignore" })
  assert.equal(await exited(child, "the broken core to exit"), 1)

  await waitFor(() => {
    const state = manager.state()
    return state.active === next && state.booting === null && state.failed === broken
  }, "previous core to confirm its renderer and worker after relaunch")
  restarted = await connectRelaunch()
  const [restored] = restarted.contexts()[0].pages()
  assert.equal(await restored.evaluate(async () => (await window.khungThoaiDesktop.appInfo()).version), next)
  assert.equal(await restored.evaluate(async () => (await window.khungThoaiDesktop.updateState()).failedVersion), broken)
  const restoredExit = closed(restarted, "the restored app to close")
  restored.evaluate(() => { window.khungThoaiDesktop.closeWindow().catch(() => {}) }).catch(() => {})
  await restoredExit
  restarted = null

  // The selected core must own runtime fixes even when the installed bootstrap has an older manager.
  console.log("phase: manual rollback")
  app = await _electron.launch({ executablePath, args, env, timeout: 30000 })
  const rollbackPage = await app.firstWindow()
  rollbackPage.on("dialog", (dialog) => dialog.accept())
  await rollbackPage.waitForFunction(() => document.getElementById("autosave-status").textContent.includes("Tự lưu mỗi 20 giây"))
  await rollbackPage.locator("#project-file").setInputFiles({
    name: "Draft.khungthoai", mimeType: "application/octet-stream",
    buffer: Buffer.from(await project.arrayBuffer()),
  })
  await rollbackPage.getByText("Draft before update", { exact: true }).first().waitFor({ state: "attached" })
  await app.evaluate(({ ipcMain }, version) => {
    const path = process.getBuiltinModule("path")
    const { createRequire } = process.getBuiltinModule("module")
    const installed = createRequire(path.join(process.resourcesPath, "app.asar", "package.json"))
    installed("./desktop/core-update.cjs").CoreUpdate.prototype.rollback = () => {
      throw new Error("The installed manager cannot perform this operation")
    }
    ipcMain.removeHandler("khung-thoai:check-update")
    ipcMain.handle("khung-thoai:check-update", () => ({
      value: { ok: true, hasUpdate: false, currentVersion: version, latestVersion: version, release: { assets: [] } },
    }))
  }, next)
  await rollbackPage.locator("#menu-help-trigger").click()
  await rollbackPage.locator("#check-update").click()
  await rollbackPage.locator("#update-rollback").waitFor({ state: "visible" })
  await rm(devtools, { force: true })
  const rollbackExit = exited(app.process(), "the rollback restart")
  await Promise.all([
    rollbackPage.locator("#update-rollback").click().catch((error) => {
      if (!/closed|destroyed/i.test(error.message)) throw error
    }),
    rollbackExit,
  ])
  assert.equal(await rollbackExit, 0)
  app = null
  await waitFor(() => manager.state().active === null && manager.state().recovery === null, "manual rollback and project recovery")
  restarted = await connectRelaunch()
  const [embeddedPage] = restarted.contexts()[0].pages()
  assert.equal(await embeddedPage.evaluate(async () => (await window.khungThoaiDesktop.appInfo()).version), embedded)
  await embeddedPage.getByText("Draft before update", { exact: true }).first().waitFor({ state: "attached" })
  const embeddedExit = closed(restarted, "the rolled-back app to close")
  embeddedPage.evaluate(() => { window.khungThoaiDesktop.closeWindow().catch(() => {}) }).catch(() => {})
  await embeddedExit
  restarted = null

  // A clean foreground update after the rollback: no corrupted backup and no intermediate retry.
  // The first apply discarded its downloaded fixture and the broken-core step replaced the source
  // archive, so rebuild the valid next package from the unpacked app before staging it again.
  console.log("phase: clean one-click")
  await createPackage(unpacked, path.join(source, "app.asar"))
  const cleanAsset = await asset(next, source)
  app = await _electron.launch({ executablePath, args, env, timeout: 30000 })
  const cleanPage = await app.firstWindow()
  cleanPage.on("dialog", (dialog) => dialog.accept())
  await cleanPage.waitForFunction(() => document.getElementById("autosave-status").textContent.includes("Tự lưu mỗi 20 giây"))
  await app.evaluate(({ app, ipcMain }, asset) => {
    const path = process.getBuiltinModule("path")
    const { createRequire } = process.getBuiltinModule("module")
    const require = createRequire(path.join(app.getAppPath(), "package.json"))
    const { UpdateDownload } = require("./desktop/update-download.cjs")
    const stage = UpdateDownload.prototype.stage
    UpdateDownload.prototype.stage = function (name) {
      this.available = [asset]
      this.download = async (_asset, _directory, { progress }) => {
        progress(45)
        progress(100)
        return asset.file
      }
      return stage.call(this, name)
    }
    const installer = { name: "nixio_" + asset.version + "_amd64.deb", size: 400, downloadUrl: "https://github.com/wiothemilo-lang/Nixio/releases" }
    globalThis.updateSmokeResult = {
      ok: true, currentVersion: app.getVersion(), latestVersion: asset.version,
      hasUpdate: true, coreUpdateSupported: true,
      release: { assets: [{ name: asset.name, size: asset.size }, installer] },
      verifiedPackages: [asset.name, installer.name],
    }
    ipcMain.removeHandler("khung-thoai:check-update")
    ipcMain.handle("khung-thoai:check-update", () => ({ value: globalThis.updateSmokeResult }))
  }, cleanAsset)
  await cleanPage.locator("#project-file").setInputFiles({
    name: "Draft.khungthoai", mimeType: "application/octet-stream",
    buffer: Buffer.from(await project.arrayBuffer()),
  })
  await cleanPage.getByText("Draft before update", { exact: true }).first().waitFor({ state: "attached" })
  await cleanPage.locator("#menu-help-trigger").click()
  await cleanPage.locator("#check-update").click()
  await cleanPage.locator("#update-light").waitFor({ state: "visible" })
  assert.match(await cleanPage.locator("#update-light").textContent(), /Cập nhật và khởi động lại/)
  await rm(devtools, { force: true })
  const cleanExit = exited(app.process(), "the clean one-click restart")
  await Promise.all([
    cleanPage.locator("#update-light").click().catch((error) => {
      if (!/closed|destroyed/i.test(error.message)) throw error
    }),
    cleanExit,
  ])
  assert.equal(await cleanExit, 0)
  app = null
  await waitFor(() => manager.state().active === next && manager.state().booting === null, "clean one-click confirmation")
  restarted = await connectRelaunch()
  const [cleanPageAfter] = restarted.contexts()[0].pages()
  assert.equal(await cleanPageAfter.evaluate(async () => (await window.khungThoaiDesktop.appInfo()).version), next)
  await cleanPageAfter.getByText("Draft before update", { exact: true }).first().waitFor({ state: "attached" })
  await waitFor(() => manager.state().recovery === null, "clean one-click project recovery")
  const cleanPageExit = closed(restarted, "the updated app to close after the clean one-click")
  cleanPageAfter.evaluate(() => { window.khungThoaiDesktop.closeWindow().catch(() => {}) }).catch(() => {})
  await cleanPageExit
  restarted = null
  console.log("PASS: clean one-click, backup retry, recovery and manual rollback from an updated core")
} finally {
  await restarted?.close().catch(() => {})
  await app?.close().catch(() => {})
  if (child?.pid) {
    try { process.kill(-child.pid, "SIGTERM") } catch {}
  }
  await rm(profile, { recursive: true, force: true }).catch(() => {})
}
