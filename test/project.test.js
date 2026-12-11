import assert from "node:assert/strict"
import test from "node:test"
import { readProject, writeProject } from "../src/project.js"
import { recordBoxTranslation, staleBoxes } from "../src/incremental-translation.js"

function sampleProject() {
  const rect = { x: .1, y: .2, w: .5, h: .3 }
  return {
    pages: [
      {
        file: new File([Uint8Array.of(1, 2, 3)], "trang trùng tên.png"),
        name: "trang trùng tên.png",
        boxes: [{
          ...rect, text: "Chào bạn!\nHẹn gặp lại.", size: 24, font: "Georgia", color: "#102030",
          align: "right", rotation: -30, fill: false, cleanup: true,
          originalBox: { ...rect, x: 0 },
        }],
        unplaced: [{ id: "B2", text: "Chưa đặt", source: "未配置", box: null }],
        translationContext: { signature: "settings", lines: [{ source: "未配置", text: "Chưa đặt" }] },
      },
      {
        file: new File([Uint8Array.of(4, 5)], "trang trùng tên.png", { type: "image/webp" }),
        name: "trang trùng tên.png", boxes: [], unplaced: [],
      },
    ],
    queue: ["Không tìm được trang"],
    settings: {
      "script-text": "Trang 1\nChào bạn!",
      direction: "ltr",
      "gemini-model": "auto",
      "source-language": "Japanese",
      "target-language": "Vietnamese",
      "translation-notes": "Giữ nguyên tên riêng",
      "translation-glossary": "",
      "export-profile": "tapas",
      "gemini-key": "never-store-this-key",
    },
    currentPage: 1,
    fit: false,
  }
}

test("project round-trip keeps edit state and original bytes in page order without saving the API key", async () => {
  const project = sampleProject()
  const file = writeProject(project)
  assert.ok(!(await file.text()).includes(project.settings["gemini-key"]))
  const opened = await readProject(file)
  const { "gemini-key": unused, ...settings } = project.settings
  assert.deepEqual(opened.settings, settings)
  assert.deepEqual(opened.queue, project.queue)
  assert.equal(opened.currentPage, 1)
  assert.equal(opened.fit, false)
  assert.deepEqual(opened.pages[0].boxes, project.pages[0].boxes)
  assert.deepEqual(opened.pages[0].unplaced, project.pages[0].unplaced)
  assert.deepEqual(opened.pages[0].translationContext, project.pages[0].translationContext)
  for (const [index, page] of opened.pages.entries()) {
    assert.equal(page.file.name, project.pages[index].file.name)
    assert.equal(page.file.type, index === 0 ? "image/png" : "image/webp")
    assert.deepEqual(await page.file.bytes(), await project.pages[index].file.bytes())
  }
})

test("a reopened project keeps page names and rewrites byte-for-byte", async () => {
  const project = sampleProject()
  const bytes = await writeProject(project).arrayBuffer()
  const opened = await readProject(new File([bytes], "chapter"))
  assert.deepEqual(opened.pages.map((page) => page.name), project.pages.map((page) => page.name))
  const rewritten = await writeProject(opened).arrayBuffer()
  assert.deepEqual(new Uint8Array(rewritten), new Uint8Array(bytes))
})

test("a script-only project round-trips without a selected page", async () => {
  const project = { ...sampleProject(), pages: [], currentPage: -1 }
  const opened = await readProject(writeProject(project))
  assert.deepEqual(opened.pages, [])
  assert.equal(opened.currentPage, -1)
  assert.equal(opened.settings["script-text"], project.settings["script-text"])
})

test("project reader rejects unknown versions, malformed metadata and incomplete image payloads", async () => {
  const file = writeProject(sampleProject())
  await assert.rejects(readProject(await patchManifest(file, (metadata) => { metadata.version = 9 })), /Phiên bản/)
  await assert.rejects(readProject(await patchManifest(file, (metadata) => { metadata.currentPage = 2 })), /không hợp lệ/)
  await assert.rejects(readProject(await patchManifest(file, (metadata) => { metadata.pages[0].boxes[0].rotation = 999 })), /không hợp lệ/)
  await assert.rejects(readProject(file.slice(0, -1)), /không hợp lệ/)
  await assert.rejects(readProject(new Blob([file, "trailing bytes"])), /không hợp lệ/)
  await assert.rejects(readProject(new Blob(["not a project"])), /không hợp lệ/)
})

// The header stores the manifest length as raw bytes, so editing the manifest text in place only
// survives while those bytes happen to be ASCII. Patch the manifest and rebuild the header.
async function patchManifest(file, mutate) {
  const headerSize = 15
  const length = new DataView(await file.slice(0, headerSize).arrayBuffer()).getUint32(11, true)
  const metadata = JSON.parse(await file.slice(headerSize, headerSize + length).text())
  mutate(metadata)
  const manifest = new TextEncoder().encode(JSON.stringify(metadata))
  const header = new Uint8Array(await file.slice(0, headerSize).arrayBuffer())
  new DataView(header.buffer).setUint32(11, manifest.length, true)
  return new Blob([header, manifest, file.slice(headerSize + length)])
}

test("version 2 persists independent cleanup strokes, presets and interrupted translation jobs", async () => {
  const project = sampleProject()
  const box = project.pages[0].boxes[0]
  box.cleanupRect = { x: .2, y: .2, w: .3, h: .4 }
  box.cleanupExpand = -2
  box.cleanupStrokes = [{ mode: "erase", size: .05, points: [{ x: .25, y: .3 }, { x: .3, y: .35 }] }]
  project.presets = [{ name: "Thoại", style: { size: box.size, font: box.font, color: box.color, align: box.align, rotation: box.rotation, fill: box.fill } }]
  project.pages[0].translationJob = { kind: "translate", signature: "saved", state: "running" }
  const opened = await readProject(writeProject(project))
  assert.deepEqual(opened.pages[0].boxes[0], box)
  assert.deepEqual(opened.presets, project.presets)
  assert.equal(opened.pages[0].translationJob.state, "pending")
})

test("cleanup feather and wand strokes round-trip, while old boxes stay free of them", async () => {
  const project = sampleProject()
  const box = project.pages[0].boxes[0]
  const plain = await readProject(writeProject(project))
  assert.equal("cleanupFeather" in plain.pages[0].boxes[0], false)
  box.cleanupFeather = 12
  box.cleanupStrokes = [{ mode: "erase", size: .01, points: [{ x: .3, y: .4 }], wand: { tolerance: 40, contiguous: false, invert: true } }]
  const opened = await readProject(writeProject(project))
  assert.equal(opened.pages[0].boxes[0].cleanupFeather, 12)
  assert.deepEqual(opened.pages[0].boxes[0].cleanupStrokes, box.cleanupStrokes)
  box.cleanupFeather = 0
  const zero = await readProject(writeProject(project))
  assert.equal("cleanupFeather" in zero.pages[0].boxes[0], false)
})

test("cleanup feather and wand settings outside their bounds make the project invalid", () => {
  for (const feather of [-1, 33, 1.5, "4"]) {
    const project = sampleProject()
    project.pages[0].boxes[0].cleanupFeather = feather
    assert.throws(() => writeProject(project), `feather ${feather}`)
  }
  for (const wand of [{ tolerance: 256, contiguous: true }, { tolerance: -1, contiguous: true }, { tolerance: 1.5, contiguous: true }, { tolerance: 10 }, { tolerance: 10, contiguous: true, invert: "true" }, null]) {
    const project = sampleProject()
    project.pages[0].boxes[0].cleanupStrokes = [{ mode: "erase", size: .01, points: [{ x: .3, y: .4 }], wand }]
    assert.throws(() => writeProject(project))
  }
})

test("a box stamp is saved, so a reopened project knows which boxes are stale", async () => {
  const project = sampleProject()
  const settings = {
    provider: "gemini", model: "auto", source: "Japanese", target: "Vietnamese",
    notes: "", direction: "ltr", glossary: "先生 = thầy",
  }
  const box = project.pages[0].boxes[0]
  box.text = "Chào bạn!"
  recordBoxTranslation(box, { source: "こんにちは、先生", settings, page: project.pages[0] })
  const opened = await readProject(writeProject(project))
  assert.deepEqual(opened.pages[0].boxes[0].translationStamp, box.translationStamp)
  assert.deepEqual(opened.pages[0].boxes[0].translationStamp.terms, [["先生", "thầy"]])
  assert.deepEqual(staleBoxes(opened.pages[0], settings), [])
  assert.deepEqual(staleBoxes(opened.pages[0], { ...settings, glossary: "先生 = thầy giáo" }).map(({ text }) => text), ["Chào bạn!"])
  // A project saved without stamps — another build, another machine — has nothing to compare.
  delete opened.pages[0].boxes[0].translationStamp
  assert.equal(staleBoxes(opened.pages[0], settings).length, 1)
})

test("a malformed box stamp cannot be saved", () => {
  const project = sampleProject()
  project.pages[0].boxes[0].translationStamp = { hash: "không phải hex", source: "", output: "", terms: [] }
  assert.throws(() => writeProject(project), /không hợp lệ/)
})

test("version 1 projects open with empty presets, a default profile and an empty glossary", async () => {
  const project = sampleProject()
  const file = writeProject(project)
  const headerSize = 15
  const length = new DataView(await file.slice(0, headerSize).arrayBuffer()).getUint32(11, true)
  const metadata = JSON.parse(await file.slice(headerSize, headerSize + length).text())
  metadata.version = 1
  delete metadata.presets
  delete metadata.settings["translation-glossary"]
  delete metadata.settings["export-profile"]
  const manifest = new TextEncoder().encode(JSON.stringify(metadata))
  const header = new Uint8Array(await file.slice(0, headerSize).arrayBuffer())
  new DataView(header.buffer).setUint32(11, manifest.length, true)
  const oldFile = new Blob([header, manifest, file.slice(headerSize + length)])
  const opened = await readProject(oldFile)
  assert.equal(opened.settings["translation-glossary"], "")
  // A file that predates export profiles opens with the original-size profile, never a missing one.
  assert.equal(opened.settings["export-profile"], "goc")
  assert.deepEqual(opened.presets, [])
  assert.equal(opened.pages[0].boxes[0].text, project.pages[0].boxes[0].text)
})

test("invalid masks and preset styles cannot be saved", () => {
  const project = sampleProject()
  project.pages[0].boxes[0].cleanupStrokes = [{ mode: "erase", size: .1, points: [] }]
  assert.throws(() => writeProject(project), /không hợp lệ/)
  delete project.pages[0].boxes[0].cleanupStrokes
  project.presets = [{ name: "Broken", style: { ...project.pages[0].boxes[0], size: -2 } }]
  assert.throws(() => writeProject(project), /không hợp lệ/)
})

test("version 2 persists rich typography styles, shadow, custom font names and retouch strokes", async () => {
  const project = sampleProject()
  Object.assign(project.pages[0].boxes[0], {
    font: "Comic Neue",
    bold: true,
    italic: true,
    uppercase: true,
    vertical: true,
    lineHeight: 1.4,
    strokeWidth: 3,
    strokeColor: "#00ffaa",
    shadowBlur: 6,
    shadowColor: "#222222",
    fillColor: "#111111",
    fillShape: "ellipse",
  })
  project.pages[0].retouchStrokes = [
    { mode: "paint", size: .04, color: "#eeeeee", opacity: .8, points: [{ x: .1, y: .1 }, { x: .2, y: .2 }] },
    { mode: "clone", size: .06, offsetX: -.05, offsetY: .05, points: [{ x: .4, y: .4 }] },
    { mode: "inpaint", size: .05, points: [{ x: .5, y: .5 }, { x: .55, y: .52 }] },
  ]
  const opened = await readProject(writeProject(project))
  assert.deepEqual(opened.pages[0].boxes[0], project.pages[0].boxes[0])
  assert.deepEqual(opened.pages[0].retouchStrokes, project.pages[0].retouchStrokes)
})

test("balloon shapes round-trip with their tails and claim manifest version 6", async () => {
  const project = sampleProject()
  Object.assign(project.pages[0].boxes[0], {
    fill: true, fillShape: "speech", tailX: 25, tailY: 110, fillColor: "#fff8e6",
  })
  project.pages[1].boxes = [{
    x: .2, y: .3, w: .4, h: .25, text: "Mơ màng…", size: 20, font: "Georgia", color: "#202020",
    align: "center", rotation: 0, fill: true, fillShape: "thought", cleanup: false,
  }]
  const file = writeProject(project)
  assert.equal((await readManifest(file)).manifest.version, 6)
  const opened = await readProject(file)
  assert.deepEqual(opened.pages[0].boxes[0], project.pages[0].boxes[0])
  // A thought box saved without explicit tails reopens with the thought defaults written out.
  assert.equal(opened.pages[1].boxes[0].fillShape, "thought")
  assert.equal(opened.pages[1].boxes[0].tailX, -30)
  assert.equal(opened.pages[1].boxes[0].tailY, 135)
  // A shout balloon carries no tail fields in the manifest.
  project.pages[0].boxes[0].fillShape = "shout"
  delete project.pages[0].boxes[0].tailX
  delete project.pages[0].boxes[0].tailY
  const shouted = await readProject(writeProject(project))
  assert.equal(shouted.pages[0].boxes[0].fillShape, "shout")
  assert.equal("tailX" in shouted.pages[0].boxes[0], false)
})

test("a renamed-down manifest claiming an older version cannot smuggle in a balloon shape", async () => {
  const project = sampleProject()
  Object.assign(project.pages[0].boxes[0], { fill: true, fillShape: "speech", tailX: 0, tailY: 95 })
  const file = writeProject(project)
  const downgraded = await rewriteManifest(file, (manifest) => { manifest.version = 5 })
  await assert.rejects(readProject(downgraded), /không hợp lệ/)
  const badTail = await rewriteManifest(file, (manifest) => { manifest.pages[0].boxes[0].tailY = 301 })
  await assert.rejects(readProject(badTail), /không hợp lệ/)
})

test("portable projects retain their recovery identity while older projects can omit it", async () => {
  const project = sampleProject()
  project.projectId = "d26b25ce-44de-4fcb-a04a-9c63d471527a"
  assert.equal((await readProject(writeProject(project))).projectId, project.projectId)
  project.projectId = "../escape"
  assert.throws(() => writeProject(project), /không hợp lệ/)
})

// Nixio #76. The triage decisions travel with the project, so a reopened board shows the reviews
// that were already taken. A file without them (version 1 to 3) still opens, and a malformed
// decision rejects the file instead of silently dropping a review.
async function readManifest(file) {
  const headerSize = 15
  const length = new DataView(await file.slice(0, headerSize).arrayBuffer()).getUint32(11, true)
  return { headerSize, length, manifest: JSON.parse(await file.slice(headerSize, headerSize + length).text()) }
}

async function rewriteManifest(file, change) {
  const { headerSize, length, manifest } = await readManifest(file)
  change(manifest)
  const bytes = new TextEncoder().encode(JSON.stringify(manifest))
  const header = new Uint8Array(await file.slice(0, headerSize).arrayBuffer())
  new DataView(header.buffer).setUint32(11, bytes.length, true)
  return new Blob([header, bytes, file.slice(headerSize + length)])
}

test("QA triage decisions round-trip in a version 4 manifest, and older files still open", async () => {
  const project = sampleProject()
  const qaReview = {
    version: 1,
    entries: [
      { id: "1:1:punctuation_spacing", state: "fixed", note: "Đã sửa dấu câu", updatedAt: 1712, boxStamp: "1a2b3c4d" },
      // A decision stored before the stamp existed keeps opening, so an old file still works.
      { id: "1:0:glossary_violation:gojo-satoru", state: "ignored", note: "Biên tập giữ nguyên", updatedAt: 1713 },
    ],
  }
  const file = writeProject({ ...project, qaReview })
  assert.equal((await readManifest(file)).manifest.version, 4)
  assert.deepEqual((await readProject(file)).qaReview, qaReview)

  // A project without decisions claims nothing a build that predates them cannot read.
  assert.equal((await readManifest(writeProject(project))).manifest.version, 2)

  // A file written before the board existed has no field at all, and still opens.
  const older = await rewriteManifest(file, (manifest) => {
    manifest.version = 3
    delete manifest.qaReview
  })
  const reopened = await readProject(older)
  assert.equal(reopened.qaReview, undefined)
  assert.equal(reopened.pages.length, project.pages.length)
})

test("the font a template installed is saved, so a reopen keeps typesetting with it (#review)", async () => {
  const project = sampleProject()
  const file = writeProject({ ...project, defaultFont: "  Georgia  " })
  // A reader that predates the field ignores it, so the file claims nothing new.
  assert.equal((await readManifest(file)).manifest.version, 2)
  assert.equal((await readProject(file)).defaultFont, "Georgia")

  const plain = await readProject(writeProject(project))
  assert.equal(plain.defaultFont, undefined, "a project without a template font carries no field")
  assert.throws(() => writeProject({ ...project, defaultFont: "   " }), /không hợp lệ/)
  assert.throws(() => writeProject({ ...project, defaultFont: 5 }), /không hợp lệ/)
})

test("a QA decision carries the text of its box, and a bad stamp cannot be saved (#review)", async () => {
  const project = sampleProject()
  const decision = { id: "1:0:empty_or_placeholder", state: 'ignored', note: "Trang bìa", updatedAt: 4 }
  const withStamp = await readProject(
    writeProject({ ...project, qaReview: { version: 1, entries: [{ ...decision, boxStamp: "0f1e2d3c" }] } }),
  )
  assert.equal(withStamp.qaReview.entries[0].boxStamp, "0f1e2d3c")

  // The stamp is optional, so a decision from a build that predates it still opens.
  const withoutStamp = await readProject(
    writeProject({ ...project, qaReview: { version: 1, entries: [decision] } }),
  )
  assert.equal(withoutStamp.qaReview.entries[0].boxStamp, undefined)

  // Anything that is not one of our stamps is a corrupt record, not a decision.
  for (const boxStamp of ["", "xyz", "0f1e2d3c0f1e2d3c", 12]) {
    assert.throws(
      () => writeProject({ ...project, qaReview: { version: 1, entries: [{ ...decision, boxStamp }] } }),
      /không hợp lệ/,
      String(boxStamp),
    )
  }
})

test("a malformed QA decision cannot be saved", () => {
  const project = sampleProject()
  const entry = { id: "1:0:empty_or_placeholder", state: "fixed", note: "", updatedAt: 3 }
  assert.doesNotThrow(() => writeProject({ ...project, qaReview: { version: 1, entries: [entry] } }))
  assert.throws(
    () => writeProject({ ...project, qaReview: { version: 1, entries: [{ ...entry, state: "ignored" }] } }),
    /không hợp lệ/,
  )
  assert.throws(
    () => writeProject({ ...project, qaReview: { version: 1, entries: [{ ...entry, state: "xong" }] } }),
    /không hợp lệ/,
  )
  assert.throws(
    () => writeProject({ ...project, qaReview: { version: 2, entries: [] } }),
    /không hợp lệ/,
  )
  assert.throws(
    () => writeProject({ ...project, qaReview: { version: 1, entries: [entry, { ...entry }] } }),
    /không hợp lệ/,
  )
})

test("editable comic panels keep bounded geometry and artwork bytes alongside normal page images", async () => {
  const project = sampleProject()
  const art = new File([Uint8Array.of(6, 7, 8)], "panel.png", { type: "image/png" })
  project.pages[0].comicLayout = {
    width: 1200, height: 1800,
    panels: [{ x: 50, y: 100, width: 120, height: 140, panX: .25, panY: 1, zoom: 2, artwork: art }],
  }
  const file = writeProject(project)
  const opened = await readProject(file)
  const panel = opened.pages[0].comicLayout.panels[0]
  assert.equal(panel.artwork.name, art.name)
  assert.deepEqual(await panel.artwork.bytes(), await art.bytes())
  assert.equal(panel.panX, .25)
  assert.equal(panel.zoom, 2)
  assert.deepEqual(await opened.pages[1].file.bytes(), await project.pages[1].file.bytes())
  assert.deepEqual(await writeProject(opened).bytes(), await file.bytes())
  await assert.rejects(readProject(await patchManifest(file, metadata => { metadata.version = 4 })), /không hợp lệ/)
  await assert.rejects(readProject(await patchManifest(file, metadata => {
    metadata.pages[0].comicLayout.panels[0].artwork.size = 9
  })), /không hợp lệ/)
  await assert.rejects(readProject(await patchManifest(file, metadata => {
    metadata.pages[0].comicLayout.panels[0].x = 1199
  })), /không hợp lệ/)
})
