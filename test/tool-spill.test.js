import assert from "node:assert/strict"
import test from "node:test"
import { pruneOldToolResults } from "../src/agent-context.js"
import {
  createSpillStore,
  hasSpillNotice,
  recallSpilledOutput,
  spillNoticeMarker,
  spillToolOutput,
} from "../src/tool-spill.js"

test("spillToolOutput leaves small output alone and previews large output with a recall notice", () => {
  const store = createSpillStore()
  const small = spillToolOutput("tiny", { store })
  assert.equal(small.spilled, false)
  assert.equal(small.text, "tiny")

  const big = "H".repeat(6000) + "M".repeat(20000) + "T".repeat(3000)
  const spilled = spillToolOutput(big, { store })
  assert.equal(spilled.spilled, true)
  assert.match(spilled.text, /^H{5400}/)
  assert.match(spilled.text, /T{2400}\n\[output spilled: id=out_1 total=29000 chars/)
  assert.match(spilled.text, /recall_output/)
  assert.equal(recallSpilledOutput(store, { id: spilled.id, offset: 6000, limit: 5 }).text, "MMMMM")
})

test("spillToolOutput never re-spills a notice and does nothing without a store", () => {
  const store = createSpillStore()
  const noticed = `${"x".repeat(9500)} ${spillNoticeMarker} id=out_9]`
  assert.equal(spillToolOutput(noticed, { store }).spilled, false)
  assert.equal(spillToolOutput("y".repeat(9500)).spilled, false)
  assert.equal(hasSpillNotice(noticed), true)
})

test("spillToolOutput reports failure instead of throwing when the store rejects the text", () => {
  const store = createSpillStore({ maxChars: 100 })
  const result = spillToolOutput("z".repeat(9500), { store })
  assert.equal(result.spilled, false)
  assert.equal(result.text.length, 9500)
})

test("the spill store evicts the least recently used entry by count and by size", () => {
  const byCount = createSpillStore({ maxEntries: 2 })
  const a = byCount.put("a")
  const b = byCount.put("b")
  byCount.get(a)
  byCount.put("c")
  assert.equal(byCount.has(a), true)
  assert.equal(byCount.has(b), false)

  const bySize = createSpillStore({ maxChars: 10 })
  const first = bySize.put("12345")
  bySize.put("67890")
  bySize.put("abcde")
  assert.equal(bySize.has(first), false)
  assert.equal(bySize.totalChars, 10)
})

test("recallSpilledOutput pages with a next offset and returns null for unknown ids", () => {
  const store = createSpillStore()
  const id = store.put("abcdefghij")
  assert.deepEqual(recallSpilledOutput(store, { id, offset: 0, limit: 4 }), {
    text: "abcd",
    offset: 0,
    nextOffset: 4,
    totalChars: 10,
  })
  assert.equal(recallSpilledOutput(store, { id, offset: 8, limit: 99 }).nextOffset, null)
  assert.equal(recallSpilledOutput(store, { id: "nope" }), null)
  // Omitted or null means the default page; an explicit zero is the smallest page instead.
  assert.equal(recallSpilledOutput(store, { id, limit: null }).text, "abcdefghij")
  assert.equal(recallSpilledOutput(store, { id, limit: undefined }).text, "abcdefghij")
  assert.equal(recallSpilledOutput(store, { id, limit: 0 }).text.length, 1)
  assert.equal(recallSpilledOutput(store, { id, limit: -1 }).text.length, 1)
  assert.equal(recallSpilledOutput(store, { id, limit: 4 }).text.length, 4)
})

test("pruneOldToolResults shortens a spilled preview but keeps its recall notice", () => {
  const store = createSpillStore()
  const spilled = spillToolOutput("p".repeat(30000), { store })
  const messages = [
    { role: "tool", tool_call_id: "1", content: spilled.text },
    ...Array.from({ length: 4 }, (_, i) => ({ role: "tool", tool_call_id: String(i + 2), content: "ok" })),
  ]
  const result = pruneOldToolResults(messages, { provider: "openai" })
  assert.equal(result.prunedCount, 1)
  assert.ok(messages[0].content.length < spilled.text.length)
  assert.match(messages[0].content, /\[output spilled: id=out_1 [^\]]*recall_output[^\]]*\]$/)
})

test("recall pages advance past a surrogate pair even at a limit of one", () => {
  const store = createSpillStore()
  const id = store.put("A😀B😀")
  let offset = 0
  let text = ""
  for (let page = 0; page < 4; page++) {
    const result = recallSpilledOutput(store, { id, offset, limit: 1 })
    assert.ok(result.text)
    assert.ok(result.nextOffset === null || result.nextOffset > offset)
    text += result.text
    offset = result.nextOffset
  }
  assert.equal(offset, null)
  assert.equal(text, "A😀B😀")
  assert.deepEqual(recallSpilledOutput(store, { id, offset: 2, limit: 1 }), {
    text: "😀", offset: 1, nextOffset: 3, totalChars: 6,
  })
})

test("recall preserves unpaired UTF-16 code units and their offsets", () => {
  const store = createSpillStore()
  const id = store.put("A\uDC00\uD800B")
  assert.deepEqual(recallSpilledOutput(store, { id, offset: 1, limit: 1 }), {
    text: "\uDC00", offset: 1, nextOffset: 2, totalChars: 4,
  })
  assert.deepEqual(recallSpilledOutput(store, { id, offset: 2, limit: 1 }), {
    text: "\uD800", offset: 2, nextOffset: 3, totalChars: 4,
  })
})
