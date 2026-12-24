import { readProject } from "../src/project.js"
import { chromium } from "playwright"
import { preview } from "vite"
import { readFile, mkdir } from "node:fs/promises"
import assert from "node:assert/strict"
import { LOCALE_STORAGE_KEY } from "../src/i18n.js"
import { THEME_STORAGE_KEY } from "../src/theme.js"
import { onboardingStorageKey } from "../src/onboarding-progress.js"
import { messages as en } from "../locales/en.js"
import { messages as vi } from "../locales/vi.js"

const server = await preview({ preview: { host: "127.0.0.1", port: 0 } })
const browser = await chromium.launch()
const dir = "artifacts/production"
await mkdir(dir, { recursive: true })
try {
  // A library-only session has no lettering surface. Keep its status intact
  // until the user returns to the editor, where a restore failure is actionable.
  const library = await browser.newPage()
  try {
    await library.addInitScript(key => {
      localStorage.setItem(key, JSON.stringify({ version: 1, tips: false }))
      Object.defineProperty(globalThis, "indexedDB", { value: undefined, configurable: true })
    }, onboardingStorageKey)
    await library.goto(server.resolvedUrls.local[0] + "#library")
    await library.locator("#catalog-file").setInputFiles("test/visual/catalog.json")
    await library.locator("#catalog-results button").first().click()
    assert.equal(await library.locator("#status").textContent(), "Sẵn sàng.")
    await library.evaluate(() => { location.hash = "editor" })
    await library.locator("#status[data-error]").filter({ hasText: vi["prod.restoreFont"] }).waitFor()
    console.log("Font storage failure deferred until the editor opens")
  } finally { await library.close() }
  for (const [width,height] of [[1100,700],[1280,800],[1366,768],[1920,1080]]) {
    for (const theme of ["light","dark","system"]) {
      const locale = theme === "system" ? "ja" : theme === "light" ? "vi" : "en"
      const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" })
      const page = await context.newPage()
      page.setDefaultTimeout(6000)
      const errors = []
      page.on("pageerror", e => { console.error(e.message); errors.push(e.message) })
      page.on("dialog", d => d.accept())
      await page.addInitScript(([l, t, locale, theme]) => {
        localStorage.setItem(l, locale)
        localStorage.setItem(t, theme)
      }, [LOCALE_STORAGE_KEY, THEME_STORAGE_KEY, locale, theme])
      try {
        await page.goto(server.resolvedUrls.local[0])
        await page.locator("#empty-start-learning").waitFor()
        const png = await page.evaluate(() => {
          const canvas = document.createElement("canvas")
          canvas.width = 500
          canvas.height = 700
          const ctx = canvas.getContext("2d")
          ctx.fillStyle = "white"
          ctx.fillRect(0,0,500,700)
          ctx.strokeRect(16,16,468,660)
          ctx.beginPath()
          ctx.ellipse(250,190,166,88,0,0,Math.PI*2)
          ctx.stroke()
          return canvas.toDataURL().split(",")[1]
        })
        await page.locator("#images").setInputFiles({ name: "proof.png", mimeType: "image/png", buffer: Buffer.from(png,"base64") })
        await page.locator("#add-box").click()
        const rect = await page.locator("#stage").boundingBox()
        await page.mouse.move(rect.x + rect.width*.26, rect.y + rect.height*.2)
        await page.mouse.down()
        await page.mouse.move(rect.x + rect.width*.72, rect.y + rect.height*.34, { steps: 4 })
        await page.mouse.up()
        await page.locator("#box-text").fill("Xin chào · こんにちは")
        await page.locator("#menu-file-trigger").click()
        await page.locator("#chapter-production").click()
        const modal = page.locator(".production")
        await modal.waitFor()
        const button = name => modal.getByRole("button", { name, exact: true })
        const select = key => modal.locator("[data-view=" + key + "]").click()
        const upload = async (label, file) => {
          const event = page.waitForEvent("filechooser")
          await button(label).click()
          await (await event).setFiles(file)
        }
        const download = async label => {
          const event = page.waitForEvent("download", { timeout: 10000 })
          await button(label).click()
          return (await event).path()
        }
        for (const key of ["flow","series","sync","proof","pack"]) {
          await select(key)
          const section = modal.locator(".prod-body")
          await section.locator("button").first().waitFor()
          if (key === "proof") await modal.locator(".prod-preview canvas").waitFor()
          if (key === "pack") await modal.locator("select").waitFor()
          if (width === 1100 || (width === 1366 && theme === "dark")) {
            await page.screenshot({ path: dir + "/" + key + "-" + width + "-" + theme + ".png" })
          }
          assert.ok(await modal.evaluate(d => d.scrollWidth <= d.clientWidth + 1))
          assert.ok(await section.evaluate(d => d.scrollWidth <= d.clientWidth + 1))
          assert.ok(!(await section.innerText()).includes("prod."))
          if (width !== 1100 || theme !== "dark") continue
          assert.equal(await modal.locator("nav [aria-pressed=true]").getAttribute("data-view"), key)
          if (key === "flow") {
            await modal.locator("select").first().selectOption("3")
            await modal.getByLabel("Translate changed boxes").uncheck()
            await button("Start").click()
            await button("Approve and continue?").waitFor()
            await modal.locator(".prod-section").getByRole("button", { name: "Pause" }).click()
            await button("Resume").waitFor()
            assert.ok(await modal.locator("select").first().isDisabled())
            await page.keyboard.press("Escape")
            await modal.waitFor({ state: "hidden" })
            const saved = page.waitForEvent("download")
            await page.locator("#menu-file-trigger").click()
            await page.locator("#save-project").click()
            const project = await readFile(await (await saved).path())
            await page.reload()
            await page.locator("#empty-start-learning").waitFor()
            await page.locator("#project-file").setInputFiles({
              name: "paused.khungthoai", mimeType: "application/octet-stream", buffer: project,
            })
            await page.locator("#stage").waitFor()
            await page.locator("#menu-file-trigger").click()
            await page.locator("#chapter-production").click()
            await button("Recover workflow").click()
            await button("Resume").click()
            await button("Approve and continue?").click()
            await modal.locator("footer").filter({ hasText: "Done" }).waitFor()
            await modal.locator("select").first().selectOption("3")
            await button("Start").click()
            await button("Approve and continue?").waitFor()
            await button("Cancel").click()
            await modal.locator("footer").filter({ hasText: "Cancelled" }).waitFor()
            assert.equal(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("nixio.workflow.")).length), 0)
            await modal.locator("select").first().selectOption("3")
            await modal.getByLabel("Translation calls").fill("0")
            await button("Start").click()
            await button("Approve and continue?").click()
            await modal.locator("footer").filter({ hasText: "Limit reached" }).waitFor()
            await button("Skip step on page").click()
            await button("Resume").click()
            await modal.locator("footer").filter({ hasText: "Done" }).waitFor()
            await modal.locator("select").first().selectOption("4")
            await modal.getByLabel("Detect bubbles").uncheck()
            await modal.getByLabel("Preflight").check()
            await modal.getByLabel("Export ZIP with profile").check()
            const chapter = await readFile(await download("Start"))
            assert.equal(chapter.readUInt32LE(0), 0x04034b50)
            await modal.locator("footer").filter({ hasText: "Done" }).waitFor()
          }
          if (key === "series") {
            await modal.getByLabel("Name", { exact: true }).fill("Example")
            // Fail only the second write, then retry on the same form.
            await page.evaluate(() => {
              const write = Storage.prototype.setItem
              Storage.prototype.setItem = function (key, value) {
                if (key.startsWith("nixio.chapter.1.")) {
                  Storage.prototype.setItem = write
                  throw new DOMException("quota", "QuotaExceededError")
                }
                return write.call(this, key, value)
              }
            })
            await button("Save and link chapter").click()
            await modal.locator("footer").filter({ hasText: en["prod.storage"] }).waitFor()
            await button("Save and link chapter").click()
            await modal.locator("footer").filter({ hasText: "Done" }).waitFor()
            // A duplicate of an imported profile has a fresh ID and no stored revision yet.
            const profile = JSON.parse(await readFile(await download("Export"), "utf8"))
            await upload("Import", { name: "series.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(profile)) })
            await button("Duplicate").click()
            await modal.getByLabel("Name", { exact: true }).fill("Copy")
            await button("Save").click()
            await modal.locator("footer").filter({ hasText: "Done" }).waitFor()
            const profiles = await page.evaluate(() => Object.keys(localStorage)
              .filter(k => k.startsWith("nixio.series.1.")).map(k => JSON.parse(localStorage.getItem(k))))
            assert.equal(profiles.length, 2)
            assert.equal(profiles.find(p => p.id === profile.id).title, "Example")
            assert.equal(profiles.find(p => p.id !== profile.id).title, "Copy")
            const other = await context.newPage()
            try {
              await other.goto(server.resolvedUrls.local[0])
              const editNotes = notes => other.evaluate(([id, text]) => {
                const key = "nixio.series.1." + id
                const item = JSON.parse(localStorage.getItem(key))
                localStorage.setItem(key, JSON.stringify({ ...item, notes: text }))
              }, [profile.id, notes])
              const picker = section.locator("select").first()
              const linkedId = await picker.inputValue()
              assert.equal(linkedId, profile.id)
              await picker.selectOption("")
              await editNotes("revision B")
              await picker.selectOption(linkedId)
              assert.equal(await modal.getByLabel("Translator notes").inputValue(), "revision B")
              await editNotes("revision C")
              await button("Save").click()
              await modal.locator("footer").filter({ hasText: en["prod.stale"] }).waitFor()
              await select("flow")
              await modal.locator("select").first().selectOption("3")
              await button("Start").click()
              await button("Approve and continue?").waitFor()
              const checkpoint = () => page.evaluate(() => localStorage.getItem(
                Object.keys(localStorage).find(k => k.startsWith("nixio.workflow.1."))))
              const pending = await checkpoint()
              assert.ok(pending)
              await editNotes("revision D")
              await button("Approve and continue?").click()
              await modal.locator("footer").filter({ hasText: en["prod.stale"] }).waitFor()
              assert.equal(await checkpoint(), pending)
              await button("Cancel").click()
              await modal.locator("footer").filter({ hasText: "Cancelled" }).waitFor()
            } finally { await other.close() }
          }
          if (key === "sync") {
            const data = JSON.parse(await readFile(await download("Export JSON"), "utf8"))
            assert.equal(data.rows.length, 1)
            // A per-line decision wins over an earlier checkmark. Exercise
            // both decisions through import, bulk acceptance, export and undo.
            for (const keep of [true, false]) {
              const source = data.rows[0]
              const added = { ...source, id: crypto.randomUUID(), base: "", revision: "", order: 2, text: "New line B" }
              const edit = { ...data, rows: [{ ...source, text: "Incoming A" }, added] }
              await upload("Import", { name: "batch.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(edit)) })
              const check = modal.getByRole("checkbox", { name: "Select line" })
              const picker = section.getByRole("combobox")
              await check.check()
              if (!keep) await section.getByRole("textbox").fill("Manual A")
              await button(keep ? "Keep local" : "Use manual edit").click()
              assert.equal(await picker.inputValue(), "1")
              await check.check()
              await button("Accept selected").click()
              const apply = section.getByRole("button", { name: /^Apply / })
              assert.ok((await apply.textContent()).includes(keep ? "(1)" : "(2)"))
              await picker.selectOption("0")
              assert.match(await picker.locator("option:checked").textContent(), /^✓ /)
              assert.ok(await check.isDisabled())
              assert.ok(!await check.isChecked())
              assert.ok(await button("Accept incoming").isEnabled())
              await apply.click()
              const after = JSON.parse(await readFile(await download("Export JSON"), "utf8"))
              assert.deepEqual(after.rows.map(r => [r.id, r.text]), [
                [source.id, keep ? source.text : "Manual A"], [added.id, added.text],
              ])
              await page.keyboard.press("Escape")
              await modal.waitFor({ state: "hidden" })
              await page.locator("#undo").click()
              await page.locator("#menu-file-trigger").click()
              await page.locator("#chapter-production").click()
              await select("sync")
              const undone = JSON.parse(await readFile(await download("Export JSON"), "utf8"))
              assert.deepEqual(undone, data)
            }
            data.rows[0].text = "Revised 👋"
            await upload("Import", { name: "sync.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(data)) })
            await button("Accept nonconflicting edits").click()
            await modal.getByRole("button", { name: /Apply \(1\)/ }).click()
            await modal.locator("footer").filter({ hasText: "Done" }).waitFor()
            // Turn the box into an empty placement slot and add an unanchored
            // page line. Its exchange identity must follow it onto the page.
            const incoming = JSON.parse(await readFile(await download("Export JSON"), "utf8"))
            const queued = { ...incoming.rows[0], id: crypto.randomUUID(), base: "", revision: "", order: 2, notes: "letterer" }
            incoming.rows[0].text = ""
            incoming.rows.push(queued)
            await upload("Import", { name: "new.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(incoming)) })
            await button("Accept incoming").click()
            await button("Accept incoming").click()
            await modal.getByRole("button", { name: /Apply \(2\)/ }).click()
            await select("flow")
            await modal.locator("select").first().selectOption("4")
            await modal.getByLabel("Detect bubbles").uncheck()
            await button("Start").click()
            await modal.locator("footer").filter({ hasText: "Done" }).waitFor()
            await select("sync")
            const placed = JSON.parse(await readFile(await download("Export JSON"), "utf8"))
            assert.equal(placed.rows.length, 1)
            assert.equal(placed.rows[0].id, queued.id)
            assert.equal(placed.rows[0].notes, queued.notes)
          }
          if (key === "proof") {
            await modal.getByLabel("Safe margins").check()
            await modal.getByLabel("Source image").check()
            await button("Show on canvas").click()
            await page.locator("#overlays .prod-overlay").first().waitFor()
            await page.locator("#menu-file-trigger").click()
            await page.locator("#chapter-production").click()
            await modal.waitFor()
          }
          if (key === "pack") {
            await modal.getByLabel("Nixio bundled fonts and OFL licenses").check()
            const file = await download("Export ZIP")
            await upload("Verify ZIP", { name: "package.zip", mimeType: "application/zip", buffer: await readFile(file) })
            await button("Open as new copy").waitFor()
            await button("Open as new copy").click()
            await modal.locator("footer").filter({ hasText: "Save the project" }).waitFor()
            await page.keyboard.press("Escape")
            await modal.waitFor({ state: "hidden" })
            const saved = page.waitForEvent("download")
            await page.locator("#menu-file-trigger").click()
            await page.locator("#save-project").click()
            await saved
            await page.locator("#menu-file-trigger").click()
            await page.locator("#chapter-production").click()
            await upload("Verify ZIP", { name: "package.zip", mimeType: "application/zip", buffer: await readFile(file) })
            await button("Open as new copy").click()
            await modal.waitFor({ state: "hidden" })
            await page.locator("#menu-file-trigger").click()
            await page.locator("#chapter-production").click()
            await select("sync")
            const copied = JSON.parse(await readFile(await download("Export JSON"), "utf8"))
            assert.equal(copied.rows[0].text, "Revised 👋")
            assert.notEqual(copied.project, (await readProject(new Blob([await readFile(await (await saved).path())]))).projectId)
          }
        }
        await page.keyboard.press("Escape")
        await modal.waitFor({ state: "hidden" })
        assert.deepEqual(errors, [])
        console.log(width, height, theme, locale, "ok")
      } catch (error) {
        console.error((await page.locator(".production footer").allTextContents()).join(" "))
        await page.screenshot({ path: dir + "/failure.png" })
        throw error
      } finally { await context.close() }
    }
  }
} finally {
  await browser.close()
  await server.close()
}
