// Compact Agent Tool Manager & execution budget selector inside Settings -> AI -> Agent Settings.
// Mandatory control/security tools (`userConfigurable: false`) stay locked on and cannot be disabled.

import { EXECUTION_BUDGET_PRESETS } from "../agent-harness.js"
import { translate } from "../i18n.js"

export const TOOL_MANAGER_STORAGE_KEY = "khung-thoai-agent-disabled-tools"
export const BUDGET_PRESET_STORAGE_KEY = "khung-thoai-agent-budget-preset"

export function loadDisabledTools(storage = globalThis.localStorage) {
  try {
    const parsed = JSON.parse(storage?.getItem(TOOL_MANAGER_STORAGE_KEY) || "[]")
    return new Set(Array.isArray(parsed) ? parsed.filter((name) => typeof name === "string" && name.trim()) : [])
  } catch {
    return new Set()
  }
}

export function saveDisabledTools(set, storage = globalThis.localStorage) {
  try {
    storage?.setItem(TOOL_MANAGER_STORAGE_KEY, JSON.stringify([...set].sort()))
  } catch {
    // Ignore storage quota / private-mode errors.
  }
}

export function loadBudgetPreset(storage = globalThis.localStorage) {
  try {
    const saved = storage?.getItem(BUDGET_PRESET_STORAGE_KEY)
    return saved && EXECUTION_BUDGET_PRESETS[saved] ? saved : "balanced"
  } catch {
    return "balanced"
  }
}

export function saveBudgetPreset(preset, storage = globalThis.localStorage) {
  const clean = EXECUTION_BUDGET_PRESETS[preset] ? preset : "balanced"
  try {
    storage?.setItem(BUDGET_PRESET_STORAGE_KEY, clean)
  } catch {
    // Ignore storage quota / private-mode errors.
  }
  return clean
}

export function setupToolManager({
  byId,
  inspectTools,
  t = (key, params) => translate("vi", key, params),
  storage = globalThis.localStorage,
  onChange = () => {},
} = {}) {
  const searchInput = byId("agent-tool-search")
  const groupSelect = byId("agent-tool-group")
  const listEl = byId("agent-tool-list")
  const countEl = byId("agent-tool-count")
  const resetBtn = byId("agent-tool-reset")
  const budgetSelect = byId("chat-budget-preset")

  let disabledTools = loadDisabledTools(storage)
  let budgetPreset = loadBudgetPreset(storage)

  if (budgetSelect) {
    budgetSelect.value = budgetPreset
    budgetSelect.addEventListener("change", () => {
      budgetPreset = saveBudgetPreset(budgetSelect.value, storage)
      onChange()
    })
  }

  function accessBadge(entry) {
    if (!entry.userConfigurable) return t("agent.tools.badge.mandatory")
    if (!entry.available) {
      if (entry.reason === "web_disabled") return t("agent.tools.badge.webOff")
      if (entry.reason === "desktop_ocr_required" || entry.reason?.startsWith("host_")) return t("agent.tools.badge.desktopOnly")
      if (entry.reason === "disabled_by_user") return t("agent.tools.badge.disabled")
      return t("agent.tools.badge.unavailable")
    }
    if (entry.direct) return t("agent.tools.badge.direct")
    if (entry.category === "write") {
      return entry.forceManualReview || entry.hasApprovalGate
        ? t("agent.tools.badge.writeApproval")
        : t("agent.tools.badge.writeReview")
    }
    return t("agent.tools.badge.readOnly")
  }

  function render() {
    if (!listEl || typeof inspectTools !== "function") return
    const items = inspectTools(disabledTools)
    const query = String(searchInput?.value ?? "").trim().toLowerCase()
    const group = String(groupSelect?.value ?? "all")
    const filtered = items.filter((entry) => {
      if (group !== "all" && entry.group !== group) return false
      if (!query) return true
      const hay = `${entry.name} ${entry.title} ${entry.description} ${entry.group}`.toLowerCase()
      return hay.includes(query)
    })

    const enabledCount = items.filter((entry) => entry.available && !disabledTools.has(entry.name)).length
    if (countEl) {
      countEl.textContent = t("agent.tools.count", { enabled: enabledCount, total: items.length })
    }
    if (resetBtn) resetBtn.disabled = disabledTools.size === 0

    listEl.replaceChildren()
    if (!filtered.length) {
      const empty = document.createElement("p")
      empty.className = "muted agent-tool-empty"
      empty.textContent = t("agent.tools.empty")
      listEl.append(empty)
      return
    }

    for (const entry of filtered) {
      const row = document.createElement("div")
      row.className = "agent-tool-mgr-row"
      row.dataset.toolName = entry.name
      if (!entry.available) row.dataset.available = "false"

      const checkLabel = document.createElement("label")
      checkLabel.className = "agent-tool-mgr-toggle"
      const checkbox = document.createElement("input")
      checkbox.type = "checkbox"
      checkbox.checked = !disabledTools.has(entry.name)
      checkbox.disabled = !entry.userConfigurable
      checkbox.setAttribute("aria-label", entry.title || entry.name)
      checkbox.addEventListener("change", () => {
        if (!entry.userConfigurable) {
          checkbox.checked = true
          return
        }
        if (checkbox.checked) disabledTools.delete(entry.name)
        else disabledTools.add(entry.name)
        saveDisabledTools(disabledTools, storage)
        render()
        onChange()
      })
      checkLabel.append(checkbox)

      const body = document.createElement("div")
      body.className = "agent-tool-mgr-body"
      const head = document.createElement("div")
      head.className = "agent-tool-mgr-head"
      const title = document.createElement("span")
      title.className = "agent-tool-mgr-title"
      title.textContent = t(`agent.tool.${entry.name}`) !== `agent.tool.${entry.name}`
        ? t(`agent.tool.${entry.name}`)
        : (entry.title || entry.name)
      const code = document.createElement("code")
      code.className = "agent-tool-mgr-code"
      code.textContent = entry.name
      const badge = document.createElement("span")
      badge.className = "agent-tool-mgr-badge"
      badge.textContent = accessBadge(entry)
      head.append(title, badge)

      const desc = document.createElement("p")
      desc.className = "agent-tool-mgr-desc muted"
      desc.textContent = entry.description || ""
      body.append(head, code, desc)

      row.append(checkLabel, body)
      listEl.append(row)
    }
  }

  searchInput?.addEventListener("input", render)
  groupSelect?.addEventListener("change", render)
  resetBtn?.addEventListener("click", () => {
    disabledTools = new Set()
    saveDisabledTools(disabledTools, storage)
    render()
    onChange()
  })

  render()

  return {
    readDisabledTools: () => new Set(disabledTools),
    readBudgetPreset: () => budgetPreset,
    refresh: render,
  }
}
