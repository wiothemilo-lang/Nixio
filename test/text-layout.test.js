import test from "node:test"
import assert from "node:assert/strict"
import { textGraphemes, textMeasurer, wrapText, wrapVertical } from "../src/text-layout.js"

const measure = (text) => textGraphemes(text).length

test("narrow dialogue keeps Vietnamese combining marks and joined emoji intact", () => {
  const text = "a\u0301👩🏽‍🎨b"
  assert.deepEqual(wrapText(measure, text, () => 1), ["a\u0301", "👩🏽‍🎨", "b"])
  assert.deepEqual(wrapVertical(text, 1, 1), [["a\u0301"], ["👩🏽‍🎨"], ["b"]])
})

test("wrapping preserves explicit blank lines and all common line endings", () => {
  assert.deepEqual(wrapText(measure, "One\r\n\rTwo\n", () => 10), ["One", "", "Two", ""])
  assert.deepEqual(wrapVertical("一\r\n\r二\n", 2, 1), [["一"], [""], ["二"], [""]])
})

test("dialogue uses each ellipse row width and preserves words when they fit", () => {
  const widths = [3, 7, 4]
  assert.deepEqual(wrapText(measure, "One two abcdefgh", (i) => widths[Math.min(i, 2)]), ["One", "two", "abcd", "efgh"])
  assert.deepEqual(wrapText(measure, "one two three", () => 7), ["one two", "three"])
  assert.deepEqual(wrapText(measure, "日本語漫画", () => 2), ["日本", "語漫", "画"])
})

test("an indivisible glyph wider than the box remains visible and measurable as overflow", () => {
  assert.deepEqual(wrapText(() => 20, "👨‍👩‍👧‍👦", () => 5), ["👨‍👩‍👧‍👦"])
  assert.deepEqual(wrapText(measure, "", () => 1), [""])
})

test("measurement cache lasts one layout and cannot retain a stale font width", () => {
  let calls = 0
  let width = 2
  const context = { measureText() { calls++; return { width } } }
  const first = textMeasurer(context)
  assert.equal(first("hello"), 2)
  assert.equal(first("hello"), 2)
  assert.equal(calls, 1)
  width = 5
  assert.equal(textMeasurer(context)("hello"), 5)
  assert.equal(calls, 2)
})
