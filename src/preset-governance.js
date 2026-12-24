// E11: Preset governance and versionable recipes.
// Provides versioned schema v1 export/import with strict validation & private-string rejection,
// field-by-field diff showing inherited vs custom fields, conflict detection, duplicate-as-copy,
// optional per-series applicability, and non-destructive apply with single Undo.

import { PRESET_RESET_DEFAULTS, validatePreset } from "./presets.js"
import { inspectPrivate, requireData, string } from "./production-data.js"
import { layerLocked, pageLayers } from "./layers.js"

export const GOVERNANCE_SCHEMA_VERSION = 1
export const GOVERNANCE_MAX_PRESETS = 60
export const GOVERNANCE_MAX_JSON_BYTES = 256 * 1024

const STYLE_KEYS = Object.freeze([
  "size", "font", "color", "align", "rotation",
  "bold", "italic", "uppercase", "vertical", "bubbleFit",
  "warp", "warpAmount", "lineHeight", "strokeWidth", "strokeColor",
  "shadowBlur", "shadowColor", "fill", "fillColor", "fillShape", "tailX", "tailY",
])

const BASE_DEFAULTS = Object.freeze({
  size: 26,
  font: "Arial",
  color: "#171717",
  align: "center",
  rotation: 0,
  fill: false,
  ...PRESET_RESET_DEFAULTS,
})

/**
 * Classifies every style field on a preset as either `inherited` (matches base default) or `custom`.
 */
export function inspectPresetFields(preset, base = BASE_DEFAULTS) {
  const valid = validatePreset(preset)
  if (!valid) return null
  const fields = []
  for (const key of STYLE_KEYS) {
    const hasCustom = Object.hasOwn(valid.style, key) && valid.style[key] !== base[key]
    fields.push({
      field: key,
      value: Object.hasOwn(valid.style, key) ? valid.style[key] : base[key],
      baseValue: base[key],
      source: hasCustom ? "custom" : "inherited",
    })
  }
  return {
    name: valid.name,
    seriesId: typeof preset.seriesId === "string" ? preset.seriesId.slice(0, 80) : null,
    customCount: fields.filter((f) => f.source === "custom").length,
    inheritedCount: fields.filter((f) => f.source === "inherited").length,
    fields,
  }
}

export function diffPresets(beforePreset, afterPreset) {
  const a = validatePreset(beforePreset)
  const b = validatePreset(afterPreset)
  if (!a || !b) throw new Error("Invalid preset for comparison.")
  const changes = []
  for (const key of STYLE_KEYS) {
    const valA = Object.hasOwn(a.style, key) ? a.style[key] : BASE_DEFAULTS[key]
    const valB = Object.hasOwn(b.style, key) ? b.style[key] : BASE_DEFAULTS[key]
    if (valA !== valB) changes.push({ field: key, before: valA, after: valB })
  }
  return { fromName: a.name, toName: b.name, changedCount: changes.length, changes }
}

export function exportGovernanceBundle(presets = [], { seriesId = null } = {}) {
  const clean = []
  for (const raw of presets ?? []) {
    const valid = validatePreset(raw)
    if (!valid) continue
    inspectPrivate(valid)
    clean.push({
      name: valid.name,
      style: valid.style,
      ...(typeof raw.seriesId === "string" && raw.seriesId.trim() ? { seriesId: raw.seriesId.trim().slice(0, 80) } : {}),
    })
    if (clean.length >= GOVERNANCE_MAX_PRESETS) break
  }
  const payload = {
    schema: "nixio.preset-governance",
    version: GOVERNANCE_SCHEMA_VERSION,
    ...(seriesId ? { seriesId: String(seriesId).slice(0, 80) } : {}),
    presets: clean,
  }
  inspectPrivate(payload)
  return JSON.stringify(payload, null, 2)
}

/**
 * Parses and validates a versioned governance bundle without applying it.
 * Rejects unknown schema versions, oversized payloads, invalid enums, and embedded secrets/paths.
 */
export function parseGovernanceBundle(text) {
  requireData(typeof text === "string" && text.length > 0 && new Blob([text]).size <= GOVERNANCE_MAX_JSON_BYTES, "invalid")
  let parsed
  try { parsed = JSON.parse(text) } catch { throw new Error("INVALID_JSON") }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("INVALID_SCHEMA")
  if (parsed.schema !== "nixio.preset-governance" || parsed.version !== GOVERNANCE_SCHEMA_VERSION) {
    throw new Error("UNSUPPORTED_VERSION")
  }
  if (!Array.isArray(parsed.presets) || parsed.presets.length === 0 || parsed.presets.length > GOVERNANCE_MAX_PRESETS) {
    throw new Error("INVALID_PRESET_LIST")
  }
  if (parsed.seriesId !== undefined) string(parsed.seriesId, 80)
  inspectPrivate(parsed)
  const validPresets = []
  for (const raw of parsed.presets) {
    const valid = validatePreset(raw)
    if (!valid) throw new Error("INVALID_PRESET_ENTRY")
    if (raw.seriesId !== undefined) string(raw.seriesId, 80)
    validPresets.push({
      ...valid,
      ...(raw.seriesId ? { seriesId: raw.seriesId } : {}),
    })
  }
  return {
    version: GOVERNANCE_SCHEMA_VERSION,
    seriesId: typeof parsed.seriesId === "string" ? parsed.seriesId : null,
    presets: validPresets,
  }
}

/**
 * Plans a non-destructive import preview against existing presets, surfacing name conflicts
 * and field diffs. Does not mutate `existing` or auto-apply anything.
 */
export function planGovernanceImport(existing = [], bundle) {
  const byKey = new Map((existing ?? []).map((p) => [p.name.toLowerCase(), p]))
  const items = bundle.presets.map((incoming) => {
    const key = incoming.name.toLowerCase()
    const match = byKey.get(key) ?? null
    if (!match) byKey.set(key, incoming)
    return {
      name: incoming.name,
      status: match ? "conflict" : "new",
      diff: match ? diffPresets(match, incoming) : null,
      incoming,
      existing: match,
    }
  })
  return {
    total: items.length,
    newCount: items.filter((i) => i.status === "new").length,
    conflictCount: items.filter((i) => i.status === "conflict").length,
    items,
  }
}

export function duplicatePresetName(existing = [], baseName) {
  const used = new Set((existing ?? []).map((p) => p.name.toLowerCase()))
  const rawBase = String(baseName ?? "").trim()
  let idx = 1
  while (idx < 200) {
    const suffix = idx === 1 ? " (copy)" : ` (copy ${idx})`
    const candidate = `${rawBase.slice(0, Math.max(1, 80 - suffix.length))}${suffix}`
    if (!used.has(candidate.toLowerCase())) return candidate
    idx++
  }
  return `${rawBase.slice(0, 70)}-${crypto.randomUUID().slice(0, 6)}`
}

const VALID_CONFLICT_POLICIES = new Set(["skip", "duplicate", "overwrite"])

/**
 * Commits an import plan with explicit conflict resolution (`skip` | `duplicate` | `overwrite`).
 * Never mutates the input array in place.
 */
export function commitGovernanceImport(existing = [], plan, { onConflict = "duplicate" } = {}) {
  if (!VALID_CONFLICT_POLICIES.has(onConflict)) {
    throw new Error("INVALID_CONFLICT_POLICY")
  }
  const next = [...existing]
  const indexByName = new Map(next.map((p, i) => [p.name.toLowerCase(), i]))
  let added = 0
  let overwritten = 0
  let duplicated = 0
  let skipped = 0

  for (const item of plan.items ?? []) {
    const key = item.name.toLowerCase()
    if (!indexByName.has(key)) {
      if (next.length >= GOVERNANCE_MAX_PRESETS) { skipped++; continue }
      indexByName.set(key, next.length)
      next.push(item.incoming)
      added++
      continue
    }
    if (onConflict === "skip") {
      skipped++
    } else if (onConflict === "overwrite") {
      next[indexByName.get(key)] = item.incoming
      overwritten++
    } else {
      if (next.length >= GOVERNANCE_MAX_PRESETS) { skipped++; continue }
      const copyName = duplicatePresetName(next, item.name)
      indexByName.set(copyName.toLowerCase(), next.length)
      next.push({ ...item.incoming, name: copyName })
      duplicated++
    }
  }
  return { presets: next, added, overwritten, duplicated, skipped }
}

export function applyPresetToSelection(page, boxIds, preset, { checkpoint = null } = {}) {
  const valid = validatePreset(preset)
  if (!page || !valid) return { ok: false, applied: 0, reason: "invalid" }
  const textLayers = pageLayers(page).filter((l) => l.kind === "text")
  if (!textLayers.length || textLayers.some((l) => layerLocked(l))) return { ok: false, applied: 0, reason: "locked" }
  const idSet = new Set(boxIds ?? [])
  const targets = (page.boxes ?? []).filter((b) => idSet.has(b.id))
  if (!targets.length) return { ok: true, applied: 0, reason: null }
  checkpoint?.()
  for (const box of targets) {
    Object.assign(box, PRESET_RESET_DEFAULTS, valid.style)
  }
  return { ok: true, applied: targets.length, reason: null }
}
