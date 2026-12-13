import assert from "node:assert/strict"
import test from "node:test"
import { defaultLayers } from "../src/layers.js"
import { lintChapter } from "../src/linter.js"
import { createPracticePages } from "../src/practice-fixture.js"
import { projectSettingIds, readProject, writeProject } from "../src/project.js"

function rasterizer(t, { encodingFails = false } = {}) {
  const active = new Map()
  const canvases = []
  const from = {
    createObjectURL(blob) {
      assert.equal(blob.type, "image/svg+xml")
      const url = `blob:mock/${crypto.randomUUID()}`
      active.set(url, blob)
      return url
    },
    revokeObjectURL(url) {
      assert.ok(active.delete(url))
    },
    Image: class {
      async decode() {
        const svg = await active.get(this.src).text()
        assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
        assert.doesNotMatch(svg, /(?:href=|<image|<script)/)
      }
    },
    document: {
      createElement(name) {
        assert.equal(name, "canvas")
        const canvas = {
          getContext: (type) => {
            assert.equal(type, "2d")
            return { drawImage: ({ src }, x, y) => {
              assert.ok(active.has(src))
              assert.equal(x + y, 0)
            } }
          },
          toBlob: (callback, type) => {
            assert.equal(type, "image/png")
            assert.ok(canvas.width > 0 && canvas.height > 0)
            callback(encodingFails ? null : new Blob(["fake pixels"], { type }))
          },
        }
        canvases.push(canvas)
        return canvas
      },
    },
  }
  for (const name of ["createObjectURL", "revokeObjectURL"]) t.mock.method(URL, name, from[name])
  for (const name of ["Image", "document"]) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { value: from[name], configurable: true })
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : Reflect.deleteProperty(globalThis, name))
  }
  return () => {
    assert.equal(active.size, 0)
    assert.ok(canvases.length)
    assert.ok(canvases.every(({ width, height }) => width === 0 && height === 0))
  }
}

async function openImage(file) {
  assert.equal(file.type, "image/png")
  assert.match(file.name, /\.png$/)
  return {
    id: crypto.randomUUID(), name: file.name, file, image: { naturalWidth: 640, naturalHeight: 800 },
    boxes: [], unplaced: [], retouchStrokes: [], layers: defaultLayers(),
  }
}

test("practice opens two independent editable pages and provides a real glossary QA exercise", async (t) => {
  const assertReleased = rasterizer(t)
  const releaseImage = t.mock.fn()
  const first = await createPracticePages({ openImage, releaseImage })
  assert.equal(first.pages.length, 2)
  assert.ok(first.pages[0].boxes.every((box) => !box.vertical))
  assert.equal(first.pages[1].boxes.filter((box) => box.vertical).length, 1)

  const lint = () => lintChapter(first.pages, { glossaryText: first.settings["translation-glossary"] })
  const [issue] = lint().issues.filter(({ type }) => type === "glossary_violation")
  assert.equal(issue.pageIndex, 2)
  const target = first.pages[issue.pageIndex - 1].boxes[issue.boxIndex]
  target.text = issue.suggestion
  assert.equal(lint().byType.glossary_violation, 0)

  const opened = await readProject(writeProject({
    pages: first.pages, queue: [], currentPage: 0, fit: true,
    settings: { ...Object.fromEntries(projectSettingIds.map((id) => [id, ""])), ...first.settings },
  }))
  assert.deepEqual(opened.pages.map(({ name }) => name), first.pages.map(({ name }) => name))
  assert.equal(opened.pages[1].boxes[issue.boxIndex].text, issue.suggestion)
  assert.equal(opened.pages[1].boxes[0].vertical, true)

  first.settings["translation-glossary"] = ""
  const reset = await createPracticePages({ openImage, releaseImage })
  assert.notEqual(reset.pages[1].id, first.pages[1].id)
  assert.notEqual(reset.pages[1].boxes[0].id, first.pages[1].boxes[0].id)
  assert.notEqual(reset.pages[1].boxes[issue.boxIndex].text, target.text)
  assert.ok(reset.settings["translation-glossary"])
  assert.equal(releaseImage.mock.callCount(), 0)
  assertReleased()
})

test("practice releases the pages already opened when a later page cannot decode", async (t) => {
  const assertReleased = rasterizer(t)
  const releaseImage = t.mock.fn()
  const firstPages = []
  const load = async (file) => {
    if (firstPages.length) throw new Error("Cannot decode practice page")
    const page = await openImage(file)
    firstPages.push(page)
    return page
  }
  await assert.rejects(createPracticePages({ openImage: load, releaseImage }), /Cannot decode practice page/)
  assert.deepEqual(releaseImage.mock.calls.map(({ arguments: args }) => args[0]), firstPages)
  assertReleased()
})

test("practice releases the temporary illustration even when PNG encoding fails", async (t) => {
  const assertReleased = rasterizer(t, { encodingFails: true })
  const load = t.mock.fn()
  await assert.rejects(createPracticePages({ openImage: load, releaseImage: t.mock.fn() }), /PNG encoding failed/)
  assert.equal(load.mock.callCount(), 0)
  assertReleased()
})
