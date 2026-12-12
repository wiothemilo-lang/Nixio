import { sameModel } from "../model-catalogue.js"

export function setupChatModelPicker({ byId, t, readChoices, readFollow, readSelection, onSelect, onAdd }) {
  const button = byId("chat-model")
  const effort = byId("chat-effort")
  const menu = byId("chat-model-menu")
  const search = byId("chat-model-search")
  const list = byId("chat-model-list")
  const add = byId("chat-model-add")
  let rows = []
  let active = -1
  let returnFocus
  menu.hidden = true

  function node(tag, text) {
    const element = document.createElement(tag)
    element.textContent = text
    return element
  }

  function highlight(index) {
    if (active >= 0) rows[active].dataset.active = "false"
    active = index
    if (active < 0) {
      search.removeAttribute?.("aria-activedescendant")
      return
    }
    const row = rows[active]
    row.dataset.active = "true"
    search.setAttribute("aria-activedescendant", row.id)
    row.scrollIntoView?.({ block: "nearest" })
  }

  function close(focus = false) {
    if (menu.hidden) return
    menu.hidden = true
    button.setAttribute("aria-expanded", "false")
    if (focus) returnFocus?.focus()
  }

  function render() {
    const needle = search.value.trim().toLowerCase()
    const selection = readSelection()
    list.replaceChildren()
    rows = []
    active = -1
    let selected = -1
    function option(parent, choice, name, detail) {
      const row = node("div", "")
      const index = rows.length
      const current = choice ? sameModel(choice, selection) : !selection
      if (current) selected = index
      row.setAttribute("role", "option")
      row.setAttribute("aria-selected", String(current))
      row.id = "chat-model-option-" + index
      row.append(node("span", name))
      if (detail && detail !== name && detail !== "auto") row.append(node("small", detail))
      row.onclick = () => {
        close(true)
        onSelect(choice ? { providerId: choice.providerId, id: choice.id } : null)
      }
      parent.append(row)
      rows.push(row)
    }

    const follow = readFollow()
    if (!needle || t("picker.follow").toLowerCase().includes(needle)) {
      option(list, null, t("picker.follow"), follow.name)
    }
    const groups = new Map()
    for (const choice of readChoices()) {
      const { providerId, providerLabel, id, name, apiId, connected, baseUrl } = choice
      if (![providerId, providerLabel, id, name, apiId].some(field => field.toLowerCase().includes(needle))) continue
      if (!groups.has(providerId)) {
        const group = node("div", "")
        group.setAttribute("role", "group")
        group.setAttribute("aria-label", providerLabel)
        const local = baseUrl && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(baseUrl).hostname)
        const status = t(connected ? "picker.connected" : local ? "picker.local" : "picker.noKey")
        const header = node("div", "")
        header.className = "agent-provider"
        header.append(node("strong", providerLabel), node("small", status))
        group.append(header)
        groups.set(providerId, group)
        list.append(group)
      }
      option(groups.get(providerId), choice, name, apiId)
    }
    if (!rows.length) list.append(node("p", t("picker.empty")))
    highlight(selected >= 0 ? selected : rows.length ? 0 : -1)
  }

  function refresh() {
    const selected = readSelection()
    const current = selected ? readChoices().find(item => sameModel(item, selected)) : readFollow()
    const name = current?.type === "gemini" && current.apiId === "auto" ? "Gemini · " + t("modelForm.auto") : current?.name || t("picker.choose")
    button.textContent = name
    button.title = !selected ? t("picker.follow") + " · " + name : current ? current.providerLabel + " · " + current.apiId : t("model.unavailable")
    button.setAttribute("aria-label", t("agent.model.label") + ": " + name + " · " + (selected ? current?.providerLabel || t("picker.choose") : t("picker.follow")))
    const levels = current?.efforts ?? []
    effort.replaceChildren(...["", ...levels].map(level => {
      const item = node("option", t("settings.effort." + (level || "default")))
      item.value = level
      return item
    }))
    effort.value = levels.includes(selected?.effort) ? selected.effort : ""
    effort.disabled = !levels.length
    effort.title = t("settings.effort.help")
    if (!menu.hidden) render()
  }

  function open() {
    returnFocus = document.activeElement === byId("chat-input") ? document.activeElement : button
    menu.hidden = false
    button.setAttribute("aria-expanded", "true")
    search.value = ""
    render()
    search.focus()
  }

  effort.onchange = () => {
    const { providerId, id } = readSelection() ?? readFollow()
    onSelect({ providerId, id, effort: effort.value })
  }
  button.onclick = () => menu.hidden ? open() : close(true)
  add.onclick = () => {
    close(true)
    onAdd()
  }
  search.oninput = render
  menu.addEventListener("keydown", event => {
    if (event.isComposing) return
    if (event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      close(true)
    } else if (event.target === search && event.key === "Enter") {
      event.preventDefault()
      rows[active]?.click()
    } else if (event.target === search && rows.length && ["ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault()
      highlight((active + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length)
    }
  })
  const dismiss = event => {
    if (!menu.hidden && event.target !== button && !menu.contains(event.target)) close()
  }
  document.addEventListener("pointerdown", dismiss)
  document.addEventListener("focusin", dismiss)
  return { open, refresh, close }
}
