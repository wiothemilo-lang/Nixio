import assert from "node:assert/strict"
import test from "node:test"

import {
  BALLOON_TAIL_DEFAULTS, balloonExtent, balloonTextScale, hasBalloonTail, isBalloonShape,
  nudgeTail, resolveTail, tailFromPagePoint, tailHandlePosition, tailPoint,
} from "../src/balloon.js"

const speechBox = { x: .2, y: .2, w: .4, h: .3, rotation: 0, fillShape: "speech" }

test("balloon shapes are recognised, and only speech and thought carry a tail", () => {
  assert.equal(isBalloonShape("speech"), true)
  assert.equal(isBalloonShape("thought"), true)
  assert.equal(isBalloonShape("shout"), true)
  assert.equal(isBalloonShape("ellipse"), false)
  assert.equal(isBalloonShape(undefined), false)
  assert.equal(hasBalloonTail("speech"), true)
  assert.equal(hasBalloonTail("thought"), true)
  assert.equal(hasBalloonTail("shout"), false)
  assert.equal(hasBalloonTail("rect"), false)
})

test("resolveTail fills per-shape defaults, honours stored values and clamps to the legal range", () => {
  assert.deepEqual(resolveTail(speechBox), BALLOON_TAIL_DEFAULTS.speech)
  assert.deepEqual(resolveTail({ fillShape: "thought" }), BALLOON_TAIL_DEFAULTS.thought)
  assert.deepEqual(resolveTail({ fillShape: "speech", tailX: 10, tailY: -20 }), { tailX: 10, tailY: -20 })
  assert.deepEqual(resolveTail({ fillShape: "speech", tailX: 9999, tailY: -9999 }), { tailX: 300, tailY: -300 })
  assert.deepEqual(resolveTail({ fillShape: "speech", tailX: Number.NaN }), BALLOON_TAIL_DEFAULTS.speech)
})

test("tailPoint expresses the tip as a percentage of the box size from its centre", () => {
  const tip = tailPoint({ fillShape: "speech", tailX: 50, tailY: 100 }, 200, 80)
  assert.deepEqual(tip, { x: 100, y: 80 })
  const down = tailPoint(speechBox, 200, 80)
  assert.equal(down.y, BALLOON_TAIL_DEFAULTS.speech.tailY / 100 * 80)
  assert.ok(down.y > 40, "the default speech tip sits below the box edge")
})

test("tailHandlePosition maps the tip into outline percentages", () => {
  assert.deepEqual(tailHandlePosition({ fillShape: "speech", tailX: 0, tailY: 100 }), { left: 50, top: 100 })
  assert.deepEqual(tailHandlePosition({ fillShape: "speech", tailX: -100, tailY: 0 }), { left: 0, top: 50 })
})

test("balloonExtent grows past the box only when a tail reaches outside it", () => {
  const plain = balloonExtent({ fillShape: "shout" }, 200, 80)
  assert.deepEqual(plain, { minX: -100, maxX: 100, minY: -40, maxY: 40 })
  const tailed = balloonExtent({ fillShape: "speech", tailX: 0, tailY: 150 }, 200, 80)
  assert.ok(tailed.maxY > 40, "a tail below the box extends the painted bounds")
  assert.equal(tailed.minY, -40)
  const inside = balloonExtent({ fillShape: "speech", tailX: 0, tailY: 10 }, 200, 80)
  assert.equal(inside.maxY, 40, "a tip pulled inside the body keeps the plain extent")
})

test("balloonTextScale leaves the least room inside a shout star", () => {
  assert.ok(balloonTextScale("shout") < balloonTextScale("thought"))
  assert.ok(balloonTextScale("thought") < balloonTextScale("speech"))
  assert.ok(balloonTextScale("speech") <= 1)
  assert.equal(balloonTextScale("ellipse"), 1)
})

test("tailFromPagePoint inverts the box rotation so a drag follows the pointer on a tilted box", () => {
  const width = 1000
  const height = 1000
  const box = { x: .25, y: .25, w: .5, h: .5, rotation: 90, fillShape: "speech" }
  // Box centre is (500, 500). Canvas rotation is clockwise in screen terms, so the box's own
  // downward direction points screen-left: a point 100px right of the centre is 100px above the
  // centre in the box frame, i.e. tailY = -100 / 500 * 100.
  assert.deepEqual(tailFromPagePoint(box, 600, 500, width, height), { tailX: 0, tailY: -20 })
  assert.deepEqual(tailFromPagePoint(box, 400, 500, width, height), { tailX: 0, tailY: 20 })
  assert.deepEqual(tailFromPagePoint(box, 500, 500, width, height), { tailX: 0, tailY: 0 })
  const upright = { ...box, rotation: 0 }
  assert.deepEqual(tailFromPagePoint(upright, 600, 400, width, height), { tailX: 20, tailY: -20 })
})

test("tailFromPagePoint clamps a drag far outside the box to the tail limit", () => {
  const box = { x: .25, y: .25, w: .5, h: .5, rotation: 0, fillShape: "thought" }
  assert.deepEqual(tailFromPagePoint(box, 100000, -100000, 1000, 1000), { tailX: 300, tailY: -300 })
})

test("nudgeTail moves the tip one image pixel per press and un-rotates the step", () => {
  const box = { x: .25, y: .25, w: .5, h: .5, rotation: 0, fillShape: "speech", tailX: 0, tailY: 0 }
  assert.deepEqual(nudgeTail(box, 1 / 1000, 0, 1000, 1000), { tailX: 0, tailY: 0 },
    "one pixel on a 500px box rounds to a fifth of a percent and back to zero")
  const small = { x: .4, y: .4, w: .1, h: .1, rotation: 0, fillShape: "speech", tailX: 0, tailY: 0 }
  assert.deepEqual(nudgeTail(small, 1 / 1000, -2 / 1000, 1000, 1000), { tailX: 1, tailY: -2 })
  const turned = { ...small, rotation: 90 }
  assert.deepEqual(nudgeTail(turned, 1 / 1000, 0, 1000, 1000), { tailX: 0, tailY: -1 },
    "on a box turned 90 degrees, an on-screen right step walks the tip up the box frame")
})

test("nudgeTail clamps at the tail limit instead of running away", () => {
  const box = { x: .4, y: .4, w: .1, h: .1, rotation: 0, fillShape: "speech", tailX: 300, tailY: -300 }
  assert.deepEqual(nudgeTail(box, 10 / 1000, -10 / 1000, 1000, 1000), { tailX: 300, tailY: -300 })
})
