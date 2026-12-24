import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import { readFile, mkdir } from "node:fs/promises"
import { chromium } from "playwright"
import JSZip from "jszip"

const root = fileURLToPath(new URL("..", import.meta.url))
const base = "http://127.0.0.1:4181"
const server = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", "4181", "--strictPort"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] })
let log = ""
server.stdout.on("data", chunk => { log += chunk })
server.stderr.on("data", chunk => { log += chunk })
let browser
try {
  let ready = false
  for (let n = 0; n < 100 && !ready; n++) {
    if (server.exitCode !== null) throw new Error(log)
    try { ready = (await fetch(base)).ok } catch { /* Starting. */ }
    if (!ready) await new Promise(resolve => setTimeout(resolve, 100))
  }
  if (!ready) throw new Error("Web test server did not start")
  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const errors = []
  page.on("pageerror", error => errors.push(error.message))
  await page.goto(base)
  await page.locator("#open-settings").click()
  await page.locator("#settings-dialog[open]").waitFor()
  assert.equal(await page.locator("#settings-search").evaluate(el => el === document.activeElement), true)
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 })
    if (width <= 640) {
      await page.waitForFunction(() => document.getElementById("menubar").getBoundingClientRect().top >=
        document.querySelector(".titlebar-right").getBoundingClientRect().bottom)
    }
    for (const tab of ["general", "editor", "processing", "ai", "about"]) {
      await page.locator(`#settings-tab-${tab}`).click()
      assert.ok(await page.locator("#settings-dialog").evaluate(el => el.getBoundingClientRect().width <= innerWidth && el.scrollWidth <= el.clientWidth), "settings overflow at " + width)
      assert.ok(await page.locator(".settings-pages").evaluate(el => el.scrollWidth <= el.clientWidth), `${tab} content overflow at ${width}`)
    }
  }
  await page.locator("#settings-search").fill("Nạp lại từ tệp")
  assert.equal(await page.locator("#model-config-reload").isVisible(), true)
  for (const query of ["cap nhat", "cập nhật"]) {
    await page.locator("#settings-search").fill(query)
    assert.equal(await page.locator('#settings-dialog [data-proxy="check-update"]').isVisible(), true)
  }
  await page.locator("#settings-search").fill("")
  await page.locator("#settings-tab-editor").click()
  await page.locator("#preference-brushSize").fill("47")
  await page.locator("#preference-brushSize").blur()
  await page.locator("#settings-tab-general").click()
  await page.locator("#preference-interfaceSize").selectOption("large")
  assert.equal(await page.evaluate(() => document.documentElement.dataset.interfaceSize), "large")
  await page.locator("#settings-search").fill("bong bóng")
  assert.equal(await page.locator("#preference-bubbleTolerance").isVisible(), true)
  await page.locator("#settings-search").fill("")
  await page.locator("#settings-tab-processing").click()
  await page.locator("#preference-bubbleClickTolerance").fill("52")
  await page.locator("#preference-bubbleClickTolerance").blur()
  await page.locator("#preference-processingEngine").selectOption("worker")
  await mkdir(new URL("../artifacts", import.meta.url), { recursive: true })
  await page.screenshot({ path: fileURLToPath(new URL("../artifacts/settings-window.png", import.meta.url)) })
  await page.keyboard.press("Escape")
  assert.equal(await page.locator("#settings-dialog").isVisible(), false)
  await page.reload()
  await page.locator("#open-settings").click()
  await page.locator("#settings-tab-editor").click()
  assert.equal(await page.locator("#preference-brushSize").inputValue(), "47")
  assert.equal(await page.locator("#brush-size").inputValue(), "47")
  await page.locator("#settings-tab-processing").click()
  assert.equal(await page.locator("#preference-bubbleClickTolerance").inputValue(), "52")
  assert.equal(await page.locator("#preference-bubbleTolerance").inputValue(), "40")
  await page.locator("#settings-tab-ai").click()
  assert.equal(await page.locator("#translation-provider").isVisible(), true)
  // Provider-owned control groups are searchable by their own labels, and the filter never
  // exposes a field whose provider is inactive. The ChatGPT sign-in button itself is
  // desktop-only, so the web build asserts the item that carries the login label.
  await page.locator("#translation-provider").selectOption("anthropic")
  assert.equal(await page.locator("#anthropic-key").isVisible(), true)
  await page.locator("#settings-search").fill("Khóa API Anthropic")
  assert.equal(await page.locator("#anthropic-key").isVisible(), true)
  assert.equal(await page.locator("#settings-search-empty").isVisible(), false)
  assert.equal(await page.locator("#gemini-key").isVisible(), false)
  assert.equal(await page.locator("#llm-base-url").isVisible(), false)
  assert.equal(await page.locator("#chatgpt-account").isVisible(), false)
  await page.locator("#settings-search").fill("")
  assert.equal(await page.locator("#translation-provider").isVisible(), true)
  assert.equal(await page.locator("#anthropic-key").isVisible(), true)
  assert.equal(await page.locator("#gemini-key").isVisible(), false)
  await page.locator("#translation-provider").selectOption("chatgpt")
  await page.locator("#settings-search").fill("Tiếp tục với ChatGPT")
  assert.equal(await page.locator("#chatgpt-account").isVisible(), true)
  assert.equal(await page.locator("#settings-search-empty").isVisible(), false)
  assert.equal(await page.locator("#anthropic-key").isVisible(), false)
  await page.locator("#settings-search").fill("")
  await page.locator("#translation-provider").selectOption("gemini")
  await page.locator("#settings-search").fill("không tồn tại 123")
  assert.equal(await page.locator("#settings-search-empty").isVisible(), true)
  await page.locator("#settings-search").fill("bong bóng")
  assert.equal(await page.locator("#preference-bubbleTolerance").isVisible(), true)
  await page.locator("#settings-search").fill("")
  await page.locator("#reset-personal-preferences").click()
  await page.locator("#close-settings").click()
  const buffer = await readFile(new URL("../test/fixtures/comic/screentone.lettered.png", import.meta.url))
  await page.locator("#images").setInputFiles({ name: "scan.png", mimeType: "image/png", buffer })
  await page.waitForFunction(() => document.getElementById("page-count").textContent.trim() === "1 / 50")
  await page.locator("#open-page-tone").evaluate(el => el.click())
  await page.locator("#page-tone-mode").selectOption("unsharp")
  await page.locator("#page-tone-amount").fill("")
  await page.locator("#page-tone-mode").selectOption("adaptive-threshold")
  assert.equal(await page.locator("#page-tone-apply").isEnabled(), true, "a disabled field from another mode cannot block the active effect")
  await page.locator("#page-tone-apply").click()
  await page.waitForFunction(() => document.getElementById("status").textContent.includes("Đã chỉnh tông"))
  await page.keyboard.press("Control+z")
  assert.equal(await page.locator("#redo").isDisabled(), false)
  await page.locator("#open-page-tone").evaluate(el => el.click())
  await page.locator("#page-tone-mode").selectOption("unsharp")
  assert.equal(await page.locator("#page-tone-amount").isVisible(), true)
  await page.locator("#page-tone-apply").click()
  await page.waitForFunction(() => document.getElementById("status").textContent.includes("Đã chỉnh tông"))
  await page.keyboard.press("Control+z")
  for (const [mode, id, value] of [["curves", "curveMidtones", "224"], ["posterize", "posterizeLevels", "2"]]) {
    await page.locator("#open-page-tone").evaluate(el => el.click())
    await page.locator("#page-tone-mode").selectOption(mode)
    const field = page.locator(`#page-tone-${id}`)
    await field.fill("")
    assert.equal(await page.locator("#page-tone-apply").isEnabled(), false)
    await field.fill(value)
    const preview = page.locator("#page-tone-preview")
    const adjusted = await preview.evaluate(el => el.toDataURL())
    await page.locator("#page-tone-original").check()
    assert.notEqual(await preview.evaluate(el => el.toDataURL()), adjusted, `${mode} changes the preview`)
    await page.locator("#page-tone-apply").click()
    await page.locator("#page-tone-dialog").waitFor({ state: "hidden" })
    await page.waitForFunction(() => document.getElementById("status").textContent.includes("Đã chỉnh tông"))
    await page.keyboard.press("Control+z")
    assert.equal(await page.locator("#redo").isDisabled(), false)
  }
  await page.keyboard.press("Control+,")
  await page.locator("#settings-dialog[open]").waitFor()
  assert.deepEqual(errors, [])
  console.log("Settings modal, keyboard/search, persisted personalization, provider controls and image tools passed.")

  const toolsPage = await browser.newPage({ viewport: { width: 1200, height: 920 } })
  toolsPage.on("pageerror", error => errors.push(error.message))
  await toolsPage.goto(base)
  const menuAction = async (menu, id) => {
    await toolsPage.locator(`#menu-${menu}-trigger`).click()
    await toolsPage.locator(id).click()
  }
  const statusContains = async value => {
    try {
      await toolsPage.waitForFunction(text => document.getElementById("status").textContent.includes(text), value, { timeout: 10000 })
    } catch (error) {
      const detail = await toolsPage.locator("#status, #scan-geometry-status, #comic-panel-status").allTextContents()
      throw new Error(`${value}: ${detail.join(" | ")}. ${errors.join(" | ")}`, { cause: error })
    }
  }
  await toolsPage.locator("#images").setInputFiles({ name: "scan.png", mimeType: "image/png", buffer })
  await statusContains("Đã thêm 1 ảnh")
  const canvasSize = () => toolsPage.locator("#page-canvas").evaluate(el => [el.width, el.height])
  const canvasObservation = await toolsPage.evaluate(async () => {
    const { createAgentTools } = await import("/src/agent-tools.js")
    const image = new Image()
    image.src = document.getElementById("page-canvas").toDataURL()
    await image.decode()
    const page = {
      id: "demo", image,
      boxes: [{ id: "box", text: "Bong bóng", size: 16, font: "Arial", color: "#000000", align: "center",
        x: .2, y: .2, w: .3, h: .2, rotation: 0 }],
    }
    const tools = createAgentTools({ state: { pages: [page] }, selectedPage: () => page })
    const observation = await tools.execute("inspect_canvas", { x: .3, y: .3 })
    return { ...observation.data, mimeType: observation.attachment?.mimeType, bytes: observation.attachment?.base64.length }
  })
  assert.equal(canvasObservation.hitBoxId, "box")
  assert.equal(canvasObservation.mimeType, "image/jpeg")
  assert.ok(canvasObservation.bytes > 100 && Math.max(canvasObservation.width, canvasObservation.height) <= 1024)
  const originalSize = await canvasSize()
  await menuAction("image", "#open-scan-geometry")
  await toolsPage.locator("#scan-geometry-rotate").click()
  await toolsPage.locator("#scan-geometry-mode").selectOption("perspective")
  const corner = toolsPage.locator('[data-corner="0"]')
  await corner.focus()
  await corner.press("Shift+ArrowRight")
  for (const angle of ["", "46", "-46"]) {
    await toolsPage.locator("#scan-geometry-angle").fill(angle)
    assert.equal(await toolsPage.locator("#scan-geometry-apply").isDisabled(), true)
  }
  await toolsPage.locator("#scan-geometry-angle").fill("2.5")
  assert.equal(await toolsPage.locator("#scan-geometry-apply").isEnabled(), true)
  const scanView = toolsPage.locator("#scan-geometry-dialog")
  await toolsPage.setViewportSize({ width: 320, height: 900 })
  assert.ok(await scanView.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  await toolsPage.setViewportSize({ width: 1200, height: 920 })
  await toolsPage.locator("#scan-geometry-apply").click()
  await statusContains("Đã cập nhật hình học")
  assert.notDeepEqual(await canvasSize(), originalSize)
  await toolsPage.keyboard.press("Control+z")
  assert.deepEqual(await canvasSize(), originalSize)

  await menuAction("file", "#open-comic-page")
  await toolsPage.locator("#comic-page-layout").selectOption("two")
  const frame = await toolsPage.locator("#comic-panel-bounds").boundingBox()
  await toolsPage.mouse.move(frame.x + 16, frame.y + 16)
  await toolsPage.mouse.down()
  await toolsPage.mouse.move(frame.x + 29, frame.y + 31)
  await toolsPage.mouse.up()
  const x = await toolsPage.locator("#comic-panel-x").inputValue()
  assert.ok(Number(x) > 60, "drag moved the panel")
  const handle = await toolsPage.locator("#comic-panel-resize").boundingBox()
  const heightBefore = Number(await toolsPage.locator("#comic-panel-height").inputValue())
  await toolsPage.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
  await toolsPage.mouse.down()
  await toolsPage.mouse.move(handle.x + handle.width / 2, handle.y + 8)
  await toolsPage.mouse.up()
  const panelHeight = await toolsPage.locator("#comic-panel-height").inputValue()
  assert.ok(Number(panelHeight) < heightBefore, "dragging the handle resized the panel")
  await toolsPage.locator("#comic-panel-stage").evaluate((el, base64) => {
    const image = new File([Uint8Array.from(atob(base64), byte => byte.charCodeAt(0))], "art.png", { type: "image/png" })
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(image)
    const frame = document.getElementById("comic-panel-bounds").getBoundingClientRect()
    el.dispatchEvent(new DragEvent("drop", {
      dataTransfer, clientX: frame.x + frame.width / 2, clientY: frame.y + frame.height / 2,
      bubbles: true, cancelable: true,
    }))
  }, buffer.toString("base64"))
  await toolsPage.waitForFunction(() => !document.getElementById("comic-panel-remove-art").disabled &&
    !document.getElementById("add-comic-page").disabled)
  await toolsPage.locator("#comic-panel-zoom").fill("1.5")
  await toolsPage.locator("#comic-panel-zoom").blur()
  await toolsPage.locator("#comic-page-name").fill("Panel test")
  await toolsPage.setViewportSize({ width: 320, height: 900 })
  assert.ok(await toolsPage.locator("#comic-page-dialog").evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  await toolsPage.setViewportSize({ width: 1200, height: 920 })
  await toolsPage.locator("#add-comic-page").click()
  await toolsPage.locator("#comic-page-dialog").waitFor({ state: "hidden" })
  await statusContains("Đã thêm 1 ảnh")
  const download = toolsPage.waitForEvent("download")
  await menuAction("file", "#save-project")
  const saved = await readFile(await (await download).path())
  const reopened = await browser.newPage()
  reopened.on("pageerror", error => errors.push(error.message))
  await reopened.goto(base)
  await reopened.locator("#project-file").setInputFiles({ name: "panels.khungthoai", mimeType: "application/octet-stream", buffer: saved })
  await reopened.waitForFunction(() => document.getElementById("page-count").textContent.trim() === "2 / 50")
  await reopened.locator("#menu-file-trigger").click()
  await reopened.locator("#edit-comic-panels").click()
  await reopened.waitForFunction(() => !document.getElementById("add-comic-page").disabled)
  assert.equal(await reopened.locator("#comic-panel-x").inputValue(), x)
  assert.equal(await reopened.locator("#comic-panel-height").inputValue(), panelHeight)
  assert.equal(await reopened.locator("#comic-panel-zoom").inputValue(), "1.5")
  assert.equal(await reopened.locator("#comic-panel-remove-art").isEnabled(), true)
  await reopened.locator("#comic-panel-height").fill("220")
  await reopened.locator("#comic-panel-height").blur()
  await reopened.locator("#add-comic-page").click()
  await reopened.waitForFunction(() => document.getElementById("status").textContent.includes("Đã lưu bố cục"))
  const afterEdit = await reopened.locator("#page-canvas").evaluate(canvas =>
    [...canvas.getContext("2d").getImageData(20, 20, 1, 1).data],
  )
  assert.deepEqual(afterEdit, [255, 255, 255, 255])
  const exported = reopened.waitForEvent("download")
  await reopened.locator('[data-export="png"]').first().evaluate(el => el.click())
  const preflight = reopened.locator("#continue-export")
  if (await preflight.isVisible()) await preflight.click()
  const png = await readFile(await (await exported).path())
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a")
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 1800])
  const archiveDownload = reopened.waitForEvent("download")
  await reopened.locator("#menu-file-trigger").click()
  await reopened.locator("#export-all").click()
  await reopened.locator("#zip-format").selectOption("profile")
  await reopened.locator("#export-profile").selectOption("naver")
  await reopened.locator("#zip-dialog button[value=export]").click()
  if (await preflight.isVisible()) await preflight.click()
  const profileZip = await JSZip.loadAsync(await readFile(await (await archiveDownload).path()), { checkCRC32: true })
  const profileManifest = JSON.parse(await profileZip.file("manifest.json").async("string"))
  assert.equal(profileManifest.profile.id, "naver")
  assert.deepEqual(Object.keys(profileZip.files), [...profileManifest.slices.map(slice => slice.file), "manifest.json"])
  assert.equal(profileManifest.slices.find(slice => slice.page === "Panel test.png")?.width, 800)
  assert.deepEqual(errors, [])
  console.log("Scan geometry, panel dragging, panel artwork and editable project round-trip passed.")

  const updaterPage = await browser.newPage()
  updaterPage.on("pageerror", error => errors.push(error.message))
  await updaterPage.addInitScript(() => {
    const coreFor = (version) => "Nixio-" + version + "-linux-x64-core-e45.5.0.nxupdate"
    const fullFor = (version) => "nixio-" + version + "-1.x86_64.rpm"
    window.updateTest = { calls: [], coreError: "updateCanceled", version: "1.4.5" }
    window.khungThoaiDesktop = {
      async checkUpdate() {
        const version = window.updateTest.version
        return {
          ok: true, hasUpdate: true, currentVersion: "1.4.4", latestVersion: version,
          detectedTarget: { platform: "linux", arch: "x64", packageKind: "rpm" },
          coreUpdateSupported: true, verifiedPackages: [coreFor(version), fullFor(version)],
          release: { assets: [{ name: coreFor(version), size: 250 }, { name: fullFor(version), size: 1000 }] },
        }
      },
      async stageUpdate(name) {
        if (name.includes("-core-") && window.updateTest.coreError) throw new Error(window.updateTest.coreError)
      },
      async revealUpdate(name, backupId) { window.updateTest.calls.push(["reveal", name, backupId]) },
      async applyUpdate() { window.updateTest.calls.push(["apply"]) },
      async rollbackUpdate() { window.updateTest.calls.push(["rollback"]) },
      async updateReady() { return null },
      async updateState() { return { canRollback: true } },
    }
  })
  await updaterPage.goto(base)
  await updaterPage.locator("#open-settings").click()
  await updaterPage.locator("#settings-tab-about").click()
  await updaterPage.locator('#settings-dialog [data-proxy="check-update"]').click()
  const updateDialog = updaterPage.locator("#update-dialog[open]")
  await updateDialog.waitFor()
  const coreButton = updateDialog.locator("#update-light")
  const fullButton = updateDialog.locator("#update-recommended-installer")
  const revealButton = updateDialog.locator("#update-reveal")
  const openInstallerButton = updateDialog.locator("#update-open-installer")
  const progress = updateDialog.locator("#update-progress")
  await coreButton.click()
  assert.equal(await fullButton.isVisible(), false, "cancellation does not switch to the full installer")
  assert.match(await progress.innerText(), /Đã hủy tải/)
  await updaterPage.evaluate(() => { window.updateTest.coreError = "updateDownloadFailed" })
  await coreButton.click()
  await updaterPage.waitForFunction(() => document.getElementById("update-light-label").dataset.i18n === "update.retryUpdate")
  assert.match(await coreButton.innerText(), /Thử lại cập nhật/)
  assert.equal(await updateDialog.locator("#update-installers").evaluate(el => el.open), true)
  await updateDialog.locator("#update-assets button").click()
  await revealButton.waitFor()
  assert.equal(await revealButton.getAttribute("data-i18n"), "update.backupAndOpen")
  await revealButton.click()
  await updaterPage.waitForFunction(() => document.getElementById("update-open-installer").hidden === false)
  assert.match(await progress.innerText(), /Không sao lưu được dự án/)
  assert.equal(await revealButton.getAttribute("data-i18n"), "update.retryBackup")
  await openInstallerButton.click()
  await updaterPage.waitForFunction(() => document.getElementById("update-reveal").dataset.i18n === "update.openInstallerFolder")
  assert.match(await progress.innerText(), /chưa sao lưu dự án/)
  assert.deepEqual(await updaterPage.evaluate(() => window.updateTest.calls), [["reveal", "nixio-1.4.5-1.x86_64.rpm", null]])

  await updaterPage.evaluate(() => { window.updateTest.coreError = null; window.updateTest.version = "1.4.6" })
  await updateDialog.locator("#update-recheck").click()
  await updaterPage.waitForFunction(() => document.getElementById("update-light-label").dataset.i18n === "update.updateAndRestart")
  await coreButton.click()
  await updaterPage.waitForFunction(() => document.getElementById("update-reveal").dataset.i18n === "update.retryBackup")
  assert.match(await progress.innerText(), /Không sao lưu được dự án/)
  await revealButton.click()
  await updaterPage.waitForFunction(() => document.getElementById("update-reveal").dataset.i18n === "update.retryBackup")
  assert.match(await progress.innerText(), /Không sao lưu được dự án/)
  await updateDialog.locator("#update-rollback").click()
  assert.match(await progress.innerText(), /Không sao lưu được dự án/)
  assert.equal(await updaterPage.evaluate(() => window.updateTest.calls.length), 1, "core apply and rollback both require backups")

  // The same dialog at 320px with Japanese copy: the version, primary action and focus must all
  // survive the longest shipped strings without horizontal overflow. Navigate the settings at the
  // app's normal width: the desktop shell has a 650px minimum, so the 320px titlebar is not a
  // supported surface and its menus can overlap the header actions.
  const narrow = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  narrow.on("pageerror", error => errors.push(error.message))
  await narrow.addInitScript(() => {
    try { localStorage.setItem("khung-thoai-locale", "ja") } catch {}
    const core = "Nixio-1.4.5-linux-x64-core-e45.5.0.nxupdate"
    window.khungThoaiDesktop = {
      async checkUpdate() {
        return {
          ok: true, hasUpdate: true, currentVersion: "1.4.4", latestVersion: "1.4.5",
          detectedTarget: { platform: "linux", arch: "x64", packageKind: "rpm" },
          coreUpdateSupported: true, verifiedPackages: [core],
          release: { assets: [{ name: core, size: 250 }] },
        }
      },
      async stageUpdate() {},
      async applyUpdate() {},
      async revealUpdate() {},
      async rollbackUpdate() {},
      async updateReady() { return null },
      async updateState() { return { canRollback: false } },
    }
  })
  await narrow.goto(base)
  await narrow.locator("#open-settings").click()
  await narrow.locator("#settings-tab-about").click()
  await narrow.locator('#settings-dialog [data-proxy="check-update"]').click()
  const narrowDialog = narrow.locator("#update-dialog[open]")
  await narrowDialog.waitFor()
  await narrow.setViewportSize({ width: 320, height: 720 })
  assert.equal(await narrow.locator("#update-dialog-title").innerText(), "Nixio 1.4.5 が利用可能です")
  assert.ok(await narrowDialog.evaluate(el => el.getBoundingClientRect().width <= innerWidth && el.scrollWidth <= el.clientWidth),
    "update dialog overflows a 320px viewport")
  assert.ok(await narrow.locator(".update-recommendation").evaluate(el => el.scrollWidth <= el.clientWidth),
    "update actions overflow a 320px viewport")
  assert.equal(await narrow.locator("#update-light").isVisible(), true)
  assert.equal(await narrow.evaluate(() => document.activeElement?.id), "update-light")
  await narrow.setViewportSize({ width: 1280, height: 720 })
  await narrow.close()

  assert.deepEqual(errors, [])
  console.log("Update one-click fallback, retry labels and core backup requirements passed.")
  console.log("Update dialog fits 320px with Japanese copy and focuses the primary action.")
} finally {
  await browser?.close()
  server.kill("SIGTERM")
  if (server.exitCode === null) await once(server, "exit")
}
