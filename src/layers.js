import { shareInpaintOrigins } from "./retouch.js"

// The ordered layer stack of a page. Every effect the editor stacks over the scan is a named layer,
// and a retouch layer owns the strokes painted into it, so hiding, reordering or deleting one layer
// never touches another. A project that predates layers opens as the default stack — one implicit
// layer per effect — so nothing has to migrate before the first paint.

export const layerKinds = ["cleanup", "retouch", "text"]

export const layerKindNames = {
  cleanup: "Nền đã xoá chữ",
  retouch: "Cọ vẽ tay",
  text: "Lớp chữ",
}

export const strokeModeNames = { paint: "Cọ vẽ", clone: "Sao chép nền", inpaint: "Inpaint", erase: "Tẩy nét" }

export const layerLimit = 24
export const layerNameLimit = 80

const layerIdPattern = /^layer-(?:cleanup|retouch|text)(?:-[a-z0-9]{1,32})?$/
const isKind = (kind) => layerKinds.includes(kind)
const clampOpacity = (value) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1)

// An id names the kind it draws, so a stack cannot claim a cleanup layer under a stroke layer's id.
export function isLayerId(value) {
  return typeof value === "string" && layerIdPattern.test(value)
}

function newLayerId(kind) {
  const suffix = globalThis.crypto?.randomUUID?.().slice(0, 8) ?? String(Math.random()).slice(2, 10)
  return `layer-${kind}-${suffix}`
}

// The project validator rejects control characters in a layer name, so every path that sets one
// cleans it here; a newline from a paste or a tool call must not make the project unsavable.
export function cleanLayerName(name) {
  return typeof name === "string" ? name.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, layerNameLimit) : ""
}

export function makeLayer(kind, { id, name, visible = true, opacity = 1, locked = false } = {}) {
  if (!isKind(kind)) throw new Error("Loại lớp không hợp lệ.")
  const trimmed = cleanLayerName(name)
  return {
    id: isLayerId(id) ? id : newLayerId(kind),
    kind,
    name: trimmed || layerKindNames[kind],
    visible: visible !== false,
    opacity: clampOpacity(opacity),
    ...(locked === true && { locked: true }),
  }
}

// The ids are fixed so a page that never touched the stack resolves the same layers on every load,
// and so a stroke saved without a layer id can name the layer it belongs to.
export function defaultLayers() {
  return layerKinds.map((kind) => makeLayer(kind, { id: `layer-${kind}` }))
}

const implicitStacks = new WeakMap()

export function pageLayers(page) {
  if (Array.isArray(page?.layers) && page.layers.length) return page.layers
  if (!page || typeof page !== "object") return defaultLayers()
  let layers = implicitStacks.get(page)
  if (!layers) {
    layers = defaultLayers()
    implicitStacks.set(page, layers)
  }
  return layers
}

// Any edit materialises the implicit stack first, so the page carries its own copy from then on —
// the same objects the panel already holds and the stroke ownership checks resolve against.
export function ensurePageLayers(page) {
  if (!page) return []
  if (!Array.isArray(page.layers) || !page.layers.length) page.layers = pageLayers(page)
  return page.layers
}

export const layerVisible = (layer) => layer?.visible !== false
export const layerOpacity = (layer) => (layer ? clampOpacity(layer.opacity) : 1)
export const strokeVisible = (stroke) => stroke?.hidden !== true

// A locked layer is protected from accidental edits: nothing about the layer itself changes
// (visibility, opacity, name, order, deletion) and, because a retouch layer is its strokes, no
// stroke is painted into it, moved into it or taken out of it. Locking is advisory protection,
// not security: unlocking is one click and every rule below is a plain check.
export const layerLocked = (layer) => layer?.locked === true

export function setLayerLocked(layer, locked) {
  const next = Boolean(locked)
  if (!layer || layerLocked(layer) === next) return false
  if (next) layer.locked = true
  else delete layer.locked
  return true
}

// The layer a brush gesture would paint into, and the reason it may not: the layer is locked,
// or the page has no brush layer and no room to add one (the stroke would be stored but never
// painted). An empty reason means the gesture may start.
export function paintTarget(page, layerId) {
  const target = strokeTarget(page, layerId)
  if (!target) return { target: null, reason: pageLayers(page).length < layerLimit ? "" : "noLayer" }
  if (layerLocked(target)) return { target: null, reason: "locked" }
  return { target, reason: "" }
}

export function hasVisibleLayer(page, kind) {
  return pageLayers(page).some((layer) => layer.kind === kind && layerVisible(layer))
}

function primaryRetouchLayer(page) {
  return pageLayers(page).find((layer) => layer.kind === "retouch") ?? null
}

// A stroke belongs to the retouch layer named on it, or to the first retouch layer for the strokes
// a version 2/3 project saved before layers existed.
export function strokeLayer(page, stroke) {
  const layers = pageLayers(page)
  return layers.find((layer) => layer.kind === "retouch" && layer.id === stroke?.layerId) ?? primaryRetouchLayer(page)
}

export function layerStrokes(page, layer) {
  if (layer?.kind !== "retouch") return []
  return (page?.retouchStrokes ?? []).filter((stroke) => strokeLayer(page, stroke) === layer)
}

// Bottom to top, hidden layers and hidden strokes already dropped: exactly what the renderer paints.
export function compositedLayers(page) {
  return pageLayers(page)
    .filter(layerVisible)
    .map((layer) => ({
      layer,
      opacity: layerOpacity(layer),
      strokes: layerStrokes(page, layer).filter(strokeVisible),
    }))
}

export function strokeTarget(page, layerId) {
  const layers = ensurePageLayers(page)
  return layers.find((layer) => layer.kind === "retouch" && layer.id === layerId) ??
    layers.find((layer) => layer.kind === "retouch") ?? null
}

// A brush gesture should not start when the page has neither a brush layer nor room for one: the
// stroke would be accepted but never painted. The layer panel enforces the same limit.
export function canPaint(page, layerId) {
  return paintTarget(page, layerId).reason === ""
}

export function addStroke(page, stroke, layerId) {
  if (!page || !stroke) return null
  let target = strokeTarget(page, layerId)
  if (!target) {
    // The panel can delete the last retouch layer. Without a layer a stroke is stored but never
    // painted or exported, so the next stroke restores a retouch layer below the text instead.
    const textIndex = page.layers.findIndex((layer) => layer.kind === "text")
    target = addLayer(page, "retouch", { index: textIndex < 0 ? undefined : textIndex })
  }
  // A full stack cannot take a brush layer. Refuse the stroke instead of storing one that would
  // never paint; the caller reports why so the rejection is not silent.
  if (!target) return null
  // A locked layer keeps its strokes exactly as they are.
  if (layerLocked(target)) return null
  page.retouchStrokes ??= []
  // The id is always written: reordering the stack must never move a stroke to another layer.
  if (target) stroke.layerId = target.id
  else delete stroke.layerId
  page.retouchStrokes.push(stroke)
  return stroke
}

// A stroke that sits in a locked layer stays there: it cannot be deleted, hidden or moved out.
export function strokeLocked(page, stroke) {
  return layerLocked(strokeLayer(page, stroke))
}

export function removeStroke(page, stroke) {
  if (strokeLocked(page, stroke)) return false
  const strokes = page?.retouchStrokes
  const index = strokes?.indexOf(stroke) ?? -1
  if (index < 0) return false
  strokes.splice(index, 1)
  return true
}

export function setStrokeHidden(page, stroke, hidden) {
  if (strokeLocked(page, stroke)) return false
  const next = Boolean(hidden)
  if (!stroke || (stroke.hidden === true) === next) return false
  if (next) stroke.hidden = true
  else delete stroke.hidden
  return true
}

export function retargetStroke(page, stroke, layerId) {
  if (strokeLocked(page, stroke)) return false
  const target = pageLayers(page).find((layer) => layer.kind === "retouch" && layer.id === layerId)
  if (!target || !stroke || stroke.layerId === target.id) return false
  if (layerLocked(target)) return false
  stroke.layerId = target.id
  return true
}

// The most recent stroke a "undo the last brush stroke" action may remove: locked layers keep
// their strokes even when they were painted last.
export function lastEditableStroke(page) {
  const strokes = page?.retouchStrokes ?? []
  for (let index = strokes.length - 1; index >= 0; index--) {
    if (!strokeLocked(page, strokes[index])) return strokes[index]
  }
  return null
}

// Every stroke that is not inside a locked layer, for "clear the hand-painted strokes".
export function editableStrokes(page) {
  return (page?.retouchStrokes ?? []).filter((stroke) => !strokeLocked(page, stroke))
}

export function strokeLabel(stroke, index, pixelSize) {
  const mode = strokeModeNames[stroke?.mode] ?? stroke?.mode ?? ""
  const size = Number.isFinite(pixelSize) && pixelSize > 0 ? `${Math.round(pixelSize)}px` : ""
  return [`#${index + 1}`, mode, size].filter(Boolean).join(" · ")
}

// Every change below refuses a locked layer, so a lock means the same thing wherever the change
// comes from: the panel, a shortcut or an agent tool.

export function renameLayer(layer, name) {
  const next = cleanLayerName(name)
  if (layerLocked(layer) || !layer || !next || next === layer.name) return false
  layer.name = next
  return true
}

export function setLayerHidden(layer, hidden) {
  const next = Boolean(hidden)
  if (layerLocked(layer) || !layer || layerVisible(layer) === !next) return false
  layer.visible = !next
  return true
}

export function setLayerOpacity(layer, value) {
  const next = clampOpacity(value)
  if (layerLocked(layer) || !layer || layer.opacity === next) return false
  layer.opacity = next
  return true
}

export function moveLayer(page, id, delta) {
  const layers = ensurePageLayers(page)
  const index = layers.findIndex((layer) => layer.id === id)
  const target = index + Math.sign(Number(delta) || 0)
  if (index < 0 || target === index || target < 0 || target >= layers.length) return false
  // A swap moves both ends of the pair: a locked layer keeps its position, so the layer being
  // moved and the neighbor it would pass through must both be unlocked.
  if (layerLocked(layers[index]) || layerLocked(layers[target])) return false
  const [layer] = layers.splice(index, 1)
  layers.splice(target, 0, layer)
  return true
}

export function addLayer(page, kind, { name, id, index } = {}) {
  const layers = ensurePageLayers(page)
  if (layers.length >= layerLimit) return null
  const layer = makeLayer(kind, { name, id })
  const at = Number.isInteger(index) ? Math.min(Math.max(index, 0), layers.length) : layers.length
  layers.splice(at, 0, layer)
  return layer
}

// A duplicate sits directly above its source and copies the strokes it owns, so the copy can be
// restyled or retargeted without touching the original. Only a retouch layer can be duplicated:
// a cleanup or text layer owns nothing (it paints every cleanup patch or every box on the page),
// so a second copy would paint that content twice under another opacity.
export function duplicateLayer(page, id) {
  const layers = ensurePageLayers(page)
  const index = layers.findIndex((layer) => layer.id === id)
  if (index < 0 || layers[index].kind !== "retouch" || layers.length >= layerLimit) return null
  const source = layers[index]
  const copy = makeLayer(source.kind, {
    name: `${source.name} (bản sao)`,
    visible: source.visible,
    opacity: source.opacity,
  })
  layers.splice(index + 1, 0, copy)
  const owned = layerStrokes(page, source)
  if (owned.length) {
    page.retouchStrokes ??= []
    const copies = owned.map((stroke) => structuredClone(stroke))
    shareInpaintOrigins(owned, copies)
    for (const clone of copies) {
      clone.layerId = copy.id
      page.retouchStrokes.push(clone)
    }
  }
  return copy
}

// Deleting a layer deletes the strokes it owns: the layer is the content, so the output has to lose
// it. The last layer stays, because a page always paints something.
export function removeLayer(page, id) {
  const layers = ensurePageLayers(page)
  const index = layers.findIndex((layer) => layer.id === id)
  if (index < 0 || layers.length <= 1 || layerLocked(layers[index])) return false
  const layer = layers[index]
  // Owned strokes are collected before the layer leaves the stack, while it can still resolve them.
  const owned = new Set(layerStrokes(page, layer))
  layers.splice(index, 1)
  if (owned.size) page.retouchStrokes = page.retouchStrokes.filter((stroke) => !owned.has(stroke))
  return true
}

export function layersEqualDefault(layers) {
  if (!Array.isArray(layers) || layers.length !== layerKinds.length) return false
  return layers.every((layer, index) => {
    const kind = layerKinds[index]
    return layer?.kind === kind && layer.name === layerKindNames[kind] &&
      layerVisible(layer) && layerOpacity(layer) === 1 && !layerLocked(layer)
  })
}

// A stack that says nothing beyond the default is not written, so a project that never touched the
// layers keeps claiming the version every build can read.
export function serializeLayers(layers) {
  if (!Array.isArray(layers) || !layers.length || layersEqualDefault(layers)) return undefined
  return layers.map((layer) => ({
    id: layer.id,
    kind: layer.kind,
    ...(layer.name !== layerKindNames[layer.kind] && { name: layer.name }),
    ...(layer.visible === false && { visible: false }),
    ...(layerOpacity(layer) !== 1 && { opacity: layerOpacity(layer) }),
    // An optional field on the version 4 layer record: a build that predates locking ignores it.
    ...(layerLocked(layer) && { locked: true }),
  }))
}

export function validateLayers(value) {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.length || value.length > layerLimit) return null
  const ids = new Set()
  const layers = []
  for (const entry of value) {
    // An id names the kind it draws, so a cleanup layer cannot travel under a retouch id.
    if (!isKind(entry?.kind) || !isLayerId(entry.id) || entry.id.split("-")[1] !== entry.kind || ids.has(entry.id)) return null
    if (entry.locked !== undefined && typeof entry.locked !== "boolean") return null
    if (entry.name !== undefined &&
        (typeof entry.name !== "string" || !entry.name.trim() || entry.name.length > layerNameLimit || /[\u0000-\u001f]/.test(entry.name))) {
      return null
    }
    if (entry.visible !== undefined && typeof entry.visible !== "boolean") return null
    if (entry.opacity !== undefined && !(Number.isFinite(entry.opacity) && entry.opacity >= 0 && entry.opacity <= 1)) return null
    ids.add(entry.id)
    layers.push(makeLayer(entry.kind, {
      id: entry.id, name: entry.name, visible: entry.visible !== false, opacity: entry.opacity, locked: entry.locked === true,
    }))
  }
  return layers
}

// The native PNG compositor stacks the scan, the painted patches and the text in one fixed order, so
// a stack it can reproduce exactly is opaque and keeps every text layer on top. Anything else is
// composited by the renderer, where order and opacity are exact.
export function layersNativeFriendly(page) {
  const layers = pageLayers(page).filter(layerVisible)
  if (layers.some((layer) => layerOpacity(layer) !== 1)) return false
  // The native compositor paints the cleanup patches and the text once each. A stack with two
  // visible layers of one of those kinds paints them twice in the preview, so only the renderer
  // can export what the user sees.
  for (const kind of ["cleanup", "text"]) {
    if (layers.filter((layer) => layer.kind === kind).length > 1) return false
  }
  const firstText = layers.findIndex((layer) => layer.kind === "text")
  return firstText < 0 || layers.slice(firstText).every((layer) => layer.kind === "text")
}
