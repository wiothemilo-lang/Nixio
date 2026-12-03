// Real Web fallback and mask compositing checks; no native bridge or mocked pixel kernels.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import { readFile } from "node:fs/promises"
import { chromium } from "playwright"

const root = fileURLToPath(new URL("..", import.meta.url))
const base = "http://127.0.0.1:4179"
const server = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", "4179", "--strictPort"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] })
let log = ""
server.stdout.on("data", chunk => { log += chunk })
server.stderr.on("data", chunk => { log += chunk })
let browser
try {
  let ready = false
  for (let attempt = 0; attempt < 100 && !ready; attempt++) {
    if (server.exitCode !== null) throw new Error(log)
    try { ready = (await fetch(base)).ok } catch { /* Server starting. */ }
    if (!ready) await new Promise(resolve => setTimeout(resolve, 100))
  }
  if (!ready) throw new Error("Web test server did not start.")
  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const errors = []
  page.on("pageerror", error => errors.push(error.message))
  await page.goto(base)
  await page.evaluate(() => {
    const Original = Worker
    window.computeRequests = []
    window.Worker = class extends Original {
      postMessage(message, ...rest) {
        window.computeRequests.push(message.operation)
        return super.postMessage(message, ...rest)
      }
    }
  })
  const equal = await page.evaluate(async () => {
    const { maskCleanup, nativeMaskCleanup } = await import("/src/cleanup.js")
    const source = document.createElement("canvas")
    source.width = source.height = 32
    const context = source.getContext("2d")
    context.fillStyle = "white"
    context.fillRect(0, 0, 32, 32)
    context.fillStyle = "black"
    context.fillRect(12, 0, 8, 32)
    const image = new Image()
    image.src = source.toDataURL()
    await image.decode()
    const box = { cleanupFeather: 2, cleanupExpand: -1, cleanupStrokes: [
      { mode: "erase", size: 0.1, points: [{ x: 0.1, y: 0.5 }], wand: { tolerance: 10, contiguous: true } },
      { mode: "restore", size: 0.1, points: [{ x: 0.3, y: 0.3 }, { x: 0.7, y: 0.7 }] },
    ] }
    const patch = () => {
      const canvas = document.createElement("canvas")
      canvas.width = canvas.height = 32
      canvas.getContext("2d").drawImage(source, 0, 0)
      return { left: 0, top: 0, patch: canvas }
    }
    const expected = maskCleanup(patch(), box, image).patch.getContext("2d").getImageData(0, 0, 32, 32).data
    const actual = (await nativeMaskCleanup(patch(), box, image)).patch.getContext("2d").getImageData(0, 0, 32, 32).data
    return actual.every((value, i) => value === expected[i])
  })
  assert.equal(equal, true, "accelerated mask must preserve Canvas compositing and brush order")
  const buffer = await readFile(new URL("../test/fixtures/comic/screentone.lettered.png", import.meta.url))
  await page.locator("#images").setInputFiles(["a.png", "b.png"].map(name => ({ name, mimeType: "image/png", buffer })))
  await page.waitForFunction(() => document.getElementById("page-count").textContent.trim() === "2 / 50")
  for (const check of await page.locator("#pages .page-check").all()) await check.check()
  await page.locator("#open-page-tone").evaluate(element => element.click())
  await page.locator("#page-tone-mode").selectOption("auto-threshold")
  await page.locator("#page-tone-scope").selectOption("selected")
  await page.locator("#page-tone-apply").click()
  await page.waitForFunction(() => document.getElementById("status").textContent.includes("Đã chỉnh tông 2/2"))
  await page.keyboard.press("Control+z")
  assert.equal(await page.locator("#redo").isDisabled(), false)
  const operations = await page.evaluate(() => window.computeRequests)
  for (const name of ["wand", "mask_adjust", "tone"]) assert.ok(operations.includes(name), name + " must run on a real Worker")
  assert.deepEqual(errors, [])
  console.log("Web worker mask pixels, brush order, batch tone and undo passed.")
} finally {
  await browser?.close()
  server.kill("SIGTERM")
  if (server.exitCode === null) await once(server, "exit")
}
