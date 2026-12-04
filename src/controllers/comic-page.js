import { cloneComicLayout, comicArtworkLimit, comicArtworkRect, comicPageLayout, comicPanelLimit, drawComicPage, drawComicPanel, normalizeComicLayout } from "../comic-page.js"
import { imageMimeType, isImageFile } from "../io.js"

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n))

export function setupComicPage({
  byId, state, selectedPage, selectPage, projectBusy, pageLimit, t, msg, status, checkpoint, render,
  canvasPageFile, filenameStem, importPages, openImage, releaseImage, doc = document,
}) {
  const dialog = byId("comic-page-dialog")
  const form = byId("comic-page-form")
  const template = byId("comic-page-layout")
  const stage = byId("comic-panel-stage")
  const bounds = byId("comic-panel-bounds")
  const preview = byId("comic-page-preview")
  const submit = byId("add-comic-page")
  const select = byId("comic-panel-select")
  const artInput = byId("comic-panel-artwork")
  const fieldKeys = ["x", "y", "width", "height", "zoom", "panX", "panY"]
  const fields = Object.fromEntries(fieldKeys.map(key => [key, byId("comic-panel-" + key)]))
  const message = byId("comic-panel-status")
  const shared = { current: null, gesture: null }

  const active = () => shared.current?.layout.panels[shared.current.index]
  function repaint(session = shared.current) {
    drawComicPage(preview, session.layout, 550, session.layout.panels.map(panel => session.artwork.get(panel)))
    const panel = active()
    bounds.hidden = !panel
    if (!panel) return
    const { width, height } = session.layout
    bounds.style.left = panel.x / width * 100 + "%"
    bounds.style.top = panel.y / height * 100 + "%"
    bounds.style.width = panel.width / width * 100 + "%"
    bounds.style.height = panel.height / height * 100 + "%"
  }

  function update() {
    const session = shared.current
    if (!session) return
    const { index, layout, pending, saving } = session
    const panel = active()
    const busy = saving || pending > 0
    if (select.options.length !== layout.panels.length) {
      select.replaceChildren(...layout.panels.map((_, i) => new Option(t("comic.panelNumber", { index: i + 1 }), String(i))))
    }
    select.value = String(index)
    select.disabled = saving || !layout.panels.length
    byId("comic-panel-add").disabled = saving || layout.panels.length >= comicPanelLimit
    byId("comic-panel-properties").disabled = saving || !panel
    byId("comic-panel-remove-art").disabled = !panel?.artwork
    byId("comic-panel-pan-mode").disabled = !session.artwork.has(panel)
    submit.disabled = busy || layout.panels.some(p => p.artwork && !session.artwork.has(p))
    template.disabled = Boolean(session.page) || saving
    if (panel) for (const key of fieldKeys) fields[key].value = panel[key]
    repaint(session)
  }

  function useTemplate(session) {
    for (const bitmap of session.artwork.values()) bitmap.close()
    session.artwork.clear()
    session.layout = normalizeComicLayout(comicPageLayout(template.value))
    session.index = 0
    update()
  }

  async function bitmap(file) {
    const image = await createImageBitmap(file)
    try {
      const area = image.width * image.height
      if (area > 28_000_000) throw new Error("Panel image exceeds pixel limit.")
      // Keep one page's preview assets bounded even when all frames contain large images.
      if (area <= 3_000_000) return image
      const scale = Math.sqrt(3_000_000 / area)
      return await createImageBitmap(image, {
        resizeWidth: Math.max(1, Math.floor(image.width * scale)),
        resizeHeight: Math.max(1, Math.floor(image.height * scale)),
        resizeQuality: "high",
      })
    } finally {
      if (image.width * image.height > 3_000_000) image.close()
    }
  }

  function closeSession(session) {
    session.request.abort()
    for (const image of session.artwork.values()) image.close()
    session.artwork.clear()
  }

  async function open(page = null) {
    if (projectBusy() || dialog.open || (!page && state.pages.length >= pageLimit)) return
    if (shared.current) closeSession(shared.current)
    const session = {
      page, source: page?.image, projectId: state.projectId, pages: state.pages,
      request: new AbortController(), layout: page && cloneComicLayout(page.comicLayout),
      artwork: new Map(), index: 0, pending: 0, saving: false,
    }
    shared.current = session
    byId("comic-page-name-field").hidden = Boolean(page)
    byId("comic-page-edit-hint").hidden = !page
    byId("comic-panel-pan-mode").checked = false
    const label = page ? "comic.saveLayout" : "comic.add"
    submit.dataset.i18n = label
    submit.textContent = t(label)
    message.textContent = ""
    if (!page) useTemplate(session)
    else update()
    dialog.showModal()
    if (!page) return
    session.pending++
    update()
    for (const panel of session.layout.panels) {
      if (!panel.artwork || session.request.signal.aborted) continue
      const file = panel.artwork
      try {
        const image = await bitmap(file)
        if (session.request.signal.aborted || file !== panel.artwork || !session.layout.panels.includes(panel)) image.close()
        else session.artwork.set(panel, image)
      } catch {
        if (!session.request.signal.aborted) message.textContent = t("comic.artworkFailed")
      }
    }
    session.pending--
    if (!session.request.signal.aborted) update()
  }

  function patchPanel(panel, changes) {
    const { width, height } = shared.current.layout
    Object.assign(panel, changes)
    panel.width = clamp(Math.round(panel.width), 20, width)
    panel.height = clamp(Math.round(panel.height), 20, height)
    panel.x = clamp(Math.round(panel.x), 0, width - panel.width)
    panel.y = clamp(Math.round(panel.y), 0, height - panel.height)
    panel.zoom = clamp(panel.zoom, 1, 4)
    panel.panX = clamp(panel.panX, 0, 1)
    panel.panY = clamp(panel.panY, 0, 1)
    update()
  }

  async function addArtwork(panel, file) {
    const session = shared.current
    if (!panel || !file || session.saving || session.pending) return
    session.pending++
    message.textContent = t("comic.artworkLoading")
    update()
    try {
      if (!isImageFile(file) || file.size > comicArtworkLimit) throw new Error("Invalid panel image.")
      const type = imageMimeType(file.name, file.type)
      const artwork = file.type === type ? file : new File([file], file.name, { type })
      normalizeComicLayout({ ...session.layout, panels: session.layout.panels.map(p => p === panel ? { ...p, artwork } : p) })
      const image = await bitmap(artwork)
      if (session.request.signal.aborted || !session.layout.panels.includes(panel)) {
        image.close()
        return
      }
      session.artwork.get(panel)?.close()
      session.artwork.set(panel, image)
      Object.assign(panel, { artwork, panX: .5, panY: .5, zoom: 1 })
      message.textContent = ""
    } catch {
      if (!session.request.signal.aborted) message.textContent = t("comic.artworkFailed")
    } finally {
      session.pending--
      if (!session.request.signal.aborted) update()
    }
  }

  byId("open-comic-page").onclick = byId("empty-create-comic").onclick = () => open()
  byId("edit-comic-panels").onclick = () => {
    const page = selectedPage()
    if (page?.comicLayout) open(page)
  }
  byId("close-comic-page").onclick = () => dialog.close()
  dialog.oncancel = () => shared.current && closeSession(shared.current)
  dialog.onclose = () => {
    if (dialog.open || !shared.current) return
    closeSession(shared.current)
    shared.current = shared.gesture = null
    preview.width = preview.height = 1
  }
  template.onchange = () => useTemplate(shared.current)
  select.onchange = () => {
    shared.current.index = Number(select.value)
    update()
  }
  byId("comic-panel-add").onclick = () => {
    const { layout } = shared.current
    if (layout.panels.length >= comicPanelLimit) return
    layout.panels.push({ x: 60, y: 60, width: Math.round(layout.width / 2), height: Math.round(layout.height / 4), panX: .5, panY: .5, zoom: 1 })
    shared.current.index = layout.panels.length - 1
    update()
    select.focus()
  }
  byId("comic-panel-remove").onclick = () => {
    const { layout, index, artwork } = shared.current
    artwork.get(active())?.close()
    artwork.delete(active())
    layout.panels.splice(index, 1)
    shared.current.index = Math.max(0, Math.min(index, layout.panels.length - 1))
    update()
    const nextFocus = layout.panels.length ? select : byId("comic-panel-add")
    nextFocus.focus()
  }
  byId("comic-panel-remove-art").onclick = () => {
    const panel = active()
    shared.current.artwork.get(panel)?.close()
    shared.current.artwork.delete(panel)
    delete panel.artwork
    byId("comic-panel-pan-mode").checked = false
    message.textContent = ""
    update()
    artInput.focus()
  }
  artInput.onchange = () => {
    const file = artInput.files[0]
    artInput.value = ""
    addArtwork(active(), file)
  }
  for (const [key, field] of Object.entries(fields)) field.onchange = () => {
    if (active() && Number.isFinite(field.valueAsNumber)) patchPanel(active(), { [key]: field.valueAsNumber })
    else update()
  }

  function position(event) {
    const { width, height } = shared.current.layout
    const rect = stage.getBoundingClientRect()
    return [(event.clientX - rect.left) / rect.width * width, (event.clientY - rect.top) / rect.height * height]
  }

  function hit(x, y) {
    return shared.current.layout.panels.findLastIndex(panel =>
      x >= panel.x && x <= panel.x + panel.width && y >= panel.y && y <= panel.y + panel.height,
    )
  }
  stage.ondragover = event => event.preventDefault()
  stage.ondrop = event => {
    event.preventDefault()
    const index = hit(...position(event))
    if (index < 0) {
      message.textContent = t("comic.dropInside")
      return
    }
    shared.current.index = index
    update()
    addArtwork(active(), event.dataTransfer.files[0])
  }
  stage.onpointerdown = event => {
    if (shared.current.saving || event.button !== 0) return
    const start = position(event)
    const resize = event.target === byId("comic-panel-resize")
    const index = resize ? shared.current.index : hit(...start)
    if (index < 0) return
    shared.current.index = index
    const panel = active()
    const artwork = shared.current.artwork.get(panel)
    const panArt = !resize && artwork && byId("comic-panel-pan-mode").checked
    shared.gesture = { panel, start, initial: { ...panel }, resize, panArt, artwork }
    stage.setPointerCapture(event.pointerId)
    update()
  }
  stage.onpointermove = event => {
    if (!stage.hasPointerCapture(event.pointerId) || !shared.gesture) return
    const { panel, start, initial, resize, panArt, artwork } = shared.gesture
    const [x, y] = position(event)
    const dx = x - start[0], dy = y - start[1]
    if (resize) {
      const { width, height } = shared.current.layout
      patchPanel(panel, { width: Math.min(width - initial.x, initial.width + dx), height: Math.min(height - initial.y, initial.height + dy) })
    } else if (panArt) {
      const [, , w, h] = comicArtworkRect(initial, artwork)
      patchPanel(panel, {
        panX: initial.panX - dx / Math.max(1, w - initial.width),
        panY: initial.panY - dy / Math.max(1, h - initial.height),
      })
    } else patchPanel(panel, { x: initial.x + dx, y: initial.y + dy })
  }
  stage.onlostpointercapture = () => { shared.gesture = null }

  form.onsubmit = async event => {
    event.preventDefault()
    const session = shared.current
    if (!session || submit.disabled || projectBusy()) return
    session.saving = true
    update()
    const { page, request, projectId, pages, source } = session
    const current = () => !request.signal.aborted && dialog.open &&
      state.projectId === projectId && state.pages === pages && (!page || selectedPage() === page && page.image === source)
    try {
      const layout = normalizeComicLayout(session.layout)
      const name = page?.name || byId("comic-page-name").value.trim() || t("comic.defaultName", { index: state.pages.length + 1 })
      const canvas = doc.createElement("canvas")
      drawComicPage(canvas, { ...layout, panels: [] })
      const context = canvas.getContext("2d")
      for (const panel of layout.panels) {
        const image = panel.artwork ? await createImageBitmap(panel.artwork) : null
        try {
          if (!current()) return
          drawComicPanel(context, panel, image)
        } finally { image?.close() }
      }
      const file = await canvasPageFile(canvas, filenameStem(name) + ".png")
      if (!current()) return
      if (page) {
        const decoded = await openImage(file)
        if (!current()) {
          releaseImage(decoded)
          return
        }
        checkpoint(undefined, { label: t("comic.saveLayout"), kind: "page" })
        Object.assign(page, { comicLayout: layout, file, image: decoded.image, url: decoded.url })
        // The newly composed backdrop becomes the baseline for later raw cleanup.
        delete page.originalFile
        delete page.originalImage
        delete page.originalUrl
        render()
        status(msg("comic.layoutSaved"))
      } else {
        const [created] = await importPages([file], { signal: request.signal, comicLayout: layout })
        if (!created || !current()) return
        byId("comic-page-name").value = ""
        if (selectedPage() !== created) selectPage(created)
      }
      dialog.close()
    } catch {
      if (!request.signal.aborted) message.textContent = t("comic.failed")
    } finally {
      session.saving = false
      if (shared.current === session && !request.signal.aborted && dialog.open) update()
    }
  }
}
