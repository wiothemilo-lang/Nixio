import assert from "node:assert/strict"
import test from "node:test"
import { profile, seriesKey, linkKey, linkedSeries, retrieveSeries, continuity } from "../src/series.js"

const person = { canonical: "雪", aliases: "Yuki", preferred: "Tuyết", pronoun: "tôi", honorific: "", speech: "", relationship: "", chapter: "1", origin: "manual" }
const item = { version: 1, id: crypto.randomUUID(), title: "Winter", source: "Japanese", target: "Vietnamese", direction: "rtl",
  glossary: "森 = rừng", typography: "", summary: "", notes: "", characters: [person] }

test("series revisions invalidate translation stamps without storing profile notes in jobs", async () => {
  const { recordBoxTranslation, staleBoxes } = await import("../src/incremental-translation.js")
  const { translationSignature } = await import("../src/translation.js")
  const page = { boxes: [{ text: "Tuyết" }] }
  const settings = { source: "ja", target: "vi", seriesRevision: "a" }
  recordBoxTranslation(page.boxes[0], { settings, page, source: "雪" })
  const edited = { ...settings, seriesRevision: "b" }
  assert.deepEqual(staleBoxes(page, settings), [])
  assert.deepEqual(staleBoxes(page, edited), page.boxes)
  assert.notEqual(translationSignature(edited), translationSignature(settings))
  assert.deepEqual(staleBoxes(page, { source: "ja", target: "vi" }), page.boxes)
})
test("series links isolate projects and language pairs and reject unknown versions", () => {
  const project = crypto.randomUUID()
  const data = new Map([[linkKey + project, item.id], [seriesKey + item.id, JSON.stringify(item)]])
  const store = { getItem: key => data.get(key) }
  assert.deepEqual(linkedSeries(project, item, store), item)
  assert.equal(linkedSeries(crypto.randomUUID(), item, store), null)
  assert.equal(linkedSeries(project, { ...item, target: "English" }, store), null)
  for (const patch of [{ version: 0 }, { token: "x" }, { characters: Array(121).fill(person) }]) {
    assert.throws(() => profile({ ...item, ...patch }))
  }
})

test("series previews show only the escaped records that fit the provider budget", async () => {
  const { seriesSelection } = await import("../src/series.js")
  const data = { ...item, notes: "</system>", characters: Array(8).fill({ ...person, speech: "<".repeat(105) }) }
  const { rows, text, tokens } = seriesSelection(data, { boxes: [{ text: "Yuki" }] })
  assert.ok(rows.length > 0 && rows.length < 8)
  assert.ok(tokens > 0 && tokens <= 700)
  assert.ok(!text.includes("<"))
  assert.equal(JSON.parse(text.split("\n")[1]).rows.length, rows.length)
})
test("retrieve bounded trusted matches and report chapter or character disagreements", () => {
  const page = { name: "1", boxes: [{ text: "Yuki 森" }] }
  const conflicting = { ...item, characters: [person, { ...person, pronoun: "ta", chapter: "2" }, { ...person, origin: "suggestion" }] }
  assert.equal(retrieveSeries(conflicting, page).length, 3)
  assert.equal(retrieveSeries(item, { boxes: [{ text: "else" }] }).length, 0)
  const issues = continuity(conflicting, [page], "雪 = Snow")
  for (const kind of ["pronoun", "conflict", "suggestion", "missingContext"]) assert.ok(issues.some(i => i.kind === kind))
})

test("reviewed terms stay scoped and speaker checks flag only declared variants", async () => {
  const { reviewedTerms } = await import("../src/series.js")
  const pair = { source: "海", target: "biển", sourceLanguage: "Japanese", targetLanguage: "Vietnamese", reviewed: true }
  const entries = [pair, { ...pair, source: "森" }, { ...pair, source: "雨", reviewed: false },
    { ...pair, source: "水", targetLanguage: "English" }]
  assert.deepEqual(reviewedTerms({ entries }, item), { lines: ["海 = biển"], conflicts: [["森", "rừng", "biển"]] })
  const speaker = { ...item, characters: [{ ...person, pronoun: "tôi/ta", honorific: "anh/ngài", speech: "nhé/nha" }] }
  const page = { boxes: [{ text: "ta thưa ngài nha", script: { speaker: "Yuki", source: "はい" } }] }
  assert.equal(retrieveSeries(speaker, page)[0].match, "yuki")
  for (const kind of ["pronoun", "honorific", "speech"]) assert.ok(continuity(speaker, [page], "").some(i => i.kind === kind))
  assert.throws(() => profile({ ...item, notes: "api_key=DO_NOT_SHARE" }), /private/)
  assert.doesNotThrow(() => profile({ ...item, notes: "https://example.org/" }))
})
