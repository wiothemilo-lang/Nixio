import {
  addLayer, duplicateLayer, ensurePageLayers, layerLimit, layerLocked, layerNameLimit,
  lastEditableStroke, moveLayer, pageLayers, removeLayer, removeStroke, renameLayer,
  retargetStroke, setLayerHidden, setLayerLocked, setLayerOpacity, setStrokeHidden, strokeLabel,
  strokeLayer, strokeLocked, strokeTarget,
} from "../layers.js"
import { defaultTranslate } from "../i18n.js"

// The copy and close actions are drawn instead of written: no installed UI font has a glyph for
// either, so Chromium picked a fallback per distribution and the same button rendered as a thin
// box on one host and a filled double square on another. A vector keeps the row identical
// everywhere, which is also what the visual baselines compare.
function layerActionIcon(kind) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  svg.setAttribute("viewBox", "0 0 12 12")
  svg.setAttribute("aria-hidden", "true")
  svg.setAttribute("focusable", "false")
  svg.setAttribute("class", "layer-action-icon")
  const paint = { fill: "none", stroke: "currentColor", "stroke-width": "1.1", "stroke-linecap": "round" }
  const shapes = kind === "copy"
    ? [["rect", { x: 1.5, y: 1.5, width: 6.4, height: 6.4 }], ["rect", { x: 4.1, y: 4.1, width: 6.4, height: 6.4 }]]
    : kind === "lock"
      ? [["rect", { x: 2.2, y: 5.2, width: 7.6, height: 5.3, rx: 0.8 }], ["path", { d: "M4 5.2V3.8a2 2 0 0 1 4 0v1.4" }]]
      : kind === "unlock"
        ? [["rect", { x: 2.2, y: 5.2, width: 7.6, height: 5.3, rx: 0.8 }], ["path", { d: "M8 5.2V3.8a2 2 0 0 0-3.9-.6" }]]
        : [["path", { d: "M2.6 2.6 9.4 9.4" }], ["path", { d: "M9.4 2.6 2.6 9.4" }]]
  for (const [tag, attributes] of shapes) {
    const shape = document.createElementNS("http://www.w3.org/2000/svg", tag)
    for (const [name, value] of Object.entries({ ...paint, ...attributes })) shape.setAttribute(name, String(value))
    svg.append(shape)
  }
  return svg
}

// Focus keys name the object, never its row: deleting one stroke shifts every later row up, so an
// index-key would hand the caret to the next stroke's control when the list is rebuilt. The stroke
// objects survive undo/redo and re-renders, so a WeakMap token stays stable for their lifetime.
const strokeTokens = new WeakMap()
let nextStrokeToken = 0

function strokeToken(stroke) {
  let token = strokeTokens.get(stroke)
  if (!token) {
    token = (++nextStrokeToken).toString(36)
    strokeTokens.set(stroke, token)
  }
  return token
}

// The layer stack and the strokes inside it are edited here. Each change is recorded as a named
// action — with the snapshot taken before the change — so the timeline can step back through a
// rename, a reorder or one deleted stroke.
export function setupLayers({
  onLayerTarget = () => {},
  state, byId, status, checkpoint, editorSnapshot, render, selectedPage, projectBusy, commitLiveForm, restoreOriginal,
  t = defaultTranslate,
}) {
  const panel = byId("layers-panel")
  const layerList = byId("layer-list")
  const strokeList = byId("stroke-list")
  const addButton = byId("add-layer")
  const restoreButton = byId("restore-original")
  let signature = ""

  const retouchLayers = (page) => pageLayers(page).filter((layer) => layer.kind === "retouch")

  function edit(label, mutate, message) {
    const page = selectedPage()
    if (!page || projectBusy()) return false
    commitLiveForm?.()
    const before = editorSnapshot()
    // The rows hold the page's own layer objects, so the stack has to exist on the page before a
    // name, opacity or visibility change can be saved with it.
    ensurePageLayers(page)
    if (!mutate(page)) return false
    checkpoint(before, { label: label, kind: "layer" })
    render()
    if (message) status(message)
    return true
  }

  function selectLayer(page, id) {
    if (state.layerId === id) return
    state.layerId = id
    onLayerTarget()
    const layer = pageLayers(page).find((item) => item.id === id)
    for (const row of layerList.children) {
      if (row.dataset.layer === id) row.setAttribute("aria-current", "true")
      else row.removeAttribute("aria-current")
    }
    // A locked layer can be picked (so its lock can be opened from the panel), but a brush
    // gesture into it is refused; the status says which of the two applies.
    status(layerLocked(layer)
      ? t("layers.status.selectedLocked", { name: layer.name })
      : t("layers.status.strokeTarget", { name: layer?.name ?? "" }))
  }

  function actionButton(content, label, key, onClick) {
    const button = document.createElement("button")
    button.type = "button"
    if (typeof content === "string") button.textContent = content
    else button.append(content)
    button.setAttribute("aria-label", label)
    button.title = label
    button.dataset.focusKey = key
    button.onclick = onClick
    button.disabled = projectBusy()
    return button
  }

  function layerRow(page, layer, index, total) {
    const li = document.createElement("li")
    li.className = "layer-row"
    li.dataset.layer = layer.id
    li.dataset.kind = layer.kind
    const locked = layerLocked(layer)
    if (locked) li.dataset.locked = "true"
    // Everything but the lock itself is off for a locked layer; the lock stays reachable so the
    // layer can always be opened again from the same row.
    const editable = (extra = false) => projectBusy() || locked || extra
    // New strokes go to the layer the user picked, so the marker has to follow that pick rather
    // than falling back to the first retouch layer on every re-render.
    const active = strokeTarget(page, state.layerId)?.id === layer.id
    if (active) li.setAttribute("aria-current", "true")

    const eye = document.createElement("input")
    eye.type = "checkbox"
    eye.className = "layer-visible"
    eye.checked = layer.visible !== false
    eye.disabled = editable()
    eye.dataset.focusKey = "layer-visible:" + layer.id
    eye.setAttribute("aria-label", t("layers.action.toggleVisibility", { name: layer.name }))
    eye.onchange = () => edit(
      t(eye.checked ? "layers.history.show" : "layers.history.hide", { name: layer.name }),
      () => setLayerHidden(layer, !eye.checked),
      t(eye.checked ? "layers.status.shown" : "layers.status.hidden", { name: layer.name }),
    )

    const name = document.createElement("input")
    name.type = "text"
    name.className = "layer-name"
    name.value = layer.name
    name.maxLength = layerNameLimit
    name.disabled = editable()
    name.dataset.focusKey = "layer-name:" + layer.id
    name.setAttribute("aria-label", t("layers.action.layerName", { name: layer.name }))
    name.onchange = () => {
      const previous = layer.name
      if (edit(t("layers.history.rename", { name: previous }), () => renameLayer(layer, name.value))) {
        status(t("status.layer.renamed", { name: layer.name }))
      } else {
        name.value = previous
      }
    }

    const opacity = document.createElement("input")
    opacity.type = "range"
    opacity.className = "layer-opacity"
    opacity.min = "0"
    opacity.max = "100"
    opacity.step = "5"
    opacity.value = String(Math.round((layer.opacity ?? 1) * 100))
    opacity.disabled = editable()
    opacity.dataset.focusKey = "layer-opacity:" + layer.id
    opacity.setAttribute("aria-label", t("layers.action.opacity", { name: layer.name }))
    opacity.title = t("layers.action.opacityTitle")
    opacity.onchange = () => edit(
      t("layers.history.opacity", { name: layer.name }),
      () => setLayerOpacity(layer, Number(opacity.value) / 100),
      t("layers.status.opacityChanged", { name: layer.name, value: opacity.value }),
    )

    const up = actionButton("↑", t("layers.action.raise", { name: layer.name }), "layer-up:" + layer.id,
      () => edit(t("layers.history.raise", { name: layer.name }), () => moveLayer(page, layer.id, 1), t("layers.status.raised", { name: layer.name })))
    // The button state mirrors what moveLayer accepts: a swap moves both ends, so a locked
    // neighbor in that direction disables the button exactly like the stack edge does.
    const stack = pageLayers(page)
    up.disabled = editable(index >= total - 1 || layerLocked(stack[index + 1]))
    const down = actionButton("↓", t("layers.action.lower", { name: layer.name }), "layer-down:" + layer.id,
      () => edit(t("layers.history.lower", { name: layer.name }), () => moveLayer(page, layer.id, -1), t("layers.status.lowered", { name: layer.name })))
    down.disabled = editable(index <= 0 || layerLocked(stack[index - 1]))
    // A cleanup or text layer owns nothing of its own (it paints every patch or every box), so a
    // second copy would paint that content twice; only a brush layer can be duplicated.
    const copy = layer.kind === "retouch"
      ? actionButton(layerActionIcon("copy"), t("layers.action.duplicate", { name: layer.name }), "layer-copy:" + layer.id,
        () => edit(t("layers.history.duplicate", { name: layer.name }), () => Boolean(duplicateLayer(page, layer.id)), t("layers.status.duplicated", { name: layer.name })))
      : actionButton(layerActionIcon("copy"), t("layers.action.copyUnsupported", { name: layer.name }), "layer-copy:" + layer.id, () =>
        status(t("layers.status.copyUnsupported", { name: layer.name }), true))
    copy.disabled = editable(layer.kind !== "retouch")
    const remove = actionButton(layerActionIcon("remove"), t("layers.action.remove", { name: layer.name }), "layer-remove:" + layer.id, () => {
      if (pageLayers(page).length <= 1) return status(t("status.layer.lastLayer"), true)
      edit(t("layers.history.remove", { name: layer.name }), () => removeLayer(page, layer.id), t("layers.status.removed", { name: layer.name }))
    })
    remove.disabled = editable()

    const lock = actionButton(layerActionIcon(locked ? "unlock" : "lock"), "", "layer-lock:" + layer.id, () => {
      edit(
        locked ? t("layers.history.unlock", { name: layer.name }) : t("layers.history.lock", { name: layer.name }),
        () => setLayerLocked(layer, !locked),
        locked ? t("layers.status.unlocked", { name: layer.name }) : t("layers.status.locked", { name: layer.name }),
      )
    })
    lock.setAttribute("aria-label", locked ? t("layers.action.unlock", { name: layer.name }) : t("layers.action.lock", { name: layer.name }))
    lock.title = lock.getAttribute("aria-label")
    lock.setAttribute("aria-pressed", String(locked))

    li.append(eye, name, opacity, up, down, copy, remove, lock)
    if (layer.kind === "retouch") {
      li.title = locked ? t("layers.status.selectedLocked", { name: layer.name }) : t("layers.status.strokeTargetHint")
      li.onclick = (event) => {
        if (event.target.closest("input, button")) return
        selectLayer(page, layer.id)
      }
    }
    return li
  }

  function strokeRow(page, stroke, index, minDimension) {
    const li = document.createElement("li")
    li.className = "stroke-row"
    const owner = strokeLayer(page, stroke)
    const selected = state.stroke === stroke
    if (selected) li.setAttribute("aria-current", "true")
    if (stroke.hidden === true) li.dataset.hidden = "true"
    // A stroke inside a locked layer cannot be hidden, deleted or moved to another layer.
    const lockedStroke = strokeLocked(page, stroke)
    if (lockedStroke) li.dataset.locked = "true"
    const badge = retouchLayers(page).length > 1 && owner ? ` · ${owner.name}` : ""

    const pick = document.createElement("button")
    pick.type = "button"
    pick.className = "stroke-pick"
    pick.textContent = strokeLabel(stroke, index, (stroke.size ?? 0) * minDimension) + badge
    pick.setAttribute("aria-label", t("layers.action.pickStroke", { index: index + 1 }))
    pick.dataset.focusKey = "stroke-pick:" + strokeToken(stroke)
    pick.onclick = () => {
      state.stroke = selected ? null : stroke
      render()
    }

    const eye = actionButton(t(stroke.hidden === true ? "layers.action.show" : "layers.action.hide"), t(stroke.hidden === true ? "layers.action.showStroke" : "layers.action.hideStroke", { index: index + 1 }), "stroke-visible:" + strokeToken(stroke),
      () => edit(
        t(stroke.hidden === true ? "layers.history.showStroke" : "layers.history.hideStroke", { index: index + 1 }),
        () => setStrokeHidden(page, stroke, stroke.hidden !== true),
        t(stroke.hidden === true ? "layers.status.strokeShown" : "layers.status.strokeHidden", { index: index + 1 }),
      ))
    const remove = actionButton("×", t("layers.action.removeStroke", { index: index + 1 }), "stroke-remove:" + strokeToken(stroke),
      () => edit(t("layers.history.removeStroke", { index: index + 1 }), () => removeStroke(page, stroke), t("layers.status.strokeRemoved", { index: index + 1 })))
    eye.disabled = projectBusy() || lockedStroke
    remove.disabled = projectBusy() || lockedStroke
    if (lockedStroke) {
      li.title = t("layers.status.strokeLocked", { name: owner?.name ?? "" })
    }

    li.append(pick, eye, remove)
    if (selected) {
      const select = document.createElement("select")
      select.className = "stroke-layer"
      select.disabled = projectBusy() || lockedStroke || retouchLayers(page).length < 2
      select.dataset.focusKey = "stroke-layer:" + strokeToken(stroke)
      select.setAttribute("aria-label", t("layers.action.strokeLayer", { index: index + 1 }))
      select.replaceChildren(...retouchLayers(page).map((layer) => {
        const option = document.createElement("option")
        option.value = layer.id
        option.textContent = layer.name
        option.selected = layer.id === owner?.id
        return option
      }))
      select.onchange = () => {
        const target = retouchLayers(page).find((layer) => layer.id === select.value)
        edit(
          t("layers.history.moveStroke", { index: index + 1, name: target?.name ?? "" }),
          () => retargetStroke(page, stroke, select.value),
          t("layers.status.strokeMoved", { index: index + 1, name: target?.name ?? "" }),
        )
      }
      li.append(select)
    }
    return li
  }

  function strokeRows(page) {
    const strokes = page.retouchStrokes ?? []
    if (!strokes.length) {
      const li = document.createElement("li")
      li.className = "muted"
      li.textContent = t("layers.status.noStrokes")
      return [li]
    }
    const minDimension = Math.min(page.image?.naturalWidth ?? 0, page.image?.naturalHeight ?? 0)
    return strokes.map((stroke, index) => strokeRow(page, stroke, index, minDimension))
  }

  function signatureOf(page) {
    return JSON.stringify([
      page.id,
      pageLayers(page).map((layer) => [layer.id, layer.name, layer.visible !== false, Math.round((layer.opacity ?? 1) * 100), layerLocked(layer)]),
      (page.retouchStrokes ?? []).map((stroke) => [stroke.layerId ?? "", stroke.hidden === true, stroke.mode, stroke.points?.length ?? 0]),
      (page.retouchStrokes ?? []).indexOf(state.stroke),
      // The current-layer marker is part of what the list shows, so a pick has to rebuild the rows.
      strokeTarget(page, state.layerId)?.id ?? "",
      Boolean(page.originalFile),
      projectBusy(),
    ])
  }

  function sync() {
    const page = selectedPage()
    if (!page) {
      panel.hidden = true
      layerList.replaceChildren()
      strokeList.replaceChildren()
      signature = ""
      return
    }
    panel.hidden = false
    if (state.stroke && !(page.retouchStrokes ?? []).includes(state.stroke)) state.stroke = null
    const layers = ensurePageLayers(page)
    if (!layers.some((layer) => layer.id === state.layerId)) state.layerId = strokeTarget(page)?.id ?? null
    const next = signatureOf(page)
    addButton.disabled = projectBusy() || layers.length >= layerLimit
    restoreButton.hidden = !page.originalFile
    restoreButton.disabled = projectBusy()
    if (next === signature) return
    signature = next
    layerList.replaceChildren(...layers.map((layer, index) => layerRow(page, layer, index, layers.length)))
    strokeList.replaceChildren(...strokeRows(page))
    addButton.disabled = projectBusy() || layers.length >= layerLimit
    restoreButton.hidden = !page.originalFile
    restoreButton.disabled = projectBusy()
  }

  // The editor's two stroke shortcuts respect the lock too: "undo the last stroke" and "clear
  // the hand-painted strokes" never reach into a locked layer.
  function undoLastStroke(page) {
    const stroke = lastEditableStroke(page)
    if (!stroke) return false
    return edit(t("layers.history.undoStroke"), () => removeStroke(page, stroke))
  }

  function clearStrokes(page) {
    const strokes = page.retouchStrokes ?? []
    const kept = strokes.filter((stroke) => strokeLocked(page, stroke))
    if (kept.length === strokes.length) return false
    return edit(t("layers.history.clearStrokes", { page: page.name }), () => {
      page.retouchStrokes = kept
      return true
    })
  }

  addButton.onclick = () => {
    const page = selectedPage()
    if (!page) return
    if (pageLayers(page).length >= layerLimit) return status(t("status.layer.limit", { limit: layerLimit }), true)
    let created = null
    const added = edit(t("layers.history.addBrushLayer"), () => {
      created = addLayer(page, "retouch")
      if (created) state.layerId = created.id
      return Boolean(created)
    })
    if (added) status(t("status.layer.brushAdded", { name: created.name }))
  }
  restoreButton.onclick = () => restoreOriginal?.()

  return { sync, undoLastStroke, clearStrokes }
}
