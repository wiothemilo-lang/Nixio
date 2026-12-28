import assert from "node:assert/strict"
import test from "node:test"
import { createAgentSession } from "../src/agent-session.js"
import { changeKey } from "../src/agent-review.js"

function makeHarness(options = {}) {
  const projectId = "projectId" in options ? options.projectId : "project-a"
  const { active = false, storage = {} } = options
  const calls = []
  const state = { projectId, active }
  const fakes = {
    loadProjectChatSession: (id) => {
      calls.push(["loadSession", id])
      return { history: [{ role: "user", text: `saved:${id}` }], todos: [{ content: "todo", status: "pending" }] }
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
      return [{ id: "conv-1", title: "Old", count: 1, updatedAt: 10 }]
    },
    takeProjectConversation: (id, conversationId) => {
      calls.push(["take", id, conversationId])
      return null
    },
    loadProjectRejections: (id) => {
      calls.push(["loadRejections", id])
      return [{ key: `k-${id}`, value: "v" }]
    },
    saveProjectRejections: (id, entries) => {
      calls.push(["saveRejections", id, entries])
      return true
    },
    ...storage,
  }
  const session = createAgentSession({
    getProjectId: () => state.projectId,
    isTurnActive: () => state.active,
    storage: fakes,
  })
  return { session, state, calls }
}

test("loadSession defers while a turn is active, marks sync pending and leaves state and storage untouched", () => {
  const { session, state, calls } = makeHarness({ active: true })
  const current = [{ role: "user", text: "in-flight" }]
  const rejections = [{ key: "keep", value: "me" }]
  session.setHistory(current)
  session.setRejectionLog(rejections)

  assert.equal(session.loadSession("project-b"), null)
  assert.equal(session.getHistory(), current)
  assert.equal(session.getRejectionLog(), rejections)
  assert.deepEqual(calls, [], "deferred sync reads nothing from storage")
  assert.equal(session.consumeSyncPending(), true)
  assert.equal(session.consumeSyncPending(), false)

  state.active = false
  const saved = session.loadSession("project-b")
  assert.equal(session.consumeSyncPending(), false, "idle sync also clears a pending flag")
  assert.equal(saved.todos[0].content, "todo")
  assert.deepEqual(session.getHistory(), [{ role: "user", text: "saved:project-b" }])
  assert.deepEqual(session.getRejectionLog(), [{ key: "k-project-b", value: "v" }])
  assert.deepEqual(calls.map((c) => c[0]), ["loadSession", "loadRejections"])
  assert.equal(calls[0][1], "project-b")
})

test("loadSession defaults to getProjectId() and markSyncPending flags a deferred switch", () => {
  const { session, state, calls } = makeHarness({ projectId: "project-c" })
  session.markSyncPending()
  assert.equal(session.consumeSyncPending(), true)
  assert.equal(session.consumeSyncPending(), false)

  session.markSyncPending()
  session.loadSession()
  assert.equal(session.consumeSyncPending(), false)
  assert.deepEqual(calls[0], ["loadSession", "project-c"])

  // A falsy projectId is passed through to storage (chat-storage itself returns empty for falsy ids).
  state.projectId = null
  session.loadSession()
  assert.equal(calls.at(-2)[1], null)
})

test("turn origin resolution pins turnProjectId across project switches and endTurn restores fallback", () => {
  const { session, state } = makeHarness({ projectId: "origin" })
  assert.equal(session.getTurnProjectId(), null)
  assert.equal(session.resolveTurnProject(), "origin")

  assert.equal(session.beginTurn(), "origin")
  state.projectId = "destination"
  assert.equal(session.getTurnProjectId(), "origin")
  assert.equal(session.resolveTurnProject(), "origin")

  assert.equal(session.endTurn(), "origin")
  assert.equal(session.getTurnProjectId(), null)
  assert.equal(session.resolveTurnProject(), "destination")
})

test("saveTurnSession guards falsy resolved projectId before calling storage", () => {
  for (const emptyId of [null, "", undefined]) {
    const { session, calls } = makeHarness({ projectId: emptyId })
    session.saveTurnSession({ history: [{ role: "user", text: "hi" }], todos: [] })
    assert.deepEqual(calls, [], `no write for projectId ${String(emptyId)}`)
  }
})

test("saveTurnSession writes to explicit project via saveSession and to turn origin while active", () => {
  const { session, state, calls } = makeHarness({ projectId: "origin" })
  session.beginTurn()
  assert.equal(session.saveSession("explicit", { history: [], todos: [] }), true)
  assert.equal(session.saveSession(null, { history: [], todos: [] }), false)

  state.projectId = "destination"
  session.saveTurnSession({ history: [{ role: "user", text: "still origin" }], todos: [] })
  const saves = calls.filter((c) => c[0] === "saveSession")
  assert.deepEqual(saves.map((c) => c[1]), ["explicit", "origin"])
})

test("F-1 null turnProjectId stays pinned to its unsaved origin and skips persistence after a mid-turn switch", () => {
  const { session, state, calls } = makeHarness({ projectId: null })
  session.beginTurn() // turnProjectId becomes null (unsaved project)
  state.projectId = "project-dest"
  assert.equal(session.resolveTurnProject(), null, "active turn resolves its exact falsy origin, not current projectId")
  assert.equal(session.getTurnProjectId(), null)
  assert.equal(session.saveTurnSession({ history: [{ role: "user", text: "from unsaved" }], todos: [] }), false)
  assert.deepEqual(calls, [], "no session-history write reaches the destination project")

  const change = { kind: "text", pageId: "page-1", boxId: "box-1", field: "text", value: "v" }
  session.recordDecisions([], [change])
  assert.equal(session.getRejectionLog().length, 1, "decisions still update memory")
  assert.deepEqual(calls, [], "unsaved-origin rejections are not persisted into destination")

  assert.equal(session.endTurn(), null)
  assert.equal(session.resolveTurnProject(), "project-dest", "after turn end resolution returns to current project")

  const emptyOrigin = makeHarness({ projectId: "" })
  emptyOrigin.session.beginTurn()
  emptyOrigin.state.projectId = "project-dest"
  assert.equal(emptyOrigin.session.saveTurnSession({ history: [{ role: "user", text: "empty id" }], todos: [] }), false)
  assert.deepEqual(emptyOrigin.calls, [], '"" origin also stays memory-only')
})

test("restoreConversation takes target before archiving current, then overwrites active session with empty todos", () => {
  const restored = [{ role: "user", text: "restored turn" }]
  const { session, calls } = makeHarness({
    storage: { takeProjectConversation: (id, conversationId) => {
      calls.push(["take", id, conversationId])
      return restored
    } },
  })
  const current = [{ role: "user", text: "current turn" }]
  session.setHistory(current)

  assert.equal(session.restoreConversation("conv-target"), restored)
  assert.equal(session.getHistory(), restored)
  assert.deepEqual(calls.map((c) => c[0]), ["take", "archive", "saveSession"])
  assert.deepEqual(calls[0], ["take", "project-a", "conv-target"])
  assert.equal(calls[1][2], current, "archives the previous in-memory transcript")
  assert.deepEqual(calls[2], ["saveSession", "project-a", { history: restored, todos: [], conversationId: session.getConversationId() }])
})

test("restoreConversation leaves history and storage untouched beyond take when target is missing, and skips archiving empty history", () => {
  const { session, calls } = makeHarness()
  const current = [{ role: "assistant", text: "still here" }]
  session.setHistory(current)
  assert.equal(session.restoreConversation("missing"), null)
  assert.equal(session.getHistory(), current)
  assert.deepEqual(calls, [["take", "project-a", "missing"]])

  session.setHistory([])
  const restored = [{ role: "user", text: "into empty" }]
  let tookCount = 0
  const second = makeHarness({
    storage: { takeProjectConversation: () => { tookCount += 1; return restored } },
  })
  second.session.setHistory([])
  assert.equal(second.session.restoreConversation("conv-empty-target"), restored)
  assert.equal(tookCount, 1)
  assert.deepEqual(second.calls.map((c) => c[0]), ["saveSession"])
})

test("restoreConversation calls take first even when projectId is falsy and storage refuses to take", () => {
  const { session, calls } = makeHarness({ projectId: null })
  session.setHistory([{ role: "user", text: "unsaved" }])
  assert.equal(session.restoreConversation("any"), null)
  assert.deepEqual(calls, [["take", null, "any"]])
})

test("clearSession archives only non-empty history under a truthy projectId and clears session storage last", () => {
  const { session, calls } = makeHarness()
  session.setHistory([{ role: "user", text: "bye" }])
  session.clearSession()
  assert.deepEqual(session.getHistory(), [])
  assert.deepEqual(calls.map((c) => c[0]), ["archive", "clearSession"])

  const empty = makeHarness()
  empty.session.clearSession()
  assert.deepEqual(empty.calls.map((c) => c[0]), ["clearSession"], "nothing to archive, but active session key still cleared")

  for (const falsyId of [null, ""]) {
    const unsaved = makeHarness({ projectId: falsyId })
    unsaved.session.setHistory([{ role: "user", text: "memory only" }])
    unsaved.session.clearSession()
    assert.deepEqual(unsaved.session.getHistory(), [])
    assert.deepEqual(unsaved.calls, [], "unsaved project neither archives nor calls clear storage")
  }
})

test("listConversations and archiveCurrent delegate using current projectId defaults", () => {
  const { session, state, calls } = makeHarness({ projectId: "p-list" })
  assert.equal(session.listConversations()[0].id, "conv-1")
  assert.deepEqual(calls[0], ["listConversations", "p-list"])

  assert.equal(session.archiveCurrent(), null, "empty history is not archived")
  session.setHistory([{ role: "user", text: "keep" }])
  state.projectId = null
  assert.equal(session.archiveCurrent(), null, "falsy projectId is not archived by archiveCurrent")
  state.projectId = "p-list"
  assert.equal(session.archiveCurrent(), "archived-1")
  assert.equal(calls.at(-1)[1], "p-list")
})

test("recordDecisions updates rejection memory and persists only for non-empty decisions with truthy projectId", () => {
  const { session, calls } = makeHarness({ projectId: "p-rej", storage: { loadProjectRejections: () => [] } })
  const change = { kind: "text", pageId: "page-1", boxId: "box-1", field: "text", value: "short text" }

  session.recordDecisions([], [change])
  assert.equal(session.getRejectionLog().length, 1)
  assert.equal(calls.at(-1)[0], "saveRejections")
  assert.equal(calls.at(-1)[1], "p-rej")

  session.recordDecisions([], [])
  assert.equal(calls.filter((c) => c[0] === "saveRejections").length, 1, "no-op decisions are not persisted")

  session.recordDecisions([change], [])
  assert.equal(session.getRejectionLog().length, 0, "applied change clears its rejection")

  const unsaved = makeHarness({ projectId: null })
  unsaved.session.recordDecisions([], [change])
  assert.equal(unsaved.session.getRejectionLog().length, 1)
  assert.deepEqual(unsaved.calls, [], "rejections stay in memory only without a projectId")
})

test("recordDecisions with explicit projectId writes origin rejections after endTurn instead of current project", () => {
  const { session, state, calls } = makeHarness({ projectId: "project-a", storage: { loadProjectRejections: () => [] } })
  const change = { kind: "text", pageId: "page-1", boxId: "box-1", field: "text", value: "short text" }
  session.beginTurn("project-a")
  session.endTurn()
  state.projectId = "project-b"

  session.recordDecisions([], [change], "project-a")
  assert.equal(session.getRejectionLog().length, 1, "in-memory rejection log still updates")
  const saves = calls.filter((c) => c[0] === "saveRejections")
  assert.equal(saves.length, 1)
  assert.equal(saves[0][1], "project-a", "explicit origin wins over current getProjectId() after turn end")

  session.recordDecisions([change], [], "project-a")
  assert.equal(session.getRejectionLog().length, 0, "applied decisions still clear in-memory rejections")
  assert.equal(calls.filter((c) => c[0] === "saveRejections").at(-1)[1], "project-a")

  // Omitting the third argument keeps the legacy resolveTurnProject() fallback.
  session.recordDecisions([], [change])
  assert.equal(calls.filter((c) => c[0] === "saveRejections").at(-1)[1], "project-b")
})

test("recordDecisions with explicit falsy origin stays memory-only even when current project is truthy", () => {
  for (const emptyOrigin of [null, ""]) {
    const { session, state, calls } = makeHarness({ projectId: emptyOrigin })
    const change = { kind: "text", pageId: "page-1", boxId: "box-1", field: "text", value: "v" }
    session.beginTurn(emptyOrigin)
    session.endTurn()
    state.projectId = "project-dest"

    session.recordDecisions([], [change], emptyOrigin)
    assert.equal(session.getRejectionLog().length, 1, "rejection still recorded in memory")
    assert.deepEqual(calls.filter((c) => c[0] === "saveRejections"), [], `no storage write for falsy origin ${JSON.stringify(emptyOrigin)}`)
  }
})

test("conversationId persists across save/load, changes on clear, and is restored from archive metadata", (t) => {
  const previousStorage = globalThis.localStorage
  const data = new Map()
  globalThis.localStorage = {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  }
  t.after(() => {
    if (previousStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previousStorage
  })

  const session = createAgentSession({ getProjectId: () => "conv-proj" })
  session.loadSession()
  const firstId = session.getConversationId()
  assert.match(firstId, /^conv_conv-proj_/)

  session.setHistory([{ role: "user", text: "một" }])
  assert.equal(session.saveTurnSession({ history: session.getHistory(), todos: [] }), true)
  session.loadSession()
  assert.equal(session.getConversationId(), firstId, "reload of active session restores stored conversationId")

  session.clearSession()
  const secondId = session.getConversationId()
  assert.notEqual(secondId, firstId, "new conversation gets a fresh discriminator")

  session.setHistory([{ role: "user", text: "hai" }])
  session.saveTurnSession({ history: session.getHistory(), todos: [] })
  session.restoreConversation(session.listConversations()[0].id)
  assert.equal(session.getConversationId(), firstId, "archive restore brings back original conversationId")
  assert.deepEqual(session.getHistory().map((m) => m.text), ["một"])
})

test("store round-trips against real chat-storage persistence when no storage overrides are injected", (t) => {
  const previousStorage = globalThis.localStorage
  const data = new Map()
  globalThis.localStorage = {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  }
  t.after(() => {
    if (previousStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previousStorage
  })

  const state = { projectId: "real-project" }
  const session = createAgentSession({ getProjectId: () => state.projectId })
  session.setHistory([{ role: "user", text: "Xin chào" }, { role: "assistant", text: "Chào bạn" }])
  assert.equal(session.saveTurnSession({ history: session.getHistory(), todos: [] }), true)

  session.clearSession()
  assert.deepEqual(session.getHistory(), [])
  assert.equal(session.listConversations().length, 1)
  const archivedId = session.listConversations()[0].id

  assert.deepEqual(session.restoreConversation(archivedId).map((m) => m.text), ["Xin chào", "Chào bạn"])
  assert.deepEqual(session.listConversations(), [])
  assert.equal(session.loadSession("real-project").history.length, 2)
})

test("F-10: recordDecisions merges into the target project's own log, never the currently loaded one", () => {
  const stored = new Map([
    ["project-a", [{ key: "a-seed", value: "a-val" }]],
    ["project-b", [{ key: "b-seed", value: "b-val" }]],
    ["project-c", [{ key: "c-seed", value: "c-val" }]],
  ])
  const loads = []
  const storage = {
    loadProjectChatSession: () => ({ history: [], todos: [] }),
    loadProjectRejections: (id) => {
      loads.push(id)
      return (stored.get(id) ?? []).map((entry) => ({ ...entry }))
    },
    saveProjectRejections: (id, entries) => {
      stored.set(id, entries.map((entry) => ({ ...entry })))
      return true
    },
  }
  const { session, state } = makeHarness({ projectId: "project-a", storage })
  session.loadSession("project-a")
  state.projectId = "project-b"
  session.loadSession("project-b")
  assert.deepEqual(session.getRejectionLog().map((entry) => entry.key), ["b-seed"])

  const changeA = { kind: "text", pageId: "pa", boxId: "pa-b1", field: "text", after: "A proposal" }
  const changeB = { kind: "text", pageId: "pb", boxId: "pb-b1", field: "text", after: "B proposal" }

  // A late rejection for A while B is loaded merges into A's stored log, never into B's in-memory log.
  session.recordDecisions([], [changeA], "project-a")
  assert.deepEqual(stored.get("project-a").map((entry) => entry.key).sort(), ["a-seed", changeKey(changeA)].sort())
  assert.ok(!stored.get("project-a").some((entry) => entry.key === "b-seed"), "B's entry never leaks into A's slot")
  assert.deepEqual(stored.get("project-b").map((entry) => entry.key), ["b-seed"], "B's slot untouched by A's decision")
  assert.deepEqual(session.getRejectionLog().map((entry) => entry.key), ["b-seed"], "open session log still belongs to B")

  // A subsequent legitimate B decision saves B's own log without picking up A's late rejection.
  session.recordDecisions([], [changeB], "project-b")
  assert.ok(!stored.get("project-b").some((entry) => entry.pageId === "pa"), "A's change never leaks into B's slot")
  assert.deepEqual(stored.get("project-b").map((entry) => entry.key).sort(), ["b-seed", changeKey(changeB)].sort())

  // Cached target log is reused on the next decision for A, and applied decisions clear only A's entry.
  loads.length = 0
  session.recordDecisions([changeA], [], "project-a")
  assert.deepEqual(loads, [], "already-cached target log is not reloaded from storage")
  assert.deepEqual(stored.get("project-a").map((entry) => entry.key), ["a-seed"], "applied decision clears A's rejection only")
  assert.deepEqual(stored.get("project-b").map((entry) => entry.key).sort(), ["b-seed", changeKey(changeB)].sort())

  // An uncached third project's first decision loads that project's stored log before merging.
  session.recordDecisions([], [{ kind: "text", pageId: "pc", boxId: "pc-b1", field: "text", after: "C proposal" }], "project-c")
  assert.deepEqual(loads, ["project-c"])
  assert.ok(stored.get("project-c").some((entry) => entry.key === "c-seed"))
  assert.ok(!stored.get("project-c").some((entry) => entry.pageId === "pa" || entry.pageId === "pb"))

  // Falsy target without cache starts from an empty memory-only log and never touches storage.
  const beforeFalsySaves = stored.size
  session.recordDecisions([], [{ kind: "text", pageId: "pu", boxId: "pu-b1", field: "text", after: "unsaved" }], null)
  assert.deepEqual(loads, ["project-c"], "falsy target never reads project rejection storage")
  assert.equal(stored.size, beforeFalsySaves, "falsy target never persists")
  assert.ok(![...stored.values()].flat().some((entry) => entry.pageId === "pu"), "falsy target never writes into a saved project")
})
