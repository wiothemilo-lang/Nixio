import assert from "node:assert/strict"
import test from "node:test"
import {
  TAIL_SLACK_PX,
  classifyHistoryEntry,
  createStreamPreview,
  createTailFollower,
  nextHistoryIndex,
  planEditResend,
  planPersistedSession,
  planRestoredTodos,
} from "../src/agent-transcript.js"

// Pure unit tests for the transcript/streaming state module, without the controller DOM harness.
// Expected values were recorded by running the previous inline implementation verbatim (swarm P1-4
// recorder over src/controllers/chat.js @ cc92fc3, before the extraction): the atTail slack formula,
// the scroll-listener early return, the visible-text regex chain, the flush slot decisions, the
// edit-and-resend truncation, the persisted-session classification if-chain (with the real
// stripContextBlock) and the restored-todos guard.

function metrics(scrollHeight, scrollTop, clientHeight) {
  return { scrollHeight, scrollTop, clientHeight }
}

function fakeFollower(initial = metrics(1000, 600, 400)) {
  const calls = { scroll: 0, jumpHidden: [] }
  let current = initial
  const follower = createTailFollower({
    getMetrics: () => current,
    scrollToBottom: () => { calls.scroll += 1 },
    setJumpHidden: (hidden) => { calls.jumpHidden.push(hidden) },
  })
  return {
    follower,
    calls,
    setMetrics(next) { current = next },
  }
}

function fakeFrames() {
  const callbacks = new Map()
  let nextId = 1
  return {
    callbacks,
    requestFrame(callback) {
      const id = nextId++
      callbacks.set(id, callback)
      return id
    },
    cancelFrame(id) { callbacks.delete(id) },
    // A frame fires: the callback is no longer pending when it runs.
    runAll() {
      for (const [id, callback] of [...callbacks]) {
        callbacks.delete(id)
        callback()
      }
    },
    get size() { return callbacks.size },
  }
}

function fakePreview(frames = fakeFrames()) {
  const flushes = []
  const clears = []
  const preview = createStreamPreview({
    requestFrame: frames.requestFrame,
    cancelFrame: frames.cancelFrame,
    onFlush: (model) => flushes.push(model),
    onClear: () => clears.push(true),
  })
  return { preview, frames, flushes, clears }
}

test("tail follower: atTail decision matrix matches the recorded inline slack formula", () => {
  assert.equal(TAIL_SLACK_PX, 40, "the slack is pinned from the inline bottomSlackPx = 40")
  const { follower, setMetrics } = fakeFollower()
  // Recorded from chat.js @ cc92fc3: distance = scrollHeight - scrollTop - clientHeight <= 40.
  const matrix = [
    [metrics(1000, 600, 400), 0, true],
    [metrics(1000, 560, 400), 40, true],
    [metrics(1000, 559, 400), 41, false],
    [metrics(1000, 0, 400), 600, false],
    [metrics(500, 0, 600), -100, true],
    [metrics(0, 0, 0), 0, true],
  ]
  for (const [m, distance, expected] of matrix) {
    setMetrics(m)
    assert.equal(follower.atTail(), expected, `distance ${distance} -> atTail ${expected}`)
  }
})

test("tail follower: scroll-follow decision matrix and jump control visibility", () => {
  const { follower, calls, setMetrics } = fakeFollower()
  assert.equal(follower.isFollowing(), true, "a fresh transcript follows the tail")
  follower.syncJumpControl()
  assert.deepEqual(calls.jumpHidden, [true], "the jump control starts hidden while following")

  // Scrolling away from the tail stops the follow and advertises the jump control.
  setMetrics(metrics(1000, 0, 400))
  assert.equal(follower.syncFromScroll(), true, "the follow state changed")
  assert.equal(follower.isFollowing(), false)
  assert.deepEqual(calls.jumpHidden, [true, false], "the jump control becomes visible")

  // A further scroll event at the same distance changes nothing (recorded early return).
  assert.equal(follower.syncFromScroll(), false)
  assert.deepEqual(calls.jumpHidden, [true, false], "no redundant jump-control write")

  // Streamed output never moves a reader who scrolled away.
  assert.equal(follower.followTail(), false)
  assert.equal(calls.scroll, 0, "no scroll write while scrolled up")

  // Scrolling back to the tail resumes the follow and hides the jump control.
  setMetrics(metrics(1000, 600, 400))
  assert.equal(follower.syncFromScroll(), true)
  assert.equal(follower.isFollowing(), true)
  assert.deepEqual(calls.jumpHidden, [true, false, true])
  assert.equal(follower.followTail(), true)
  assert.equal(calls.scroll, 1, "one scroll write while following")

  // An explicit jump from a scrolled-up state pins the tail again.
  setMetrics(metrics(1000, 0, 400))
  follower.syncFromScroll()
  assert.equal(follower.isFollowing(), false)
  follower.jumpToLatest()
  assert.equal(follower.isFollowing(), true)
  assert.equal(calls.scroll, 2, "the jump performs the scroll write")
  assert.deepEqual(calls.jumpHidden, [true, false, true, false, true], "the jump re-syncs the control")
})

test("stream preview: deltas accumulate and coalesce to one flush per frame", () => {
  const { preview, frames, flushes } = fakePreview()
  preview.handleDelta({ text: "Phần một. " })
  assert.equal(frames.size, 1, "one frame scheduled")
  assert.equal(flushes.length, 0, "nothing flushed before the frame fires")

  preview.handleDelta({ text: "Phần hai." })
  preview.handleDelta({ thought: "đang suy nghĩ" })
  assert.equal(frames.size, 1, "bursty deltas do not schedule extra frames")

  frames.runAll()
  assert.equal(flushes.length, 1, "exactly one flush per frame")
  assert.deepEqual(flushes[0], { thought: "đang suy nghĩ", text: "Phần một. Phần hai." })

  // After the frame fired, the next delta schedules a fresh frame.
  preview.handleDelta({ text: " Phần ba." })
  assert.equal(frames.size, 1)
  frames.runAll()
  assert.deepEqual(flushes[1], { thought: "đang suy nghĩ", text: "Phần một. Phần hai. Phần ba." })

  // A delta carrying neither text nor thought schedules nothing.
  preview.handleDelta({})
  preview.handleDelta({ text: "", thought: "" })
  assert.equal(frames.size, 0)
})

test("stream preview: without a frame scheduler each delta flushes synchronously", () => {
  const flushes = []
  const preview = createStreamPreview({
    requestFrame: () => null, // headless Node: rAF absent
    onFlush: (model) => flushes.push(model),
  })
  preview.handleDelta({ text: "Phần một. " })
  preview.handleDelta({ text: "Phần hai." })
  assert.deepEqual(flushes, [
    { thought: null, text: "Phần một." },
    { thought: null, text: "Phần một. Phần hai." },
  ])
})

test("stream preview: visible-text stripping matches the recorded regex chain", () => {
  // Recorded from chat.js @ cc92fc3 (verbatim replace chain + trim).
  const matrix = [
    ["Phần một. Phần hai.", "Phần một. Phần hai."],
    ["Hello <think>secret reasoning</think> world", "Hello  world"],
    ["<think>only thought</think>", ""],
    ["<think>unterminated thought", ""],
    ["text <tool_call>{\"name\":\"x\"}</tool_call> tail", "text  tail"],
    ["<tool_call>unterminated", ""],
    ["   spaced   ", "spaced"],
    ["", ""],
    ["a<think>t</think>b<tool_call>c</tool_call>d", "abd"],
    ["<THINK>upper</THINK>visible", "visible"],
    ["line1\n<think>x\ny</think>\nline2", "line1\n\nline2"],
  ]
  for (const [input, expected] of matrix) {
    const { preview, frames, flushes } = fakePreview()
    preview.handleDelta({ text: input })
    assert.equal(preview.visibleText(), expected, `visibleText of ${JSON.stringify(input)}`)
    if (!input) {
      assert.equal(frames.size, 0, "an empty delta schedules no frame")
      continue
    }
    frames.runAll()
    const model = flushes[0]
    if (expected === "") {
      assert.equal(model.text, null, `input ${JSON.stringify(input)} renders no text slot`)
    } else {
      assert.equal(model.text, expected, `input ${JSON.stringify(input)}`)
    }
  }
})

test("stream preview: flush slot decisions match the recorded inline if-chain", () => {
  // Recorded from chat.js @ cc92fc3: thought renders when non-empty; text renders only when the
  // accumulated text is non-empty AND its visible slice is non-empty.
  const cases = [
    [{}, { thought: null, text: null }],
    [{ thought: "thinking…" }, { thought: "thinking…", text: null }],
    [{ text: "hello" }, { thought: null, text: "hello" }],
    [{ text: "   " }, { thought: null, text: null }],
    [{ text: "<think>x</think>" }, { thought: null, text: null }],
    [{ thought: "t", text: "<think>x</think>" }, { thought: "t", text: null }],
    [{ thought: "t", text: "hi <think>x</think>" }, { thought: "t", text: "hi" }],
  ]
  for (const [delta, expected] of cases) {
    const { preview, frames, flushes } = fakePreview()
    preview.handleDelta(delta)
    if (delta.text || delta.thought) {
      frames.runAll()
      assert.deepEqual(flushes[0], expected, `delta ${JSON.stringify(delta)}`)
    } else {
      assert.equal(frames.size, 0, "an empty delta schedules no frame")
      preview.flush()
      assert.deepEqual(flushes[0], expected)
    }
  }
})

test("stream preview: clear cancels the pending frame, drops the accumulation and notifies once", () => {
  const { preview, frames, flushes, clears } = fakePreview()
  preview.handleDelta({ text: "partial" })
  assert.equal(frames.size, 1)
  preview.clear()
  assert.equal(frames.size, 0, "the pending frame was cancelled")
  assert.equal(clears.length, 1, "the controller was notified to remove its elements")

  // A stale frame callback that still fires after clear flushes an empty model: nothing is
  // re-rendered (mirrors the CH-2 pin "ignores pending animation frames").
  preview.handleDelta({ text: "partial" })
  const staleCallback = [...frames.callbacks.values()][0]
  preview.clear()
  assert.equal(frames.size, 0)
  staleCallback()
  assert.deepEqual(flushes.at(-1), { thought: null, text: null }, "a stale frame renders nothing after clear")

  // Clear with no pending frame does not call the cancel path.
  const cancelled = []
  const preview2 = createStreamPreview({
    requestFrame: () => 0,
    cancelFrame: (handle) => cancelled.push(handle),
    onFlush: () => {},
  })
  preview2.clear()
  assert.deepEqual(cancelled, [], "no frame handle means no cancel call")
})

test("stream preview: late deltas after stop still render into the transient preview and are dropped on clear (pinned F-4, contract §7)", () => {
  const { preview, frames, flushes, clears } = fakePreview()
  preview.handleDelta({ text: "Phần một. " })
  preview.handleDelta({ text: "Phần hai." })
  frames.runAll()
  assert.deepEqual(flushes[0], { thought: null, text: "Phần một. Phần hai." })

  // Stop is clicked but the transport is not physically cancelled and the turn has not settled
  // yet: no clear has happened, so a late delta still accumulates and renders (F-4 preserved —
  // the module adds no cancellation check).
  preview.handleDelta({ text: " LATE_DELTA" })
  frames.runAll()
  assert.deepEqual(flushes[1], { thought: null, text: "Phần một. Phần hai. LATE_DELTA" },
    "the late delta still renders into the transient preview")

  // The turn settles: clear drops the whole accumulation. The final transcript is built from the
  // harness result in the controller, never from preview state, so the late delta cannot leak
  // into it (pinned by CH-2: "late delta absent from settled transcript").
  preview.clear()
  assert.equal(clears.length, 1)
  preview.flush()
  assert.deepEqual(flushes.at(-1), { thought: null, text: null }, "nothing of the dropped accumulation remains renderable")

  // A delta arriving after clear starts a fresh accumulation; the dropped text does not resurrect.
  preview.handleDelta({ text: "fresh" })
  frames.runAll()
  assert.deepEqual(flushes.at(-1), { thought: null, text: "fresh" })
})

test("message list: nextHistoryIndex is the current end of the history", () => {
  // Recorded from chat.js @ cc92fc3: session.getHistory().length.
  assert.equal(nextHistoryIndex([]), 0)
  assert.equal(nextHistoryIndex(["a"]), 1)
  assert.equal(nextHistoryIndex(["a", "b", "c"]), 3)
})

test("message list: classifyHistoryEntry routes roles and compaction markers as recorded", () => {
  // Recorded from the renderPersistedSession if-chain @ cc92fc3 with the real stripContextBlock.
  assert.deepEqual(classifyHistoryEntry({ role: "user", text: "plain question" }, 0), {
    kind: "user", text: "plain question", kinds: [], historyIndex: 0,
  })
  const contextBlock = ["<nixio-context>", "mentions: @CurrentPage @Selection", "page: 1 (01.png)", "selection: 1 box", "</nixio-context>"].join("\n")
  assert.deepEqual(classifyHistoryEntry({ role: "user", text: `Dịch khung này\n\n${contextBlock}` }, 1), {
    kind: "user", text: "Dịch khung này", kinds: ["CurrentPage", "Selection"], historyIndex: 1,
  })
  assert.deepEqual(classifyHistoryEntry({ role: "assistant", text: "answer **markdown**" }, 2), {
    kind: "assistant", text: "answer **markdown**",
  })
  assert.deepEqual(classifyHistoryEntry({ role: "user", text: "folded", compacted: true }, 3), {
    kind: "notice", roleClass: "system", text: "folded",
  })
  assert.deepEqual(classifyHistoryEntry({ role: "assistant", text: "folded answer", compacted: true }, 4), {
    kind: "notice", roleClass: "system", text: "folded answer",
  })
  assert.deepEqual(classifyHistoryEntry({ role: "system", text: "notice text" }, 5), {
    kind: "notice", roleClass: "system", text: "notice text",
  })
})

test("message list: planPersistedSession replaces the list, keeps order and indexes, pins the tail only when non-empty", () => {
  const empty = planPersistedSession([])
  assert.equal(empty.replace, true)
  assert.deepEqual(empty.entries, [])
  assert.equal(empty.pinTail, false, "an empty history leaves the welcome state and does not scroll")

  const plan = planPersistedSession([
    { role: "user", text: "câu hỏi" },
    { role: "assistant", text: "trả lời" },
    { role: "user", text: "đã gọn", compacted: true },
  ])
  assert.equal(plan.replace, true, "a persisted session rebuilds the list instead of appending")
  assert.equal(plan.pinTail, true)
  assert.deepEqual(plan.entries.map((entry) => entry.kind), ["user", "assistant", "notice"])
  assert.deepEqual(plan.entries.map((entry) => entry.historyIndex), [0, undefined, undefined],
    "only user entries carry a history index (the edit affordance)")
  assert.equal(plan.entries[0].historyIndex, 0)
  assert.equal(plan.entries[2].roleClass, "system", "the compaction marker reroutes to a system-class notice")
})

test("message list: planEditResend truncates history at the edited index as recorded", () => {
  const history = ["m0", "m1", "m2", "m3", "m4"]
  // Recorded from chat.js @ cc92fc3: slice(0, Math.max(0, historyIndex)) after the trim guard.
  assert.deepEqual(planEditResend(history, 2, "  revised prompt  "), {
    status: "ok", text: "revised prompt", history: ["m0", "m1"],
  })
  assert.deepEqual(planEditResend(history, 0, "x").history, [])
  assert.deepEqual(planEditResend(history, -1, "x").history, [], "a negative index clamps to 0")
  assert.deepEqual(planEditResend(history, 5, "x").history, ["m0", "m1", "m2", "m3", "m4"], "past-the-end keeps the whole list")

  // Empty trimmed text is a no-op and leaves history untouched (same reference).
  for (const initialText of ["   ", "", null]) {
    const plan = planEditResend(history, 2, initialText)
    assert.equal(plan.status, "empty")
    assert.equal(plan.history, history, "history is not truncated for an empty edit")
  }
})

test("message list: planRestoredTodos renders a standalone block only for a non-empty array", () => {
  // Recorded from chat.js @ cc92fc3: Array.isArray(todos) && todos.length.
  const todos = [{ id: "t1" }]
  assert.deepEqual(planRestoredTodos(todos), { replace: true, todos })
  assert.deepEqual(planRestoredTodos([]), { replace: true, todos: null })
  assert.deepEqual(planRestoredTodos(null), { replace: true, todos: null })
  assert.deepEqual(planRestoredTodos("nope"), { replace: true, todos: null })
  assert.deepEqual(planRestoredTodos({ length: 2 }), { replace: true, todos: null }, "a non-array with length is not a todo list")
})
