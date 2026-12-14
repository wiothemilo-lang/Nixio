import assert from "node:assert/strict"
import test from "node:test"
import { repairJson } from "../src/json-repair.js"

test("repairJson returns valid JSON untouched and marks it as not repaired", () => {
  assert.deepEqual(repairJson('{"a":1}'), { ok: true, value: { a: 1 }, repaired: false })
})

test("repairJson treats empty text as empty arguments", () => {
  assert.deepEqual(repairJson("  "), { ok: true, value: {}, repaired: true })
  assert.deepEqual(repairJson(undefined), { ok: true, value: {}, repaired: true })
})

test("repairJson strips code fences and surrounding chatter", () => {
  assert.deepEqual(repairJson('```json\n{"a": 1}\n```').value, { a: 1 })
  assert.deepEqual(repairJson('Here you go: {"a": 1} hope it helps').value, { a: 1 })
})

test("repairJson removes trailing commas and closes truncated objects, arrays and strings", () => {
  assert.deepEqual(repairJson('{"a": [1, 2,], "b": 2,}').value, { a: [1, 2], b: 2 })
  assert.deepEqual(repairJson('{"a": [1, 2').value, { a: [1, 2] })
  assert.deepEqual(repairJson('{"query": "hello wor').value, { query: "hello wor" })
  assert.deepEqual(repairJson('{"a": 1,').value, { a: 1 })
})

test("repairJson converts single-quoted keys and strings but keeps apostrophes inside text", () => {
  assert.deepEqual(repairJson("{'a': 'b'}").value, { a: "b" })
  assert.deepEqual(repairJson("{'text': 'it's fine'}").value, { text: "it's fine" })
})

test("repairJson escapes raw newlines inside strings", () => {
  assert.deepEqual(repairJson('{"text": "line1\nline2"}').value, { text: "line1\nline2" })
})

test("repairJson fails without throwing when no object can be recovered", () => {
  for (const input of ["not json at all", "[1, 2]", "42", '{"a"']) {
    assert.equal(repairJson(input).ok, false, input)
  }
  assert.equal(repairJson([1]).ok, false)
})

test("repairJson refuses a root array without losing an object behind bracketed chatter", () => {
  // A list of tool calls is not one set of arguments: unwrapping `[{"a":1}]` invented an object.
  assert.equal(repairJson('[{"a":1}]').ok, false)
  assert.equal(repairJson('[ {"a":1} ]').ok, false)
  // The same wrapper behind prose is still a root array, not an object to scavenge.
  assert.equal(repairJson('Here is the list: [{"a":1}]').ok, false)
  // Brackets before the payload are prose, and surrounding-chatter recovery still applies.
  assert.deepEqual(repairJson('Arguments [JSON]: {"a":1}').value, { a: 1 })
  assert.deepEqual(repairJson('Here: [note] {"a":1}').value, { a: 1 })
})
