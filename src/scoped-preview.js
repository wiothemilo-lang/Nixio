// E06: Multi-page scoped change preview & single-transaction apply.
// Builds an explicit non-destructive preview of bulk style/font/cleanup/size changes across
// selected or all pages, respects locked layers and Keep/manual decisions, supports row-level
// exclusions, checks conflicts against live state, and applies in one Undo checkpoint.

import { BALLOON_SHAPES, BALLOON_TAIL_LIMIT } from "./balloon.js"
import { normalizeFontName } from "./fonts.js"
import { layerLocked, pageLayers } from "./layers.js"
import { PRESET_RESET_DEFAULTS } from "./presets.js"

const SUPPORTED_FIELDS = Object.freeze([
  "font", "size", "color", "align", "rotation", "bold", "italic", "uppercase", "vertical",
  "bubbleFit", "warp", "warpAmount", "lineHeight", "strokeWidth", "strokeColor",
  "shadowBlur", "shadowColor", "fill", "fillShape", "fillColor", "tailX", "tailY",
  "cleanup", "cleanupMode",
])

const HEX_COLOR_RE = /^#[\da-f]{6}$/i
const VALID_ALIGN = new Set(["left", "center", "right"])
const VALID_FILL_SHAPE = new Set(["rect", "ellipse", "rounded", ...BALLOON_SHAPES])
const VALID_CLEANUP_MODE = new Set(["auto", "content-aware"])
const VALID_WARP = new Set(["none", "arc", "arcDown", "wave"])
const BOOLEAN_FIELDS = new Set(["bold", "italic", "uppercase", "vertical", "bubbleFit", "fill", "cleanup"])

function sanitizeFieldValue(field, value) {
  if (BOOLEAN_FIELDS.has(field)) return typeof value === "boolean" ? { ok: true, value } : { ok: false }
  if (field === "font") {
    const clean = normalizeFontName(value)
    return clean ? { ok: true, value: clean } : { ok: false }
  }
  if (field === "size") {
    return Number.isFinite(value) ? { ok: true, value: Math.round(Math.max(8, Math.min(400, value))) } : { ok: false }
  }
  if (field === "color" || field === "strokeColor" || field === "shadowColor" || field === "fillColor") {
    return typeof value === "string" && HEX_COLOR_RE.test(value.trim()) ? { ok: true, value: value.trim() } : { ok: false }
  }
  if (field === "align") return VALID_ALIGN.has(value) ? { ok: true, value } : { ok: false }
  if (field === "fillShape") return VALID_FILL_SHAPE.has(value) ? { ok: true, value } : { ok: false }
  if (field === "cleanupMode") return VALID_CLEANUP_MODE.has(value) ? { ok: true, value } : { ok: false }
  if (field === "warp") return VALID_WARP.has(value) ? { ok: true, value } : { ok: false }
  if (field === "warpAmount") {
    return Number.isFinite(value) ? { ok: true, value: Math.max(-50, Math.min(50, value)) } : { ok: false }
  }
  if (field === "rotation") {
    return Number.isFinite(value) ? { ok: true, value: Math.max(-180, Math.min(180, value)) } : { ok: false }
  }
  if (field === "lineHeight") {
    return Number.isFinite(value) ? { ok: true, value: Math.max(0.8, Math.min(2.2, value)) } : { ok: false }
  }
  if (field === "strokeWidth") {
    return Number.isFinite(value) ? { ok: true, value: Math.max(0, Math.min(24, value)) } : { ok: false }
  }
  if (field === "shadowBlur") {
    return Number.isFinite(value) ? { ok: true, value: Math.max(0, Math.min(24, value)) } : { ok: false }
  }
  if (field === "tailX" || field === "tailY") {
    return typeof value === "number" && Number.isFinite(value)
      ? { ok: true, value: Math.max(-BALLOON_TAIL_LIMIT, Math.min(BALLOON_TAIL_LIMIT, value)) }
      : { ok: false }
  }
  return { ok: false }
}

function sanitizePatch(raw) {
  const clean = {}
  for (const field of SUPPORTED_FIELDS) {
    if (!Object.hasOwn(raw, field)) continue
    const checked = sanitizeFieldValue(field, raw[field])
    if (checked.ok) clean[field] = checked.value
  }
  return clean
}

function textLayerLocked(page) {
  const layers = pageLayers(page).filter((l) => l.kind === "text")
  return !layers.length || layers.some((l) => layerLocked(l))
}

function cleanupLayerLocked(page) {
  return pageLayers(page).some((l) => l.kind === "cleanup" && layerLocked(l))
}

function lookupProtectedDecision(protectedBoxDecisions, box) {
  if (!protectedBoxDecisions || !box) return null
  const keys = [box.id, box.exchangeId].filter(Boolean)
  for (const key of keys) {
    const val = protectedBoxDecisions?.get?.(key) ?? protectedBoxDecisions?.[key] ?? null
    if (val === "keep" || val === "manual") return val
  }
  return null
}

function resolveTargetPages(pages, { scope = "selected", selectedPageIds = null, activePageId = null } = {}) {
  const list = Array.isArray(pages) ? pages : []
  if (scope === "all") return list.map((page, idx) => ({ page, pageIndex: idx + 1 }))
  if (scope === "current") {
    const idx = list.findIndex((p) => p.id === activePageId)
    return idx >= 0 ? [{ page: list[idx], pageIndex: idx + 1 }] : []
  }
  const set = selectedPageIds instanceof Set ? selectedPageIds : new Set(Array.isArray(selectedPageIds) ? selectedPageIds : [])
  const matched = []
  for (let i = 0; i < list.length; i++) {
    if (set.has(list[i].id)) matched.push({ page: list[i], pageIndex: i + 1 })
  }
  return matched
}

function computePatchForBox(box, { operation, params = {} }) {
  if (operation === "apply-preset" && params.style && typeof params.style === "object") {
    const merged = {}
    for (const field of SUPPORTED_FIELDS) {
      if (Object.hasOwn(params.style, field)) merged[field] = params.style[field]
      else if (Object.hasOwn(PRESET_RESET_DEFAULTS, field)) merged[field] = PRESET_RESET_DEFAULTS[field]
    }
    const patch = sanitizePatch(merged)
    return Object.keys(patch).length ? patch : null
  }
  if (operation === "replace-font") {
    const cleanTo = normalizeFontName(params.toFont)
    if (!cleanTo) return null
    if (params.fromFont && box.font !== params.fromFont) return null
    return { font: cleanTo }
  }
  if (operation === "clamp-size") {
    const rawMin = Number.isFinite(params.min) ? Math.max(8, Math.min(400, params.min)) : 8
    const rawMax = Number.isFinite(params.max) ? Math.max(8, Math.min(400, params.max)) : 400
    if (rawMin > rawMax) return null
    const next = Math.round(Math.max(rawMin, Math.min(rawMax, Number(box.size) || 24)))
    return next === box.size ? null : { size: next }
  }
  if (operation === "patch-fields" && params.fields && typeof params.fields === "object") {
    const patch = sanitizePatch(params.fields)
    return Object.keys(patch).length ? patch : null
  }
  return null
}

/**
 * Builds a non-destructive preview of a multi-page transformation.
 * Never mutates any page or box.
 */
export function buildScopedChangePreview(pages = [], {
  projectId = null,
  revision = 0,
  scope = "selected",
  selectedPageIds = null,
  activePageId = null,
  operation = "patch-fields",
  params = {},
  protectedBoxDecisions = null,
} = {}) {
  const targets = resolveTargetPages(pages, { scope, selectedPageIds, activePageId })
  const rows = []
  const blockedRows = []
  const affectedPageIds = new Set()

  for (const { page, pageIndex } of targets) {
    const lockedText = textLayerLocked(page)
    const lockedCleanup = cleanupLayerLocked(page)
    for (let bi = 0; bi < (page.boxes ?? []).length; bi++) {
      const box = page.boxes[bi]
      const patch = computePatchForBox(box, { operation, params })
      if (!patch) continue

      const deltas = []
      for (const [field, after] of Object.entries(patch)) {
        if (box[field] === after) continue
        deltas.push({ field, before: box[field], after })
      }
      if (!deltas.length) continue

      const key = `${page.id}:${box.id}`
      const decision = lookupProtectedDecision(protectedBoxDecisions, box)
      const isManualScript = box.script?.status === "manual"
      const touchesCleanup = deltas.some((d) => d.field === "cleanup" || d.field === "cleanupMode")
      const touchesText = deltas.some((d) => d.field !== "cleanup" && d.field !== "cleanupMode")

      if ((touchesText && lockedText) || (touchesCleanup && lockedCleanup)) {
        blockedRows.push({ key, pageId: page.id, pageIndex, pageName: page.name, boxId: box.id, reason: "layer-locked", deltas })
        continue
      }
      if (decision === "keep" || decision === "manual" || isManualScript) {
        blockedRows.push({ key, pageId: page.id, pageIndex, pageName: page.name, boxId: box.id, reason: "preserved-decision", deltas })
        continue
      }

      affectedPageIds.add(page.id)
      rows.push({
        key,
        pageId: page.id,
        pageIndex,
        pageName: page.name,
        boxId: box.id,
        boxPreview: String(box.text ?? "").slice(0, 60),
        excluded: false,
        deltas,
      })
    }
  }

  return {
    id: `scoped-${crypto.randomUUID()}`,
    projectId,
    revision,
    scope,
    scopeLabel: scope === "all" ? "all-pages" : scope === "current" ? "current-page" : "selected-pages",
    operation,
    totalMatching: rows.length,
    affectedPages: affectedPageIds.size,
    blockedCount: blockedRows.length,
    rows,
    blockedRows,
  }
}

export function setScopedRowExcluded(preview, key, excluded) {
  return {
    ...preview,
    rows: (preview?.rows ?? []).map((row) => row.key === key ? { ...row, excluded: Boolean(excluded) } : row),
  }
}

/**
 * Applies all non-excluded, non-conflicting rows in ONE Undo checkpoint.
 * Checks project identity, live layer locks, and per-field `before` equality so user edits made
 * after previewing are never silently overwritten.
 */
export function applyScopedChangePreview(pages = [], preview, {
  projectId = null,
  currentRevision = undefined,
  protectedBoxDecisions = null,
  checkpoint = null,
} = {}) {
  if (!preview || !projectId || !preview.projectId || preview.projectId !== projectId) {
    return { ok: false, code: "PROJECT_MISMATCH", applied: 0, skipped: 0, conflicts: [] }
  }
  if (currentRevision !== undefined && preview.revision !== currentRevision) {
    return { ok: false, code: "STALE_REVISION", applied: 0, skipped: 0, conflicts: [] }
  }
  const pageById = new Map((pages ?? []).map((p) => [p.id, p]))
  const plan = []
  const conflicts = []
  let skipped = 0

  for (const row of preview.rows ?? []) {
    if (row.excluded) { skipped++; continue }
    const page = pageById.get(row.pageId)
    if (!page) { conflicts.push({ key: row.key, reason: "page-missing" }); continue }
    const box = (page.boxes ?? []).find((b) => b.id === row.boxId)
    if (!box) { conflicts.push({ key: row.key, reason: "box-missing" }); continue }

    if (box.script?.status === "manual" || lookupProtectedDecision(protectedBoxDecisions, box)) {
      conflicts.push({ key: row.key, reason: "preserved-decision" })
      continue
    }
    const touchesCleanup = row.deltas.some((d) => d.field === "cleanup" || d.field === "cleanupMode")
    const touchesText = row.deltas.some((d) => d.field !== "cleanup" && d.field !== "cleanupMode")
    if ((touchesText && textLayerLocked(page)) || (touchesCleanup && cleanupLayerLocked(page))) {
      conflicts.push({ key: row.key, reason: "layer-locked" })
      continue
    }
    const fieldConflict = row.deltas.find((d) => box[d.field] !== d.before)
    if (fieldConflict) {
      conflicts.push({ key: row.key, reason: "value-changed", field: fieldConflict.field })
      continue
    }
    plan.push({ box, deltas: row.deltas })
  }

  if (!plan.length) {
    return { ok: conflicts.length === 0, code: conflicts.length ? "CONFLICT" : null, applied: 0, skipped, conflicts }
  }

  // Single Undo transaction covering all validated rows.
  checkpoint?.()
  for (const { box, deltas } of plan) {
    for (const { field, after } of deltas) {
      box[field] = after
    }
  }
  return {
    ok: true,
    code: conflicts.length ? "PARTIAL_CONFLICT" : null,
    applied: plan.length,
    skipped,
    conflicts,
  }
}
