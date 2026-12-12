// One open menu per panel. Review cards come and go, so they never own document listeners.
export function createActionMenus(panel) {
  let current = null
  function dismiss(event) {
    if (!current || current.button.contains?.(event.target) || current.menu.contains?.(event.target)) return
    current.close()
  }
  document.addEventListener("pointerdown", dismiss)
  document.addEventListener("focusin", dismiss)
  panel.addEventListener("scroll", event => {
    if (current && !current.menu.contains(event.target)) current.close()
  }, true)
  globalThis.addEventListener?.("resize", () => current?.close(true))

  function setupActionMenu({ button, menu, items, anchor: trigger = button }) {
    menu.classList.add("agent-action-menu")
    menu.setAttribute("role", "menu")
    button.setAttribute("aria-haspopup", "menu")
    const available = () => items().filter(item => !item.hidden && !item.disabled)
    function close(focus = false) {
      if (current?.menu === menu) current = null
      menu.hidden = true
      button.setAttribute("aria-expanded", "false")
      if (focus) trigger.focus()
    }
    function refresh() {
      for (const item of items()) {
        if (!item.getAttribute("role")) item.setAttribute("role", "menuitem")
        item.tabIndex = -1
      }
      if (menu.hidden || !trigger.getBoundingClientRect) return
      const anchor = trigger.getBoundingClientRect()
      const rect = panel.getBoundingClientRect()
      const left = Math.max(4, rect.left + 5)
      const right = Math.min(innerWidth - 4, rect.right - 5)
      const top = Math.max(4, rect.top + 4)
      const bottom = Math.min(innerHeight - 4, rect.bottom - 4)
      const above = anchor.top - top
      const below = bottom - anchor.bottom
      const up = below < menu.scrollHeight + 10 && above > below
      menu.style.maxWidth = Math.max(0, right - left) + "px"
      menu.style.maxHeight = Math.max(0, (up ? above : below) - 5) + "px"
      menu.style.left = Math.max(left, Math.min(anchor.left, right - menu.offsetWidth)) + "px"
      menu.style.top = (up ? anchor.top - menu.offsetHeight - 4 : anchor.bottom + 4) + "px"
    }
    function open(last = false) {
      current?.close()
      current = { button, menu, close }
      menu.hidden = false
      button.setAttribute("aria-expanded", "true")
      refresh()
      const enabled = available()
      const checked = enabled.find(item => item.getAttribute("aria-checked") === "true")
      const target = last ? enabled.at(-1) : checked ?? enabled[0]
      target?.focus()
    }
    button.onclick = () => menu.hidden ? open() : close(true)
    button.addEventListener("keydown", e => {
      if (!["ArrowDown", "ArrowUp"].includes(e.key)) return
      e.preventDefault()
      open(e.key === "ArrowUp")
    })
    menu.addEventListener("click", event => {
      if (items().some(item => item === event.target || item.contains?.(event.target))) close(true)
    }, true)
    menu.addEventListener("keydown", event => {
      if (event.isComposing) return
      if (event.key === "Tab") return close(true)
      const enabled = available()
      const at = enabled.indexOf(event.target)
      if (event.key === "Escape") close(true)
      else if (event.key === "Enter" || event.key === " ") enabled[at]?.click()
      else if (event.key === "Home") enabled[0]?.focus()
      else if (event.key === "End") enabled.at(-1)?.focus()
      else if (["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(event.key)) {
        const step = ["ArrowDown", "ArrowRight"].includes(event.key) ? 1 : -1
        enabled[(at + step + enabled.length) % enabled.length]?.focus()
      } else return
      event.preventDefault()
      event.stopPropagation?.()
    })
    close()
    return { open, close, refresh }
  }
  return { setupActionMenu, close: (focus) => current?.close(focus) }
}
