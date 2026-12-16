import assert from "node:assert/strict"
import test from "node:test"
import { profile, seriesKey, linkKey, linkedSeries, retrieveSeries, continuity } from "../src/series.js"

const person = { canonical: "雪", aliases: "Yuki", preferred: "Tuyết", pronoun: "tôi", honorific: "", speech: "", relationship: "", chapter: "1", origin: "manual" }
const item = { version: 1, id: crypto.randomUUID(), title: "Winter", source: "Japanese", target: "Vietnamese", direction: "rtl",
  glossary: "森 = rừng", typography: "", summary: "", notes: "", characters: [person] }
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
test("retrieve bounded trusted matches and report chapter or character disagreements", () => {
  const page = { name: "1", boxes: [{ text: "Yuki 森" }] }
  const conflicting = { ...item, characters: [person, { ...person, pronoun: "ta", chapter: "2" }, { ...person, origin: "suggestion" }] }
  assert.equal(retrieveSeries(conflicting, page).length, 3)
  assert.equal(retrieveSeries(item, { boxes: [{ text: "else" }] }).length, 0)
  const issues = continuity(conflicting, [page], "雪 = Snow")
  for (const kind of ["pronoun", "conflict", "suggestion", "missingContext"]) assert.ok(issues.some(i => i.kind === kind))
})
