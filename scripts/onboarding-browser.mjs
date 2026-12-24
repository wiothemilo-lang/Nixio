import assert from "node:assert/strict"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { LOCALE_STORAGE_KEY } from "../src/i18n.js"
import { THEME_STORAGE_KEY } from "../src/theme.js"
import { readProject } from "../src/project.js"

const baseURL = process.env.BASE_URL || `http://localhost:${process.env.PORT || 5173}`
const artifacts = path.resolve(".hoplite/artifacts/onboarding")
const layouts = [
  { theme: "light", viewport: { width: 1366, height: 768 } },
  { theme: "dark", viewport: { width: 1100, height: 700 } },
]
let browser

before(async () => {
  const response = await fetch(baseURL, { signal: AbortSignal.timeout(5000) })
  assert.ok(response.ok, `Preview at ${baseURL} returned HTTP ${response.status}`)
  await mkdir(artifacts, { recursive: true })
  browser = await chromium.launch()
})
after(() => browser?.close())

async function shot(page, label, theme) {
  const file = path.join(artifacts, `${label}-${theme}.png`)
  await page.evaluate(() => document.fonts.ready)
  await page.screenshot({ path: file, animations: "disabled" })
  console.log(`Screenshot: ${file}`)
}

async function scenario(layout, name, exercise) {
  const { theme, viewport } = layout
  const context = await browser.newContext({ viewport, colorScheme: theme, reducedMotion: "reduce", acceptDownloads: true })
  await context.addInitScript(({ localeKey, themeKey, theme }) => {
    localStorage.setItem(localeKey, "en")
    localStorage.setItem(themeKey, theme)
  }, { localeKey: LOCALE_STORAGE_KEY, themeKey: THEME_STORAGE_KEY, theme })
  const page = await context.newPage()
  page.setDefaultTimeout(6000)
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  try {
    await page.goto(baseURL, { waitUntil: "domcontentloaded" })
    await page.locator(`html[lang="en"][data-theme="${theme}"]`).waitFor({ state: "attached" })
    await page.locator("#empty-start-learning").waitFor()
    await exercise(page, theme)
    assert.deepEqual(errors, [], "uncaught application errors")
  } catch (error) {
    await shot(page, `failure-${name}`, theme).catch(() => {})
    if (errors.length) console.error("Uncaught application errors:", errors)
    throw error
  } finally {
    await context.close()
  }
}

function walkthrough(page) {
  return page.getByRole("region", { name: /^Walkthrough:/ })
}

async function heading(region, name) {
  await region.getByRole("heading", { name, exact: typeof name === "string" }).waitFor()
}

async function viewportBounds(page, locator) {
  await locator.waitFor()
  const { left, top, right, bottom, width, height } = await locator.evaluate((element) => {
    const { left, top, right, bottom } = element.getBoundingClientRect()
    return { left, top, right, bottom, width: innerWidth, height: innerHeight }
  })
  assert.ok(left >= -1 && top >= -1 && right <= width + 1 && bottom <= height + 1,
    `UI escapes ${width}×${height} viewport: [${left}, ${top}]–[${right}, ${bottom}]`)
}

async function spotlight(page, target) {
  const tooltip = page.locator(".walkthrough-panel[data-positioned]")
  const ring = page.locator(".walkthrough-spotlight")
  await tooltip.waitFor()
  await ring.waitFor()
  await viewportBounds(page, tooltip)
  assert.equal(await ring.getAttribute("aria-hidden"), "true")
  await page.waitForFunction((selector) => {
    const box = document.querySelector(selector)?.getBoundingClientRect()
    const outline = document.querySelector(".walkthrough-spotlight")?.getBoundingClientRect()
    return box && outline && outline.width > 0
      && Math.abs(outline.left - Math.max(0, box.left - 4)) <= 1
      && Math.abs(outline.top - Math.max(0, box.top - 4)) <= 1
  }, target)
  const geometry = await page.locator(target).evaluate((anchor) => {
    const { left, top, right, bottom } = anchor.getBoundingClientRect()
    const tip = document.querySelector(".walkthrough-panel").getBoundingClientRect()
    const overlap = Math.max(0, Math.min(right, tip.right) - Math.max(left, tip.left))
      * Math.max(0, Math.min(bottom, tip.bottom) - Math.max(top, tip.top))
    const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
    return { overlap, accessible: anchor.contains(hit), hit: hit?.id || hit?.className || hit?.tagName }
  })
  assert.equal(geometry.overlap, 0, `tooltip overlaps actionable anchor ${target}`)
  assert.ok(geometry.accessible, `spotlight blocks ${target} (hit ${geometry.hit})`)
}

async function learningCenter(page) {
  await page.locator("#empty-learning").click()
  const center = page.getByRole("dialog", { name: "Learning Center" })
  await heading(center, "Learning Center")
  await center.getByRole("button", { name: /^Get to know Nixio/ }).waitFor()
  return center
}

for (const layout of layouts) {
  const { theme } = layout
  test(`welcome, Learning Center and offline practice (${theme})`, () => scenario(layout, "practice", async (page) => {
    assert.equal(await page.getByRole("dialog").count(), 0, "startup must not open a blocking dialog")
    assert.equal(await page.locator(".walkthrough").count(), 0, "startup must not open a walkthrough")
    for (const id of ["empty-start-learning", "empty-practice", "empty-add-images", "empty-learning"]) {
      await viewportBounds(page, page.locator(`#${id}`))
    }
    await shot(page, "welcome", theme)

    const center = await learningCenter(page)
    await viewportBounds(page, center)
    await shot(page, "learning-center", theme)
    await page.locator("#learning-search").fill("provider")
    await center.getByRole("button", { name: /provider/i }).first().waitFor()
    await page.locator("#learning-close").click()
    await center.waitFor({ state: "hidden" })
    assert.equal(await page.evaluate(() => document.activeElement.id), "empty-learning")

    await page.locator("#empty-start-learning").click()
    const panel = walkthrough(page)
    await heading(panel, "Open the sample comic")
    await panel.getByRole("status").filter({ hasText: /Step 1 of/ }).waitFor({ state: "attached" })
    await spotlight(page, "#empty-practice")
    assert.equal(await panel.getByRole("button", { name: "Next", exact: true }).isEnabled(), false)
    await shot(page, "spotlight", theme)
    await page.locator("#empty-practice").click()
    await page.locator("#practice-bar").waitFor()
    await page.locator("#stage").waitFor()
    await page.waitForFunction(() => !document.querySelector(".walkthrough-panel h2")?.textContent.includes("Open the sample comic"))
    await viewportBounds(page, page.locator("#practice-exit"))
    await shot(page, "practice", theme)
    const exitPractice = page.locator("#practice-exit")
    let confirmation = page.waitForEvent("dialog").then(async (dialog) => {
      assert.equal(dialog.type(), "confirm")
      await dialog.dismiss()
    })
    await Promise.all([confirmation, exitPractice.click()])
    assert.ok(await page.locator("#practice-bar").isVisible(), "cancelling must keep the practice project open")
    confirmation = page.waitForEvent("dialog").then((dialog) => dialog.accept())
    await Promise.all([confirmation, exitPractice.click()])
    await page.locator("#practice-bar").waitFor({ state: "hidden" })
    await page.locator("#canvas-empty").waitFor()
  }))

  test(`keyboard, pause/resume, panel, locale and theme changes (${theme})`, () => scenario(layout, "workspace", async (page) => {
    const center = await learningCenter(page)
    await center.getByRole("button", { name: /^Get to know Nixio/ }).click()
    const panel = walkthrough(page)
    await heading(panel, "The canvas")
    await page.keyboard.press("ArrowRight")
    await heading(panel, "The activity bar")
    await spotlight(page, "#activity-bar")

    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt % 2) await panel.getByRole("button", { name: "Pause", exact: true }).click()
      else await page.keyboard.press("Escape")
      await panel.waitFor({ state: "hidden" })
      assert.equal(await page.locator(".walkthrough").count(), 0)
      await page.locator("#empty-resume-learning").click()
      await heading(panel, "The activity bar")
    }

    for (let step = 0; step < 3; step += 1) await panel.getByRole("button", { name: "Next", exact: true }).click()
    await heading(panel, "Open and close panels")
    await spotlight(page, "#primary-sidebar")
    const toggle = page.locator("#toggle-sidebar")
    await toggle.click()
    await page.locator('#toggle-sidebar[aria-pressed="false"]').waitFor()
    await page.locator(".walkthrough-fallback").waitFor()
    await page.locator(".walkthrough-spotlight").waitFor({ state: "hidden" })
    await toggle.click()
    await page.locator('#toggle-sidebar[aria-pressed="true"]').waitFor()
    await spotlight(page, "#primary-sidebar")

    await page.locator("#open-settings").click()
    const settings = page.locator("#settings-dialog")
    await settings.waitFor()
    const opposite = theme === "light" ? "dark" : "light"
    await settings.locator(`[data-theme-choice="${opposite}"]`).click()
    await page.locator(`html[data-theme="${opposite}"]`).waitFor({ state: "attached" })
    await settings.locator("#locale-select").selectOption("ja")
    await page.locator('html[lang="ja"]').waitFor({ state: "attached" })
    await settings.locator("#close-settings").click()
    await settings.waitFor({ state: "hidden" })
    const localizedPanel = page.locator(".walkthrough-panel")
    await localizedPanel.getByRole("heading", { name: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u }).waitFor()
    await spotlight(page, "#primary-sidebar")
    await page.keyboard.press("Escape")
    await localizedPanel.waitFor({ state: "hidden" })
  }))

  test(`Agent setup help without a provider request (${theme})`, () => scenario(layout, "agent", async (page) => {
    await page.locator("#status-ai").click()
    const chat = page.locator("#chat-panel")
    await chat.waitFor()
    const setup = chat.getByRole("button", { name: "Set up and learn about Agent", exact: true })
    await viewportBounds(page, setup)
    await shot(page, "agent-setup", theme)
    const suggestion = chat.locator('[data-chat-prompt-key="learn.promptOverflow"]')
    const prompt = (await suggestion.innerText()).trim()
    await suggestion.click()
    assert.equal(await chat.locator("#chat-input").inputValue(), prompt)
    assert.equal(await chat.locator("#chat-messages").innerText(), "", "suggestion must not submit a turn")
    await setup.click()
    const center = page.getByRole("dialog", { name: "Learning Center" })
    await heading(center, "The four Agent modes")
    await viewportBounds(page, center)
    await shot(page, "agent-help", theme)
  }))
}


test("the offline walkthrough exports the page after real edits and a repaired QA finding", () =>
  scenario(layouts[0], "offline-export", async (page) => {
    const external = []
    await page.context().route("**/*", (route) => {
      if (new URL(route.request().url()).origin === new URL(baseURL).origin) return route.continue()
      external.push(route.request().url())
      return route.abort()
    })
    const started = performance.now()
    await page.locator("#empty-start-learning").click()
    const panel = walkthrough(page)
    await heading(panel, "Open the sample comic")
    await page.locator("#empty-practice").click()
    await heading(panel, "Create a dialogue box")
    await page.locator("#add-box").click()
    const rect = await page.locator("#stage").boundingBox()
    await page.mouse.move(rect.x + rect.width * .29, rect.y + rect.height * .15)
    await page.mouse.down()
    await page.mouse.move(rect.x + rect.width * .51, rect.y + rect.height * .22, { steps: 5 })
    await page.mouse.up()
    await heading(panel, "Enter the translation")
    await page.locator("#box-text").fill("I see it!")
    await heading(panel, "Adjust the type size")
    await page.locator("#box-size").fill("18")
    await heading(panel, "Check before exporting")
    await page.locator("#check-export").click()
    const board = page.locator("#preflight-dialog")
    await board.waitFor()
    await board.getByRole("button", { name: /Phải đưa chiếc đèn/ }).click()
    await heading(panel, "Fix the overflow")
    await page.locator("#autofit-box").click()
    await heading(panel, "Export a PNG")
    const downloadPromise = page.waitForEvent("download")
    await page.locator("#export-current-png").click()
    const download = await downloadPromise
    assert.equal(download.suggestedFilename(), "nixio-practice-01.png")
    const data = await readFile(await download.path())
    assert.equal(data.subarray(0, 8).toString("hex"), "89504e470d0a1a0a")
    await panel.waitFor({ state: "hidden" })
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("khung-thoai-onboarding")))
    assert.ok(saved.completed.includes("practice-first"))
    assert.equal(saved.current, null)
    console.log(`Offline edit-to-export browser flow: ${Math.round(performance.now() - started)} ms; PNG ${data.length} bytes`)

    const savePracticeCopy = async () => {
      const [copy] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#practice-save-copy").click(),
      ])
      assert.match(copy.suggestedFilename(), /\.khungthoai$/)
      return readProject(new Blob([await readFile(await copy.path())]))
    }
    const editedCopy = await savePracticeCopy()
    assert.ok(editedCopy.pages[0].boxes.some((box) => box.text === "I see it!"))

    const reset = page.waitForEvent("dialog").then((dialog) => dialog.accept())
    await Promise.all([reset, page.locator("#practice-reset").click()])
    const resetCopy = await savePracticeCopy()
    assert.equal(resetCopy.pages[0].boxes.length, editedCopy.pages[0].boxes.length - 1)
    assert.ok(resetCopy.pages[0].boxes.every((box) => box.text !== "I see it!"))
    assert.deepEqual(external, [], "offline lesson must not request external resources")
  }))

test("the first-page walkthrough follows an imported page through editing, save, QA and export", () =>
  scenario(layouts[0], "first-page", async (page) => {
    const center = await learningCenter(page)
    await page.locator("#learning-search").fill("translate your first page")
    await center.getByRole("button", { name: /^Translate your first page/ }).click()
    const panel = walkthrough(page)
    await heading(panel, "Open your first page")
    const png = await page.evaluate(() => {
      const canvas = document.createElement("canvas")
      canvas.width = 500
      canvas.height = 700
      const ctx = canvas.getContext("2d")
      ctx.fillStyle = "white"
      ctx.fillRect(0, 0, 500, 700)
      return canvas.toDataURL().split(",")[1]
    })
    await page.locator("#images").setInputFiles({ name: "first-page.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") })
    await heading(panel, "Create a dialogue box")
    await page.locator("#add-box").click()
    const rect = await page.locator("#stage").boundingBox()
    await page.mouse.move(rect.x + rect.width * .25, rect.y + rect.height * .2)
    await page.mouse.down()
    await page.mouse.move(rect.x + rect.width * .75, rect.y + rect.height * .35, { steps: 5 })
    await page.mouse.up()
    await heading(panel, "Type a translation")
    await page.locator("#box-text").fill("Meet me at the station!")
    await heading(panel, "Adjust the lettering")
    await page.locator("#box-size").fill("18")
    await heading(panel, "Position the box in the bubble")
    await page.locator("#stage").focus()
    await page.keyboard.press("ArrowRight")
    await heading(panel, "Save an editable copy")
    const [project] = await Promise.all([
      page.waitForEvent("download"),
      panel.getByRole("button", { name: "Open control", exact: true }).click(),
    ])
    assert.match(project.suggestedFilename(), /\.khungthoai$/)
    await heading(panel, "Check the page before export")
    await page.locator("#check-export").click()
    await page.locator("#preflight-dialog").waitFor()
    await page.locator("#close-preflight").click()
    await heading(panel, "Export a PNG")
    const [pngDownload] = await Promise.all([
      page.waitForEvent("download"),
      page.locator("#export-current-png").click(),
    ])
    assert.equal(pngDownload.suggestedFilename(), "first-page.png")
    await panel.waitFor({ state: "hidden" })
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("khung-thoai-onboarding")))
    assert.ok(saved.completed.includes("first-page"))

    await page.locator("#box-text").fill("Unsaved translation")
    await page.locator("#menu-help-trigger").click()
    await page.locator("#help-learning").click()
    await center.getByRole("button", { name: "Try the offline practice comic", exact: true }).click()
    await center.getByRole("button", { name: "Try a sample comic", exact: true }).click()
    await page.locator("#status").filter({ hasText: /Practice needs an empty workspace/ }).waitFor({ state: "attached" })
    assert.equal(await page.locator("#practice-bar").isVisible(), false)
    await page.locator("#learning-close").click()
    assert.equal(await page.locator("#box-text").inputValue(), "Unsaved translation")
  }))

test("the contextual editor tip can be opened and dismissed without starting a walkthrough", () =>
  scenario(layouts[0], "context-tip", async (page) => {
    await page.locator("#images").setInputFiles({
      name: "first-page.png", mimeType: "image/png",
      buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK2kAAAAASUVORK5CYII=", "base64"),
    })
    await page.locator("#context-learning").click()
    const center = page.getByRole("dialog", { name: "Learning Center" })
    await center.waitFor()
    await page.locator("#learning-close").click()
    await page.locator("#dismiss-learning-tip").click()
    await page.locator("#context-learning").waitFor({ state: "hidden" })
    assert.equal(await walkthrough(page).count(), 0)
  }))
