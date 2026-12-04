import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import { readFile, mkdir } from "node:fs/promises"
import { chromium } from "playwright"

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
    for (const tab of ["general", "editor", "processing", "ai", "about"]) {
      await page.locator(`#settings-tab-${tab}`).click()
      assert.ok(await page.locator("#settings-dialog").evaluate(el => el.getBoundingClientRect().width <= innerWidth && el.scrollWidth <= el.clientWidth), "settings overflow at " + width)
      assert.ok(await page.locator(".settings-pages").evaluate(el => el.scrollWidth <= el.clientWidth), `${tab} content overflow at ${width}`)
    }
  }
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
  await page.screenshot({ path: new URL("../artifacts/settings-window.png", import.meta.url).pathname })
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

  const updaterPage = await browser.newPage()
  updaterPage.on("pageerror", error => errors.push(error.message))
  await updaterPage.addInitScript(() => {
    const core = "Nixio-1.4.5-linux-x64-core-e45.5.0.nxupdate"
    const full = "nixio-1.4.5-1.x86_64.rpm"
    window.updateTest = { calls: [], coreError: "updateCanceled" }
    window.khungThoaiDesktop = {
      async checkUpdate() {
        return {
          ok: true, hasUpdate: true, currentVersion: "1.4.4", latestVersion: "1.4.5",
          detectedTarget: { platform: "linux", arch: "x64", packageKind: "rpm" },
          coreUpdateSupported: true, verifiedPackages: [core, full],
          release: { assets: [{ name: core, size: 250 }, { name: full, size: 1000 }] },
        }
      },
      async stageUpdate(name) {
        if (name === core && window.updateTest.coreError) throw new Error(window.updateTest.coreError)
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
  const progress = updateDialog.locator("#update-progress")
  await coreButton.click()
  assert.equal(await fullButton.isVisible(), false, "cancellation does not switch to the full installer")
  await updaterPage.evaluate(() => { window.updateTest.coreError = "updateDownloadFailed" })
  await coreButton.click()
  await fullButton.waitFor()
  assert.match(await coreButton.innerText(), /Thử tải lại/)
  assert.equal(await updateDialog.locator("#update-installers").evaluate(el => el.open), true)
  await fullButton.click()
  await revealButton.waitFor()
  await revealButton.click()
  await updaterPage.waitForFunction(() => document.getElementById("update-reveal").dataset.i18n === "update.openInstallerFolder")
  assert.match(await progress.innerText(), /Không sao lưu được dự án/)
  await revealButton.click()
  assert.match(await progress.innerText(), /chưa sao lưu dự án/)
  assert.deepEqual(await updaterPage.evaluate(() => window.updateTest.calls), [["reveal", "nixio-1.4.5-1.x86_64.rpm", null]])

  await updaterPage.evaluate(() => { window.updateTest.coreError = null })
  await coreButton.click()
  await updaterPage.waitForFunction(() => document.getElementById("update-reveal").dataset.i18n === "update.backupAndRestart")
  await revealButton.click()
  assert.match(await progress.innerText(), /Không xác nhận được bản sao/)
  assert.equal(await revealButton.getAttribute("data-i18n"), "update.backupAndRestart")
  await updateDialog.locator("#update-rollback").click()
  assert.match(await progress.innerText(), /Không xác nhận được bản sao/)
  assert.equal(await updaterPage.evaluate(() => window.updateTest.calls.length), 1, "core apply and rollback both require backups")
  assert.deepEqual(errors, [])
  console.log("Update download fallback, reveal-only warning and core backup requirements passed.")
} finally {
  await browser?.close()
  server.kill("SIGTERM")
  if (server.exitCode === null) await once(server, "exit")
}
