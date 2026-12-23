// Per-change AI approval: a write tool proposes discrete changes instead of applying them, the
// user accepts or rejects each one, and accepted changes land as a single named history action.
//
// Everything here is pure data work: the tool layer turns a draft run into `changes`, the chat
// controller turns a reviewed session into live state. Rejected changes are remembered per
// project so an identical proposal is surfaced instead of being silently applied again.

import { copyEditor } from "./history.js"
import {
  addLayer, addStroke, cleanLayerName, ensurePageLayers, layerLocked, layerOpacity, layerStrokes,
  layerVisible, moveLayer, pageLayers, removeLayer, setLayerLocked,
} from "./layers.js"
import { validateRetouchStroke } from "./retouch.js"
import { cleanupRectangle } from "./cleanup.js"
import { translate } from "./i18n.js"
import { toRectangle } from "./placement.js"
import { pageShiftLimits } from "./tools.js"

// Every box field a tool may rewrite. Order is the order the review card lists them in.
export const CHANGE_FIELDS = [
  "text", "size", "font", "color", "align",
  "bold", "italic", "uppercase", "vertical", "bubbleFit",
  "warp", "warpAmount", "lineHeight", "strokeWidth", "strokeColor",
  "shadowBlur", "shadowColor", "fill", "fillShape", "fillColor", "tailX", "tailY",
  "cleanup", "cleanupMode", "cleanupExpand", "cleanupFeather", "x", "y", "w", "h", "rotation",
]

// Layer properties a tool may propose. A layer row addresses `layerId` instead of a box.
export const LAYER_FIELDS = ["visible", "opacity", "name", "position", "locked"]

export const LAYER_FIELD_LABELS = {
  visible: "Hiển thị",
  opacity: "Độ đục",
  name: "Tên lớp",
  position: "Thứ tự",
  locked: "Khóa",
}

const STROKE_MODE_LABELS = { paint: "cọ vẽ", inpaint: "inpaint", erase: "tẩy", clone: "sao chép nền" }

export const FIELD_LABELS = {
  text: "Nội dung",
  size: "Cỡ chữ",
  font: "Phông chữ",
  color: "Màu chữ",
  align: "Canh lề",
  bold: "In đậm",
  italic: "In nghiêng",
  uppercase: "Chữ hoa",
  vertical: "Chữ dọc",
  bubbleFit: "Dàn theo bong bóng",
  warp: "Uốn chữ",
  warpAmount: "Độ uốn",
  lineHeight: "Giãn dòng",
  strokeWidth: "Độ dày viền",
  strokeColor: "Màu viền",
  shadowBlur: "Độ mờ bóng",
  shadowColor: "Màu bóng",
  fill: "Nền khung",
  fillShape: "Hình nền",
  fillColor: "Màu nền",
  tailX: "Đuôi bóng ngang",
  tailY: "Đuôi bóng dọc",
  cleanup: "Xóa chữ gốc",
  cleanupMode: "Chế độ xóa chữ",
  cleanupExpand: "Nới vùng xóa",
  cleanupFeather: "Làm mềm vùng xóa",
  x: "Vị trí ngang",
  y: "Vị trí dọc",
  w: "Chiều rộng",
  h: "Chiều cao",
  rotation: "Góc xoay",
  glossary: "Bảng thuật ngữ",
}

const NUMBER_FIELDS = new Set([
  "x", "y", "w", "h", "rotation", "size", "warpAmount", "lineHeight", "strokeWidth", "shadowBlur",
  "cleanupExpand", "cleanupFeather", "opacity", "tailX", "tailY",
])

const CHANGE_STATUSES = ["pending", "accepted", "applied", "rejected"]

// A draft is a throwaway copy of the pages a write tool mutates. Images, files and object URLs
// stay shared so a draft never duplicates a page bitmap.
export function clonePagesForDraft(pages = []) {
  return copyEditor({ pages: pages ?? [] }).pages
}

function sameValue(a, b) {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) < 1e-6
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return String(a) === String(b)
}

function normalizeValue(field, value) {
  if (value === undefined) return undefined
  if (NUMBER_FIELDS.has(field) && typeof value === "number") return Math.round(value * 1000) / 1000
  return value
}

function snapshotBox(box) {
  const copy = {}
  for (const field of CHANGE_FIELDS) {
    if (box?.[field] === undefined) continue
    copy[field] = normalizeValue(field, box[field])
  }
  if (box?.id) copy.id = box.id
  return copy
}

// Identity of a proposed change: one page, one box, one field. Two tool calls that touch the same
// field collapse into a single row whose `before` stays the live value and whose `after` is latest.
export function changeKey(change) {
  // Box keys keep their historical shape because remembered rejections are stored by key.
  const target = change?.kind === "stroke"
    ? `stroke:${change.strokeId ?? ""}`
    : change?.kind === "unplaced"
      ? `unplaced:${change.unplacedId ?? ""}`
      : ["layer", "layerAdded", "layerRemoved"].includes(change?.kind) ? `layer:${change.layerId ?? ""}` : change?.boxId ?? ""
  return [change?.pageId ?? "", target, change?.field ?? "", change?.kind ?? ""].join("|")
}

function snapshotLayer(layer) {
  return {
    id: layer.id, kind: layer.kind, name: layer.name, visible: layerVisible(layer), opacity: layerOpacity(layer),
    locked: layerLocked(layer),
  }
}

function layerValue(page, layer, field) {
  if (field === "visible") return layerVisible(layer)
  if (field === "opacity") return layerOpacity(layer)
  if (field === "position") return pageLayers(page).indexOf(layer)
  if (field === "locked") return layerLocked(layer)
  return layer[field]
}

/**
 * Field-by-field difference between the live pages and the draft a write tool produced.
 * Added and removed boxes are one change each; a modified box yields one change per field.
 */
export function diffPages(beforePages = [], afterPages = [], { toolName = "", toolCallId = "" } = {}) {
  const changes = []
  const livePages = Array.isArray(beforePages) ? beforePages : []
  let seq = 0
  const push = (change) => {
    seq++
    changes.push({
      id: `${toolCallId || toolName || "call"}-${seq}`,
      toolName,
      toolCallId,
      status: "pending",
      blocked: false,
      ...change,
    })
  }

  for (const afterPage of afterPages ?? []) {
    const index = livePages.findIndex((page) => page.id === afterPage?.id)
    if (index < 0) continue
    const livePage = livePages[index]
    const liveBoxes = new Map((livePage.boxes ?? []).map((box) => [box.id, box]))
    const afterIds = new Set((afterPage.boxes ?? []).map((box) => box.id))
    const base = { pageId: livePage.id, pageIndex: index + 1, pageName: livePage.name }

    for (const box of afterPage.boxes ?? []) {
      const liveBox = liveBoxes.get(box.id)
      if (!liveBox) {
        push({ ...base, kind: "added", field: "", boxId: box.id, boxText: box.text, before: null, after: snapshotBox(box),
          ...(box.queuedDialogue && { queuedDialogue: structuredClone(box.queuedDialogue) }),
        })
        continue
      }
      for (const field of CHANGE_FIELDS) {
        if (sameValue(liveBox[field], box[field])) continue
        push({
          ...base,
          kind: "modified",
          field,
          boxId: box.id,
          boxText: box.text,
          before: normalizeValue(field, liveBox[field]),
          after: normalizeValue(field, box[field]),
        })
      }
    }

    for (const box of livePage.boxes ?? []) {
      if (afterIds.has(box.id)) continue
      push({ ...base, kind: "removed", field: "", boxId: box.id, boxText: box.text, before: snapshotBox(box), after: null })
    }

    // Added layers come first so a stroke proposed into a new layer applies after its layer exists.
    const liveLayers = pageLayers(livePage)
    const afterLayers = pageLayers(afterPage)
    const liveLayerIds = new Set(liveLayers.map((layer) => layer.id))
    const afterLayerIds = new Set(afterLayers.map((layer) => layer.id))
    afterLayers.forEach((layer, index) => {
      if (liveLayerIds.has(layer.id)) return
      push({
        ...base, kind: "layerAdded", field: "", boxId: "", layerId: layer.id, layerName: layer.name,
        before: null, after: { ...snapshotLayer(layer), index },
      })
    })
    liveLayers.forEach((layer, index) => {
      if (afterLayerIds.has(layer.id)) return
      push({
        ...base, kind: "layerRemoved", field: "", boxId: "", layerId: layer.id, layerName: layer.name,
        before: { ...snapshotLayer(layer), index, strokeCount: layerStrokes(livePage, layer).length }, after: null,
      })
    })
    // Positions are compared among layers on both sides, so adding one layer does not report every
    // layer above it as moved.
    const shared = (layers) => layers.filter((layer) => liveLayerIds.has(layer.id) && afterLayerIds.has(layer.id)).map((layer) => layer.id)
    const liveOrder = shared(liveLayers)
    const afterOrder = shared(afterLayers)
    for (const layer of afterLayers) {
      const liveLayer = liveLayers.find((item) => item.id === layer.id)
      if (!liveLayer) continue
      for (const field of LAYER_FIELDS) {
        if (field === "position" && liveOrder.indexOf(layer.id) === afterOrder.indexOf(layer.id)) continue
        const before = layerValue(livePage, liveLayer, field)
        const after = layerValue(afterPage, layer, field)
        if (sameValue(before, after)) continue
        push({
          ...base,
          kind: "layer",
          field,
          boxId: "",
          layerId: layer.id,
          layerName: liveLayer.name,
          before: normalizeValue(field, before),
          after: normalizeValue(field, after),
        })
      }
    }

    // Only strokes a tool proposed carry `proposalId`; applying one strips it, so it never persists.
    const liveProposals = new Set((livePage.retouchStrokes ?? []).map((stroke) => stroke.proposalId).filter(Boolean))
    for (const stroke of afterPage.retouchStrokes ?? []) {
      if (!stroke.proposalId || liveProposals.has(stroke.proposalId)) continue
      const { proposalId, ...data } = stroke
      push({
        ...base, kind: "stroke", field: "", boxId: "", strokeId: proposalId, layerId: stroke.layerId ?? "",
        before: null, after: structuredClone(data),
      })
    }

    // Track in-place text edits to queued unplaced dialogue lines keyed by stable line id.
    const liveUnplaced = new Map((livePage.unplaced ?? []).filter((line) => line?.id).map((line) => [line.id, line]))
    for (const line of afterPage.unplaced ?? []) {
      if (!line?.id) continue
      const prev = liveUnplaced.get(line.id)
      if (!prev || sameValue(prev.text, line.text)) continue
      push({
        ...base,
        kind: "unplaced",
        field: "text",
        boxId: "",
        unplacedId: line.id,
        boxText: line.text,
        before: String(prev.text ?? ""),
        after: String(line.text ?? ""),
        unplacedSnapshot: structuredClone(prev),
      })
    }
  }

  return changes
}

/** The project glossary lives in a settings field, so it gets one change instead of a box diff. */
export function diffGlossaryChange(beforeValue, afterValue, { toolName = "", toolCallId = "" } = {}) {
  const before = String(beforeValue ?? "")
  const after = String(afterValue ?? "")
  if (before === after) return null
  return {
    id: `${toolCallId || toolName || "call"}-glossary`,
    toolName,
    toolCallId,
    status: "pending",
    blocked: false,
    kind: "glossary",
    pageId: "",
    pageIndex: 0,
    pageName: "",
    boxId: "",
    boxText: "",
    field: "glossary",
    before,
    after,
  }
}

function clip(text, max = 42) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

function showValue(field, value) {
  if (field === "cleanupMode") return value === "content-aware" ? "inpaint (content-aware)" : "tự động"
  if (field === "opacity" && typeof value === "number") return `${Math.round(value * 100)}%`
  if (field === "position" && typeof value === "number") return `#${value + 1}`
  if (typeof value === "boolean") return value ? "bật" : "tắt"
  if (value === null || value === undefined || value === "") return "—"
  if (typeof value === "number") return String(value)
  return clip(value, field === "text" ? 42 : 24)
}

function countLines(text) {
  return String(text ?? "").split(/\r?\n/).filter((line) => line.trim()).length
}

/** One-line Vietnamese description of a change for the review card and the tool result. */
export function describeChange(change, t = (key, params) => translate("vi", key, params)) {
  if (!change) return ""
  const page = change.pageIndex ? `Tr.${change.pageIndex}` : "Dự án"
  if (change.kind === "glossary") {
    return `${page} · ${FIELD_LABELS.glossary}: ${countLines(change.before)} → ${countLines(change.after)} dòng`
  }
  if (change.queuedDialogue) return `${page} · ${t("agent.review.placeDialogue", { text: clip(change.boxText) })}`
  if (change.kind === "added") return `${page} · Thêm khung "${clip(change.boxText)}"`
  if (change.kind === "removed") return `${page} · Xóa khung "${clip(change.before?.text ?? change.boxText)}"`
  if (change.kind === "layer") {
    const label = LAYER_FIELD_LABELS[change.field] ?? change.field
    return `${page} · Lớp "${clip(change.layerName, 24)}" · ${label}: ${showValue(change.field, change.before)} → ${showValue(change.field, change.after)}`
  }
  if (change.kind === "layerAdded") return `${page} · Thêm lớp "${clip(change.layerName, 24)}" (${change.after?.kind ?? ""})`
  if (change.kind === "layerRemoved") {
    const strokes = change.before?.strokeCount ? ` cùng ${change.before.strokeCount} nét vẽ` : ""
    return `${page} · Xóa lớp "${clip(change.layerName, 24)}"${strokes}`
  }
  if (change.kind === "stroke") {
    const stroke = change.after ?? {}
    const mode = STROKE_MODE_LABELS[stroke.mode] ?? stroke.mode
    return `${page} · Nét ${mode}${stroke.color ? ` ${stroke.color}` : ""} · ${stroke.points?.length ?? 0} điểm`
  }
  if (change.kind === "unplaced") {
    return `${page} · Lời thoại chờ đặt: ${showValue("text", change.before)} → ${showValue("text", change.after)}`
  }
  const label = FIELD_LABELS[change.field] ?? change.field
  return `${page} · ${label}: ${showValue(change.field, change.before)} → ${showValue(change.field, change.after)}`
}

/** Collects the changes of one AI turn until the user reviews them. */
export function createReviewSession({ turnId = "", projectId = null, pages = null, at = Date.now() } = {}) {
  const changes = []
  const images = pages ? new Map(pages.map((page) => [page.id, page.image])) : null

  const find = (id) => changes.find((change) => change.id === id) ?? null
  const summary = () => {
    const counts = { total: changes.length, pending: 0, accepted: 0, applied: 0, rejected: 0, blocked: 0 }
    for (const change of changes) {
      if (counts[change.status] !== undefined) counts[change.status]++
      if (change.blocked) counts.blocked++
    }
    return counts
  }

  return {
    turnId,
    projectId,
    at,
    changes,
    matchesPage(page) {
      return !images || Boolean(page && images.has(page.id) && images.get(page.id) === page.image)
    },
    /** Adds staged changes, collapsing repeats of the same field into one row. */
    add(list = []) {
      for (const incoming of list ?? []) {
        if (!incoming) continue
        const key = changeKey(incoming)
        const existing = changes.find((change) => changeKey(change) === key && change.status !== "applied")
        if (existing) {
          // Same field proposed again in the same turn: the newest value wins and the original
          // "before" is kept, so the row still shows the whole move from the live state.
          existing.after = incoming.after
          existing.blocked = Boolean(incoming.blocked)
          existing.boxText = incoming.boxText ?? existing.boxText
          // A staged new layer renamed later in the turn must show the name it will be created with.
          if (incoming.kind === "layerAdded") existing.layerName = incoming.layerName ?? existing.layerName
          if (incoming.kind === "added") existing.before = incoming.before
          existing.toolName = incoming.toolName || existing.toolName
          if (existing.kind === "modified" && sameValue(existing.before, existing.after)) {
            // The two proposals cancel out, so there is nothing left to review.
            changes.splice(changes.indexOf(existing), 1)
          }
          continue
        }
        // Rows, selections and apply calls are keyed by id, so a repeated id would make two changes
        // indistinguishable; suffix it rather than trust every provider to mint unique call ids.
        let id = incoming.id || `change-${changes.length + 1}`
        for (let n = 2; changes.some((change) => change.id === id); n++) id = `${incoming.id || "change"}-${n}`
        changes.push({
          ...incoming,
          id,
          status: CHANGE_STATUSES.includes(incoming.status) ? incoming.status : "pending",
        })
      }
      return changes.length
    },
    setStatus(id, status) {
      const change = find(id)
      if (!change || !CHANGE_STATUSES.includes(status)) return null
      change.status = status
      return change
    },
    pending: () => changes.filter((change) => change.status === "pending"),
    accepted: () => changes.filter((change) => change.status === "accepted"),
    rejected: () => changes.filter((change) => change.status === "rejected"),
    applied: () => changes.filter((change) => change.status === "applied"),
    acceptAll() {
      for (const change of changes) {
        if (change.status === "pending") change.status = "accepted"
      }
      return changes.length
    },
    rejectAll() {
      for (const change of changes) {
        if (change.status !== "applied") change.status = "rejected"
      }
      return changes.length
    },
    summary,
    /** Vietnamese one-liner the chat panel and the tool result both use. */
    text() {
      const counts = summary()
      if (!counts.total) return "Không có thay đổi nào được đề xuất."
      const parts = []
      if (counts.pending) parts.push(`${counts.pending} chờ duyệt`)
      if (counts.accepted) parts.push(`${counts.accepted} đã chọn`)
      if (counts.applied) parts.push(`${counts.applied} đã áp dụng`)
      if (counts.rejected) parts.push(`${counts.rejected} bị từ chối`)
      return `${counts.total} thay đổi: ${parts.join(", ")}`
    },
  }
}

function pageOf(pages, pageId) {
  return (pages ?? []).find((page) => page.id === pageId) ?? null
}

function unchanged(left, right) {
  if (left === right) return true
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return sameValue(left, right)
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  return [...keys].every((key) => unchanged(left[key], right[key]))
}

function queuedDialogueIndex(page, reviewedLine) {
  const queue = page.unplaced ?? []
  const index = queue.findIndex(line => line.id === reviewedLine.id)
  if (index < 0 || queue.some((line, i) => i !== index && line.id === reviewedLine.id)) return -1
  return unchanged(queue[index], reviewedLine) ? index : -1
}

function reviewConflict(pages, change, glossaryField, addedLayerIds = new Set()) {
  if (change.kind === "glossary") return !glossaryField || !sameValue(glossaryField.value, change.before)
  const page = pageOf(pages, change.pageId)
  if (!page) return true
  if (change.kind === "layer") {
    const layer = pageLayers(page).find((item) => item.id === change.layerId)
    if (!layer) return true
    // A layer the user locked after the proposal is not the one that was reviewed for a restyle;
    // only the unlock itself may still land on it.
    if (change.field !== "locked" && layerLocked(layer)) return true
    return !sameValue(layerValue(page, layer, change.field), change.before)
  }
  if (change.kind === "layerAdded") return pageLayers(page).some((item) => item.id === change.layerId)
  if (change.kind === "layerRemoved") {
    // A layer the user renamed, restyled or painted into since the proposal is not the one reviewed.
    const layer = pageLayers(page).find((item) => item.id === change.layerId)
    if (!layer) return true
    // A locked layer is never deleted, whichever path asks for it.
    if (layerLocked(layer)) return true
    const { index, strokeCount, ...reviewed } = change.before ?? {}
    return !unchanged(snapshotLayer(layer), reviewed) || layerStrokes(page, layer).length !== strokeCount
  }
  if (change.kind === "stroke") {
    // The stroke paints into a retouch layer that has to exist now or arrive in the same batch,
    // and that layer must not have been locked since the proposal.
    const target = change.after?.layerId
    const layer = pageLayers(page).find((item) => item.id === target)
    return !validateRetouchStroke(change.after)
      || layerLocked(layer)
      || !(pageLayers(page).some((item) => item.id === target && item.kind === "retouch") || addedLayerIds.has(target))
  }
  if (change.kind === "unplaced") {
    if (!change.unplacedSnapshot?.id) return true
    return queuedDialogueIndex(page, change.unplacedSnapshot) < 0
  }
  const box = page.boxes?.find((item) => item.id === change.boxId)
  if (change.kind === "added") {
    if (box) return true
    if (!change.queuedDialogue) return false
    const textLayer = pageLayers(page).find(layer => layer.kind === "text")
    return !textLayer || layerLocked(textLayer) || !layerVisible(textLayer) || layerOpacity(textLayer) <= 0
      || queuedDialogueIndex(page, change.queuedDialogue) < 0
  }
  if (!box) return true
  const canvasMove = change.toolName === "canvas_drag_box" && (change.field === "x" || change.field === "y")
  const textWriteTool = change.toolName === "fit_dialogue_boxes" ||
    change.toolName === "stage_variant_selection" ||
    change.toolName === "layout_sandbox"
  if (canvasMove || textWriteTool) {
    const textLayers = pageLayers(page).filter((layer) => layer.kind === "text")
    const text = textLayers[0]
    if (!textLayers.length || textLayers.some((layer) => layerLocked(layer))) return true
    if (canvasMove) {
      if (!layerVisible(text) || layerOpacity(text) <= 0 || (box.cleanup && !box.cleanupRect && !box.originalBox)) return true
      const aspect = page.image?.naturalWidth / page.image?.naturalHeight
      const { minDx, maxDx, minDy, maxDy } = pageShiftLimits(box, { rotation: box.rotation, aspect })
      const [min, max] = change.field === "x" ? [minDx, maxDx] : [minDy, maxDy]
      const delta = change.after - box[change.field]
      // A resize or rotation after staging may shrink the safe range before the user applies.
      if (!Number.isFinite(delta) || delta < min - 1e-9 || delta > max + 1e-9) return true
    }
  }
  // The whole tracked box counts: a box the user edited in any reviewed field after the proposal
  // is not the one that was reviewed.
  if (change.kind === "removed") return !unchanged(snapshotBox(box), change.before)
  return !sameValue(normalizeValue(change.field, box[change.field]), change.before)
}

function applyLayer(page, change) {
  const layers = ensurePageLayers(page)
  const layer = layers.find((item) => item.id === change.layerId)
  if (!layer) return false
  // The lock itself can always be written; every other field needs the layer to be unlocked.
  if (change.field !== "locked" && layerLocked(layer)) return false
  if (change.field === "locked") return setLayerLocked(layer, Boolean(change.after))
  if (change.field === "visible") layer.visible = Boolean(change.after)
  else if (change.field === "opacity") layer.opacity = Math.min(1, Math.max(0, Number(change.after) || 0))
  else if (change.field === "name") layer.name = cleanLayerName(String(change.after ?? "")) || layer.name
  else if (change.field === "position") {
    const from = layers.indexOf(layer)
    const target = Math.min(layers.length - 1, Math.max(0, Math.round(Number(change.after) || 0)))
    const step = Math.sign(target - from)
    // A swap moves both ends: every layer on the path must be unlocked, so a locked layer keeps
    // its position no matter which path moves its neighbor. Refuse before touching the stack.
    for (let i = from + step; step !== 0 && i !== target + step; i += step) {
      if (layerLocked(layers[i])) return false
    }
    for (let i = from; i !== target; i += step) moveLayer(page, change.layerId, step)
  } else return false
  return true
}

function applyOne(pages, change, glossaryField) {
  if (change.kind === "glossary") {
    if (!glossaryField) return false
    glossaryField.value = String(change.after ?? "")
    try {
      glossaryField.dispatchEvent?.(new Event("input"))
    } catch {
      // Headless tests have no Event constructor; the value change is what matters.
    }
    return true
  }
  const page = pageOf(pages, change.pageId)
  if (!page) return false
  if (change.kind === "layer") return applyLayer(page, change)
  if (change.kind === "layerAdded") {
    const { id, kind, name, visible, opacity, locked, index } = change.after ?? {}
    const layer = addLayer(page, kind, { id, name, index })
    if (!layer) return false
    layer.visible = visible !== false
    layer.opacity = Math.min(1, Math.max(0, Number.isFinite(opacity) ? opacity : 1))
    if (locked === true) setLayerLocked(layer, true)
    return true
  }
  if (change.kind === "layerRemoved") return removeLayer(page, change.layerId)
  if (change.kind === "stroke") {
    const stroke = validateRetouchStroke(change.after)
    if (!stroke || !pageLayers(page).some((item) => item.id === stroke.layerId && item.kind === "retouch")) return false
    return Boolean(addStroke(page, stroke, stroke.layerId))
  }
  if (change.kind === "unplaced") {
    const index = queuedDialogueIndex(page, change.unplacedSnapshot)
    const nextText = String(change.after ?? "").trim()
    if (index < 0 || !nextText) return false
    page.unplaced[index] = { ...page.unplaced[index], text: nextText }
    return true
  }
  if (change.kind === "added") {
    if (!change.after) return false
    // The box has to satisfy the project validator on its own: a later save re-reads every field,
    // and a missing one (rotation used to be left out of the snapshot) made the whole project
    // unsavable.
    const box = { rotation: 0, ...change.after }
    if (change.queuedDialogue) {
      const index = queuedDialogueIndex(page, change.queuedDialogue)
      if (index < 0 || !box.text?.trim()) return false
      if (change.queuedDialogue.exchangeId) box.id = change.queuedDialogue.exchangeId
      if (change.queuedDialogue.script) box.script = structuredClone(change.queuedDialogue.script)
      if (change.queuedDialogue.box) box.originalBox = toRectangle(change.queuedDialogue.box)
      page.unplaced.splice(index, 1)
    }
    page.boxes = [...(page.boxes ?? []), box]
    return true
  }
  if (change.kind === "removed") {
    const before = (page.boxes ?? []).length
    page.boxes = (page.boxes ?? []).filter((box) => box.id !== change.boxId)
    return page.boxes.length !== before
  }
  const box = (page.boxes ?? []).find((item) => item.id === change.boxId)
  if (!box || !change.field) return false
  // Freeze cleanupRect before moving/resizing a cleaned box from layout tools so the erased region
  // stays anchored over the original speech artwork.
  if (
    (change.toolName === "layout_sandbox" || change.toolName === "stage_variant_selection") &&
    ["x", "y", "w", "h"].includes(change.field) &&
    box.cleanup && !box.cleanupRect && !box.originalBox
  ) {
    box.cleanupRect = { x: box.x, y: box.y, w: box.w, h: box.h }
  }
  if (change.after === undefined) delete box[change.field]
  else box[change.field] = change.after
  // Matches the editor's cleanup-mode control: content-aware fill keeps sampling the region the
  // bubble covered when it was switched on, even if the text box moves later.
  if (change.field === "cleanupMode" && change.after === "content-aware" && !box.cleanupRect) {
    const { x, y, w, h } = cleanupRectangle(box)
    box.cleanupRect = { x, y, w, h }
  }
  return true
}

/**
 * Applies the chosen changes to live pages. `ids` is the set the user ticked; omitted means
 * "every change that is not already rejected". Rows that were not chosen are marked rejected so
 * the caller can record them and the card can show the final state of each row.
 */
export function applyAcceptedChanges({ pages = [], session, ids = null, glossaryField = null, rejectOthers = true, projectId = null } = {}) {
  const wanted = ids ? new Set(ids) : null
  const applied = []
  const rejected = []
  const conflicted = []
  if (!session) return { applied, rejected, conflicted }
  const wrongProject = session.projectId != null && session.projectId !== projectId
  // Check the whole batch before applying any row; a deletion may share a box with another row.
  const chosenNow = (change) => change.status !== "applied" && (wanted ? wanted.has(change.id) : change.status !== "rejected")
  const addedLayerIds = new Set(session.changes.filter((change) => change.kind === "layerAdded" && chosenNow(change)).map((change) => change.layerId))
  const conflicts = new Set(session.changes.filter((change) => wrongProject
    || (change.kind !== "glossary" && session.matchesPage?.(pageOf(pages, change.pageId)) === false)
    || reviewConflict(pages, change, glossaryField, addedLayerIds)))
  for (const change of session.changes) {
    if (change.status === "applied") continue
    const chosen = wanted ? wanted.has(change.id) : change.status !== "rejected"
    if (!chosen) {
      // A partial accept (one row, or "accept selected") leaves the rest open for a later decision.
      if (!rejectOthers) continue
      change.status = "rejected"
      rejected.push(change)
      continue
    }
    if (conflicts.has(change)) {
      change.conflict = true
      conflicted.push(change)
      continue
    }
    change.conflict = false
    if (applyOne(pages, change, glossaryField)) {
      change.status = "applied"
      applied.push(change)
    } else {
      change.status = "rejected"
      rejected.push(change)
    }
  }
  return { applied, rejected, conflicted }
}

export function buildReviewPreview({ pages = [], session, pageId, ids = null, projectId = null } = {}) {
  const page = pageOf(pages, pageId)
  if (!page || !session || session.matchesPage?.(page) === false || (session.projectId != null && session.projectId !== projectId)) return null
  const wanted = ids ? new Set(ids) : null
  const changes = session.changes.filter((change) => change.pageId === pageId
    && ["pending", "accepted"].includes(change.status) && (!wanted || wanted.has(change.id)))
  if (!changes.length) return null
  const [proposedPage] = clonePagesForDraft([page])
  const result = applyAcceptedChanges({
    pages: [proposedPage],
    session: { projectId, changes: structuredClone(changes) },
    projectId,
  })
  if (!result.applied.length || result.conflicted.length) return null
  return { projectId, page, proposedPage }
}

// --- Rejection memory -------------------------------------------------------------------------
// Rejections survive the turn and the session: an identical proposal is flagged instead of being
// staged as if it were new.

export function rejectionKey(change) {
  if (change?.queuedDialogue) return JSON.stringify([change.pageId, "placeDialogue", change.queuedDialogue.id])
  return changeKey(change)
}

function rejectionValue(change) {
  if (change?.queuedDialogue) {
    const { id, ...placement } = change.after ?? {}
    return JSON.stringify([change.queuedDialogue, placement])
  }
  try {
    return JSON.stringify(change?.after ?? null)
  } catch {
    return String(change?.after)
  }
}

export function isRejectedChange(log = [], change) {
  const key = rejectionKey(change)
  const value = rejectionValue(change)
  return (Array.isArray(log) ? log : []).some((entry) => entry?.key === key && entry?.value === value)
}

/** Adds (or refreshes) one log entry per rejected change and returns the same array. */
export function recordRejections(log = [], changes = [], { at = Date.now(), limit = 120 } = {}) {
  const next = Array.isArray(log) ? log : []
  for (const change of changes ?? []) {
    if (!change) continue
    const key = rejectionKey(change)
    const value = rejectionValue(change)
    const existing = next.find((entry) => entry?.key === key && entry?.value === value)
    if (existing) {
      existing.at = at
      continue
    }
    next.push({
      key,
      pageId: String(change.pageId ?? ""),
      boxId: String(change.boxId ?? ""),
      field: String(change.field ?? ""),
      kind: String(change.kind ?? ""),
      value,
      at,
    })
  }
  while (next.length > limit) next.shift()
  return next
}

/** Drops the rejections a user has now accepted, so the same change can be applied later. */
export function clearRejections(log = [], changes = []) {
  const next = Array.isArray(log) ? log : []
  for (const change of changes ?? []) {
    if (!change) continue
    const key = rejectionKey(change)
    const value = rejectionValue(change)
    const index = next.findIndex((entry) => entry?.key === key && entry?.value === value)
    if (index >= 0) next.splice(index, 1)
  }
  return next
}

/** History label for the one action a reviewed turn becomes. */
export function reviewActionLabel(applied = [], rejected = []) {
  const total = applied.length + rejected.length
  if (!applied.length) return "Từ chối chỉnh sửa từ Trợ lý AI"
  if (rejected.length) return `Chấp nhận ${applied.length}/${total} thay đổi từ Trợ lý AI`
  return `Chấp nhận ${applied.length} thay đổi từ Trợ lý AI`
}

/**
 * Why a turn produced nothing. The chat panel always shows one of these instead of leaving the
 * reader to wonder whether the assistant silently failed.
 */
export function explainNoChanges({
  planMode = false,
  allowEdits = true,
  budgetBlocked = false,
  writeCalls = 0,
  blocked = 0,
  rejected = 0,
} = {}) {
  const parts = []
  if (planMode) parts.push("Chế độ Kế hoạch chỉ khảo sát và lập kế hoạch nên chưa ghi gì vào dự án")
  else if (!allowEdits) parts.push("Chế độ Hỏi (Ask) chỉ đọc nên AI chỉ đọc và trả lời")
  if (budgetBlocked) parts.push("Lượt đã bị dừng vì hạn mức chi phí AI")
  if (blocked > 0) parts.push(`${blocked} thay đổi trùng với thay đổi bạn đã từ chối trước đây nên không được đề xuất lại`)
  else if (rejected > 0) parts.push(`Bạn đã từ chối cả ${rejected} thay đổi được đề xuất`)
  else if (!writeCalls) parts.push("AI không gọi công cụ ghi nào trong lượt này")
  else parts.push("AI có gọi công cụ ghi nhưng không tạo ra khác biệt nào so với hiện trạng")
  const reason = parts.length ? parts.join("; ") : "Không có thay đổi nào được tạo ra"
  return `Lượt này không có thay đổi nào được áp dụng: ${reason}.`
}

/** Marks the given open changes as rejected and returns them, so the caller can remember them. */
export function rejectChanges(session, ids = []) {
  const wanted = new Set(ids ?? [])
  const rejected = []
  for (const change of session?.changes ?? []) {
    if (!wanted.has(change.id) || change.status === "applied" || change.status === "rejected") continue
    change.status = "rejected"
    rejected.push(change)
  }
  return rejected
}

/**
 * Whether a staged change stays inside an Edit-mode scope (see agent-mentions
 * `resolveMentionScope`). No scope means no restriction. A new box is only in scope when the whole
 * page is, because a box list names existing boxes.
 */
export function changeWithinScope(scope, change) {
  if (!scope) return true
  if (change?.kind === "glossary") return Boolean(scope.glossary)
  const pages = scope.pages ?? {}
  if (!Object.hasOwn(pages, change?.pageId ?? "")) return false
  const allowed = pages[change.pageId]
  if (allowed === null) return true
  if (change.kind === "added" || change.kind === "unplaced") return false
  return Array.isArray(allowed) && allowed.includes(change.boxId)
}

const GEOMETRY_FIELDS = new Set(["x", "y", "w", "h", "rotation", "tailX", "tailY"])
const CLEANUP_FIELDS = new Set(["cleanup", "cleanupMode", "cleanupExpand", "cleanupFeather"])

/** Maps a change row to a coarse display category for review summaries and filtering. */
export function changeCategory(change) {
  if (!change) return "style"
  if (change.kind === "glossary") return "glossary"
  if (change.kind === "unplaced" || change.queuedDialogue) return "unplaced"
  if (change.kind === "layer" || change.kind === "layerAdded" || change.kind === "layerRemoved") return "layer"
  if (change.kind === "stroke") return "cleanup"
  if (change.kind === "added" || change.kind === "removed") return "geometry"
  if (change.field === "text") return "text"
  if (GEOMETRY_FIELDS.has(change.field)) return "geometry"
  if (CLEANUP_FIELDS.has(change.field)) return "cleanup"
  return "style"
}

// Above this many changes, or with any box deletion, applying needs an explicit second click.
export const reviewConfirmThreshold = 20

export function reviewNeedsConfirmation(changes = [], { threshold = reviewConfirmThreshold } = {}) {
  const list = (changes ?? []).filter(Boolean)
  const pages = new Set(list.filter((change) => change.pageId).map((change) => change.pageId))
  const boxes = new Set(list.filter((change) => change.boxId).map((change) => `${change.pageId}|${change.boxId}`))
  const removals = list.filter((change) => change.kind === "removed" || change.kind === "layerRemoved").length
  return { required: list.length > threshold || removals > 0, count: list.length, pages: pages.size, boxes: boxes.size, removals }
}

/** Review rows grouped per page in page order, with the project-wide glossary last. */
export function groupChangesByPage(changes = []) {
  const groups = new Map()
  for (const change of changes ?? []) {
    const key = change.kind === "glossary" ? "glossary" : change.pageId || "project"
    if (!groups.has(key)) {
      groups.set(key, { key, pageId: change.pageId || "", pageIndex: change.pageIndex || 0, pageName: change.pageName || "", changes: [] })
    }
    groups.get(key).changes.push(change)
  }
  const order = (group) => group.pageIndex || Number.MAX_SAFE_INTEGER
  return [...groups.values()].sort((a, b) => order(a) - order(b))
}

/** The before/after text a word diff should show for a change, or null for a non-text change. */
export function textChangeOf(change) {
  if (!change) return null
  if (change.kind === "glossary" || change.kind === "unplaced") {
    return { before: String(change.before ?? ""), after: String(change.after ?? "") }
  }
  if (change.kind === "added") return { before: "", after: String(change.after?.text ?? change.boxText ?? "") }
  if (change.kind === "removed") return { before: String(change.before?.text ?? change.boxText ?? ""), after: "" }
  if (change.field === "text") return { before: String(change.before ?? ""), after: String(change.after ?? "") }
  return null
}
