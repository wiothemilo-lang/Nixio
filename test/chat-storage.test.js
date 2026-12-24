import assert from "node:assert/strict"
import test from "node:test"
import {
  archiveProjectConversation,
  loadProjectChatSession,
  listProjectConversations,
  saveProjectChatSession,
  takeProjectConversation,
} from "../src/chat-storage.js"

function memoryStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
  }
}

const history = (text) => [
  { role: "user", text: `${text}\n\n<nixio-context>\nmentions: @Selection\n@Selection: 1 box\n</nixio-context>` },
  { role: "assistant", text: "Đã xong." },
]

test("a new conversation archives the old one under its project with a readable title", () => {
  const storage = memoryStorage()
  const id = archiveProjectConversation("proj-1", history("Dịch lại khung 3"), storage, { now: 1000 })
  assert.ok(id)
  const list = listProjectConversations("proj-1", storage)
  assert.equal(list.length, 1)
  assert.equal(list[0].title, "Dịch lại khung 3", "the context block never becomes the title")
  assert.equal(list[0].count, 2)
  assert.deepEqual(listProjectConversations("proj-2", storage), [])
})

test("an empty transcript is not archived and the archive keeps only the newest eight", () => {
  const storage = memoryStorage()
  assert.equal(archiveProjectConversation("proj-1", [], storage), null)
  for (let index = 0; index < 10; index++) archiveProjectConversation("proj-1", history(`Lượt ${index}`), storage, { now: 1000 + index })
  const list = listProjectConversations("proj-1", storage)
  assert.equal(list.length, 8)
  assert.equal(list[0].title, "Lượt 9")
})

test("a chat session reports whether storage accepted it and reloads bounded", () => {
  const quota = { getItem: () => null, setItem: () => { throw new Error("QuotaExceeded") } }
  assert.equal(
    saveProjectChatSession("proj-1", { history: [{ role: "user", text: "Hi" }] }, quota),
    false,
    "a rejected write must not claim the transcript was saved",
  )
  const storage = memoryStorage()
  storage.setItem("khung-thoai-chat-sessions", JSON.stringify({
    "proj-1": { todos: Array.from({ length: 100 }, (_, i) => ({ content: `t${i}`, status: "pending" })) },
  }))
  assert.equal(loadProjectChatSession("proj-1", storage).todos.length, 20, "load applies the same cap as save")
})

test("restoring a conversation returns its history and removes it from the archive", () => {
  const storage = memoryStorage()
  const id = archiveProjectConversation("proj-1", history("Rà xưng hô"), storage, { now: 5 })
  const restored = takeProjectConversation("proj-1", id, storage)
  assert.equal(restored.length, 2)
  assert.equal(restored[1].text, "Đã xong.")
  assert.deepEqual(listProjectConversations("proj-1", storage), [])
  assert.equal(takeProjectConversation("proj-1", id, storage), null)
})
