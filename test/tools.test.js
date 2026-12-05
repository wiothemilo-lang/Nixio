import assert from "node:assert/strict"
import test from "node:test"
import { groupDialogue } from "../src/io.js"
import {
  alignBoxes,
  clampToPage,
  distributeBoxes,
  duplicateBox,
  exportDialogueScript,
  findMatches,
  fitBoxFontSize,
  nudgeBox,
  pageShiftLimits,
  reorderBox,
  replaceMatches,
  resizeBox,
  rotateBox,
  snapBox,
} from "../src/tools.js"

function assertRectClose(actual, expected) {
  for (const key of ["x", "y", "w", "h"]) {
    assert.ok(Math.abs(actual[key] - expected[key]) < 1e-9, `${key}: ${actual[key]} !== ${expected[key]}`)
  }
}

test("resizeBox resizes all 8 handles while respecting bounds and minimum dimensions", () => {
  const start = { x: .2, y: .2, w: .4, h: .3 }
  assertRectClose(resizeBox(start, "se", { x: .1, y: .1 }), { x: .2, y: .2, w: .5, h: .4 })
  assertRectClose(resizeBox(start, "nw", { x: -.1, y: -.1 }), { x: .1, y: .1, w: .5, h: .4 })
  const shrunk = resizeBox(start, "w", { x: .9, y: 0 })
  assert.ok(Math.abs(shrunk.w - .03) < 1e-9)
  assert.ok(Math.abs(shrunk.x - .57) < 1e-9)
  const clamped = resizeBox(start, "ne", { x: 2, y: -2 })
  assert.equal(clamped.y, 0)
  assert.ok(clamped.x + clamped.w <= 1)
  const floatEdge = resizeBox({ x: 1 / 3, y: 1 / 7, w: .4, h: .4 }, "se", { x: 2, y: 2 })
  assert.ok(floatEdge.x + floatEdge.w <= 1)
  assert.ok(floatEdge.y + floatEdge.h <= 1)
})

test("rotateBox calculates angles and snaps to 15-degree increments when requested", () => {
  const center = { x: .5, y: .5 }
  assert.equal(rotateBox(center, { x: .5, y: .2 }), 0)
  assert.equal(rotateBox(center, { x: .8, y: .5 }), 90)
  assert.equal(rotateBox(center, { x: .2, y: .5 }), -90)
  assert.equal(rotateBox(center, { x: .6, y: .25 }, { snap: true }), 15)
})

test("nudgeBox, duplicateBox and reorderBox manipulate box positions and Z-order safely", () => {
  const box = { id: "a", x: .9, y: .9, w: .2, h: .2, text: "Hi", cleanup: true, originalBox: { x: .1, y: .1, w: .2, h: .2 } }
  assert.deepEqual(nudgeBox(box, .5, -1), { x: .8, y: 0 })
  const copy = duplicateBox(box, "b")
  assert.equal(copy.id, "b")
  assert.equal(copy.cleanup, false)
  assert.equal(copy.originalBox, undefined)
  assert.equal(copy.x, .8)

  const list = [{ id: "1" }, { id: "2" }, { id: "3" }]
  const moved = reorderBox(list, "2", 1)
  assert.equal(moved.moved, true)
  assert.deepEqual(moved.boxes.map(({ id }) => id), ["1", "3", "2"])
  assert.equal(reorderBox(list, "1", -1).moved, false)
})

test("fitBoxFontSize binary-searches the largest fitting font size", () => {
  const size = fitBoxFontSize({}, { text: "Hello" }, (_page, candidate) => candidate.size > 37)
  assert.equal(size, 37)
  assert.equal(fitBoxFontSize({}, { text: "Too big" }, () => true, { min: 10, max: 50 }), 10)
  assert.equal(fitBoxFontSize({}, { text: "Tiny" }, () => false, { min: 10, max: 50 }), 50)
})

test("findMatches and replaceMatches handle Unicode, regex characters, whole-word and unplaced lines", () => {
  const pages = [
    {
      id: "p1", name: "01.png",
      boxes: [{ id: "b1", text: "Anh ấy nói: anh khỏe không?!" }],
      unplaced: [{ id: "u1", text: "Anh trai ơi?!" }],
    },
  ]
  const ciMatches = findMatches(pages, "anh", { caseSensitive: false, wholeWord: true })
  assert.equal(ciMatches.length, 1)
  assert.equal(ciMatches[0].count, 2)

  const withUnplaced = findMatches(pages, "?!", { includeUnplaced: true })
  assert.equal(withUnplaced.length, 2)

  const { replacedItems, replacedOccurrences, skippedEmpty } = replaceMatches(pages, "anh", "cậu", { wholeWord: true, includeUnplaced: true })
  assert.equal(replacedItems, 2)
  assert.equal(replacedOccurrences, 3)
  assert.equal(skippedEmpty, 0)
  assert.equal(pages[0].boxes[0].text, "cậu ấy nói: cậu khỏe không?!")
  assert.equal(pages[0].unplaced[0].text, "cậu trai ơi?!")

  const emptyGuardPages = [{ id: "p2", name: "02.png", boxes: [{ id: "b2", text: "Chỉ có chữ này" }, { id: "b3", text: "Chỉ có chữ này thêm" }], unplaced: [] }]
  const guarded = replaceMatches(emptyGuardPages, "Chỉ có chữ này", "   ")
  assert.equal(guarded.skippedEmpty, 1)
  assert.equal(guarded.replacedItems, 1)
  assert.equal(emptyGuardPages[0].boxes[0].text, "Chỉ có chữ này")
  assert.equal(emptyGuardPages[0].boxes[1].text, "    thêm")
})

test("exportDialogueScript outputs valid TXT, CSV and JSON formats", () => {
  const pages = [
    { name: "01.png", boxes: [{ text: 'Nói "xin chào",\nbạn nhé!', x: .1, y: .1, w: .3, h: .2, font: "Arial", size: 20, color: "#000000", align: "center", rotation: 0 }], unplaced: [{ text: "Chờ" }] },
    { name: "02.png", boxes: [{ text: "Trang hai", x: .2, y: .2, w: .3, h: .2, font: "Arial", size: 20, color: "#000000", align: "center", rotation: 0 }], unplaced: [] },
  ]
  const txt = exportDialogueScript(pages, "txt")
  assert.deepEqual(groupDialogue(txt), [
    { reference: 0, lines: ['Nói "xin chào", bạn nhé!'] },
    { reference: 1, lines: ["Trang hai"] },
  ])
  const csv = exportDialogueScript(pages, "csv")
  assert.ok(csv.startsWith("\uFEFFPage,File,Box,Text\r\n"))
  assert.ok(csv.includes('1,01.png,1,"Nói ""xin chào"",\nbạn nhé!"'))
  const json = JSON.parse(exportDialogueScript(pages, "json"))
  assert.equal(json.pages.length, 2)
  assert.deepEqual(json.pages[0].unplaced, ["Chờ"])
})

test("resizeBox projects pointer deltas into local frame for rotated boxes", () => {
  const start = { x: .3, y: .3, w: .2, h: .1 }
  // Rotated 90 deg clockwise: local +x (east handle) points downward (+y in page coords).
  const grown = resizeBox(start, "e", { x: 0, y: .1 }, { rotation: 90, aspect: 1 })
  assert.ok(Math.abs(grown.w - .3) < 1e-9)
  assert.ok(Math.abs(grown.h - .1) < 1e-9)
  // Center moved +0.05 downward while keeping the west (top) edge anchored at y = 0.25.
  assert.ok(Math.abs((grown.y + grown.h / 2) - .4) < 1e-9)
  assert.ok(Math.abs((grown.x + grown.w / 2) - .4) < 1e-9)

  // Non-square page (aspect = 0.5) rotated 90 deg: dragging east handle down by dy=0.1
  // increases local width in y-units by 0.1, which is 0.2 in normalized x-units!
  const aspectGrown = resizeBox({ x: .4, y: .4, w: .2, h: .1 }, "e", { x: 0, y: .1 }, { rotation: 90, aspect: .5 })
  assert.ok(Math.abs(aspectGrown.w - .4) < 1e-9)
  assert.ok(Math.abs(aspectGrown.h - .1) < 1e-9)
})

test("snapBox snaps box edges and centers to page center and neighbor boxes", () => {
  const others = [{ x: .1, y: .15, w: .15, h: .1 }]
  // Near page center x = 0.5 (box center at 0.504).
  const centerSnap = snapBox({ x: .404, y: .6, w: .2, h: .1 }, others, { thresholdX: .01, thresholdY: .01 })
  assert.ok(Math.abs(centerSnap.x - .4) < 1e-9)
  assert.deepEqual(centerSnap.guides, [{ axis: "x", pos: .5 }])

  // Near neighbor left edge (0.1) and bottom edge (0.25).
  const edgeSnap = snapBox({ x: .105, y: .254, w: .15, h: .1 }, others, { thresholdX: .01, thresholdY: .01 })
  assert.ok(Math.abs(edgeSnap.x - .1) < 1e-9)
  assert.ok(Math.abs(edgeSnap.y - .25) < 1e-9)
  assert.equal(edgeSnap.guides.length, 2)
})

test("alignBoxes and distributeBoxes align and evenly space multi-selected boxes", () => {
  const boxes = [
    { id: "a", x: .1, y: .1, w: .1, h: .1 },
    { id: "b", x: .3, y: .3, w: .2, h: .1 },
    { id: "c", x: .7, y: .5, w: .1, h: .2 },
  ]
  assert.equal(alignBoxes(boxes, ["a", "b"], "left"), true)
  assert.equal(boxes[0].x, .1)
  assert.equal(boxes[1].x, .1)

  assert.equal(alignBoxes(boxes, ["a", "c"], "bottom"), true)
  assert.ok(Math.abs(boxes[0].y - .6) < 1e-9)

  // Reset positions for horizontal distribution: span 0.1..0.8 (0.7), total widths = 0.4, gap = 0.15.
  boxes[0].x = .1; boxes[1].x = .25; boxes[2].x = .7
  assert.equal(distributeBoxes(boxes, ["a", "b", "c"], "horizontal"), true)
  assert.ok(Math.abs(boxes[1].x - .35) < 1e-9)

  // Vertical distribution: span 0.1..0.8 (0.7), total heights = 0.4, gap = 0.15.
  boxes[0].y = .1; boxes[1].y = .15; boxes[2].y = .6
  assert.equal(distributeBoxes(boxes, ["a", "b", "c"], "vertical"), true)
  assert.ok(Math.abs(boxes[1].y - .35) < 1e-9)
})

// The furthest any corner of a rotated box reaches from its centre, per axis, in units of the page
// height. This is what touches the page edge, not the box's own frame.
function cornerReach({ w, h }, rotation, ratio = 1) {
  const rad = rotation * Math.PI / 180
  const halfW = w * ratio / 2
  const halfH = h / 2
  return {
    x: Math.abs(Math.cos(rad)) * halfW + Math.abs(Math.sin(rad)) * halfH,
    y: Math.abs(Math.sin(rad)) * halfW + Math.abs(Math.cos(rad)) * halfH,
  }
}

test("an upright box is clamped to the page exactly as before", () => {
  assert.deepEqual(clampToPage({ x: -.2, y: .5, w: .3, h: .2 }), { x: 0, y: .5, w: .3, h: .2 })
  assert.deepEqual(clampToPage({ x: .8, y: .95, w: .3, h: .2 }), { x: .7, y: .8, w: .3, h: .2 })
  const upright = pageShiftLimits({ x: .2, y: .3, w: .3, h: .2 })
  assert.ok(Math.abs(upright.minDx + .2) < 1e-9 && Math.abs(upright.maxDx - .5) < 1e-9)
  assert.ok(Math.abs(upright.minDy + .3) < 1e-9 && Math.abs(upright.maxDy - .5) < 1e-9)
  // The frame limits come out exactly, so a nudge onto the edge lands on 0 and not on 1e-17.
  assert.equal(Math.abs(pageShiftLimits({ x: 0, y: 0, w: .3, h: .2 }).minDx), 0)
  assert.equal(pageShiftLimits({ x: .7, y: .8, w: .3, h: .2 }).maxDx, 1 - .3 - .7)
  // A frame wider than the page is pinned to the origin, exactly like the rectangle clamp.
  assert.deepEqual(clampToPage({ x: .1, y: .1, w: 1.2, h: .2 }), { x: 0, y: .1, w: 1.2, h: .2 })
})

test("a tilted box is kept on the page by its visible corners", () => {
  // A full-width, 45-degree box would otherwise reach y of about 1.245.
  const tilted = clampToPage({ x: 0, y: .55, w: 1, h: .4 }, { rotation: 45 })
  const reach = cornerReach(tilted, 45)
  const centerY = tilted.y + tilted.h / 2
  assert.ok(centerY + reach.y <= 1 + 1e-9, "the lowest corner stays on the page")
  assert.ok(centerY - reach.y >= -1e-9, "the highest corner stays on the page")
  // A tilted box whose corners cannot fit keeps a valid frame instead of chasing the impossible.
  const huge = clampToPage({ x: .2, y: .55, w: 1, h: .6 }, { rotation: 45 })
  assert.ok(huge.y + huge.h <= 1 + 1e-9 && huge.y >= 0, "the frame stays inside the page")
  assert.ok(pageShiftLimits({ x: .2, y: .55, w: 1, h: .6 }, { rotation: 45 }).maxDy <= 0)
  // The frame rule still holds for the same box.
  assert.ok(tilted.x >= 0 && tilted.x + tilted.w <= 1 + 1e-9)

  // A small tilted box near the top edge stops as soon as its corners touch it.
  const near = clampToPage({ x: .4, y: -.05, w: .2, h: .1 }, { rotation: 45 })
  const nearReach = cornerReach(near, 45)
  assert.ok(Math.abs((near.y + near.h / 2) - nearReach.y) < 1e-9, "the top corner rests on the page edge")
  assert.ok(near.y >= 0, "the frame stays inside the page as well")

  // Moving limits follow the same rule: the box cannot be nudged further off the page.
  const limits = pageShiftLimits({ x: 0, y: .55, w: 1, h: .4 }, { rotation: 45 })
  assert.ok(limits.maxDy === 0 && limits.minDy < 0, "a box hanging off the page may only move back on")
})

test("a box turned on its side still keeps its frame inside the page", () => {
  // The visible strip of a 90-degree box is narrow, but the stored frame is wide: the project
  // validator rejects a frame that leaves the page, so the frame decides where the box may go.
  const turned = clampToPage({ x: -.3, y: .45, w: .8, h: .1 }, { rotation: 90 })
  assert.equal(turned.x, 0)
  assert.equal(turned.y, .45)
  const limits = pageShiftLimits({ x: .1, y: .45, w: .8, h: .1 }, { rotation: 90 })
  assert.ok(Math.abs(limits.minDx - (-.1)) < 1e-9)
  assert.ok(Math.abs(limits.maxDx - .1) < 1e-9)

  // Resizing from the handle keeps the frame on the page for every drag distance.
  for (const handle of ["n", "s", "e", "w", "ne", "se", "sw", "nw"]) {
    for (const step of [-.9, -.3, -.05, 0, .05, .3, .9]) {
      const next = resizeBox({ x: .1, y: .45, w: .8, h: .1 }, handle, { x: step, y: step }, { rotation: 90, aspect: 1 })
      assert.ok(next.x >= 0 && next.x + next.w <= 1 + 1e-9, `${handle} ${step}: frame x inside the page`)
      assert.ok(next.y >= 0 && next.y + next.h <= 1 + 1e-9, `${handle} ${step}: frame y inside the page`)
    }
  }
})

test("nudging a tilted box stops at its visible edge and never leaves rounding dust", () => {
  const tilted = { x: .4, y: .1, w: .2, h: .1, rotation: 45 }
  const moved = { ...tilted, ...nudgeBox(tilted, 0, -1, { aspect: 1 }) }
  const reach = cornerReach(moved, 45)
  assert.ok(Math.abs((moved.y + moved.h / 2) - reach.y) < 1e-9, "the top corner rests on the page edge")
  assert.ok(Math.abs(pageShiftLimits(tilted, { rotation: 45, aspect: 1 }).minDy + .04393398282201787) < 1e-9)
  assert.equal(nudgeBox({ x: 0, y: 0, w: .2, h: .1 }, -1, -1).x, 0)
  assert.equal(nudgeBox({ x: 0, y: 0, w: .2, h: .1 }, -1, -1).y, 0)
  assert.ok(!Object.is(nudgeBox({ x: 0, y: 0, w: .2, h: .1 }, -1, -1).x, -0), "no negative zero")
})

