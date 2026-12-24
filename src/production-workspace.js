import "./production.css"
import { saveFile } from "./io.js"
import { isCurrent, requireData } from "./production-data.js"
import { creativeLabView } from "./creative-lab-view.js"
import { handoffView } from "./handoff-view.js"
import { proofView } from "./proof-view.js"
import { readinessView } from "./readiness-view.js"
import { scriptView } from "./script-view.js"
import { seriesView } from "./series-view.js"
import { workflowView } from "./workflow-view.js"

const views = {
  flow: workflowView,
  series: seriesView,
  sync: scriptView,
  proof: proofView,
  pack: handoffView,
  readiness: readinessView,
  lab: creativeLabView,
}

export function setupProduction(deps) {
  const { state, projects, byId, projectBusy, commitLiveForm, t } = deps
  const tr = (id, params) => t("prod." + id, params)
  function el(tag, content = "", className = "") {
    const node = document.createElement(tag)
    node.className = className
    if (content) node.textContent = content
    return node
  }
  function group(kind, ...nodes) {
    const root = el("div", "", "prod-" + kind)
    root.append(...nodes)
    return root
  }
  const dialog = el("dialog", "", "production")
  const title = el("strong")
  title.id = "production-title"
  dialog.setAttribute("aria-labelledby", title.id)
  const output = el("footer")
  output.setAttribute("role", "status")
  const body = group("body")
  const nav = el("nav", "", "prod-row")
  const header = el("header", "", "prod-row")
  const session = {}
  let active = ""
  let token = 0
  let pending = 0
  function say(message) { output.textContent = message }
  async function handle(action) {
    try { await action() } catch (error) {
      const known = ["invalid", "busy", "stale", "empty", "storage", "dependency", "noOcr", "locked", "exhausted", "budget", "conflict", "overMemory", "saveFirst", "private"]
      const storage = ["QuotaExceededError", "SecurityError"].includes(error?.name)
      const code = storage ? "storage" : known.includes(error?.message) ? error.message : "failed"
      const message = tr(code)
      say(message && !message.includes("prod.") ? message : tr("failed"))
    }
  }
  function button(label, action, primary = false) {
    const node = el("button", label, primary ? "button primary" : "button")
    let running = false
    node.type = "button"
    node.onclick = () => handle(async () => {
      if (node.disabled || running) return
      running = true
      node.setAttribute("aria-busy", "true")
      try { await action() } finally {
        running = false
        node.removeAttribute("aria-busy")
      }
    })
    return node
  }
  function field(key, value = "", options = null) {
    const node = el(Array.isArray(options) ? "select" : options === "area" ? "textarea" : "input")
    if (Array.isArray(options)) for (const [id, text] of options) node.add(new Option(text, id))
    if (typeof value === "boolean") {
      node.type = "checkbox"
      node.checked = value
    } else {
      if (typeof value === "number") node.type = "number"
      node.value = value
    }
    const label = el("label", tr(key))
    if (node.type === "checkbox") label.prepend(node)
    else label.append(node)
    return { node, label }
  }
  // Serialize exactly as the byte-limited import validators measure the file.
  const save = (name, data) => saveFile(data instanceof Blob ? data : new Blob([JSON.stringify(data)], { type: "application/json" }), name)
  function upload(label, accept, action, max = 4194304) {
    return button(label, () => {
      const input = el("input")
      input.type = "file"
      input.accept = accept
      const valid = isCurrent(state, projects)
      const initial = token
      input.onchange = () => handle(async () => {
        const file = input.files[0]
        if (!file) return
        requireData(file.size > 0 && file.size <= max)
        requireData(valid() && initial === token && dialog.open, "stale")
        await exclusive(() => action(file))
      })
      input.click()
    })
  }
  async function exclusive(run) {
    requireData(!pending && !projectBusy(), "busy")
    pending++
    try { return await run() } finally { pending-- }
  }
  function show(key) {
    if (pending) return say(tr("busy"))
    session.viewCleanup?.()
    delete session.viewCleanup
    active = key
    const id = ++token
    body.replaceChildren()
    body.scrollTop = 0
    say("")
    for (const item of nav.children) item.setAttribute("aria-pressed", String(item.dataset.view === key))
    return views[key]({ ...deps, body, dialog, tr, el, group, field, button, upload, save, show, say, session,
      handle, exclusive, live: () => id === token && dialog.open })
  }
  dialog.oncancel = e => {
    if (pending) {
      e.preventDefault()
      say(tr("readOnly"))
    }
  }
  dialog.onclose = () => {
    token++
    body.replaceChildren()
    if (document.activeElement === document.body) byId("menu-file-trigger").focus()
    session.viewCleanup?.()
    session.cleanup?.()
    for (const key of Object.keys(session)) delete session[key]
  }
  dialog.append(header, nav, body, output)
  document.body.append(dialog)
  function open(initialView = "") {
    return handle(() => {
      requireData(!projectBusy(), "busy")
      commitLiveForm()
      title.textContent = tr("title")
      nav.setAttribute("aria-label", tr("title"))
      header.replaceChildren(title, button(tr("close"), () => {
        if (pending) return say(tr("readOnly"))
        dialog.close()
      }))
      nav.replaceChildren(...Object.keys(views).map(key => {
        const item = button(tr(key), () => show(key))
        item.dataset.view = key
        return item
      }))
      if (!dialog.open) dialog.showModal()
      const target = initialView && views[initialView] ? initialView : (active || "flow")
      return show(target)
    })
  }
  byId("chapter-production").onclick = () => open()
  return { open }
}
