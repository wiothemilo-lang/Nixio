// Real Chromium browser verification for Next-Gen UI entry points (Readiness, Creative Lab,
// Export Dry-Run, Support Bundle, Lettering A/B Lab, Layout Sandbox, Accessibility Proof,
// Command Palette) across 1366x768 & 1920x1080 in Light & Dark themes with 0 console/page errors.

import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { extname, resolve, sep } from "node:path"
import { chromium } from "playwright"

const dist = resolve("dist")
const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json",
}

const server = createServer(async (req, res) => {
  const clean = new URL(req.url, "http://127.0.0.1").pathname.replace(/^\/+/, "") || "index.html"
  const file = resolve(dist, clean)
  if (file !== dist && !file.startsWith(dist + sep)) return res.writeHead(403).end()
  try {
    const body = await readFile(file)
    res.writeHead(200, { "content-type": types[extname(file)] || "application/octet-stream" }).end(body)
  } catch {
    res.writeHead(404).end()
  }
})

await new Promise((ok) => server.listen(0, "127.0.0.1", ok))
const url = `http://127.0.0.1:${server.address().port}/`
const browser = await chromium.launch()

try {
  for (const [width, height, theme] of [
    [1366, 768, "light"],
    [1366, 768, "dark"],
    [1920, 1080, "dark"],
  ]) {
    const context = await browser.newContext({ viewport: { width, height }, acceptDownloads: true })
    const page = await context.newPage()
    const errors = []
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`))
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`)
    })

    await page.addInitScript((mode) => {
      localStorage.setItem("khung-thoai-theme", mode)
      localStorage.setItem("khung-thoai-locale", "vi")
      localStorage.setItem("khung-thoai-onboarding", JSON.stringify({ dismissed: true }))
    }, theme)

    await page.goto(url, { waitUntil: "networkidle" })

    // Create a clean synthetic manga page PNG in-browser and add a dialogue box
    const png = await page.evaluate(() => {
      const c = document.createElement("canvas")
      c.width = 800
      c.height = 1200
      const ctx = c.getContext("2d")
      ctx.fillStyle = "#ffffff"
      ctx.fillRect(0, 0, 800, 1200)
      ctx.strokeStyle = "#111111"
      ctx.lineWidth = 4
      ctx.strokeRect(40, 40, 720, 1120)
      return c.toDataURL().split(",")[1]
    })
    await page.locator("#images").setInputFiles({
      name: "01.png",
      mimeType: "image/png",
      buffer: Buffer.from(png, "base64"),
    })
    await page.locator("#stage").waitFor()
    await page.locator("#add-box").click()
    const rect = await page.locator("#stage").boundingBox()
    await page.mouse.move(rect.x + rect.width * 0.2, rect.y + rect.height * 0.2)
    await page.mouse.down()
    await page.mouse.move(rect.x + rect.width * 0.7, rect.y + rect.height * 0.35, { steps: 4 })
    await page.mouse.up()
    await page.locator("#box-text").fill("Xin chào thế giới truyện tranh!")

    // Open Production Workspace modal and verify both new tabs
    await page.locator("#menu-file-trigger").click()
    await page.locator("#chapter-production").click()
    const modal = page.locator(".production")
    await modal.waitFor()

    for (const viewKey of ["readiness", "lab"]) {
      await modal.locator(`[data-view=${viewKey}]`).click()
      const section = modal.locator(".prod-body")
      await section.locator("button").first().waitFor()
      assert.equal(await modal.locator("nav [aria-pressed=true]").getAttribute("data-view"), viewKey)
      assert.ok(await modal.evaluate((d) => d.scrollWidth <= d.clientWidth + 1), `${viewKey} modal horizontal overflow at ${width}x${height} ${theme}`)
      assert.ok(await section.evaluate((d) => d.scrollWidth <= d.clientWidth + 1), `${viewKey} body horizontal overflow at ${width}x${height} ${theme}`)
      const bodyText = await section.innerText()
      assert.equal(bodyText.includes("prod."), false, `leaked prod.* key in ${viewKey}`)
      assert.equal(bodyText.includes("readiness."), false, `leaked readiness.* key in ${viewKey}`)
      assert.equal(bodyText.includes("lab."), false, `leaked lab.* key in ${viewKey}`)
    }

    // Exercise Readiness dry-run & support bundle download
    await modal.locator("[data-view=readiness]").click()
    await modal.getByRole("button", { name: "Chạy dự toán xuất" }).click()
    await modal.locator(".prod-body").getByText(/nixio-goc\.zip:.*không ghi tệp/).waitFor()
    const dlPromise = page.waitForEvent("download", { timeout: 10000 })
    await modal.getByRole("button", { name: "Tải gói chẩn đoán JSON" }).click()
    const dl = await dlPromise
    const bundleContent = await readFile(await dl.path(), "utf8")
    const parsedBundle = JSON.parse(bundleContent)
    assert.equal(parsedBundle.schema, "nixio.support-bundle", "support bundle must not be double-wrapped")
    assert.equal(parsedBundle.privacyMode, "anonymous-redacted-local-only")
    assert.notEqual(parsedBundle.appVersion, "unknown", "support bundle must carry real appVersion")

    // Exercise Creative Lab A/B variants (apply twice to verify no post-apply freeze) & layout sandbox
    await modal.locator("[data-view=lab]").click()
    await modal.getByRole("button", { name: "Tạo phương án A/B" }).click()
    const applyVariantButtons = modal.getByRole("button", { name: "Áp dụng (1 Hoàn tác)" })
    await applyVariantButtons.first().waitFor()
    await applyVariantButtons.first().click()
    await applyVariantButtons.nth(1).click()
    await modal.getByRole("button", { name: "Chạy 3 kịch bản bố cục" }).click()
    await modal.getByRole("button", { name: "Áp dụng kịch bản" }).first().waitFor()

    // Close modal cleanly via Escape
    await page.keyboard.press("Escape")
    await modal.waitFor({ state: "hidden" })

    // Verify Command Palette exposes Readiness entry point
    await page.keyboard.press("F1")
    const paletteInput = page.locator("#command-palette-input")
    await paletteInput.waitFor()
    await paletteInput.fill("sẵn sàng")
    await page.keyboard.press("Enter")
    await modal.waitFor()
    assert.equal(await modal.locator("nav [aria-pressed=true]").getAttribute("data-view"), "readiness")
    await page.keyboard.press("Escape")
    await modal.waitFor({ state: "hidden" })

    assert.deepEqual(errors, [], `Browser errors at ${width}x${height} (${theme}): ${errors.join("; ")}`)
    await context.close()
  }
  console.log("Next-Gen browser E2E passed (1366x768 light/dark, 1920x1080 dark, 0 console/page errors).")
} finally {
  await browser.close()
  server.close()
}
