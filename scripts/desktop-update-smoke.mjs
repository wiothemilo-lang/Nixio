import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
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
  return { file, name: path.basename(file), version, digest: "sha256:" + await sha256File(file) }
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
  const backup = await page.evaluate(async ({ id, bytes }) => {
    const desktop = window.khungThoaiDesktop
    await desktop.projectActivate(id)
    const backup = await desktop.projectBegin("update-backup", "Draft backup.khungthoai", id, bytes.length)
    await desktop.projectWrite(backup.id, "fileAppend", {}, new Uint8Array(bytes))
    return (await desktop.projectWrite(backup.id, "fileCommit")).backupId
  }, { id: projectId, bytes: [...new Uint8Array(await project.arrayBuffer())] })

  // Replace only the release transport with the local artifact. Apply, backup validation,
  // staging, restarting and the renderer restoring the exact project all use production code.
  await app.evaluate(({ app }, asset) => {
    const path = process.getBuiltinModule("path")
    const { createRequire } = process.getBuiltinModule("module")
    const require = createRequire(path.join(app.getAppPath(), "package.json"))
    const { UpdateDownload } = require("./desktop/update-download.cjs")
    UpdateDownload.prototype.handoff = async (name, useFile) => {
      if (name !== asset.name) throw new Error("unexpected update request")
      await useFile(asset.file, asset)
    }
  }, nextAsset)
  await assert.rejects(page.evaluate((name) => window.khungThoaiDesktop.applyUpdate(name, null), nextAsset.name),
    { message: /updateBackupFailed/ })
  assert.equal(manager.state().pending, null)
  await rm(devtools, { force: true })
  const exit = once(app.process(), "exit", { signal: AbortSignal.timeout(20000) }).catch((error) => {
    throw new Error("The update did not restart the embedded app", { cause: error })
  })
  const invoke = page.evaluate(({ name, backup }) => window.khungThoaiDesktop.applyUpdate(name, backup),
    { name: nextAsset.name, backup }).catch((error) => {
    if (!/closed|destroyed/i.test(error.message)) throw error
  })
  const [[exitCode]] = await Promise.all([exit, invoke])
  assert.equal(exitCode, 0)
  app = null

  await waitFor(() => manager.state().active === next && manager.state().booting === null, "confirmation by renderer and worker")
  restarted = await connectRelaunch()
  const [updated] = restarted.contexts()[0].pages()
  await updated.getByText("Draft before update", { exact: true }).first().waitFor({ state: "attached" })
  assert.equal(await updated.evaluate(async () => (await window.khungThoaiDesktop.appInfo()).version), next)
  await waitFor(() => manager.state().recovery === null, "acknowledgement after loading the project")
  const disconnected = once(restarted, "disconnected", { signal: AbortSignal.timeout(20000) })
  await updated.evaluate(() => { window.khungThoaiDesktop.closeWindow().catch(() => {}) }).catch(() => {})
  await disconnected
  restarted = null

  // A verified envelope can still contain an app that fails to start. The actual packaged
  // bootstrap must exit that process, relaunch itself and confirm the preceding worker and UI.
  await writeFile(path.join(source, "app.asar"), "Could not load this application archive")
  const brokenAsset = await asset(broken, source)
  await manager.stage(brokenAsset.file, brokenAsset)
  await rm(devtools, { force: true })
  child = spawn(executablePath, [...args, "--remote-debugging-port=0"], { env, detached: true, stdio: "ignore" })
  assert.equal((await once(child, "exit", { signal: AbortSignal.timeout(20000) }))[0], 1)

  await waitFor(() => {
    const state = manager.state()
    return state.active === next && state.booting === null && state.failed === broken
  }, "previous core to confirm its renderer and worker after relaunch")
  restarted = await connectRelaunch()
  const [restored] = restarted.contexts()[0].pages()
  assert.equal(await restored.evaluate(async () => (await window.khungThoaiDesktop.appInfo()).version), next)
  assert.equal(await restored.evaluate(async () => (await window.khungThoaiDesktop.updateState()).failedVersion), broken)
  await restored.evaluate(() => { window.khungThoaiDesktop.closeWindow().catch(() => {}) }).catch(() => {})
  await restarted.close()
  restarted = null
  console.log("PASS: packaged lightweight update and automatic rollback after a failed boot")
} finally {
  await restarted?.close().catch(() => {})
  await app?.close().catch(() => {})
  if (child?.pid) {
    try { process.kill(-child.pid, "SIGTERM") } catch {}
  }
  await rm(profile, { recursive: true, force: true }).catch(() => {})
}
