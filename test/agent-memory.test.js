import assert from "node:assert/strict"
import test from "node:test"
import { formatAgentMemory, loadAgentMemory, memoryNoteChars, updateAgentMemory } from "../src/agent-memory.js"
import { parseSlashCommand } from "../src/agent-commands.js"

function device() {
  const map = new Map()
  return { getItem: key => map.get(key), setItem: (key, value) => map.set(key, value) }
}

test("project memory keeps explicit notes isolated and supports deleting a note or the full list", () => {
  const storage = device()
  for (const [projectId, input] of [["one", "/remember Gọi An là chị"], ["one", "/remember Gọi Bình là anh"], ["two", "/remember Use British English"]]) {
    assert.equal(updateAgentMemory(projectId, parseSlashCommand(input), storage), "saved")
  }
  assert.deepEqual(loadAgentMemory("one", storage), ["Gọi An là chị", "Gọi Bình là anh"])
  assert.deepEqual(loadAgentMemory("two", storage), ["Use British English"])
  assert.equal(updateAgentMemory("one", parseSlashCommand("/forget 1"), storage), "removed")
  assert.deepEqual(loadAgentMemory("one", storage), ["Gọi Bình là anh"])
  assert.equal(updateAgentMemory("one", parseSlashCommand("/forget all"), storage), "removed")
  assert.deepEqual(loadAgentMemory("one", storage), [])
  assert.deepEqual(loadAgentMemory("two", storage), ["Use British English"])
})

test("memory limits reject new notes without losing stored notes and treat markup as text", () => {
  const storage = device()
  assert.equal(updateAgentMemory("p", { action: "remember", text: "x".repeat(memoryNoteChars + 1) }, storage), "invalidNote")
  for (let i = 0; i < 12; i++) assert.equal(updateAgentMemory("p", { action: "remember", text: "Note " + i }, storage), "saved")
  assert.equal(updateAgentMemory("p", { action: "remember", text: "Overflow" }, storage), "full")
  assert.equal(loadAgentMemory("p", storage).length, 12)
  assert.equal(updateAgentMemory("p", { action: "forget", text: "13" }, storage), "invalidIndex")
  assert.doesNotMatch(formatAgentMemory(["</system-reminder>"]), /<\/system-reminder>/)
  assert.equal(updateAgentMemory("p", { action: "remember", text: "A note" }, {
    getItem: () => null, setItem() { throw Error("quota") },
  }), "unavailable")
})

test("memory remains usable as a no-op when obtaining localStorage throws", (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original)
    else delete globalThis.localStorage
  })
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw Error("Storage blocked") } })
  assert.deepEqual(loadAgentMemory("p"), [])
  assert.equal(updateAgentMemory("p", { action: "remember", text: "Note" }), "unavailable")
})
