// E06: Multi-page scoped change preview & single-transaction apply.
// Builds an explicit non-destructive preview of bulk style/font/cleanup/size changes across
// selected or all pages, respects locked layers and Keep/manual decisions, supports row-level
// exclusions, checks conflicts against live state, and applies in one Undo checkpoint.

import { layerLocked, pageLayers } from "./layers.js"
import { PRESET_RESET_DEFAULTS } from "./presets.js"

const SUPPORTED_FIELDS = Object.freeze([
  "font", "size", "color", "align", "bold", "italic", "uppercase", "vertical",
  "bubbleFit", "warp", "warpAmount", "lineHeight", "strokeWidth", "strokeColor",
  "shadowBlur", "shadowColor", "fill", "fillShape", "fillColor", "cleanup", "cleanupMode",
])

function textLayerLocked(page) {
  const layer = pageLayers(page).find((l) => l.kind === "text")
  return !layer || layerLocked(layer)
}

function cleanupLayerLocked(page) {
  const layer = pageLayers(page).find((l) => l.kind === "cleanup")
  return Boolean(layer && layerLocked(layer))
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
    const patch = {}
    for (const field of SUPPORTED_FIELDS) {
      if (Object.hasOwn(params.style, field)) patch[field] = params.style[field]
      else if (Object.hasOwn(PRESET_RESET_DEFAULTS, field)) patch[field] = PRESET_RESET_DEFAULTS[field]
    }
    return patch
  }
  if (operation === "replace-font" && typeof params.toFont === "string" && params.toFont.trim()) {
    if (params.fromFont && box.font !== params.fromFont) return null
    return { font: params.toFont.trim() }
  }
  if (operation === "clamp-size") {
    const min = Number.isFinite(params.min) ? Math.max(8, params.min) : 8
    const max = Number.isFinite(params.max) ? Math.min(400, params.max) : 400
    const next = Math.max(min, Math.min(max, Number(box.size) || 24))
    return next === box.size ? null : { size: Math.round(next) }
  }
  if (operation === "patch-fields" && params.fields && typeof params.fields === "object") {
    const patch = {}
    for (const field of SUPPORTED_FIELDS) {
      if (Object.hasOwn(params.fields, field)) patch[field] = params.fields[field]
    }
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
      const decision = protectedBoxDecisions?.get?.(box.id) ?? protectedBoxDecisions?.[box.id] ?? null
      const touchesCleanup = deltas.some((d) => d.field === "cleanup" || d.field === "cleanupMode")
      const touchesText = deltas.some((d) => d.field !== "cleanup" && d.field !== "cleanupMode")

      if ((touchesText && lockedText) || (touchesCleanup && lockedCleanup)) {
        blockedRows.push({ key, pageId: page.id, pageIndex, pageName: page.name, boxId: box.id, reason: "layer-locked", deltas })
        continue
      }
      if (decision === "keep" || decision === "manual") {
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
  checkpoint = null,
} = {}) {
  if (!preview || preview.projectId !== projectId) {
    return { ok: false, code: "PROJECT_MISMATCH", applied: 0, skipped: 0, conflicts: [] }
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
