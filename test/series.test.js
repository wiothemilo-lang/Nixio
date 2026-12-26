import assert from "node:assert/strict"
import test from "node:test"
import { profile, seriesKey, linkKey, linkedSeries, retrieveSeries, continuity } from "../src/series.js"

const person = { canonical: "雪", aliases: "Yuki", preferred: "Tuyết", pronoun: "tôi", honorific: "", speech: "", relationship: "", chapter: "1", origin: "manual" }
const item = { version: 1, id: crypto.randomUUID(), title: "Winter", source: "Japanese", target: "Vietnamese", direction: "rtl",
  glossary: "森 = rừng", typography: "", summary: "", notes: "", characters: [person] }

// Guards the shared memo's correctness (stale-serve prevention); the memo hit itself is
// structural — one reader closure per module instead of one per call.
test("linkedSeries memo re-validates when the stored profile text changes", () => {
  const project = crypto.randomUUID()
  const data = new Map([[linkKey + project, item.id], [seriesKey + item.id, JSON.stringify(item)]])
  const store = { getItem: key => data.get(key) ?? null }
  assert.deepEqual(linkedSeries(project, item, store), item)
  // Same raw text: the shared memoized reader returns the same validated profile.
  assert.deepEqual(linkedSeries(project, item, store), item)
  // Changed raw text: the memo must not serve the stale profile.
  const updated = { ...item, title: "Winter 2" }
  data.set(seriesKey + item.id, JSON.stringify(updated))
  assert.deepEqual(linkedSeries(project, item, store), updated)
})

test("series revisions invalidate box stamps and translation signatures", async () => {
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

test("series memory requires renewed approval for an older glossary or speaker context", async () => {
  const { translationMemoryScope, createTranslationMemoryStore } = await import("../src/translation-memory.js")
  const memory = createTranslationMemoryStore()
  const box = { id: "a", text: "Hero" }
  const original = { source: "en", target: "vi", glossary: "" }
  memory.record({ source: "Hero", target: "Old" }, { scope: translationMemoryScope(original) }, { reviewed: true })
  for (const [seriesRevision, seriesSelection] of [["a","1"], ["b","1"], ["b","2"]]) {
    const scope = translationMemoryScope({ ...original, seriesRevision, seriesSelection })
    const plan = memory.plan([box], { scope })
    assert.equal(plan.hits.length, 0)
    assert.deepEqual(plan.pending, [box])
    assert.equal(plan.suggestions.length, 1)
    memory.accept(plan.suggestions, { scope })
    assert.equal(memory.plan([box], { scope }).hits.length, 1)
  }
})

test("speaker edits invalidate linked stamps and jobs persist only a digest of the profile", async t => {
  const { seriesReader } = await import("../src/series.js")
  const { recordBoxTranslation, staleBoxes } = await import("../src/incremental-translation.js")
  const { translationSignature } = await import("../src/translation.js")
  const { writeProject, readProject, projectSettingIds } = await import("../src/project.js")
  const projectId = crypto.randomUUID()
  const linked = { ...item, notes: "distinctive note from the profile" }
  const prior = globalThis.localStorage
  t.after(() => { globalThis.localStorage = prior })
  globalThis.localStorage = { getItem: key => key === linkKey + projectId ? item.id : JSON.stringify(linked) }
  const settings = () => ({ source: item.source, target: item.target, seriesProject: projectId,
    seriesRevision: seriesReader()(projectId, item).revision })
  const box = { text: "Hello", script: { source: "Hi", speaker: "" } }
  const page = { boxes: [box] }
  recordBoxTranslation(box, { source: "Hi", settings: settings(), page })
  assert.equal(staleBoxes(page, settings()).length, 0)
  box.script.speaker = "Yuki"
  assert.deepEqual(staleBoxes(page, settings()), [box])
  async function savedJob() {
    const data = writeProject({ projectId, queue: [], currentPage: 0, fit: true,
      settings: Object.fromEntries(projectSettingIds.map(key => [key, ""])),
      pages: [{ name: "a.png", file: new File(["a"], "a.png"), boxes: [], unplaced: [],
        translationJob: { kind: "translate", state: "done", signature: translationSignature(settings()) } }] })
    assert.ok(!(await data.text()).includes(linked.notes))
    return (await readProject(data)).pages[0].translationJob
  }
  const first = await savedJob()
  linked.notes += " updated"
  assert.notEqual(first.signature, (await savedJob()).signature)
})

test("continuity accepts glossary variants and import excludes comment lines", async () => {
  const { reviewedTerms } = await import("../src/series.js")
  const entries = ["// note", "note"].map(source => ({ source, target: "note",
    reviewed: true, sourceLanguage: item.source, targetLanguage: item.target }))
  assert.deepEqual(reviewedTerms({ entries }, item).lines, ["note = note"])
  const series = { ...item, glossary: "Dragon = Wyrm\n@variant Drake\n@forbid Lizard" }
  const issues = text => continuity(series, [{ boxes: [{ script: { source: "Dragon" }, text }] }], "")
  assert.ok(!issues("Drake").some(i => i.kind === "conflict"))
  assert.ok(issues("Drake Lizard").some(i => i.kind === "conflict"))
})
