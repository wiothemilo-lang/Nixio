// Real-browser check for the editor-key scoping in src/controllers/shortcuts.js: the Library
// shares the document with the editor, so this is the only place where "focus a Library button,
// press Delete, watch the frame selected back in the editor" can be reproduced honestly.
//
// Run with `node scripts/shortcuts-browser.mjs` (needs the Playwright Chromium download).

import assert from "node:assert/strict"
import { createServer } from "vite"
import { chromium } from "playwright"
import { onboardingStorageKey } from "../src/onboarding-progress.js"

const server = await createServer({
  root: process.cwd(),
  logLevel: "silent",
  server: { host: "127.0.0.1", port: 0 },
})
await server.listen()
const base = server.resolvedUrls.local[0]

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.VISUAL_CHROMIUM_PATH || undefined,
})

const frameCount = (page) => page.evaluate(() => document.querySelectorAll("#overlays [data-box]").length)

try {
  const page = await browser.newPage()
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.addInitScript((key) => {
    localStorage.setItem(key, JSON.stringify({ version: 1, tips: false }))
  }, onboardingStorageKey)
  await page.goto(base)
  await page.locator("#images").waitFor()

  // One page with one selected frame, the state the audit reproduction starts from.
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = 500
    canvas.height = 700
    const ctx = canvas.getContext("2d")
    ctx.fillStyle = "white"
    ctx.fillRect(0, 0, 500, 700)
    return canvas.toDataURL().split(",")[1]
  })
  await page.locator("#images").setInputFiles({ name: "page.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") })
  await page.locator("#stage").waitFor({ state: "visible" })
  await page.locator("#add-box").click()
  const rect = await page.locator("#stage").boundingBox()
  await page.mouse.move(rect.x + rect.width * 0.25, rect.y + rect.height * 0.2)
  await page.mouse.down()
  await page.mouse.move(rect.x + rect.width * 0.75, rect.y + rect.height * 0.35, { steps: 5 })
  await page.mouse.up()
  await page.locator("#box-text").fill("Xin chào")
  assert.equal(await frameCount(page), 1, "the drag created one frame")

  // Switch to the Library the way a user does, without reloading the app.
  await page.locator("a[data-view='library']").click()
  await page.locator("#library").waitFor({ state: "visible" })
  assert.equal(await page.locator("#editor").isVisible(), false)

  // Focus the discovery button and press the editor keys one at a time: nothing may change.
  // Each key is asserted on its own so a later key cannot mask an earlier one (Ctrl+Z would
  // otherwise undo a Delete the unfixed code let through).
  await page.locator("#open-comic-discovery").focus()
  assert.equal(await page.evaluate(() => document.activeElement.id), "open-comic-discovery")
  const before = await page.evaluate(() => document.querySelector("#overlays [data-box]")?.getAttribute("style"))
  for (const key of ["Delete", "Backspace", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) {
    await page.keyboard.press(key)
    assert.equal(await frameCount(page), 1, `${key} in the Library must not delete the frame`)
  }
  await page.keyboard.press("Control+d")
  assert.equal(await frameCount(page), 1, "Ctrl+D in the Library must not duplicate the frame")
  await page.keyboard.press("Control+z")
  assert.equal(await frameCount(page), 1, "Ctrl+Z in the Library must not touch history")
  await page.keyboard.press("\\")
  assert.equal(await frameCount(page), 1)
  const after = await page.evaluate(() => document.querySelector("#overlays [data-box]")?.getAttribute("style"))
  assert.equal(after, before, "no arrow key may move the frame from the Library")

  // Space on the focused button keeps its native activation: the dialog opens, which proves the
  // pan shortcut did not steal the key, and the stage never enters pan mode.
  await page.keyboard.press("Space")
  await page.locator("#comic-discovery-dialog").waitFor({ state: "visible" })
  assert.equal(await page.evaluate(() => document.querySelector("#stage").classList.contains("panning")), false,
    "Space in the Library must not start panning")
  await page.keyboard.press("Escape")
  await page.locator("#comic-discovery-dialog").waitFor({ state: "hidden" })

  // Back in the editor the same keys work again.
  await page.locator("a[data-view='editor']").first().click()
  await page.locator("#stage").waitFor({ state: "visible" })
  assert.equal(await frameCount(page), 1)
  await page.locator("#stage").focus()
  await page.keyboard.press("Delete")
  assert.equal(await frameCount(page), 0, "Delete works again once the editor view is back")

  // Space on the Geometry summary toggles the section; Space on the canvas still pans.
  await page.locator("#add-box").click()
  await page.mouse.move(rect.x + rect.width * 0.25, rect.y + rect.height * 0.2)
  await page.mouse.down()
  await page.mouse.move(rect.x + rect.width * 0.75, rect.y + rect.height * 0.35, { steps: 5 })
  await page.mouse.up()
  assert.equal(await frameCount(page), 1)
  const summary = page.locator("#box-geometry summary")
  await summary.focus()
  const openBefore = await page.evaluate(() => document.querySelector("#box-geometry").open)
  await page.keyboard.press("Space")
  const openAfter = await page.evaluate(() => document.querySelector("#box-geometry").open)
  assert.equal(openAfter, !openBefore, "Space on the summary toggles the Geometry section natively")
  assert.equal(await page.evaluate(() => document.querySelector("#stage").classList.contains("panning")), false,
    "Space on a summary must not start panning")
  await page.locator("#stage").focus()
  await page.keyboard.down("Space")
  assert.equal(await page.evaluate(() => document.querySelector("#stage").classList.contains("panning")), true,
    "Space on the canvas still pans")
  await page.keyboard.up("Space")
  assert.equal(await page.evaluate(() => document.querySelector("#stage").classList.contains("panning")), false)

  assert.deepEqual(errors, [], "no page errors during the run")
  console.log("shortcuts-browser: Library scoping, editor restore, summary Space and canvas pan all verified in Chromium")
} finally {
  await browser.close()
  await server.close()
}
