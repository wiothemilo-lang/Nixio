const renderPassLimit = 2

export function setupAgentPreview({
  byId,
  t,
  drawPage,
  document: doc = globalThis.document,
  projectBusy = () => false,
  currentProjectId = () => null,
}) {
  let view = null
  let pages = null
  let projectId = null
  let selected = "proposed"
  let generation = 0
  let returnFocus = null

  function allowed(id) {
    return Boolean(id) && !projectBusy() && currentProjectId() === id
  }

  function label(element, key) {
    element.setAttribute("data-i18n", key)
    element.textContent = t(key)
  }

  function close() {
    generation += 1
    pages = null
    projectId = null
    const previous = view
    const target = returnFocus
    view = null
    returnFocus = null
    if (!previous) return
    previous.canvas.width = 1
    previous.canvas.height = 1
    if (previous.dialog.open) previous.dialog.close()
    previous.dialog.remove()
    if (target && target !== doc.body && target.isConnected !== false) target.focus?.()
  }

  function fail(current) {
    current.canvas.width = 1
    current.canvas.height = 1
    current.canvas.hidden = true
    current.dialog.setAttribute("aria-busy", "false")
    label(current.status, "agent.preview.failed")
    current.status.hidden = false
  }

  async function render() {
    if (!view) return
    if (!allowed(projectId)) {
      close()
      return
    }
    const current = view
    const token = ++generation
    current.currentButton.setAttribute("aria-pressed", String(selected === "current"))
    current.proposedButton.setAttribute("aria-pressed", String(selected === "proposed"))
    const key = `agent.preview.${selected}`
    current.canvas.setAttribute("aria-label", t(key))
    current.canvas.setAttribute("data-i18n-aria-label", key)
    current.canvas.hidden = true
    current.dialog.setAttribute("aria-busy", "true")
    label(current.status, "agent.preview.loading")
    current.status.hidden = false
    try {
      // The shared renderer paints synchronously, then resolves any native cleanup before repaint.
      for (let pass = 0; pass < renderPassLimit; pass += 1) {
        const pending = drawPage(current.canvas, pages[selected])
        if (!pending) {
          current.dialog.setAttribute("aria-busy", "false")
          current.canvas.hidden = false
          current.status.hidden = true
          return
        }
        await pending
        if (token !== generation) return
        if (!allowed(projectId)) {
          close()
          return
        }
      }
      fail(current)
    } catch {
      if (token !== generation) return
      if (!allowed(projectId)) {
        close()
        return
      }
      fail(current)
    }
  }

  function select(next) {
    selected = next
    void render()
  }

  function createView() {
    const dialog = doc.createElement("dialog")
    dialog.id = "agent-preview"
    dialog.className = "agent-preview-dialog"
    dialog.setAttribute("aria-labelledby", "agent-preview-title")
    dialog.setAttribute("aria-modal", "true")
    const header = doc.createElement("div")
    header.className = "agent-preview-header"
    const heading = doc.createElement("h2")
    heading.id = "agent-preview-title"
    heading.className = "agent-preview-heading"
    label(heading, "agent.preview.title")
    const target = doc.createElement("p")
    target.id = "agent-preview-target"
    target.className = "agent-preview-target"
    const controls = doc.createElement("div")
    controls.className = "agent-preview-controls"
    const currentButton = doc.createElement("button")
    const proposedButton = doc.createElement("button")
    for (const [button, name] of [[currentButton, "current"], [proposedButton, "proposed"]]) {
      button.type = "button"
      button.className = "button"
      label(button, `agent.preview.${name}`)
      button.addEventListener("click", () => select(name))
    }
    controls.append(currentButton, proposedButton)
    const canvas = doc.createElement("canvas")
    canvas.className = "agent-preview-canvas"
    canvas.width = 1
    canvas.height = 1
    canvas.setAttribute("role", "img")
    const status = doc.createElement("p")
    status.className = "agent-preview-status"
    status.setAttribute("role", "status")
    status.setAttribute("aria-live", "polite")
    const closeButton = doc.createElement("button")
    closeButton.type = "button"
    closeButton.className = "button agent-preview-close"
    label(closeButton, "agent.preview.close")
    closeButton.addEventListener("click", close)
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault()
      close()
    })
    const current = { dialog, canvas, status, currentButton, proposedButton, target }
    dialog.addEventListener("close", () => {
      if (view === current) close()
    })
    header.append(heading, closeButton)
    dialog.append(header, target, controls, status, canvas)
    doc.body.append(dialog)
    return current
  }

  function open({ projectId: id, page, proposedPage, target = page?.name }) {
    if (!allowed(id) || !page || !proposedPage) {
      close()
      return false
    }
    close()
    returnFocus = doc.activeElement ?? null
    pages = { current: page, proposed: proposedPage }
    projectId = id
    selected = "proposed"
    view = createView()
    view.target.textContent = target ?? ""
    view.target.hidden = !target
    if (target) view.dialog.setAttribute("aria-describedby", view.target.id)
    view.dialog.showModal()
    view.proposedButton.focus()
    void render()
    return true
  }

  return { open, close }
}
