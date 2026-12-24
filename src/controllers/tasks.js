import { translate } from "../i18n.js"
import { desktop } from "../native.js"
import { holdFocus } from "../focus.js"
import { announce } from "../live-region.js"

const ACTIVE = ["running", "queued"]
// A task that starts or stops working changes what the reader can do, so each state change is
// announced once; progress ticks stay visual.
const ANNOUNCED = ["running", "done", "error", "cancelled"]

// onActivity receives the number of running or queued tasks after every update, so the IDE shell
// can count them in the status bar and reveal the Tasks panel when work starts.
export function setupTasks(byId, { onActivity, onTaskUpdate = null, t = (key) => translate("vi", key) } = {}) {
  if (!desktop?.onTask) return
  const terminal = new Set()
  const tasks = new Map()
  const announcedStates = new Map()
  const panel = byId("task-panel")
  const list = byId("task-list")

  // One press is enough: the row reports the cancellation and ignores further presses until the
  // worker answers, and the button stays focusable so the caret does not jump out of the panel.
  async function cancel(id) {
    const task = tasks.get(id)
    if (!task || !ACTIVE.includes(task.state) || task.cancelling) return
    task.failure = false
    task.cancelling = true
    paint()
    try {
      if (await desktop.cancelTask(id)) return
    } catch { /* Rejected IPC and a declined cancellation are both retryable. */ }
    const current = tasks.get(id)
    if (!ACTIVE.includes(current?.state)) return
    current.cancelling = false
    current.failure = true
    announce(t("prod.retryCancel"), { assertive: true, repeat: true })
    paint()
  }

  function row(task) {
    const item = document.createElement("li")
    const label = document.createElement("span")
    label.textContent = task.operation + " · " + task.stage + (task.failure ? " · " + t("prod.retryCancel") : "")
    const progress = document.createElement("progress")
    progress.max = 100
    progress.value = task.progress
    progress.setAttribute("aria-label", label.textContent)
    item.append(label, progress)
    if (ACTIVE.includes(task.state)) {
      const cancelButton = document.createElement("button")
      cancelButton.className = "button"
      cancelButton.dataset.focusKey = "task:" + task.id
      cancelButton.textContent = t(task.cancelling ? "prod.cancelling" : "prod.cancel")
      if (task.cancelling) cancelButton.setAttribute("aria-disabled", "true")
      cancelButton.onclick = () => cancel(task.id)
      item.append(cancelButton)
    }
    return item
  }

  function paint() {
    const values = [...tasks.values()]
    const running = values.filter(task => ACTIVE.includes(task.state))
    const history = values.filter(task => !ACTIVE.includes(task.state))
    const rows = running.concat(history.slice(Math.max(0, history.length - Math.max(0, 10 - running.length))))
    const restoreFocus = holdFocus(list)
    const active = running.length
    panel.hidden = !rows.some((task) => ACTIVE.includes(task.state))
    onActivity?.(active)
    list.replaceChildren(...rows.map(row))
    restoreFocus()
    for (const [id, task] of tasks) {
      if (!rows.includes(task) && !ACTIVE.includes(task.state)) {
        tasks.delete(id)
        announcedStates.delete(id)
      }
    }
  }

  desktop.onTask((update) => {
    const known = tasks.get(update.id)
    if (!update.id || terminal.has(update.id) || ![...ANNOUNCED, "queued"].includes(update.state)) return
    if (known?.state === "running" && update.state === "queued") return
    if (!ACTIVE.includes(update.state)) {
      terminal.add(update.id)
      if (terminal.size > 256) terminal.delete(terminal.values().next().value)
      tasks.delete(update.id)
    }
    const value = Number.isFinite(update.progress) ? update.progress : 0
    const merged = { ...known, ...update, progress: Math.min(100, Math.max(known?.progress || 0, value)) }
    tasks.set(update.id, merged)
    onTaskUpdate?.(merged)
    // The queue names its own stages ("Đang xử lý", "Hoàn tất", "Đã hủy"), so the announcement is
    // the operation plus that stage.
    if (announcedStates.get(update.id) !== update.state) {
      announcedStates.set(update.id, update.state)
      if (ANNOUNCED.includes(update.state)) {
        announce(`${update.operation}: ${update.stage}.`, { assertive: update.state === "error" })
      }
    }
    paint()
  })
}
