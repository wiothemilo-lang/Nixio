import assert from "node:assert/strict"
import test from "node:test"
import { frameListLabel, modelLabel, selectedFrameNumbers } from "../src/agent-turn-target.js"

// Pins for the pure F-8 turn-target label decisions (swarm P2-2 dock slice 2). The translator is
// injected as a recording fake so these tests pin the exact key/params the controller asks for,
// independent of when the orchestrator commits the locale strings: until then translate() falls
// back to the key itself, which would make string-equality pins against the real catalogue
// meaningless here. The acceptance pin in test/agent-acceptance-page12.test.js covers the wired
// bar end to end.

function recordingT(calls) {
  return (key, params) => {
    calls.push({ key, params })
    return `${key} ${JSON.stringify(params ?? {})}`
  }
}

const boxes = [
  { id: "b1", text: "one" },
  { id: "b2", text: "two" },
  { id: "b3", text: "three" },
  { id: "b4", text: "four" },
]

// --- selectedFrameNumbers ---------------------------------------------------------------------

test("selectedFrameNumbers: a missing selection set or page means no frame numbers", () => {
  assert.deepEqual(selectedFrameNumbers(boxes, null), [])
  assert.deepEqual(selectedFrameNumbers(boxes, undefined), [])
  assert.deepEqual(selectedFrameNumbers(null, new Set(["b1"])), [])
  assert.deepEqual(selectedFrameNumbers(undefined, new Set(["b1"])), [])
})

test("selectedFrameNumbers: maps selected box ids to 1-based page positions in page order", () => {
  assert.deepEqual(selectedFrameNumbers(boxes, new Set(["b1", "b2", "b3"])), [1, 2, 3])
  assert.deepEqual(selectedFrameNumbers(boxes, new Set(["b4", "b2"])), [2, 4], "page order, not set insertion order")
  assert.deepEqual(selectedFrameNumbers(boxes, new Set(["b2"])), [2])
  assert.deepEqual(selectedFrameNumbers(boxes, new Set()), [])
})

test("selectedFrameNumbers: ids that are not on the page are ignored, like the old count was", () => {
  assert.deepEqual(selectedFrameNumbers(boxes, new Set(["b1", "ghost"])), [1])
  assert.deepEqual(selectedFrameNumbers(boxes, new Set(["ghost"])), [])
})

// --- frameListLabel ----------------------------------------------------------------------------

test("frameListLabel: renders the number list through agent.target.frameList, comma-joined", () => {
  const calls = []
  const text = frameListLabel([1, 2, 3], recordingT(calls))
  assert.deepEqual(calls, [{ key: "agent.target.frameList", params: { list: "1, 2, 3" } }])
  assert.match(text, /1, 2, 3/)
})

test("frameListLabel: an empty or missing list renders no label and asks for no translation", () => {
  const calls = []
  const t = recordingT(calls)
  assert.equal(frameListLabel([], t), "")
  assert.equal(frameListLabel(null, t), "")
  assert.equal(frameListLabel(undefined, t), "")
  assert.deepEqual(calls, [])
})

// --- modelLabel --------------------------------------------------------------------------------

test("modelLabel: wraps the provider badge string in agent.target.model", () => {
  const calls = []
  const text = modelLabel("Gemini (gemini-2.5-flash)", recordingT(calls))
  assert.deepEqual(calls, [{ key: "agent.target.model", params: { model: "Gemini (gemini-2.5-flash)" } }])
  assert.match(text, /gemini-2\.5-flash/)
})

test("modelLabel: a blank badge renders no model part and asks for no translation", () => {
  const calls = []
  const t = recordingT(calls)
  assert.equal(modelLabel("", t), "")
  assert.equal(modelLabel("   ", t), "")
  assert.equal(modelLabel(null, t), "")
  assert.equal(modelLabel(undefined, t), "")
  assert.deepEqual(calls, [])
})
