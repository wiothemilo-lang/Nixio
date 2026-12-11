// Settings categories persist per device; the live filter is session state and never writes.
//
// Filtering works on `[data-settings-item]` blocks: a block matches when its label, hint or
// control text contains the query (select options count, datalists do not). Matching blocks stay
// visible across every page, non-matching ones collapse, and groups/pages with nothing left hide
// themselves. Blocks inside a provider-hidden subgroup (Gemini vs OpenAI fields) keep reporting
// their ancestor's hidden state, so a search can never reveal a field the provider switch owns.
import { APP_VERSION } from "../updater.js"

export const SETTINGS_TABS = Object.freeze(["general", "editor", "processing", "ai", "about"])
export const SETTINGS_TAB_STORAGE_KEY = "khung-thoai-settings-tab"

// Option lists inside a datalist are model catalogues, not visible labels; everything else —
// including <select> options — is text a user would reasonably search for.
const SKIPPED_TAGS = new Set(["DATALIST", "SVG", "SCRIPT", "STYLE"])

function normalizeSettingsSearch(value) {
  // Fold Latin accents for Vietnamese queries without changing Japanese kana voicing.
  return value.normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC").toLowerCase().replaceAll("đ", "d").replace(/\s+/g, " ").trim()
}

function searchableText(node) {
  let text = ""
  const walk = (element) => {
    for (const child of element.childNodes ?? []) {
      if (child.nodeType === 3) {
        text += child.nodeValue + " "
        continue
      }
      if (child.nodeType !== 1 || SKIPPED_TAGS.has(child.tagName)) continue
      walk(child)
    }
  }
  walk(node)
  return normalizeSettingsSearch(text)
}

export function setupSettings({
  byId,
  doc = globalThis.document,
  storage = globalThis.localStorage,
  version = APP_VERSION,
  onViewChange = () => {},
} = {}) {
  const root = byId("settings-dialog") ?? doc.querySelector?.('[data-sidebar-view="settings"]') ?? null
  const scope = root ?? doc
  const searchInput = byId("settings-search")
  const tablist = scope.querySelector?.(".settings-tabs") ?? null
  const emptyNote = byId("settings-search-empty")
  const versionEl = byId("settings-version")
  const tabs = [...(scope.querySelectorAll?.("[data-settings-tab]") ?? [])]
  const pages = [...(scope.querySelectorAll?.("[data-settings-page]") ?? [])]
  const groups = [...(scope.querySelectorAll?.(".settings-group") ?? [])]
  const items = [...(scope.querySelectorAll?.("[data-settings-item]") ?? [])]
  const readingPane = scope.querySelector?.(".settings-pages")
  const openedDisclosures = new Set()

  if (versionEl) versionEl.textContent = String(version)

  function readTab() {
    try {
      const saved = storage?.getItem(SETTINGS_TAB_STORAGE_KEY)
      return SETTINGS_TABS.includes(saved) ? saved : SETTINGS_TABS[0]
    } catch {
      return SETTINGS_TABS[0]
    }
  }

  let activeTab = readTab()

  function selectTab(tab, { persist = true } = {}) {
    if (!SETTINGS_TABS.includes(tab)) return activeTab
    if (tab !== activeTab && readingPane) readingPane.scrollTop = 0
    activeTab = tab
    for (const el of tabs) {
      const on = el.dataset.settingsTab === tab
      el.setAttribute("aria-selected", String(on))
      el.tabIndex = on ? 0 : -1
    }
    if (!searching()) {
      for (const page of pages) page.hidden = page.dataset.settingsPage !== tab
    }
    if (persist) {
      try {
        storage?.setItem(SETTINGS_TAB_STORAGE_KEY, tab)
      } catch {
        // Storage can be unavailable (private mode); the choice still holds for this session.
      }
    }
    onViewChange()
    return activeTab
  }

  function searching() {
    return Boolean(searchInput?.value?.trim())
  }

  // Hidden ancestors owned by other controllers (the provider switch) still count: the walk stops
  // at the settings section itself so the section's own `hidden` never blanks the result.
  function isShown(element) {
    for (let node = element.parentElement; node && node !== root; node = node.parentElement) {
      if (node.hidden) return false
    }
    return true
  }

  function hasShownItem(container) {
    return [...(container.querySelectorAll?.("[data-settings-item]") ?? [])]
      .some((el) => !el.hidden && isShown(el))
  }

  function applyFilter() {
    const query = normalizeSettingsSearch(searchInput?.value ?? "")
    if (!query) {
      for (const details of openedDisclosures) details.open = false
      openedDisclosures.clear()
      if (tablist) tablist.hidden = false
      if (emptyNote) emptyNote.hidden = true
      for (const item of items) item.hidden = false
      for (const group of groups) group.hidden = false
      for (const page of pages) page.hidden = page.dataset.settingsPage !== activeTab
      onViewChange()
      return
    }
    if (tablist) tablist.hidden = true
    // Pages open up first so ancestor checks below see the search layout, not the tab layout.
    for (const page of pages) page.hidden = false
    for (const group of groups) group.hidden = false
    let anyMatch = false
    for (const item of items) {
      const match = searchableText(item).includes(query)
      item.hidden = !match
      if (match && isShown(item)) {
        anyMatch = true
        if (item.tagName === "DETAILS" && !item.open) {
          item.open = true
          openedDisclosures.add(item)
        }
      } else if (openedDisclosures.delete(item)) item.open = false
    }
    for (const group of groups) group.hidden = !hasShownItem(group)
    for (const page of pages) page.hidden = !hasShownItem(page)
    if (emptyNote) emptyNote.hidden = anyMatch
    onViewChange()
  }

  for (const tab of tabs) {
    tab.addEventListener("click", () => selectTab(tab.dataset.settingsTab))
    tab.addEventListener("keydown", (event) => {
      const order = SETTINGS_TABS
      const at = order.indexOf(activeTab)
      let next = -1
      if (event.key === "ArrowDown" || event.key === "ArrowRight") next = (at + 1) % order.length
      else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = (at - 1 + order.length) % order.length
      else if (event.key === "Home") next = 0
      else if (event.key === "End") next = order.length - 1
      if (next < 0) return
      event.preventDefault()
      selectTab(order[next])
      tabs.find((el) => el.dataset.settingsTab === order[next])?.focus?.()
    })
  }
  searchInput?.addEventListener("input", () => {
    if (readingPane) readingPane.scrollTop = 0
    applyFilter()
  })

  selectTab(activeTab, { persist: false })
  applyFilter()

  let returnFocus = null
  function open() {
    if (!root?.showModal) return
    if (!root.open) {
      returnFocus = doc.activeElement
      root.showModal()
    }
    applyFilter()
    searchInput?.focus?.()
  }
  byId("close-settings")?.addEventListener("click", () => root?.close())
  root?.addEventListener?.("close", () => { returnFocus?.focus?.() })
  // Ctrl/Cmd+, opens settings from both editor and library; other dialogs retain their keys.
  doc.addEventListener?.("keydown", event => {
    if ((event.ctrlKey || event.metaKey) && event.key === "," && !doc.querySelector("dialog[open]")) {
      event.preventDefault()
      open()
    }
  })
  return {
    open,
    selectTab,
    applyFilter,
    get activeTab() {
      return activeTab
    },
  }
}
