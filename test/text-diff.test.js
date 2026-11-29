import assert from "node:assert/strict"
import test from "node:test"
import { diffStats, diffWords, tokenizeForDiff } from "../src/text-diff.js"

const joinOf = (parts, types) => parts.filter((part) => types.includes(part.type)).map((part) => part.text).join("")

test("a one-word edit keeps the rest of the sentence equal", () => {
  const parts = diffWords("Tớ sẽ đi ngay", "Tớ sẽ chạy ngay")
  assert.deepEqual(parts, [
    { type: "equal", text: "Tớ sẽ " },
    { type: "delete", text: "đi" },
    { type: "insert", text: "chạy" },
    { type: "equal", text: " ngay" },
  ])
})

test("both sides are reconstructible from the parts", () => {
  const before = "Cậu đang làm gì vậy? Mau lên!"
  const after = "Cậu làm gì thế? Nhanh lên nào!"
  const parts = diffWords(before, after)
  assert.equal(joinOf(parts, ["equal", "delete"]), before)
  assert.equal(joinOf(parts, ["equal", "insert"]), after)
})

test("Japanese text diffs per character instead of replacing the whole line", () => {
  assert.deepEqual(tokenizeForDiff("今日は晴れ"), ["今", "日", "は", "晴", "れ"])
  const parts = diffWords("今日は晴れ", "今日は雨")
  assert.equal(parts[0].type, "equal")
  assert.equal(parts[0].text, "今日は")
  assert.equal(joinOf(parts, ["delete"]), "晴れ")
  assert.equal(joinOf(parts, ["insert"]), "雨")
})

test("empty sides become a pure insert or delete", () => {
  assert.deepEqual(diffWords("", "Mới"), [{ type: "insert", text: "Mới" }])
  assert.deepEqual(diffWords("Cũ", ""), [{ type: "delete", text: "Cũ" }])
  assert.deepEqual(diffWords("", ""), [])
})

test("oversized inputs fall back to a coarse but correct replacement", () => {
  const parts = diffWords("a b c d", "w x y z", { cellLimit: 4 })
  assert.equal(joinOf(parts, ["equal", "delete"]), "a b c d")
  assert.equal(joinOf(parts, ["equal", "insert"]), "w x y z")
  assert.equal(parts.filter((part) => part.type === "delete").length, 1)
})

test("diff stats count changed words, not whitespace", () => {
  assert.deepEqual(diffStats(diffWords("một hai ba", "một bốn năm ba")), { inserted: 2, deleted: 1 })
})
