import assert from "node:assert/strict"
import test from "node:test"
import {
  archiveProjectConversation,
  listProjectConversations,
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

test("restoring a conversation returns its history and removes it from the archive", () => {
  const storage = memoryStorage()
  const id = archiveProjectConversation("proj-1", history("Rà xưng hô"), storage, { now: 5 })
  const restored = takeProjectConversation("proj-1", id, storage)
  assert.equal(restored.length, 2)
  assert.equal(restored[1].text, "Đã xong.")
  assert.deepEqual(listProjectConversations("proj-1", storage), [])
  assert.equal(takeProjectConversation("proj-1", id, storage), null)
})

test("conversation selection and per-model effort survive switching without persisting credentials", async () => {
  const { loadProjectChatSession, saveProjectChatSession, takeProjectSession } = await import("../src/chat-storage.js")
  const storage = memoryStorage()
  const selection = { providerId: "one", id: "vendor/model-name", effort: "high" }
  const efforts = [selection, { ...selection, providerId: "two", effort: "low" }]
  const choice = { ...selection, apiKey: "not-for-storage", baseUrl: "https://gateway.invalid" }
  saveProjectChatSession("p", { selection: choice, efforts }, storage)
  const saved = loadProjectChatSession("p", storage)
  assert.deepEqual(saved.selection, selection)
  assert.deepEqual(saved.efforts, efforts)
  const transcript = history("Test")
  const id = archiveProjectConversation("p", transcript, storage, { selection: choice, efforts })
  saveProjectChatSession("p", { history: transcript }, storage)
  assert.equal(loadProjectChatSession("p", storage).selection, undefined)
  assert.deepEqual(takeProjectSession("p", id, storage), { history: transcript, selection, efforts })
})
