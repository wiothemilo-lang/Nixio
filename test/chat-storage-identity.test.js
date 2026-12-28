import assert from "node:assert/strict"
import test from "node:test"
import { createAgentSession } from "../src/agent-session.js"
import {
  CHAT_SESSION_VERSION,
  archiveProjectConversation,
  clearProjectChatSession,
  createConversationId,
  listProjectConversations,
  loadProjectChatSession,
  saveProjectChatSession,
  takeProjectConversation,
} from "../src/chat-storage.js"

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  }
}

const seedHistory = [
  { role: "user", text: "Old question" },
  { role: "assistant", text: "Old answer" },
]

test("legacy unversioned active session migrates on read with a deterministic conversationId and no data loss", () => {
  const storage = memoryStorage({
    "khung-thoai-chat-sessions": JSON.stringify({
      "proj-legacy": { history: seedHistory, todos: [{ content: "giữ todo", status: "pending" }], updatedAt: 1234 },
    }),
  })
  const first = loadProjectChatSession("proj-legacy", storage)
  const second = loadProjectChatSession("proj-legacy", storage)
  assert.equal(first.version, CHAT_SESSION_VERSION)
  assert.equal(first.conversationId, "conv_proj-legacy", "legacy record keeps the historical conv_<projectId> id")
  assert.equal(second.conversationId, first.conversationId, "repeated reads before save are stable")
  assert.deepEqual(first.history, seedHistory)
  assert.deepEqual(first.todos, [{ content: "giữ todo", status: "pending" }])
  assert.equal(first.updatedAt, 1234)

  // Raw on-disk record is not rewritten destructively by a read, and once saved it carries v1.
  assert.equal(JSON.parse(storage.getItem("khung-thoai-chat-sessions"))["proj-legacy"].version, undefined)
  assert.equal(saveProjectChatSession("proj-legacy", first, storage), true)
  const stored = JSON.parse(storage.getItem("khung-thoai-chat-sessions"))["proj-legacy"]
  assert.equal(stored.version, CHAT_SESSION_VERSION)
  assert.equal(stored.conversationId, "conv_proj-legacy")
  assert.deepEqual(stored.history, seedHistory)
  assert.deepEqual(stored.todos, first.todos)
})

test("legacy archive entry without conversationId migrates on restore and old takeProjectConversation shape still works", () => {
  const legacyArchive = {
    "proj-1": {
      conversations: [{ id: "conv-abc-0", title: "Legacy archive", history: seedHistory, updatedAt: 99 }],
      updatedAt: 99,
    },
  }
  const storage = memoryStorage({ "khung-thoai-chat-archive": JSON.stringify(legacyArchive) })
  const listed = listProjectConversations("proj-1", storage)
  assert.equal(listed[0].title, "Legacy archive")
  assert.equal(listed[0].count, 2)
  assert.equal(listed[0].conversationId, "conv_proj-1_conv-abc-0")

  // Default call signature (legacy code path) still returns a plain history array.
  const takenLegacyShape = takeProjectConversation("proj-1", "conv-abc-0", storage)
  assert.ok(Array.isArray(takenLegacyShape))
  assert.deepEqual(takenLegacyShape, seedHistory)

  // A v1 archive entry also reads cleanly through the legacy default signature and through withMeta.
  const id = archiveProjectConversation("proj-1", seedHistory, storage, { now: 1000, conversationId: "conv_proj-1_custom" })
  const rawEntry = JSON.parse(storage.getItem("khung-thoai-chat-archive"))["proj-1"].conversations[0]
  assert.equal(rawEntry.version, CHAT_SESSION_VERSION)
  assert.equal(rawEntry.conversationId, "conv_proj-1_custom")
  const meta = takeProjectConversation("proj-1", id, storage, { withMeta: true })
  assert.deepEqual(meta, { version: CHAT_SESSION_VERSION, conversationId: "conv_proj-1_custom", history: seedHistory })

  const idLegacyCaller = archiveProjectConversation("proj-1", seedHistory, storage, { now: 2000, conversationId: "conv_proj-1_x" })
  assert.deepEqual(takeProjectConversation("proj-1", idLegacyCaller, storage), seedHistory)
})

test("new v1 records are readable by the pre-P1-7 code path without data loss (rollback)", () => {
  const storage = memoryStorage()
  const conversationId = createConversationId("proj-rb")
  saveProjectChatSession("proj-rb", { history: seedHistory, todos: [{ content: "t", status: "in_progress" }], conversationId }, storage)
  const rawSession = JSON.parse(storage.getItem("khung-thoai-chat-sessions"))["proj-rb"]

  // Pre-P1-7 loadProjectChatSession only read entry.history / entry.todos / entry.updatedAt.
  assert.equal(Array.isArray(rawSession.history), true)
  assert.equal(typeof rawSession.todos[0].content, "string")
  assert.equal(typeof rawSession.updatedAt, "number")
  assert.deepEqual(
    { history: rawSession.history, todos: rawSession.todos, updatedAt: rawSession.updatedAt },
    { history: seedHistory, todos: [{ content: "t", status: "in_progress" }], updatedAt: rawSession.updatedAt },
  )

  archiveProjectConversation("proj-rb", seedHistory, storage, { now: 5, conversationId })
  const rawArchive = JSON.parse(storage.getItem("khung-thoai-chat-archive"))["proj-rb"].conversations[0]
  // Pre-P1-7 archive readers only used id, title, history and updatedAt.
  assert.equal(typeof rawArchive.id, "string")
  assert.equal(typeof rawArchive.title, "string")
  assert.deepEqual(rawArchive.history, seedHistory)
  assert.equal(rawArchive.updatedAt, 5)
  assert.deepEqual(takeProjectConversation("proj-rb", rawArchive.id, storage), seedHistory)
})

test("two conversations in one project survive storage round-trip and archive restore with distinct identities", () => {
  const storage = memoryStorage()
  const boundStorage = {
    loadProjectChatSession: (id) => loadProjectChatSession(id, storage),
    saveProjectChatSession: (id, fields) => saveProjectChatSession(id, fields, storage),
    clearProjectChatSession: (id) => clearProjectChatSession(id, storage),
    archiveProjectConversation: (id, history, _storage, opts) => archiveProjectConversation(id, history, storage, opts),
    listProjectConversations: (id) => listProjectConversations(id, storage),
    takeProjectConversation: (id, conversationId, _storage, opts) => takeProjectConversation(id, conversationId, storage, opts),
  }
  const reloaded = createAgentSession({ getProjectId: () => "proj-2", storage: boundStorage })
  reloaded.loadSession()
  const firstId = reloaded.getConversationId()
  reloaded.setHistory(seedHistory)
  assert.equal(reloaded.saveTurnSession({ history: seedHistory, todos: [] }), true)

  const secondStore = createAgentSession({ getProjectId: () => "proj-2", storage: boundStorage })
  secondStore.loadSession()
  assert.equal(secondStore.getConversationId(), firstId, "fresh session store instance restores persisted conversationId")

  secondStore.clearSession()
  const secondId = secondStore.getConversationId()
  assert.notEqual(secondId, firstId)
  secondStore.setHistory([{ role: "user", text: "second conversation" }])
  secondStore.saveTurnSession({ history: secondStore.getHistory(), todos: [] })
  assert.equal(loadProjectChatSession("proj-2", storage).conversationId, secondId)

  secondStore.restoreConversation(secondStore.listConversations()[0].id)
  assert.equal(secondStore.getConversationId(), firstId)
  assert.equal(loadProjectChatSession("proj-2", storage).conversationId, firstId)
  assert.deepEqual(loadProjectChatSession("proj-2", storage).history, seedHistory)
  assert.equal(secondStore.listConversations()[0].conversationId, secondId, "outgoing conversation archived with its own conversationId")
})
