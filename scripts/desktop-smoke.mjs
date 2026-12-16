import assert from "node:assert/strict"
import { mkdtemp, readFile, stat, writeFile, mkdir } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { createRequire } from "node:module"
import { _electron } from "playwright"
import JSZip from "jszip"
import { initializeCanvas, writePsd } from "ag-psd"

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, "..")
const packaged = process.argv.includes("--packaged")
// @electron/packager wraps the macOS build in a bundle; Linux and Windows run the binary directly.
function packagedExecutable() {
  const bundle = path.join(root, "desktop-dist", "Nixio-" + process.platform + "-" + process.arch)
  if (process.platform === "darwin") return path.join(bundle, "Nixio.app", "Contents", "MacOS", "Nixio")
  return path.join(bundle, "Nixio" + (process.platform === "win32" ? ".exe" : ""))
}
const executablePath = packaged ? packagedExecutable() : require("electron")
const directory = await mkdtemp(path.join(os.tmpdir(), "khung-thoai-smoke-"))
const environment = { ...process.env }
delete environment.ELECTRON_RUN_AS_NODE
const args = ["--no-sandbox", "--disable-gpu", "--user-data-dir=" + directory]
if (process.platform === "linux" && !process.env.DISPLAY) args.push("--ozone-platform=headless")
if (!packaged) args.push(root)
const app = await _electron.launch({ executablePath, args, env: environment, timeout: 30000 })
const errors = []
// The renderer evaluates its entry script while the window is being created, so a listener attached
// after firstWindow() resolves would miss exactly the startup exception this test exists to catch.
app.on("window", (window) => {
  window.on("pageerror", (error) => errors.push(error.message))
})
let page
async function waitForArtifact(read, description) {
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error("Timed out waiting for " + description)
}
// Playwright's waitForFunction treats a promise-returning predicate as already truthy, so an async
// projectList() call returns the pending promise instead of polling it. Poll from Node instead.
async function waitForFreshAutosave(before, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const state = await page.evaluate(async (previous) => {
      const projects = await window.khungThoaiDesktop.projectList()
      const project = projects.find((item) => item.id === previous.projectId) ?? projects[0]
      return {
        snapshotId: project?.snapshots?.[0]?.id ?? null,
        status: document.getElementById("autosave-status").textContent,
      }
    }, before)
    if (
      state.snapshotId &&
      state.snapshotId !== before.snapshotId &&
      state.status.includes("Đã tự lưu lúc") &&
      state.status !== before.status
    ) return state.snapshotId
    await page.waitForTimeout(100)
  }
  throw new Error("Timed out waiting for a newer autosave snapshot")
}

// Playwright bounds locators and navigation but not app.evaluate or a page.evaluate that awaits the
// app, so one stuck call could hold the job until its own timeout with no output. The watchdog turns
// that into a bounded failure, and the teardown below owns the successful exit.
const watchdog = setTimeout(() => {
  console.error("The desktop smoke test did not finish in time; see artifacts/desktop-failure.json.")
  process.exit(1)
}, Number(process.env.DESKTOP_SMOKE_TIMEOUT_MS ?? 6 * 60 * 1000))
watchdog.unref()

// The IDE workspace keeps controls in menus, inactive sidebar views and collapsed sections, so the
// smoke opens them the way a user would before acting, instead of reaching past hidden markup.
async function reveal(selector) {
  const target = page.locator(selector).first()
  if (await target.isVisible()) return target
  const triggers = await target.evaluate((element) => {
    const found = []
    const view = element.closest("[data-sidebar-view]")
    if (view?.hidden) found.push(`.activity-item[data-activity="${view.dataset.sidebarView}"]`)
    const popup = element.closest(".menu-popup")
    if (popup?.id) found.push(`[data-menu-trigger][aria-controls="${popup.id}"]`)
    for (let node = element.parentElement; node; node = node.parentElement) {
      if (node.tagName === "DETAILS" && !node.open) node.open = true
    }
    return found
  })
  for (const trigger of triggers) await page.locator(trigger).click()
  await target.waitFor({ state: "visible" })
  return target
}

function trackComputeWorkers() {
  const ComputeWorker = globalThis.Worker
  globalThis.computeOperations = []
  globalThis.Worker = class extends ComputeWorker {
    postMessage(message, ...args) {
      globalThis.computeOperations.push(message.operation)
      return super.postMessage(message, ...args)
    }
  }
}

try {
  page = await app.firstWindow()
  page.setDefaultTimeout(20000)
  await app.evaluate(({ dialog, session }, directory) => {
    globalThis.downloads = []
    dialog.showSaveDialog = async (_window, options) => ({
      canceled: false,
      filePath: directory + "/" + (options.filters[0].extensions[0] === "zip" ? options.defaultPath : "chapter.khungthoai"),
    })
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory + "/chapter.khungthoai"] })
    session.defaultSession.on("will-download", (_event, item) => {
      item.setSavePath(directory + "/" + item.getFilename())
      item.on("done", () => globalThis.downloads.push(item.getSavePath()))
    })
  }, directory)
  await page.waitForFunction(() => document.getElementById("native-status").textContent.includes("sẵn sàng"))
  await app.evaluate(({ ipcMain }) => {
    const channel = "khung-thoai:native"
    const invoke = ipcMain._invokeHandlers.get(channel)
    globalThis.nativeImageCalls = []
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, operation, options, ...args) => {
      const reply = await invoke(event, operation, options, ...args)
      if (!reply.error) globalThis.nativeImageCalls.push({ operation, mode: options?.mode, action: options?.action })
      return reply
    })
  })
  await page.addInitScript(trackComputeWorkers)
  await page.evaluate(trackComputeWorkers)
  await page.locator("#open-settings").click()
  await page.locator("#settings-dialog[open]").waitFor()
  await page.locator("#settings-tab-processing").click()
  assert.equal(await page.locator("#preference-processingEngine").inputValue(), "auto")
  await page.locator("#close-settings").click()
  const capabilities = await page.evaluate(async () => (await window.khungThoaiDesktop.native("capabilities")).result)
  for (const operation of ["rank_filter", "bubbles", "spatial_filter", "scan_geometry", "tone", "wand", "mask_adjust", "webtoon"]) assert.ok(capabilities.operations.includes(operation))
  const filters = await page.evaluate(async () => {
    const native = window.khungThoaiDesktop.native
    const source = Uint8Array.of(40, 40, 40, 255, 200, 200, 200, 128)
    const tone = await native("tone", { width: 2, height: 1, mode: "auto-threshold" }, source)
    const wand = await native("wand", { width: 2, height: 1, seedX: 0, seedY: 0, tolerance: 0, antiAlias: false }, source)
    const mask = await native("mask_adjust", { width: 2, height: 1, feather: 1 }, source)
    const raw = await native("clean_raw", { width: 2, height: 1, strength: 0, despeckle: 1 }, source)
    const rank = await native("rank_filter", { width: 2, height: 1, radius: 1, shape: "square", percentile: 100 }, source)
    return { rank: [...rank.data], tone: [...tone.data], wand: [...wand.data], mask: [...mask.data], radius: raw.result.despeckle }
  })
  assert.deepEqual(filters.tone, [0, 0, 0, 255, 255, 255, 255, 128])
  assert.equal(filters.wand[3], 255)
  assert.equal(filters.wand[7], 0)
  assert.ok(filters.mask[3] > 0 && filters.mask[3] < 255)
  assert.equal(filters.radius, 1)
  assert.deepEqual(filters.rank, [200, 200, 200, 255, 200, 200, 200, 128])
  await (await reveal("#open-comic-page")).click()
  await page.evaluate(() => {
    const encode = HTMLCanvasElement.prototype.toBlob
    HTMLCanvasElement.prototype.toBlob = function (callback, ...options) {
      HTMLCanvasElement.prototype.toBlob = encode
      globalThis.finishComicPage = () => new Promise((resolve) => {
        delete globalThis.finishComicPage
        encode.call(this, (blob) => {
          callback(blob)
          resolve()
        }, ...options)
      })
    }
  })
  await page.locator("#add-comic-page").click()
  await page.waitForFunction(() => typeof globalThis.finishComicPage === "function")
  await page.keyboard.press("Escape")
  await (await reveal("#open-comic-page")).click()
  await page.evaluate(() => globalThis.finishComicPage())
  await page.waitForFunction(() =>
    !document.getElementById("add-comic-page").disabled && !document.getElementById("open-project").disabled,
  )
  assert.equal(await page.locator("#page-count").textContent(), "0 / 50", "a canceled encoding must never add a page")
  assert.ok(await page.locator("#comic-page-dialog").isVisible())
  await page.locator("#close-comic-page").click()
  const png = await readFile(path.join(root, "test/fixtures/comic/english.png"))
  await page.locator("#images").setInputFiles({ name: "01.png", mimeType: "image/png", buffer: png })
  await page.getByText("Đã thêm 1 ảnh.").waitFor()
  await (await reveal("#chapter-production")).click()
  await page.locator(".production[open] [data-view=proof]").click()
  await page.locator(".production .prod-preview canvas").waitFor()
  await page.locator(".production [data-view=pack]").click()
  await page.getByLabel("Phông đi kèm Nixio và giấy phép OFL").check()
  await page.locator(".production .prod-body p").filter({ hasText: "+ WOFF2 / OFL" }).waitFor()
  await page.locator(".production [data-view=flow]").click()
  await page.locator(".production .prod-body select").first().waitFor()
  await page.keyboard.press("Escape")
  await page.locator(".production").waitFor({ state: "hidden" })
  const scanSize = () => page.locator("#page-canvas").evaluate(el => [el.width, el.height])
  const beforeRotation = await scanSize()
  await (await reveal("#open-scan-geometry")).click()
  await page.locator("#scan-geometry-rotate").click()
  await page.locator("#scan-geometry-apply").click()
  await page.waitForFunction(() => document.getElementById("status").textContent.includes("Đã cập nhật hình học"))
  assert.deepEqual(await scanSize(), [...beforeRotation].reverse())
  assert.ok(await app.evaluate(() => globalThis.nativeImageCalls.some(call => call.operation === "scan_geometry")))
  await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z")
  assert.deepEqual(await scanSize(), beforeRotation)
  const openPageTone = async () => (await reveal('[data-proxy="open-page-tone"]')).click()
  await openPageTone()
  await page.locator("#page-tone-gamma").fill("1.2")
  await page.locator("#page-tone-apply").click()
  await page.waitForFunction(() => document.getElementById("status").textContent.includes("Đã chỉnh tông"))
  assert.ok((await page.evaluate(() => globalThis.computeOperations)).includes("tone"))
  await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z")
  assert.equal(await page.locator("#redo").isDisabled(), false)
  await openPageTone()
  await page.locator("#page-tone-mode").selectOption("adaptive-threshold")
  await page.locator("#page-tone-apply").click()
  await page.waitForFunction(() => document.getElementById("status").textContent.includes("Đã chỉnh tông"))
  assert.ok(await app.evaluate(() => globalThis.nativeImageCalls.some(call => call.operation === "spatial_filter" && call.mode === "adaptive-threshold")))
  await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z")
  await openPageTone()
  await page.locator("#page-tone-mode").selectOption("unsharp")
  await page.locator("#page-tone-apply").click()
  await page.waitForFunction(() => document.getElementById("status").textContent.includes("Đã chỉnh tông"))
  assert.ok(await app.evaluate(() => globalThis.nativeImageCalls.some(call => call.operation === "spatial_filter" && call.mode === "unsharp")))
  await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z")
  await (await reveal("#local-ocr-language")).selectOption("eng")
  await (await reveal("#local-ocr-layout")).selectOption("6")
  await (await reveal("#run-local-ocr")).click()
  await page.locator("#ocr-review").waitFor({ state: "visible" })
  assert.match(await page.locator("#ocr-review-lines textarea").first().inputValue(), /HELLO WORLD/)
  await page.locator("#ocr-review-lines textarea").first().fill("Reviewed dialogue")
  await page.locator("#apply-ocr").click()
  assert.match(await page.locator("#boxes").textContent(), /Reviewed dialogue/)
  await (await reveal("#boxes button")).click()
  assert.match(await page.locator("#project-dirty").textContent(), /Còn thay đổi/)
  await (await reveal("#save-project")).click()
  await page.getByText("Đã lưu dự án vào máy.").waitFor()
  assert.match(await page.locator("#project-dirty").textContent(), /Đã lưu/)
  assert.ok((await stat(path.join(directory, "chapter.khungthoai"))).size > 100)
  const savedBytes = await readFile(path.join(directory, "chapter.khungthoai"))
  const protectedCopy = await page.evaluate(async (bytes) => {
    const desktop = window.khungThoaiDesktop
    const [project] = await desktop.projectList()
    const backup = await desktop.projectBegin("update-backup", project.title, project.id, bytes.length)
    await desktop.projectWrite(backup.id, "fileAppend", {}, new Uint8Array(bytes))
    const result = await desktop.projectWrite(backup.id, "fileCommit")
    const [updated] = await desktop.projectList()
    const snapshot = updated.snapshots.find(({ kind }) => kind === "update")
    const restore = await desktop.projectOpen({ projectId: updated.id, snapshotId: snapshot.id })
    const contents = await desktop.projectRead(restore.id)
    return { id: result.backupId, recovery: restore.recovery, bytes: [...new Uint8Array(contents)] }
  }, [...savedBytes])
  assert.ok(protectedCopy.id)
  assert.equal(protectedCopy.recovery, true)
  assert.deepEqual(Buffer.from(protectedCopy.bytes), savedBytes)
  // Cancellation affects only the isolated image task, then the renderer can run another task.
  const cancelled = await page.evaluate(async () => {
    const id = crypto.randomUUID()
    window.khungThoaiDesktop.onTask((task) => {
      if (task.id === id && task.state === "running") window.khungThoaiDesktop.cancelTask(id)
    })
    try {
      await window.khungThoaiDesktop.native("preprocess", { width: 2000, height: 2000, scale: 1 }, new Uint8Array(2000 * 2000 * 4).fill(255), id)
      return false
    } catch (error) { return error.message.includes("hủy") }
  })
  assert.equal(cancelled, true)
  await (await reveal("[data-export=png]")).click()
  if (await page.locator("#preflight-dialog").isVisible()) await page.locator("#continue-export").click()
  await page.getByText("Đã tạo tệp xuất.").waitFor()
  const output = await waitForArtifact(() => app.evaluate(() => globalThis.downloads[0]), "PNG download completion")
  assert.equal((await readFile(output)).subarray(0, 8).toString("hex"), "89504e470d0a1a0a")
  for (const [profile, name, signature] of [
    ["goc", "01-01.png", "89504e470d0a1a0a"],
    ["naver", "01-01.jpg", "ffd8ff"],
  ]) {
    await (await reveal("#export-all")).click()
    await page.locator("#export-profile").selectOption(profile)
    await page.locator("#zip-format").selectOption("profile")
    await page.locator("#zip-dialog button[value=export]").click()
    if (await page.locator("#preflight-dialog").isVisible()) await page.locator("#continue-export").click()
    const zipPath = path.join(directory, `nixio-${profile}.zip`)
    await waitForArtifact(() => stat(zipPath).catch(() => null), "native profile ZIP commit")
    await page.getByText("Đã tạo tệp xuất.").waitFor()
    const zip = await JSZip.loadAsync(await readFile(zipPath), { checkCRC32: true })
    assert.deepEqual(Object.keys(zip.files), [name, "manifest.json"])
    const bytes = await zip.file(name).async("nodebuffer")
    assert.equal(bytes.subarray(0, signature.length / 2).toString("hex"), signature)
    const manifest = JSON.parse(await zip.file("manifest.json").async("string"))
    assert.equal(manifest.profile.id, profile)
    assert.equal(manifest.sliceCount, 1)
    assert.equal(manifest.slices[0].file, name)
  }
  assert.equal(await app.evaluate(() => globalThis.downloads.length), 1, "profile ZIPs must write through the save dialog")
  // The status line still names the previous heartbeat's save, so its text is only meaningful
  // together with a snapshot id that is newer than the one captured just before this edit.
  const beforeAutosave = await page.evaluate(async () => {
    const [project] = await window.khungThoaiDesktop.projectList()
    return {
      projectId: project?.id ?? null,
      snapshotId: project?.snapshots?.[0]?.id ?? null,
      status: document.getElementById("autosave-status").textContent,
    }
  })
  await (await reveal("#box-text")).fill("Recover this latest edit")
  await (await reveal("#box-form button[type=submit]")).click()
  const snapshotId = await waitForFreshAutosave(beforeAutosave)
  await page.reload()
  await page.locator("#recover-project:not([hidden])").waitFor({ state: "attached" })
  await reveal("#recover-project")
  await (await reveal("#recent-projects-button")).click()
  await page.locator("#project-library").waitFor({ state: "visible" })
  // Opening the dialog is not the same as filling it: showLibrary awaits projectList(), and the
  // previous render can stay in the DOM long enough to answer a text assertion with stale rows.
  const restore = page.locator(`#recent-projects button[data-snapshot-id="${snapshotId}"]`)
  await restore.waitFor({ state: "visible" })
  assert.match(await restore.textContent(), /^Khôi phục /)
  const restoreButtons = page.locator("#recent-projects button[data-snapshot-id]")
  assert.equal(await restoreButtons.first().getAttribute("data-snapshot-id"), snapshotId)
  await restore.click()
  await page.getByText("Đã mở dự án với 1 trang.").waitFor()
  assert.match(await page.locator("#boxes").textContent(), /Recover this latest edit/)
  assert.match(await page.locator("#project-dirty").textContent(), /Còn thay đổi/)
  // Exercise the built module worker under app:// and the packaged CSP, through the real import UI.
  initializeCanvas(() => { throw new Error("No Node canvas") }, (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }))
  const psdImage = { width: 40, height: 30, data: new Uint8ClampedArray(40 * 30 * 4).fill(255) }
  const psd = writePsd({ width: 40, height: 30, imageData: psdImage, children: [{ name: "background", imageData: psdImage }] })
  await page.locator("#images").setInputFiles({ name: "worker.psd", mimeType: "image/vnd.adobe.photoshop", buffer: Buffer.from(psd) })
  await page.waitForFunction(() => document.getElementById("page-count").textContent.trim() === "2 / 50")
  assert.ok((await page.evaluate(() => globalThis.computeOperations)).includes("psd"))
  const bubblePng = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = 80
    const context = canvas.getContext("2d")
    context.fillStyle = "#202020"
    context.fillRect(0, 0, 80, 80)
    context.fillStyle = "#ffffff"
    context.fillRect(20, 20, 20, 20)
    return canvas.toDataURL("image/png").split(",")[1]
  })
  await page.locator("#images").setInputFiles({ name: "bubble.png", mimeType: "image/png", buffer: Buffer.from(bubblePng, "base64") })
  await page.waitForFunction(() => document.getElementById("page-count").textContent.trim() === "3 / 50")
  await (await reveal('.page-name:has-text("bubble.png")')).click()
  await (await reveal('[data-proxy="detect-bubbles"]')).click()
  await page.waitForFunction(() => document.getElementById("status").textContent.includes("tạo tự động 1 khung"))
  assert.ok(await app.evaluate(() => globalThis.nativeImageCalls.some(call => call.operation === "bubbles")))
  // Exercise native C# Webtoon vertical stitch and smart slice through the real dialog UI.
  await (await reveal("#open-webtoon")).click()
  await page.locator("#webtoon-dialog[open]").waitFor()
  await page.locator("#webtoon-stitch-from").fill("2")
  await page.locator("#webtoon-stitch-to").fill("3")
  await page.locator("#webtoon-stitch-run").click()
  await page.waitForFunction(() => document.getElementById("page-count").textContent.trim() === "2 / 50")
  assert.ok(await app.evaluate(() => globalThis.nativeImageCalls.some(call => call.operation === "webtoon" && call.action === "stream_finish")))
  const tallStripPng = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = 120
    canvas.height = 1500
    const context = canvas.getContext("2d")
    context.fillStyle = "#ffffff"
    context.fillRect(0, 0, 120, 1500)
    for (let y = 0; y < 1500; y += 8) {
      if (y >= 680 && y < 780) continue
      context.fillStyle = y % 16 === 0 ? "#202020" : "#b0b0b0"
      context.fillRect(8, y, 104, 4)
    }
    return canvas.toDataURL("image/png").split(",")[1]
  })
  await page.locator("#images").setInputFiles({ name: "tall-webtoon.png", mimeType: "image/png", buffer: Buffer.from(tallStripPng, "base64") })
  await page.waitForFunction(() => document.getElementById("page-count").textContent.trim() === "3 / 50")
  await (await reveal('.page-name:has-text("tall-webtoon.png")')).click()
  await (await reveal("#open-webtoon")).click()
  await page.locator("#webtoon-dialog[open]").waitFor()
  await page.locator("#webtoon-slice-height").fill("720")
  await page.locator("#webtoon-slice-run").click()
  await page.waitForFunction(() => document.getElementById("page-count").textContent.trim() === "4 / 50")
  assert.ok(await app.evaluate(() => globalThis.nativeImageCalls.some(call => call.operation === "webtoon" && call.action === "encode_png")))
  assert.deepEqual(errors, [])
  await mkdir(path.join(root, "artifacts"), { recursive: true })
  await writeFile(path.join(root, "artifacts/desktop-smoke.json"), JSON.stringify({ platform: process.platform, packaged, passed: true }, null, 2))
  console.log((packaged ? "Packaged" : "Source") + " desktop workflow passed on " + process.platform)
} catch (error) {
  const artifacts = path.join(root, "artifacts")
  await mkdir(artifacts, { recursive: true })
  await writeFile(path.join(artifacts, "desktop-failure.json"), JSON.stringify({
    message: error.message,
    status: page ? await page.locator("#status").textContent().catch(() => null) : null,
    pageErrors: errors,
  }, null, 2))
  if (page) await page.screenshot({ path: path.join(artifacts, "desktop-failure.png"), timeout: 3000 }).catch(() => {})
  throw error
} finally {
  // On macOS the app keeps running after a successful run — closing the last window does not quit
  // there — so a green artifact was written while the step itself stayed alive until the job
  // timeout. The close is bounded and the child is killed if quitting did not happen.
  const application = app.process()
  const closed = await Promise.race([
    app.close().then(() => true, () => false),
    new Promise((resolve) => setTimeout(() => resolve(false), 15000)),
  ])
  if (!closed || application.exitCode === null) application.kill("SIGKILL")
  clearTimeout(watchdog)
}
// Nothing follows the smoke, and a surviving Electron child keeps this process alive, so the
// successful exit is explicit instead of left to the event loop draining.
await new Promise((resolve) => process.stdout.write("", resolve))
process.exit(0)
