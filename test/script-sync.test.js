import assert from "node:assert/strict"
import test from "node:test"
import { scriptData, parseScript, scriptCsv, compareScript, mergeScript, classify } from "../src/script-sync.js"
import { EditHistory } from "../src/history.js"
import { defaultLayers } from "../src/layers.js"
import { assignDialogue, queuePlacements } from "../src/placement.js"
import { readProject, writeProject, projectSettingIds } from "../src/project.js"

const project = () => ({ projectId: crypto.randomUUID(), fit: true, currentPage: 0,
  settings: Object.fromEntries(projectSettingIds.map(key => [key,""])), queue: ["unplaced"],
  pages: [1,2].map(i => ({ id: crypto.randomUUID(), name: "page.png", file: new File(["x"],"page.png"), layers: defaultLayers(), unplaced: [],
    boxes: [{ id: crypto.randomUUID(), x: .1, y: .1, w: .5, h: .2, font: "Arial", size: 15, color: "#000000", fill: false,
      align: "center", rotation: 0, text: i === 1 ? "=1+1" : "a\u0301, \"雪\"\n한글 😺" }] })) })

test("script JSON and quoted CSV survive Unicode, multiline and formula prefixes", () => {
  const data = scriptData(project())
  const csv = scriptCsv(data)
  assert.ok(csv.includes("'=1+1"))
  assert.deepEqual(parseScript(csv, true), data)
  assert.deepEqual(parseScript(JSON.stringify(data)), data)
  for (const key of ["__proto__", "constructor", "key"]) {
    assert.throws(() => parseScript(JSON.stringify({ ...data, [key]: "x" })))
  }
  assert.throws(() => parseScript(csv.slice(0, -12), true))
  assert.throws(() => parseScript("a".repeat(4194305)))
})

test("queue placement preserves spatial matches, script identity and unresolved OCR", async () => {
  const state = project()
  const [page] = state.pages
  const areas = [{ box: [0,0,100,100] }, { box: [500,500,700,700] }]
  const line = { text: "雪", exchangeId: crypto.randomUUID(), script: { source: "雪", speaker: "A", notes: "keep", status: "draft" } }
  const spatial = { text: "anchored", box: areas[0].box }
  const leftover = { text: "other", box: [800,800,900,900] }
  const { assigned, unplaced } = queuePlacements([line, spatial, leftover], areas)
  assert.equal(assigned.get(areas[0]), spatial)
  assert.deepEqual(unplaced, [leftover])
  assignDialogue(page.boxes[0], assigned.get(areas[1]))
  const row = scriptData(await readProject(writeProject(state))).rows[0]
  assert.equal(row.id, line.exchangeId)
  assert.equal(row.notes, "keep")
})

test("stable identities survive reordering, reopening and concurrent edits with one undo", async () => {
  const state = project()
  const data = scriptData(state)
  state.pages.reverse()
  const opened = await readProject(writeProject(state))
  for (const page of opened.pages) {
    page.id = page.exchangeId
    for (const box of page.boxes) box.id = box.exchangeId
  }
  data.rows[0].text = "incoming"
  data.rows[1].text = "other"
  opened.pages[0].boxes[0].text = "manual"
  const changes = compareScript(opened, data)
  assert.deepEqual(changes.map(c => c.kind), ["incoming","concurrent","ambiguous"])
  const history = new EditHistory()
  for (const c of changes.slice(0, 2)) c.resolution = c.row.text
  assert.equal(mergeScript(opened, changes, () => history.record(opened)), 2)
  assert.equal(opened.pages[1].boxes[0].text, "incoming")
  const undo = history.undo(opened)
  assert.equal(undo.pages[0].boxes[0].text, "manual")
  assert.equal(undo.pages[1].boxes[0].text, "=1+1")
  assert.equal(history.past.length, 0)
})

test("missing, ambiguous and locked lines never overwrite local dialogue", () => {
  const state = project()
  const data = scriptData(state)
  data.rows[1] = data.rows[0]
  assert.deepEqual(compareScript(state,data).map(c => c.kind), ["ambiguous","ambiguous","ambiguous","missing"])
  const changes = compareScript(state, scriptData(state))
  changes[0].resolution = "x"
  state.pages[0].layers.find(l => l.kind === "text").locked = true
  assert.throws(() => mergeScript(state,changes,assert.fail), /locked/)
  assert.equal(classify("a","a","a"),"unchanged")
  assert.equal(classify("a","b","b"),"identical")
  assert.equal(classify("a","b","a"),"local")
})

test("reject broken quoting, oversized cell lists, duplicate identities and conflicting notes", async () => {
  const state = project()
  const data = scriptData(state)
  const csv = scriptCsv(data)
  assert.throws(() => parseScript(csv.slice(0, -1), true))
  assert.throws(() => parseScript(csv + ",", true))
  assert.throws(() => parseScript(csv + "\n" + ",".repeat(50000), true))
  data.rows[0].text = "revised"
  state.pages[0].boxes[0].script = { speaker: "", status: "draft", notes: "edited locally", source: "=1+1" }
  assert.equal(compareScript(state, data)[0].kind, "concurrent")
  state.pages[0].unplaced.push({ id: "Q", exchangeId: data.rows[0].id, text: "x", box: null })
  assert.throws(() => writeProject(state))
})

test("queued dialogue with exchange identity preserves notes and remains addressable after reopening", async () => {
  const state = project()
  const data = scriptData(state)
  const row = { ...data.rows[0], id: crypto.randomUUID(), text: "雪", base: "", revision: "", notes: "snow", order: 2 }
  data.rows.push(row)
  const added = compareScript(state, data).at(-1)
  assert.equal(added.kind, "added")
  mergeScript(state, [{ ...added, resolution: row.text }], () => {})
  const opened = await readProject(writeProject(state))
  const next = scriptData(opened)
  const queued = next.rows.find(r => r.id === row.id)
  assert.equal(queued.notes, "snow")
  queued.text = "Tuyết"
  const changed = compareScript(opened, next).find(r => r.row.id === row.id)
  assert.equal(changed.kind, "incoming")
  mergeScript(opened, [{ ...changed, resolution: queued.text }], () => {})
  assert.equal(opened.pages[0].unplaced[0].text, "Tuyết")
  const incoming = structuredClone(opened)
  incoming.pages[0].unplaced[0].script.source = "corrected"
  const corrected = scriptData(incoming)
  const correction = compareScript(opened, corrected).find(r => r.row.id === row.id)
  mergeScript(opened, [{ ...correction, resolution: queued.text }], () => {})
  assert.equal(opened.pages[0].unplaced[0].source, "corrected")
})

test("a duplicate with queued dialogue can be saved alongside its source", async () => {
  const { duplicatePage } = await import("../src/page-selection.js")
  const state = project()
  const id = crypto.randomUUID()
  state.pages[0].unplaced.push({ id, exchangeId: id, box: null, text: "queued" })
  state.pages.push(duplicatePage(state.pages[0]))
  const opened = await readProject(writeProject(state))
  assert.equal(opened.pages[0].unplaced[0].exchangeId, id)
  assert.notEqual(opened.pages[2].unplaced[0].exchangeId, id)
  assert.equal(opened.pages[2].unplaced[0].text, "queued")
})

test("proof decisions survive omitted defaults on disk and expire on lettering changes", async () => {
  const { inspectLayout } = await import("../src/visual-proof.js")
  const state = project()
  const page = state.pages[0]
  Object.assign(page.boxes[0], { strokeWidth: 0, shadowBlur: 0, lineHeight: 1.15, bold: false, fillShape: "rect" })
  const id = p => inspectLayout(p, 1, { overflow: () => true, font: () => ({}) })[0].id
  const before = id(page)
  const saved = (await readProject(writeProject(state))).pages[0]
  saved.id = saved.exchangeId
  saved.boxes[0].id = saved.boxes[0].exchangeId
  assert.equal(id(saved), before)
  for (const edit of [{ uppercase: true }, { italic: true }, { fillShape: "ellipse" }, { w: .2 }]) {
    assert.notEqual(id({ ...saved, boxes: [{ ...saved.boxes[0], ...edit }] }), before)
  }
})
