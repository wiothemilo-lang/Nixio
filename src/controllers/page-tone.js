import { applyPageTone, pageToneDefaults } from "../page-tone.js"

export function setupPageTone({
  byId, state, selectedPage, projectBusy, commitLiveFormCheckpoint,
  checkpoint, replaceScan, renderPages, render, status, msg, t,
  canvasPageFile, openImage, filenameStem,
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
  const error = byId("page-tone-error")
  const fields = Object.fromEntries(Object.keys(pageToneDefaults).map((key) => [key, byId(`page-tone-${key}`)]))
  const groups = ["levels", "brightness-contrast", "threshold"]

  function options() {
    return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.valueAsNumber]))
  }

  function draw(canvas, image, effect, values, maximumEdge = Infinity) {
    const scale = Math.min(1, maximumEdge / Math.max(image.naturalWidth, image.naturalHeight))
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    const context = canvas.getContext("2d", { willReadFrequently: true })
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    if (!effect) return
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height)
    applyPageTone(pixels.data, effect, values)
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
    const valid = validate()
    apply.disabled = !valid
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
    if (!page || projectBusy()) return
    shared.toneSource = page
    reset()
    dialog.showModal()
  }
  byId("close-page-tone").onclick = () => dialog.close()
  dialog.onclose = () => {
    // A queued close event must not clear a newly reopened preview.
    if (dialog.open) return
    shared.toneSource = null
    preview.width = preview.height = 1
  }
  mode.onchange = update
  for (const field of Object.values(fields)) field.oninput = update
  original.onchange = update
  byId("page-tone-reset").onclick = reset
  form.onsubmit = async (event) => {
    event.preventDefault()
    const page = shared.toneSource
    if (!page || projectBusy() || selectedPage() !== page || !validate()) return
    // Capture the effect before closing; showing the source only affects the preview.
    const effect = mode.value
    const values = options()
    const image = page.image
    const projectId = state.projectId
    dialog.close()
    commitLiveFormCheckpoint()
    state.processingNative = true
    renderPages()
    try {
      const canvas = doc.createElement("canvas")
      draw(canvas, image, effect, values)
      const decoded = await openImage(await canvasPageFile(canvas, filenameStem(page.name) + ".png"))
      if (state.projectId !== projectId || !state.pages.includes(page) || page.image !== image) {
        releaseImage(decoded)
        return
      }
      checkpoint(undefined, { label: t("tone.title"), kind: "raw-cleanup" })
      replaceScan(page, decoded)
      status(msg("tone.done", { name: page.name }))
    } catch {
      status(msg("tone.failed"), true)
    } finally {
      state.processingNative = false
      render()
    }
  }
}
