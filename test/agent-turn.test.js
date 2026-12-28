import assert from "node:assert/strict"
import test from "node:test"
import { createAgentSession } from "../src/agent-session.js"
import { createAgentTurn } from "../src/agent-turn.js"

// Pure unit tests for the turn coordinator, without the controller DOM harness. The session store
// is the real createAgentSession over fake storage, wired exactly like the controller wires it:
// the store reads the coordinator's active-run signal through isTurnActive.
function makeHarness(options = {}) {
  const projectId = "projectId" in options ? options.projectId : "project-a"
  const { storage = {}, now = () => 1700000000000 } = options
  const calls = []
  const state = { projectId }
  const fakes = {
    loadProjectChatSession: (id) => {
      calls.push(["loadSession", id])
      return { history: [{ role: "user", text: `saved:${id}` }], todos: [] }
    },
    saveProjectChatSession: (id, fields) => {
      calls.push(["saveSession", id, fields])
      return true
    },
    clearProjectChatSession: (id) => {
      calls.push(["clearSession", id])
    },
    archiveProjectConversation: (id, history) => {
      calls.push(["archive", id, history])
      return "archived-1"
    },
    listProjectConversations: (id) => {
      calls.push(["listConversations", id])
      return []
    },
    takeProjectConversation: (id, conversationId) => {
      calls.push(["take", id, conversationId])
      return null
    },
    loadProjectRejections: (id) => {
      calls.push(["loadRejections", id])
      return []
    },
    saveProjectRejections: (id, entries) => {
      calls.push(["saveRejections", id, entries])
      return true
    },
    ...storage,
  }
  const turns = createAgentTurn({
    getProjectId: () => state.projectId,
    getSession: () => session,
    now,
  })
  const session = createAgentSession({
    getProjectId: () => state.projectId,
    isTurnActive: () => turns.isActive(),
    storage: fakes,
  })
  return { turns, session, state, calls }
}

test("acquire owns the active-run lock: duplicate-begin refusal while active and exactly-once release", () => {
  const { turns } = makeHarness()
  assert.equal(turns.isActive(), false)
  assert.equal(turns.stop(), false, "no run to stop")
  assert.equal(turns.isAborted(), false)

  const first = turns.acquire()
  assert.ok(first instanceof AbortController)
  assert.equal(turns.isActive(), true)
  assert.equal(turns.acquire(), null, "duplicate begin refused while a run is active")
  assert.equal(turns.isActive(), true, "the refused begin leaves the active run untouched")

  assert.equal(turns.release(first), true)
  assert.equal(turns.isActive(), false)
  assert.equal(turns.release(first), false, "repeat release is a no-op")
  assert.equal(turns.release(), false, "release with nothing active is a no-op")

  const second = turns.acquire()
  assert.ok(second instanceof AbortController)
  assert.notEqual(second, first, "a new run gets a fresh controller")
  assert.equal(turns.release(first), false, "a stale handle cannot release the new run's lock")
  assert.equal(turns.isActive(), true)
  assert.equal(turns.release(), true, "release without a handle releases whatever is active")
  assert.equal(turns.isActive(), false)
})

test("stop aborts the active run's signal and isAborted reports it for catch-path decisions", () => {
  const { turns } = makeHarness()
  const handle = turns.acquire()
  let abortEvents = 0
  handle.signal.addEventListener("abort", () => {
    abortEvents += 1
  })
  assert.equal(handle.signal.aborted, false)
  assert.equal(turns.isAborted(), false)

  assert.equal(turns.stop(), true)
  assert.equal(handle.signal.aborted, true, "the acquired handle's signal is the one stop() aborts")
  assert.equal(abortEvents, 1)
  assert.equal(turns.isAborted(), true)
  assert.equal(turns.stop(), true, "abort is idempotent while the run is still active")
  assert.equal(abortEvents, 1, "the abort event fires exactly once")

  turns.release(handle)
  assert.equal(turns.isAborted(), false, "no active run means nothing to report")
  assert.equal(turns.stop(), false)

  const next = turns.acquire()
  assert.equal(next.signal.aborted, false, "a new run gets a fresh, un-aborted signal")
  turns.release(next)
})

test("beginTurn/endTurn pair with the session store: origin pinning, lock release, end exactly once", () => {
  const { turns, session, state, calls } = makeHarness({ projectId: "origin" })
  assert.equal(session.resolveTurnProject(), "origin")

  assert.equal(turns.beginTurn(), "origin", "beginTurn returns the pinned origin like session.beginTurn")
  turns.acquire()
  state.projectId = "destination"
  assert.equal(session.resolveTurnProject(), "origin", "the origin stays pinned across a mid-turn switch")

  const settlement = turns.endTurn()
  assert.deepEqual(settlement, { startedIn: "origin", shouldFlush: true }, "origin != open project flushes the deferred sync")
  assert.equal(turns.isActive(), false, "endTurn releases the active-run lock")
  assert.equal(session.getTurnProjectId(), null)
  assert.equal(session.resolveTurnProject(), "destination", "after settlement the open project resolves again")

  // Exactly once: a repeat endTurn touches neither the session store nor the lock.
  session.markSyncPending()
  assert.deepEqual(turns.endTurn(), { startedIn: null, shouldFlush: false })
  assert.equal(session.consumeSyncPending(), true, "the no-op endTurn did not consume the pending flag")
  assert.deepEqual(calls, [], "settlement bookkeeping causes no storage traffic")

  // The lifecycle is reusable: a new turn pins the now-open project and settles without a flush.
  assert.equal(turns.beginTurn(), "destination")
  turns.acquire()
  assert.deepEqual(turns.endTurn(), { startedIn: "destination", shouldFlush: false })
})

test("endTurn flushes the deferred sync only when a switch was deferred or the origin is not the open project", () => {
  // (a) A project switch during the turn deferred loadSession; settlement must flush it.
  {
    const { turns, session } = makeHarness({ projectId: "p" })
    turns.beginTurn()
    turns.acquire()
    assert.equal(session.loadSession("p"), null, "switch defers while the run is active")
    assert.deepEqual(turns.endTurn(), { startedIn: "p", shouldFlush: true })
  }
  // (b) No deferred switch and the origin is the open project: no flush.
  {
    const { turns } = makeHarness({ projectId: "p" })
    turns.beginTurn()
    turns.acquire()
    assert.deepEqual(turns.endTurn(), { startedIn: "p", shouldFlush: false })
  }
  // (c) Falsy unsaved origin vs an open project: flush, so memory-only history never carries over.
  {
    const { turns, state } = makeHarness({ projectId: null })
    turns.beginTurn()
    turns.acquire()
    state.projectId = "project-b"
    assert.deepEqual(turns.endTurn(), { startedIn: null, shouldFlush: true })
  }
  // (d) Falsy origin and falsy open project: no flush.
  {
    const { turns } = makeHarness({ projectId: null })
    turns.beginTurn()
    turns.acquire()
    assert.deepEqual(turns.endTurn(), { startedIn: null, shouldFlush: false })
  }
})

test("mintRunId and captureIdentity pin the frozen runIdentity shape with conversationId from the session store", () => {
  const { turns, session } = makeHarness({ projectId: "project-1", now: () => 1700000000000 })
  // Format recorded by running the controller's old inline code: `turn_${Date.now()}` -> turn_1798200924158.
  const runId = turns.mintRunId()
  assert.equal(runId, "turn_1700000000000")

  const identity = turns.captureIdentity({ runId, projectId: "project-1", reviewSessionId: "rev-1" })
  assert.deepEqual(Object.keys(identity).sort(), ["conversationId", "projectId", "reviewSessionId", "runId"])
  assert.equal(identity.runId, runId)
  assert.equal(identity.projectId, "project-1")
  assert.equal(identity.reviewSessionId, "rev-1")
  assert.equal(identity.conversationId, session.getConversationId(), "conversationId is read from the session store at capture time")
  // Format recorded from the real session store: conv_project-1_4f36103c-4f13-4a3d-b783-dd2d2ca6594c.
  assert.match(identity.conversationId, /^conv_project-1_/)

  // A new conversation mints a fresh id; the next capture reads it from the store.
  session.clearSession()
  const next = turns.captureIdentity({ runId: "turn_2", projectId: "project-1", reviewSessionId: "rev-2" })
  assert.notEqual(next.conversationId, identity.conversationId)
  assert.equal(next.conversationId, session.getConversationId())
})

test("the session store sees the coordinator's signal through the isTurnActive wiring and defers loadSession", () => {
  const { turns, session, calls } = makeHarness({ projectId: "project-a" })
  // Idle: loadSession reads storage and adopts the saved transcript.
  assert.ok(session.loadSession("project-b"))
  assert.deepEqual(calls.map((c) => c[0]), ["loadSession", "loadRejections"])

  // A turn starts (origin pinned, lock held): a project switch now defers through the wiring.
  calls.length = 0
  turns.beginTurn()
  turns.acquire()
  session.setHistory([{ role: "user", text: "in-flight" }])
  assert.equal(session.loadSession("project-c"), null, "loadSession defers while the coordinator reports an active run")
  assert.deepEqual(calls, [], "the deferred switch reads nothing from storage")
  assert.deepEqual(session.getHistory(), [{ role: "user", text: "in-flight" }], "in-memory history untouched")

  // Settlement consumes the deferred-sync flag and releases the signal.
  const settlement = turns.endTurn()
  assert.deepEqual(settlement, { startedIn: "project-a", shouldFlush: true })
  assert.equal(session.consumeSyncPending(), false, "endTurn consumed the deferred-sync flag")

  // Idle again: loadSession loads immediately.
  assert.ok(session.loadSession("project-c"))
  assert.deepEqual(session.getHistory(), [{ role: "user", text: "saved:project-c" }])
})

test("createAgentTurn with no injected dependencies still owns the lock questions", () => {
  const turns = createAgentTurn()
  assert.equal(turns.isActive(), false)
  assert.equal(turns.stop(), false)
  assert.equal(turns.isAborted(), false)
  const handle = turns.acquire()
  assert.ok(handle instanceof AbortController)
  assert.equal(turns.isActive(), true)
  assert.equal(turns.acquire(), null)
  assert.equal(turns.release(handle), true)
  assert.match(turns.mintRunId(), /^turn_\d+$/)
})
