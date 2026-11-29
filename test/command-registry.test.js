import assert from "node:assert/strict"
import test from "node:test"
import {
  RECENT_COMMANDS_KEY,
  commandTitle,
  createRecentCommands,
  defineCommand,
  foldText,
  fuzzyMatch,
  isCommandAvailable,
  rankCommands,
  recentCommandLimit,
} from "../src/command-registry.js"

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    data,
  }
}

const titles = {
  "cmd.translate": "Dịch trang đang mở",
  "cmd.undo": "Hoàn tác",
  "cmd.undoRetouch": "Hoàn tác nét redraw",
  "cmd.compare": "So sánh với ảnh gốc",
  "cmd.locale": "Ngôn ngữ: {label}",
}
const t = (key, params) => (titles[key] ?? key).replace("{label}", params?.label ?? "")

const noop = () => {}
const commands = [
  defineCommand({ id: "translate.page", titleKey: "cmd.translate", category: "translate", when: (c) => c.hasPage, run: noop }),
  defineCommand({ id: "edit.undo", titleKey: "cmd.undo", category: "edit", keywords: ["undo"], run: noop }),
  defineCommand({ id: "edit.undoRetouch", titleKey: "cmd.undoRetouch", category: "edit", run: noop }),
  defineCommand({ id: "view.compare", titleKey: "cmd.compare", category: "view", keywords: ["before after"], when: (c) => c.hasPage, run: noop }),
  defineCommand({ id: "locale.ja", titleKey: "cmd.locale", titleParams: { label: "日本語" }, category: "preferences", run: noop }),
]

test("defineCommand freezes the descriptor and rejects incomplete commands", () => {
  const command = defineCommand({ id: "a", titleKey: "k", keywords: ["x"], run: noop })
  assert.ok(Object.isFrozen(command))
  assert.ok(Object.isFrozen(command.keywords))
  assert.equal(command.category, "general")
  assert.equal(command.when(), true)
  assert.throws(() => defineCommand({ titleKey: "k", run: noop }), TypeError)
  assert.throws(() => defineCommand({ id: "a", run: noop }), TypeError)
  assert.throws(() => defineCommand({ id: "a", titleKey: "k" }), TypeError)
})

test("foldText strips Vietnamese diacritics and keeps a per-character index map", () => {
  const { text, map } = foldText("Đổi Dịch")
  assert.equal(text, "doi dich")
  assert.equal(map.length, text.length)
  assert.equal(map[5], 5)
  assert.equal(foldText(null).text, "")
})

test("fuzzyMatch is diacritic-insensitive and ignores spaces in the query", () => {
  const match = fuzzyMatch("dich trang", "Dịch trang đang mở")
  assert.ok(match)
  assert.deepEqual(match.indices, [0, 1, 2, 3, 5, 6, 7, 8, 9])
  assert.ok(fuzzyMatch("DỊCH", "dich trang"))
  assert.equal(fuzzyMatch("xyz", "Dịch trang"), null)
  assert.equal(fuzzyMatch("dich trang dang mo nhieu", "Dịch"), null)
  assert.deepEqual(fuzzyMatch("  ", "anything"), { score: 0, indices: [] })
  assert.equal(fuzzyMatch("a", ""), null)
})

test("fuzzyMatch prefers word starts and consecutive runs over scattered letters", () => {
  const initials = fuzzyMatch("ss", "So sánh")
  assert.deepEqual(initials.indices, [0, 3], "both word starts beat the scattered s in 'sánh'")
  const tight = fuzzyMatch("comp", "Compare original")
  const loose = fuzzyMatch("comp", "Cleanup of mask points")
  assert.ok(tight.score > loose.score)
  const camel = fuzzyMatch("ts", "toggleSidebar")
  assert.deepEqual(camel.indices, [0, 6])
  assert.equal(fuzzyMatch("lang", "clean raw image"), null, "letters scattered over long gaps do not match")
})

test("isCommandAvailable treats a throwing when() as unavailable", () => {
  const broken = defineCommand({ id: "x", titleKey: "k", when: () => { throw new Error("boom") }, run: noop })
  assert.equal(isCommandAvailable(broken, {}), false)
  assert.equal(isCommandAvailable(commands[1], {}), true)
})

test("commandTitle passes title params to the translator", () => {
  assert.equal(commandTitle(commands[4], t), "Ngôn ngữ: 日本語")
})

test("rankCommands hides page commands without a page and lists recent commands first", () => {
  const empty = rankCommands(commands, { context: { hasPage: false }, t, recent: ["locale.ja", "translate.page"] })
  assert.deepEqual(empty.map((r) => r.command.id), ["locale.ja", "edit.undo", "edit.undoRetouch"])
  assert.equal(empty[0].recent, true)
  const withPage = rankCommands(commands, { context: { hasPage: true }, t, recent: ["view.compare"] })
  assert.equal(withPage[0].command.id, "view.compare")
  assert.equal(withPage.length, commands.length)
})

test("rankCommands matches localized titles, keywords and English ids", () => {
  const context = { hasPage: true }
  const byTitle = rankCommands(commands, { query: "dich trang", context, t })
  assert.equal(byTitle[0].command.id, "translate.page")
  assert.ok(byTitle[0].indices.length > 0)
  const byKeyword = rankCommands(commands, { query: "before after", context, t })
  assert.equal(byKeyword[0].command.id, "view.compare")
  assert.deepEqual(byKeyword[0].indices, [], "keyword hits do not highlight the title")
  const byId = rankCommands(commands, { query: "undoRetouch", context, t })
  assert.equal(byId[0].command.id, "edit.undoRetouch")
  const shorter = rankCommands(commands, { query: "hoan tac", context, t })
  assert.deepEqual(shorter.slice(0, 2).map((r) => r.command.id), ["edit.undo", "edit.undoRetouch"])
  assert.deepEqual(rankCommands(commands, { query: "zzzz", context, t }), [])
})

test("rankCommands lets a recent command win a tie", () => {
  const twins = [
    defineCommand({ id: "one", titleKey: "Same title", run: noop }),
    defineCommand({ id: "two", titleKey: "Same title", run: noop }),
  ]
  const ranked = rankCommands(twins, { query: "same", t: (key) => key, recent: ["two"] })
  assert.equal(ranked[0].command.id, "two")
})

test("createRecentCommands keeps an MRU list capped at the limit and persists it", () => {
  const storage = memoryStorage()
  const recent = createRecentCommands(storage)
  for (let index = 0; index < recentCommandLimit + 3; index += 1) recent.record(`cmd.${index}`)
  recent.record("cmd.5")
  const list = recent.list()
  assert.equal(list.length, recentCommandLimit)
  assert.equal(list[0], "cmd.5")
  assert.equal(new Set(list).size, list.length)
  assert.deepEqual(JSON.parse(storage.getItem(RECENT_COMMANDS_KEY)), list)
  assert.deepEqual(createRecentCommands(storage).list(), list, "a new session reads the saved order")
  recent.record("")
  assert.equal(recent.list()[0], "cmd.5", "empty ids are ignored")
  recent.clear()
  assert.deepEqual(recent.list(), [])
})

test("createRecentCommands survives corrupt JSON and throwing storage", () => {
  assert.deepEqual(createRecentCommands(memoryStorage({ [RECENT_COMMANDS_KEY]: "{oops" })).list(), [])
  assert.deepEqual(createRecentCommands(memoryStorage({ [RECENT_COMMANDS_KEY]: "[1,\"a\",\"a\",null]" })).list(), ["a"])
  const hostile = {
    getItem() { throw new Error("denied") },
    setItem() { throw new Error("denied") },
  }
  const recent = createRecentCommands(hostile)
  assert.deepEqual(recent.record("x"), ["x"])
  assert.deepEqual(recent.list(), ["x"])
})
