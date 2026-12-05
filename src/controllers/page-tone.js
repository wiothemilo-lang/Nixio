import { spatialFilter } from "../spatial-filter.js"
import { processImagePixels } from "../image-processing.js"
import { applyPageTone, pageToneDefaults } from "../page-tone.js"

export function setupPageTone({
  byId, state, selectedPage, projectBusy, commitLiveFormCheckpoint,
  checkpoint, replaceScan, renderPages, render, status, msg, t,
  canvasPageFile, openImage, filenameStem,
  selectedPagesInOrder = () => [],
  processPixels = processImagePixels,
  document: doc = globalThis.document,
  shared = {},
  releaseImage = (decoded) => URL.revokeObjectURL(decoded.url),
}) {
  const dialog = byId("page-tone-dialog")
  const form = byId("page-tone-form")
  const mode = byId("page-tone-mode")
  const preview = byId("page-tone-preview")
  const original = byId("page-tone-original")
  const apply = byId("page-tone-apply")
  const scope = byId("page-tone-scope")
  const progress = byId("page-tone-progress")
  const progressBar = byId("page-tone-progress-bar")
  const progressText = byId("page-tone-progress-text")
  const stop = byId("page-tone-stop")
  const error = byId("page-tone-error")
  const fields = Object.fromEntries(Object.keys(pageToneDefaults).map((key) => [key, byId(`page-tone-${key}`)]))
  const groups = ["levels", "curves", "posterize", "brightness-contrast", "threshold", "unsharp", "adaptive-threshold"]

  function options() {
    const active = {
      levels: ["black", "white", "gamma"],
      curves: ["curveShadows", "curveMidtones", "curveHighlights"],
      posterize: ["posterizeLevels"],
      "brightness-contrast": ["brightness", "contrast"],
      threshold: ["threshold"],
      unsharp: ["radius", "amount", "noiseThreshold"],
      "adaptive-threshold": ["radius", "adaptiveK"],
    }
    return Object.fromEntries((active[mode.value] ?? []).map(key => [key, fields[key].valueAsNumber]))
  }

  function draw(canvas, image, effect, values, maximumEdge = Infinity) {
    const scale = Math.min(1, maximumEdge / Math.max(image.naturalWidth, image.naturalHeight))
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    const context = canvas.getContext("2d", { willReadFrequently: true })
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    if (!effect) return
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height)
    if (["unsharp", "adaptive-threshold"].includes(effect)) pixels.data.set(spatialFilter(pixels.data, canvas.width, canvas.height, { ...values, mode: effect, radius: Math.max(1, Math.round(values.radius * scale)) }))
    else applyPageTone(pixels.data, effect, values)
    context.putImageData(pixels, 0, 0)
  }

  function validate() {
    const invalidRange = mode.value === "levels" && fields.black.valueAsNumber >= fields.white.valueAsNumber
    fields.white.setCustomValidity(invalidRange ? t("tone.invalidRange") : "")
    return form.checkValidity()
  }

  function update() {
    for (const name of groups) {
      const group = byId(`page-tone-${name}-fields`)
      group.hidden = group.disabled = name !== mode.value
    }
    byId("page-tone-spatial-fields").hidden = byId("page-tone-spatial-fields").disabled = !["unsharp", "adaptive-threshold"].includes(mode.value)
    byId("page-tone-spatial-hint").hidden = byId("page-tone-spatial-fields").hidden
    byId("page-tone-auto-hint").hidden = mode.value !== "auto-threshold"
    const valid = validate()
    apply.disabled = !valid || (scope.value === "selected" && !shared.toneTargets?.length)
    error.textContent = valid ? "" : t("tone.invalid")
    if (!shared.toneSource) return
    try {
      draw(preview, shared.toneSource.image, original.checked ? "" : mode.value, options(), 480)
    } catch {
      apply.disabled = true
      error.textContent = t("tone.failed")
    }
  }

  function reset() {
    for (const [key, value] of Object.entries(pageToneDefaults)) fields[key].value = value
    original.checked = false
    update()
  }

  byId("open-page-tone").onclick = () => {
    const page = selectedPage()
    if (!page || projectBusy() || shared.toneRun) return
    shared.toneTargets = [...selectedPagesInOrder()]
    scope.value = "current"
    byId("page-tone-selected-option").disabled = !shared.toneTargets.length
    byId("page-tone-selection-count").textContent = t("tone.selectionCount", { count: shared.toneTargets.length })
    form.hidden = false
    progress.hidden = true
    shared.toneSource = page
    reset()
    dialog.showModal()
  }
  byId("close-page-tone").onclick = () => dialog.close()
  dialog.onclose = () => {
    // A queued close event must not clear a newly reopened preview.
    if (dialog.open) return
    shared.toneSource = null
    shared.toneTargets = null
    if (shared.toneRun) shared.toneRun.cancelled = true
    preview.width = preview.height = 1
  }
  dialog.oncancel = (event) => {
    if (!shared.toneRun) return
    event.preventDefault()
    cancel()
  }
  function cancel() {
    if (!shared.toneRun) return
    shared.toneRun.cancelled = true
    stop.disabled = true
    progressText.textContent = t("tone.stopping")
  }
  stop.onclick = cancel
  scope.onchange = update
  mode.onchange = update
  for (const field of Object.values(fields)) field.oninput = update
  original.onchange = update
  byId("page-tone-reset").onclick = reset
  form.onsubmit = async (event) => {
    event.preventDefault()
    const page = shared.toneSource
    if (!page || projectBusy() || selectedPage() !== page || !validate()) return
    // Capture the effect before processing; showing the source only affects the preview.
    const effect = mode.value
    const values = options()
    const targets = (scope.value === "selected" ? shared.toneTargets ?? [] : [page])
      .map((target) => ({ page: target, image: target.image, file: target.file }))
    if (!targets.length) return
    const projectId = state.projectId
    const run = { cancelled: false, completed: 0 }
    shared.toneRun = run
    commitLiveFormCheckpoint()
    state.processingNative = true
    form.hidden = true
    progress.hidden = false
    stop.disabled = false
    stop.focus?.()
    renderPages()
    let stale = false
    let failed = false
    const current = (target) => state.projectId === projectId && state.pages.includes(target.page) &&
      target.page.image === target.image && target.page.file === target.file
    try {
      for (const target of targets) {
        if (run.cancelled) break
        if (!current(target)) { stale = true; break }
        progressBar.max = targets.length
        progressBar.value = run.completed
        progressText.textContent = t("tone.progress", { count: run.completed, total: targets.length })
        const canvas = doc.createElement("canvas")
        draw(canvas, target.image, "", values)
        const context = canvas.getContext("2d", { willReadFrequently: true })
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height)
        pixels.data.set(await processPixels(["unsharp", "adaptive-threshold"].includes(effect) ? "spatial_filter" : "tone", { ...values, width: canvas.width, height: canvas.height, mode: effect }, pixels.data))
        context.putImageData(pixels, 0, 0)
        if (run.cancelled || !current(target)) { stale = !run.cancelled; break }
        const file = await canvasPageFile(canvas, filenameStem(target.page.name) + ".png")
        // Release the full-resolution pixel buffer before decoding the replacement image.
        canvas.width = canvas.height = 1
        const decoded = await openImage(file)
        if (run.cancelled || !current(target)) {
          releaseImage(decoded)
          stale = !run.cancelled
          break
        }
        // Record the entire batch once, immediately before its first successful replacement.
        if (!run.completed) checkpoint(undefined, { label: t("tone.title"), kind: "raw-cleanup" })
        replaceScan(target.page, decoded)
        run.completed++
      }
    } catch {
      failed = true
    } finally {
      shared.toneRun = null
      state.processingNative = false
      dialog.close()
      render()
    }
    const counts = { count: run.completed, total: targets.length }
    if (failed) status(msg(targets.length === 1 ? "tone.failed" : "tone.batchFailed", counts), true)
    else if (stale) status(msg("tone.stale", counts), true)
    else if (run.cancelled) status(msg("tone.stopped", counts))
    else status(targets.length === 1 ? msg("tone.done", { name: targets[0].page.name }) : msg("tone.batchDone", counts))
  }
}
