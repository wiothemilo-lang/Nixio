import assert from "node:assert/strict"
import test from "node:test"
import { comicPageLayout, drawComicPage } from "../src/comic-page.js"

test("the four-panel layout fits its gutters and leaves an equal margin on all sides", () => {
  const { width, height, panels: [topLeft, topRight, bottomLeft, bottomRight] } = comicPageLayout("four")
  assert.equal(topLeft.x, topLeft.y)
  assert.equal(width - bottomRight.x - bottomRight.width, topLeft.x)
  assert.equal(height - bottomRight.y - bottomRight.height, topLeft.y)
  assert.equal(topRight.x - topLeft.x - topLeft.width, bottomLeft.y - topLeft.y - topLeft.height)
  assert.ok(bottomLeft.y > topLeft.y + topLeft.height)
  assert.deepEqual(comicPageLayout("__proto__"), comicPageLayout("blank"))
})

test("preview and output draw the same panel geometry at different scales", () => {
  const operations = []
  const context = {
    scale: (...args) => operations.push(["scale", ...args]),
    fillRect: (...args) => operations.push(["fill", ...args]),
    strokeRect: (...args) => operations.push(["stroke", ...args]),
  }
  const canvas = { getContext: () => context }
  drawComicPage(canvas, "webtoon", 300)
  assert.deepEqual([canvas.width, canvas.height], [100, 300])
  const preview = operations.splice(0)
  drawComicPage(canvas, "webtoon")
  assert.deepEqual([canvas.width, canvas.height], [800, 2400])
  assert.deepEqual(operations.slice(1), preview.slice(1))
  assert.equal(operations.filter(([name]) => name === "stroke").length, 3)
})

test("frame artwork covers the panel, and moving its focus never uncovers an edge", async () => {
  const { comicArtworkRect, normalizeComicLayout } = await import("../src/comic-page.js")
  const panel = { x: 20, y: 30, width: 100, height: 100, panX: 1, panY: 0, zoom: 2 }
  const [x, y, width, height] = comicArtworkRect(panel, { width: 200, height: 100 })
  assert.deepEqual([x, y, width, height], [-280, 30, 400, 200])
  assert.throws(() => normalizeComicLayout({ width: 1200, height: 1800, panels: [{ ...panel, zoom: 0 }] }), /Invalid/)
})
