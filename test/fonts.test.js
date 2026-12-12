import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import test from "node:test"

import {
  allFonts,
  auditPagesFonts,
  builtInFonts,
  bundledFonts,
  ensureBundledFonts,
  FONT_STATES,
  fontStatus,
  fontsStartupPending,
  loadCustomFont,
  psdFontName,
  registerFontName,
  resetFontTrackingForTests,
  restoreCustomFonts,
  waitForStartupFonts,
} from "../src/fonts.js"

function withMockFontRuntime(impl, run) {
  const previousDocument = globalThis.document
  const previousFontFace = globalThis.FontFace
  const added = []
  globalThis.document = {
    fonts: {
      add(face) { added.push(face) },
      load: impl.load ?? (async () => []),
      [Symbol.iterator]: function* () {
        yield* added
      },
    },
  }
  globalThis.FontFace = impl.FontFace
  return Promise.resolve()
    .then(() => run(added))
    .finally(() => {
      globalThis.document = previousDocument
      globalThis.FontFace = previousFontFace
      resetFontTrackingForTests()
    })
}

function fakeFontFile(name, bytes = [1, 2, 3, 4]) {
  const data = new Uint8Array(bytes)
  return {
    name,
    size: data.byteLength,
    async arrayBuffer() { return data.buffer.slice(0) },
  }
}

test("bundled lettering fonts join the picker without becoming custom imports", () => {
  assert.deepEqual(bundledFonts, ["Baloo 2", "Patrick Hand", "Mali", "Be Vietnam Pro"])
  for (const family of bundledFonts) {
    assert.ok(allFonts().includes(family), `${family} is offered`)
    assert.equal(registerFontName(family), family)
    assert.ok(psdFontName(family), `${family} has a PSD name`)
  }
  assert.equal(psdFontName("Baloo 2"), "Baloo2")
  assert.equal(psdFontName("Be Vietnam Pro"), "BeVietnamPro")
})

test("every bundled family ships @font-face subsets and its OFL license text", () => {
  const css = readFileSync(new URL("../src/style.css", import.meta.url), "utf8")
  for (const family of bundledFonts) {
    assert.ok(css.includes(`font-family: "${family}"`), `${family} has @font-face rules`)
  }
  // Each family ships latin, latin-ext and vietnamese subsets (the Vietnamese range
  // U+1EA0-U+1EF9 must be among the declared unicode-ranges).
  const assets = readdirSync(new URL("../src/assets/fonts/", import.meta.url))
  for (const slug of ["baloo-2", "patrick-hand", "mali", "be-vietnam-pro"]) {
    for (const subset of ["latin", "latin-ext", "vietnamese"]) {
      assert.ok(
        assets.some((name) => name.startsWith(`${slug}-`) && name.endsWith(`-${subset}.woff2`)),
        `${slug} ${subset} subset present`,
      )
    }
  }
  assert.ok(css.includes("U+1EA0-1EF9"), "the Vietnamese precomposed range is declared")
  for (const license of ["baloo2", "patrickhand", "mali", "bevietnampro"]) {
    const text = readFileSync(new URL(`../src/assets/fonts/${license}-OFL.txt`, import.meta.url), "utf8")
    assert.ok(text.includes("SIL Open Font License"), `${license} ships the OFL text`)
  }
})

test("referenced project fonts stay distinct from machine availability and system fonts stay unverified", () => {
  resetFontTrackingForTests()
  registerFontName("Manga Hand")
  assert.ok(allFonts().includes("Manga Hand"), "referenced name still appears in picker")
  const custom = fontStatus("Manga Hand")
  assert.equal(custom.state, FONT_STATES.MISSING)
  assert.equal(custom.fallback, true)

  for (const family of builtInFonts) {
    const status = fontStatus(family)
    assert.equal(status.state, FONT_STATES.SYSTEM_UNVERIFIED)
    assert.equal(status.fallback, false)
  }
  resetFontTrackingForTests()
})

test("loadCustomFont supports reloading under the project's target family and only marks loaded after FontFace succeeds", async () => {
  resetFontTrackingForTests()
  let resolveLoad
  let notifyStarted
  let loadStarted
  let mode = "resolve"
  await withMockFontRuntime({
    FontFace: class {
      constructor(family, source) {
        this.family = family
        this.source = source
        this.status = "loading"
      }
      load() {
        return new Promise((resolve, reject) => {
          resolveLoad = () => {
            this.status = "loaded"
            resolve(this)
          }
          notifyStarted?.()
          if (mode === "immediate-reject") {
            this.status = "error"
            reject(new Error("corrupt font"))
          }
        })
      }
    },
  }, async (added) => {
    registerFontName("Project Comic")
    assert.equal(fontStatus("Project Comic").state, FONT_STATES.MISSING)

    // A corrupt file must not mark the font as loaded and records the failure state.
    mode = "immediate-reject"
    await assert.rejects(
      () => loadCustomFont(fakeFontFile("broken-name.ttf"), { family: "Project Comic" }),
      (error) => error.code === "FONT_LOAD_FAILED",
    )
    assert.equal(fontStatus("Project Comic").state, FONT_STATES.FAILED)
    assert.equal(fontStatus("Project Comic").fallback, true)
    assert.equal(added.length, 0)

    // A valid reload with a different filename stays loading until FontFace.load() settles.
    mode = "manual"
    loadStarted = new Promise((resolve) => { notifyStarted = resolve })
    const pending = loadCustomFont(fakeFontFile("completely-different-filename.woff2"), { family: "Project Comic" })
    assert.equal(fontStatus("Project Comic").state, FONT_STATES.LOADING)
    assert.equal(fontStatus("Project Comic").loading, true)
    assert.equal(fontStatus("Project Comic").fallback, false)
    await loadStarted
    resolveLoad()
    const family = await pending
    assert.equal(family, "Project Comic")
    assert.equal(added.length, 1)
    assert.equal(added[0].family, "Project Comic")
    assert.equal(fontStatus("Project Comic").state, FONT_STATES.LOADED)
    assert.equal(fontStatus("Project Comic").fallback, false)
  })
})

test("bundled font loading waits before concluding and distinguishes loaded from failed bundled faces", async () => {
  resetFontTrackingForTests()
  let releaseLoad
  const gate = new Promise((resolve) => { releaseLoad = resolve })
  await withMockFontRuntime({
    FontFace: class {},
    load: async (face) => {
      await gate
      if (face.includes("Mali")) throw new Error("missing subset")
      return [{ family: face, status: "loaded" }]
    },
  }, async () => {
    assert.equal(fontStatus("Baloo 2").state, FONT_STATES.LOADING, "browser bundled fonts wait before concluding")
    const startup = ensureBundledFonts()
    assert.equal(fontsStartupPending(), true)
    assert.equal(fontStatus("Baloo 2").state, FONT_STATES.LOADING)
    assert.equal(fontStatus("Mali").state, FONT_STATES.LOADING)

    const waiter = waitForStartupFonts()
    releaseLoad()
    await Promise.all([startup, waiter])

    assert.equal(fontsStartupPending(), false)
    assert.equal(fontStatus("Baloo 2").state, FONT_STATES.LOADED)
    assert.equal(fontStatus("Mali").state, FONT_STATES.FAILED)
    assert.equal(fontStatus("Mali").fallback, true)
  })
})

test("restoreCustomFonts keeps custom fonts loading until startup restore finishes", async () => {
  resetFontTrackingForTests()
  await withMockFontRuntime({
    FontFace: class {
      constructor(family) { this.family = family }
      async load() { return this }
    },
  }, async () => {
    registerFontName("Restored Sans")
    const restore = restoreCustomFonts()
    assert.equal(fontsStartupPending(), true)
    assert.equal(fontStatus("Restored Sans").state, FONT_STATES.LOADING)
    await waitForStartupFonts()
    await restore
    assert.equal(fontsStartupPending(), false)
    assert.equal(fontStatus("Restored Sans").state, FONT_STATES.MISSING)
  })
})

test("auditPagesFonts groups warnings by font with affected page/box counts and respects visible text layers", () => {
  resetFontTrackingForTests()
  const page1 = {
    id: "p1",
    name: "01.png",
    boxes: [
      { id: "b1", font: "Hand Comic", text: "Một" },
      { id: "b2", font: "Hand Comic", text: "Hai" },
      { id: "b3", font: "Arial", text: "Ba" },
    ],
  }
  const page2 = {
    id: "p2",
    name: "02.png",
    boxes: [
      { id: "b4", font: "Hand Comic", text: "Bốn" },
    ],
    layers: [{ id: "layer-text", kind: "text", name: "Lớp chữ", visible: false, opacity: 1 }],
  }
  const page3 = {
    id: "p3",
    name: "03.png",
    boxes: [{ id: "b5", font: "Arial", text: "Năm" }],
  }

  const allAudit = auditPagesFonts([page1, page2, page3])
  assert.equal(allAudit.fallback.length, 1)
  assert.equal(allAudit.fallback[0].family, "Hand Comic")
  assert.equal(allAudit.fallback[0].pageCount, 2)
  assert.equal(allAudit.fallback[0].boxCount, 3)
  assert.equal(allAudit.fallback[0].firstPage, page1)
  assert.equal(allAudit.fallback[0].firstBox, page1.boxes[0])
  assert.equal(allAudit.unverified.length, 1)
  assert.equal(allAudit.unverified[0].family, "Arial")

  // Export mode skips pages whose text layer is hidden.
  const visibleAudit = auditPagesFonts([page1, page2], { onlyVisibleText: true })
  assert.equal(visibleAudit.fallback[0].pageCount, 1)
  assert.equal(visibleAudit.fallback[0].boxCount, 2)

  // Auditing only an unaffected page reports zero fallback warnings.
  const cleanAudit = auditPagesFonts([page3], { onlyVisibleText: true })
  assert.equal(cleanAudit.fallback.length, 0)
  assert.equal(cleanAudit.hasTextBoxes, true)
  resetFontTrackingForTests()
})
