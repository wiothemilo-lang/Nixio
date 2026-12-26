import assert from "node:assert/strict"
import test from "node:test"
import {
  addLayer,
  addStroke,
  defaultLayers,
  duplicateLayer,
  layerLimit,
  layersEqualDefault,
  moveLayer,
  pageLayers,
  removeLayer,
  retargetStroke,
  setLayerLocked,
  setLayerOpacity,
  validateLayers,
} from "../src/layers.js"
import {
  projectSettingIds,
  readProject,
  readProjectIdentity,
  writeProject,
} from "../src/project.js"
import {
  boxTextStamp,
  createQaReviewStore,
  qaReviewEntryLimit,
  reconcileQaReview,
  sanitizeQaReview,
  validateQaReviewEntry,
} from "../src/qa-review.js"
import {
  classify,
  compareScript,
  mergeScript,
  parseScript,
  scriptCsv,
  scriptData,
} from "../src/script-sync.js"
import { diffStats, diffWords, tokenizeForDiff } from "../src/text-diff.js"
import {
  createSpillStore,
  hasSpillNotice,
  recallMaxLimit,
  recallSpilledOutput,
  spillToolOutput,
} from "../src/tool-spill.js"

function makeMiniProject() {
  return {
    projectId: crypto.randomUUID(),
    fit: true,
    currentPage: 0,
    settings: Object.fromEntries(projectSettingIds.map((key) => [key, ""])),
    queue: [],
    pages: [
      {
        id: crypto.randomUUID(),
        name: "01.png",
        file: new File(["pngbytes"], "01.png", { type: "image/png" }),
        layers: defaultLayers(),
        unplaced: [],
        boxes: [
          {
            id: crypto.randomUUID(),
            x: 0.12,
            y: 0.18,
            w: 0.42,
            h: 0.24,
            font: "Be Vietnam Pro",
            size: 20,
            color: "#111111",
            fill: true,
            fillColor: "#ffffff",
            fillShape: "speech",
            tailX: 0.5,
            tailY: 1.2,
            align: "center",
            rotation: -5,
            text: "Xin chào thế giới!",
          },
        ],
      },
    ],
  }
}

// --- tool-spill edge cases (6 tests) ---

test("spillToolOutput honors exact threshold boundary without premature spilling", () => {
  const store = createSpillStore()
  const exact = "a".repeat(8000)
  const kept = spillToolOutput(exact, { store, maxChars: 8000 })
  assert.equal(kept.spilled, false)
  assert.equal(kept.text, exact)

  const over = "a".repeat(8001)
  const spilled = spillToolOutput(over, { store, maxChars: 8000 })
  assert.equal(spilled.spilled, true)
  assert.equal(hasSpillNotice(spilled.text), true)
})

test("spillToolOutput recall slices multi-byte Vietnamese and emoji cleanly across pages", () => {
  const store = createSpillStore()
  const sample = "Tiếng Việt 🎌 日本語 🚀 Kết thúc"
  const id = store.put(sample)
  let offset = 0
  let rebuilt = ""
  while (offset !== null) {
    const page = recallSpilledOutput(store, { id, offset, limit: 3 })
    assert.ok(page)
    rebuilt += page.text
    offset = page.nextOffset
  }
  assert.equal(rebuilt, sample)
})

test("spill store clamps oversized recall limits to recallMaxLimit", () => {
  const store = createSpillStore()
  const payload = "Z".repeat(recallMaxLimit + 500)
  const id = store.put(payload)
  const page = recallSpilledOutput(store, { id, offset: 0, limit: recallMaxLimit * 10 })
  assert.equal(page.text.length, recallMaxLimit)
  assert.equal(page.nextOffset, recallMaxLimit)
})

test("spill store returns empty text past end of content without crashing", () => {
  const store = createSpillStore()
  const id = store.put("short")
  const page = recallSpilledOutput(store, { id, offset: 999, limit: 10 })
  assert.equal(page.text, "")
  assert.equal(page.nextOffset, null)
  assert.equal(page.totalChars, 5)
})

test("spill store treats negative offsets as zero and rejects non-string recall ids safely", () => {
  const store = createSpillStore()
  const id = store.put("hello world")
  const page = recallSpilledOutput(store, { id, offset: -42, limit: 5 })
  assert.equal(page.offset, 0)
  assert.equal(page.text, "hello")
  assert.equal(recallSpilledOutput(store, { id: "" }), null)
  assert.equal(recallSpilledOutput(null, { id }), null)
})

test("spill store clear resets totalChars and invalidates all previous ids", () => {
  const store = createSpillStore()
  const id1 = store.put("first payload")
  const id2 = store.put("second payload")
  assert.ok(store.totalChars > 0)
  store.clear()
  assert.equal(store.totalChars, 0)
  assert.equal(store.has(id1), false)
  assert.equal(store.has(id2), false)
})

// --- text-diff edge cases (5 tests) ---

test("diffWords produces a single equal segment for identical Vietnamese strings", () => {
  const parts = diffWords("Xin chào cậu nhé!", "Xin chào cậu nhé!")
  assert.deepEqual(parts, [{ type: "equal", text: "Xin chào cậu nhé!" }])
  assert.deepEqual(diffStats(parts), { inserted: 0, deleted: 0 })
})

test("diffWords isolates single-word Vietnamese diacritic edits cleanly", () => {
  const parts = diffWords("Mình đi học ngay.", "Mình đi chơi ngay.")
  const stats = diffStats(parts)
  assert.equal(stats.inserted, 1)
  assert.equal(stats.deleted, 1)
  assert.equal(parts.filter((p) => p.type !== "delete").map((p) => p.text).join(""), "Mình đi chơi ngay.")
  assert.equal(parts.filter((p) => p.type !== "insert").map((p) => p.text).join(""), "Mình đi học ngay.")
})

test("tokenizeForDiff preserves whitespace and CJK punctuation boundaries", () => {
  const tokens = tokenizeForDiff("おはよう！  元気？")
  assert.equal(tokens.join(""), "おはよう！  元気？")
  assert.ok(tokens.length >= 4)
})

test("diffWords falls back safely without throwing when token matrix exceeds cellLimit", () => {
  const before = Array.from({ length: 120 }, (_, i) => `word${i}`).join(" ")
  const after = Array.from({ length: 120 }, (_, i) => `term${i}`).join(" ")
  const parts = diffWords(before, after, { cellLimit: 100 })
  assert.equal(parts.filter((p) => p.type !== "delete").map((p) => p.text).join(""), after)
  assert.equal(parts.filter((p) => p.type !== "insert").map((p) => p.text).join(""), before)
})

test("diffWords handles empty before or empty after cleanly", () => {
  const added = diffWords("", "Lời thoại mới")
  assert.deepEqual(added, [{ type: "insert", text: "Lời thoại mới" }])
  assert.equal(diffStats(added).inserted, 3)

  const removed = diffWords("Lời thoại cũ", "")
  assert.deepEqual(removed, [{ type: "delete", text: "Lời thoại cũ" }])
  assert.equal(diffStats(removed).deleted, 3)
})

// --- script-sync edge cases (6 tests) ---

test("classify covers all five 3-way merge states accurately", () => {
  assert.equal(classify("a", "a", "a"), "unchanged")
  assert.equal(classify("a", "a", "b"), "incoming")
  assert.equal(classify("a", "b", "a"), "local")
  assert.equal(classify("a", "b", "b"), "identical")
  assert.equal(classify("a", "b", "c"), "concurrent")
})

test("scriptCsv and parseScript roundtrip embedded double quotes, commas and CRLF newlines", () => {
  const state = makeMiniProject()
  state.pages[0].boxes[0].text = "Cô ấy nói, \"Đừng đi!\"\nAnh trả lời: =SUM(1,2)"
  const data = scriptData(state)
  const csv = scriptCsv(data)
  assert.deepEqual(parseScript(csv, true), data)
})

test("parseScript rejects unknown schema versions and prototype pollution keys", () => {
  const data = scriptData(makeMiniProject())
  assert.throws(() => parseScript(JSON.stringify({ ...data, version: 99 })))
  assert.throws(() => parseScript("{\"version\":1,\"rows\":[],\"__proto__\":{\"polluted\":true}}"))
  assert.throws(() => parseScript("{\"version\":1,\"rows\":[],\"constructor\":{}}"))
})

test("parseScript rejects unclosed quotes and truncated CSV rows", () => {
  const csv = scriptCsv(scriptData(makeMiniProject()))
  assert.throws(() => parseScript(`${csv}\n"unclosed`, true))
  assert.throws(() => parseScript("id,page,text\nonly_two_cols", true))
})

test("mergeScript returns zero and skips commit callback when no change has a resolution", () => {
  const state = makeMiniProject()
  const incoming = scriptData(state)
  incoming.rows[0].text = "Edited text"
  const changes = compareScript(state, incoming)
  let committed = 0
  const applied = mergeScript(state, changes, () => { committed++ })
  assert.equal(applied, 0)
  assert.equal(committed, 0)
  assert.equal(state.pages[0].boxes[0].text, "Xin chào thế giới!")
})

test("mergeScript applies resolved incoming changes in a single commit callback", () => {
  const state = makeMiniProject()
  const incoming = scriptData(state)
  incoming.rows[0].text = "Đã dịch xong!"
  const changes = compareScript(state, incoming)
  changes[0].resolution = "Đã dịch xong!"
  let committed = 0
  const applied = mergeScript(state, changes, () => { committed++ })
  assert.equal(applied, 1)
  assert.equal(committed, 1)
  assert.equal(state.pages[0].boxes[0].text, "Đã dịch xong!")
})

// --- layers edge cases (6 tests) ---

test("addLayer enforces the 24-layer contract limit strictly", () => {
  const page = { boxes: [], retouchStrokes: [] }
  while (pageLayers(page).length < layerLimit) {
    assert.ok(addLayer(page, "retouch"))
  }
  assert.equal(page.layers.length, layerLimit)
  assert.equal(addLayer(page, "retouch"), null)
})

test("validateLayers returns null for unknown kinds, duplicate ids and non-array inputs", () => {
  assert.equal(validateLayers("not-an-array"), null)
  assert.equal(validateLayers([{ id: "layer-text-1", kind: "invalid_kind", name: "X", visible: true, opacity: 1 }]), null)
  assert.equal(validateLayers([
    { id: "layer-text", kind: "text", name: "A", visible: true, opacity: 1 },
    { id: "layer-text", kind: "text", name: "B", visible: true, opacity: 1 },
  ]), null)
  assert.equal(validateLayers([
    { id: "layer-text", kind: "text", name: "A", visible: true, opacity: Number.NaN },
  ]), null)
})

test("addStroke refuses painting onto a locked retouch layer when no unlocked fallback exists", () => {
  const page = { boxes: [], retouchStrokes: [], layers: defaultLayers() }
  const retouch = page.layers.find((l) => l.kind === "retouch")
  setLayerLocked(retouch, true)
  const stroke = { mode: "paint", size: 0.04, color: "#ffffff", points: [{ x: 0.1, y: 0.1 }] }
  assert.equal(addStroke(page, stroke, retouch.id), null)
  assert.equal(page.retouchStrokes.length, 0)
})

test("retargetStroke refuses moving a stroke out of or into a locked retouch layer", () => {
  const page = { boxes: [], retouchStrokes: [], layers: defaultLayers() }
  const base = page.layers.find((l) => l.kind === "retouch")
  const extra = addLayer(page, "retouch")
  const stroke = { mode: "paint", size: 0.04, color: "#ffffff", points: [{ x: 0.1, y: 0.1 }] }
  addStroke(page, stroke, base.id)

  setLayerLocked(extra, true)
  assert.equal(retargetStroke(page, stroke, extra.id), false)
  assert.equal(stroke.layerId, base.id)

  setLayerLocked(extra, false)
  setLayerLocked(base, true)
  assert.equal(retargetStroke(page, stroke, extra.id), false)
})

test("duplicateLayer and removeLayer maintain valid stack invariants and clamp opacity", () => {
  const page = { boxes: [], retouchStrokes: [], layers: defaultLayers() }
  const retouch = page.layers.find((l) => l.kind === "retouch")
  setLayerOpacity(retouch, 99)
  assert.equal(retouch.opacity, 1)
  setLayerOpacity(retouch, -5)
  assert.equal(retouch.opacity, 0)

  const copy = duplicateLayer(page, retouch.id)
  assert.ok(copy)
  assert.notEqual(copy.id, retouch.id)
  assert.equal(removeLayer(page, copy.id), true)
})

test("layersEqualDefault distinguishes default stacks from modified or reordered stacks", () => {
  assert.equal(layersEqualDefault(defaultLayers()), true)
  const hidden = defaultLayers()
  hidden[2].visible = false
  assert.equal(layersEqualDefault(hidden), false)

  const reordered = defaultLayers()
  moveLayer({ layers: reordered }, reordered[0].id, 1)
  assert.equal(layersEqualDefault(reordered), false)
})

// --- qa-review edge cases (4 tests) ---

test("sanitizeQaReview enforces qaReviewEntryLimit keeping most recent valid decisions", () => {
  const entries = Array.from({ length: qaReviewEntryLimit + 50 }, (_, i) => ({
    id: `1:${i}:empty_or_placeholder`,
    state: "accepted",
    note: "ok",
    updatedAt: i + 1,
  }))
  const clean = sanitizeQaReview({ version: 1, entries })
  assert.equal(clean.entries.length, qaReviewEntryLimit)
  assert.equal(clean.entries[0].updatedAt, qaReviewEntryLimit + 50)
})

test("validateQaReviewEntry rejects unknown states, missing ignore reason and oversized notes", () => {
  assert.equal(validateQaReviewEntry({ id: "1:0:empty", state: "bogus_state" }), null)
  assert.equal(validateQaReviewEntry({ id: "1:0:empty", state: "ignored", note: "   " }), null)
  assert.equal(validateQaReviewEntry({ id: "1:0:empty", state: "accepted", note: "x".repeat(401) }), null)
  const valid = validateQaReviewEntry({ id: "1:0:empty", state: "accepted", note: "  Checked ok  ", updatedAt: 5 })
  assert.deepEqual(valid, { id: "1:0:empty", state: "accepted", note: "Checked ok", updatedAt: 5 })
})

test("reconcileQaReview forgets resolved findings only for re-checked pages", () => {
  const store = createQaReviewStore()
  store.set("1:0:empty_or_placeholder", { state: "accepted", note: "p1", now: 1 })
  store.set("2:0:empty_or_placeholder", { state: "accepted", note: "p2", now: 2 })

  // Partial re-check of 1-based page 1 with zero issues drops page 1's stale entry but keeps page 2's!
  const { review, expired } = reconcileQaReview(store.review(), { issues: [] }, { pageIndices: [1] })
  assert.deepEqual(review.entries.map((e) => e.id), ["2:0:empty_or_placeholder"])
  assert.deepEqual(expired, ["1:0:empty_or_placeholder"])
})

test("boxTextStamp is deterministic and sensitive to Vietnamese diacritic edits", () => {
  assert.equal(boxTextStamp("Xin chào!"), boxTextStamp("Xin chào!"))
  assert.notEqual(boxTextStamp("ma"), boxTextStamp("má"))
})

// --- project.js v6 roundtrip & validation edge cases (3 tests) ---

test("writeProject and readProject preserve v6 balloon tail coordinates and styles", async () => {
  const state = makeMiniProject()
  const blob = writeProject(state)
  const reopened = await readProject(blob)
  assert.equal(reopened.projectId, state.projectId)
  assert.equal(reopened.pages.length, 1)
  const bx = reopened.pages[0].boxes[0]
  assert.equal(bx.fillShape, "speech")
  assert.equal(bx.tailX, 0.5)
  assert.equal(bx.tailY, 1.2)
  assert.equal(bx.rotation, -5)
})

test("readProject rejects invalid magic headers and truncated manifest lengths", async () => {
  const badMagic = new Blob(["NOT_KHUNGTHOAI\n0000"])
  await assert.rejects(() => readProject(badMagic))

  const shortBuf = new Uint8Array(12)
  shortBuf.set(new TextEncoder().encode("KHUNGTHOAI\n"))
  await assert.rejects(() => readProject(new Blob([shortBuf])))
})

test("readProjectIdentity extracts projectId and page count cleanly from a v6 archive", async () => {
  const state = makeMiniProject()
  const blob = writeProject(state)
  const identity = await readProjectIdentity(blob)
  assert.equal(identity.projectId, state.projectId)
  assert.equal(identity.pageCount, 1)
})
