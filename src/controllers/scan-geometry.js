import { fullQuad, rectifyScan, scanGeometry, validScanQuad } from "../scan-geometry.js"
import { processImagePixels } from "../image-processing.js"

export function scanCanTransform(page) {
  return Boolean(page && !page.comicLayout && !page.boxes?.length && !page.retouchStrokes?.length && !page.translationJob)
}

export function setupScanGeometry({
  byId, t, msg, status, state, selectedPage, projectBusy, render, renderPages, checkpoint, canvasPageFile,
  openImage, releaseImage, filenameStem, doc = document, processPixels = processImagePixels,
}) {
  const dialog = byId("scan-geometry-dialog")
  const source = byId("scan-geometry-source")
  const preview = byId("scan-geometry-preview")
  const stage = byId("scan-geometry-stage")
  const angle = byId("scan-geometry-angle")
  const mode = byId("scan-geometry-mode")
  const apply = byId("scan-geometry-apply")
  const message = byId("scan-geometry-status")
  const handles = [...stage.querySelectorAll("button[data-corner]")]
  const shared = { quad: fullQuad(), turns: 0, page: null, frame: 0, busy: false, line: null }

  function geometry(width, height) {
    return scanGeometry(shared.quad, width, height, shared.turns, angle.checkValidity() ? angle.valueAsNumber : 0)
  }

  function queuePreview() {
    if (!angle.checkValidity()) {
      cancelAnimationFrame(shared.frame)
      apply.disabled = true
      message.textContent = t("scanGeometry.failed")
      return
    }
    const box = geometry(shared.probe.width, shared.probe.height)
    const scale = Math.min(1, 300 / Math.max(box.outputWidth, box.outputHeight))
    apply.disabled = shared.busy || !validScanQuad(box.quad)
    if (apply.disabled) {
      cancelAnimationFrame(shared.frame)
      message.textContent = t("scanGeometry.failed")
      return
    }
    if (message.textContent === t("scanGeometry.failed")) message.textContent = ""
    const corners = box.outline.map(([x, y]) => [x * 100, y * 100])
    byId("scan-geometry-outline").setAttribute("points", corners.map(p => p.join(",")).join(" "))
    handles.forEach((handle, i) => {
      handle.style.left = shared.quad[i][0] * 100 + "%"
      handle.style.top = shared.quad[i][1] * 100 + "%"
    })
    cancelAnimationFrame(shared.frame)
    shared.frame = requestAnimationFrame(() => {
      const outputWidth = Math.max(1, Math.round(box.outputWidth * scale))
      const outputHeight = Math.max(1, Math.round(box.outputHeight * scale))
      preview.width = outputWidth
      preview.height = outputHeight
      const pixels = rectifyScan(shared.probe.data, { ...box, outputWidth, outputHeight })
      preview.getContext("2d").putImageData(new ImageData(pixels, outputWidth, outputHeight), 0, 0)
    })
  }

  function drawSource() {
    const { width, height } = shared.probe
    source.width = shared.turns % 2 ? height : width
    source.height = shared.turns % 2 ? width : height
    const ctx = source.getContext("2d")
    ctx.translate(source.width / 2, source.height / 2)
    ctx.rotate(shared.turns * Math.PI / 2)
    ctx.drawImage(shared.probeCanvas, -width / 2, -height / 2)
    queuePreview()
  }

  function reset() {
    shared.turns = 0
    shared.quad = fullQuad()
    angle.value = 0
    message.textContent = ""
    mode.value = "crop"
    drawSource()
  }

  function position(event) {
    const bounds = stage.getBoundingClientRect()
    const limit = n => Math.max(0, Math.min(1, n))
    return [limit((event.clientX - bounds.left) / bounds.width), limit((event.clientY - bounds.top) / bounds.height)]
  }

  function move(i, [x, y]) {
    const limit = n => Math.max(0, Math.min(1, n))
    const next = shared.quad.map(p => [...p])
    const candidate = [limit(x), limit(y)]
    if (mode.value === "crop") {
      const [ox, oy] = next[(i + 2) % 4]
      const left = i === 0 || i === 3, top = i < 2
      if ((left ? ox - candidate[0] : candidate[0] - ox) < .005 ||
          (top ? oy - candidate[1] : candidate[1] - oy) < .005) return
      next[(i + (i % 2 === 0 ? 1 : 3)) % 4][1] = candidate[1]
      next[(i + (i % 2 === 0 ? 3 : 1)) % 4][0] = candidate[0]
    }
    next[i] = candidate
    if (!validScanQuad(next)) return
    shared.quad = next
    queuePreview()
  }

  for (const [i, handle] of handles.entries()) {
    handle.onpointerdown = event => {
      if (!shared.busy && event.button === 0 && !shared.line) handle.setPointerCapture(event.pointerId)
    }
    handle.onpointermove = event => {
      if (handle.hasPointerCapture(event.pointerId) && !shared.busy) move(i, position(event))
    }
    handle.onkeydown = event => {
      const delta = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[event.key]
      if (!delta || shared.busy) return
      event.preventDefault()
      event.stopPropagation()
      move(i, shared.quad[i].map((value, axis) => value + delta[axis] * (event.shiftKey ? .05 : .005)))
    }
  }

  const lineButton = byId("scan-geometry-line")
  function endLine() {
    shared.line = null
    lineButton.setAttribute("aria-pressed", "false")
    byId("scan-geometry-reference").setAttribute("visibility", "hidden")
  }
  lineButton.onclick = () => {
    if (shared.line) endLine()
    else {
      shared.line = {}
      lineButton.setAttribute("aria-pressed", "true")
      message.textContent = t("scanGeometry.lineHint")
    }
  }
  stage.onpointerdown = event => {
    if (!shared.line || event.button !== 0) return
    shared.line.start = position(event)
    stage.setPointerCapture(event.pointerId)
  }
  stage.onpointermove = event => {
    if (!shared.line?.start || !stage.hasPointerCapture(event.pointerId)) return
    const [x, y] = position(event)
    const line = byId("scan-geometry-reference")
    for (const [key, value] of Object.entries({ x1: shared.line.start[0], y1: shared.line.start[1], x2: x, y2: y })) {
      line.setAttribute(key, value * 100)
    }
    line.setAttribute("visibility", "visible")
  }
  stage.onpointercancel = endLine
  stage.onpointerup = event => {
    if (!shared.line?.start) return
    const [x0, y0] = shared.line.start
    const [x1, y1] = position(event)
    const dx = (x1 - x0) * source.width, dy = (y1 - y0) * source.height
    endLine()
    if (Math.hypot(dx, dy) >= 5) {
      const degrees = Math.atan2(dy, dx) * 180 / Math.PI
      angle.value = ((degrees + 225) % 90 - 45).toFixed(1)
      queuePreview()
    }
    message.textContent = ""
  }

  mode.onchange = () => {
    if (mode.value === "crop") {
      const x = shared.quad.map(p => p[0]), y = shared.quad.map(p => p[1])
      const left = Math.min(...x), right = Math.max(...x), top = Math.min(...y), bottom = Math.max(...y)
      shared.quad = [[left, top], [right, top], [right, bottom], [left, bottom]]
    }
    queuePreview()
  }
  angle.oninput = queuePreview
  byId("scan-geometry-reset").onclick = reset
  byId("scan-geometry-rotate").onclick = () => {
    shared.turns = (shared.turns + 1) % 4
    const [tl, tr, br, bl] = shared.quad.map(([x, y]) => [1 - y, x])
    shared.quad = [bl, tl, tr, br]
    drawSource()
  }
  byId("open-scan-geometry").onclick = () => {
    const page = selectedPage()
    if (!page || projectBusy() || dialog.open) return
    if (!scanCanTransform(page)) {
      status(msg("scanGeometry.beforeLettering"), true)
      return
    }
    const canvas = doc.createElement("canvas")
    const scale = Math.min(1, 520 / Math.max(page.image.naturalWidth, page.image.naturalHeight))
    canvas.width = Math.max(1, Math.round(page.image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(page.image.naturalHeight * scale))
    const ctx = canvas.getContext("2d", { willReadFrequently: true })
    ctx.drawImage(page.image, 0, 0, canvas.width, canvas.height)
    shared.probe = ctx.getImageData(0, 0, canvas.width, canvas.height)
    shared.probeCanvas = canvas
    shared.page = page
    message.textContent = ""
    reset()
    dialog.showModal()
  }
  byId("close-scan-geometry").onclick = () => dialog.close()
  dialog.oncancel = event => { if (shared.busy) event.preventDefault() }
  dialog.onclose = () => {
    if (dialog.open) return
    cancelAnimationFrame(shared.frame)
    endLine()
    shared.page = shared.probe = shared.probeCanvas = null
    source.width = source.height = preview.width = preview.height = 1
  }

  byId("scan-geometry-form").onsubmit = async event => {
    event.preventDefault()
    const page = shared.page
    if (!angle.checkValidity() || apply.disabled || shared.busy || projectBusy() || !page || selectedPage() !== page || !scanCanTransform(page)) return
    const image = page.image
    const projectId = state.projectId
    const { outline, ...options } = geometry(image.naturalWidth, image.naturalHeight)
    const fieldset = byId("scan-geometry-fields")
    shared.busy = state.processingNative = fieldset.disabled = apply.disabled = byId("close-scan-geometry").disabled = true
    message.textContent = t("scanGeometry.working")
    renderPages()
    try {
      const canvas = doc.createElement("canvas")
      canvas.width = options.width
      canvas.height = options.height
      const ctx = canvas.getContext("2d", { willReadFrequently: true })
      ctx.drawImage(image, 0, 0)
      const input = ctx.getImageData(0, 0, canvas.width, canvas.height)
      canvas.width = canvas.height = 1
      const pixels = await processPixels("scan_geometry", options, input.data)
      canvas.width = options.outputWidth
      canvas.height = options.outputHeight
      ctx.putImageData(new ImageData(pixels, canvas.width, canvas.height), 0, 0)
      const file = await canvasPageFile(canvas, filenameStem(page.name) + ".png")
      const decoded = await openImage(file)
      if (state.projectId !== projectId || page !== selectedPage() || image !== page.image || !scanCanTransform(page)) {
        releaseImage(decoded)
        dialog.close()
        return
      }
      checkpoint(undefined, { label: t("scanGeometry.title"), kind: "raw-cleanup" })
      page.file = decoded.file
      page.image = decoded.image
      page.url = decoded.url
      // The prior scan geometry lives in history. Restoring it later would misalign new lettering.
      delete page.originalFile
      delete page.originalImage
      delete page.originalUrl
      dialog.close()
      status(msg("scanGeometry.done"))
    } catch {
      message.textContent = t("scanGeometry.failed")
    } finally {
      shared.busy = state.processingNative = fieldset.disabled = apply.disabled = byId("close-scan-geometry").disabled = false
      render()
    }
  }
}
