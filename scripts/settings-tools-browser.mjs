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
  await page.keyboard.press("Control+,")
  await page.locator("#settings-dialog[open]").waitFor()
  assert.deepEqual(errors, [])
  console.log("Settings modal, keyboard/search, persisted personalization, provider controls and image tools passed.")
} finally {
  await browser?.close()
  server.kill("SIGTERM")
  if (server.exitCode === null) await once(server, "exit")
}
