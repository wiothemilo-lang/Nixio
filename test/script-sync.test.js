import assert from "node:assert/strict"
import test from "node:test"
import { scriptData, parseScript, scriptCsv, compareScript, mergeScript, classify } from "../src/script-sync.js"
import { EditHistory } from "../src/history.js"
import { defaultLayers } from "../src/layers.js"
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
