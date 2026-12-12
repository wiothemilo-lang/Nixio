import {
  AGENT_OVERLAY_BELOW,
  BOTTOM_AUTO_OPEN_MIN_HEIGHT,
  BOTTOM_TABS,
  WORKBENCH_BOUNDS,
  activateView,
  fitBottomHeight,
  fitPropertiesHeight,
  fitWorkbench,
  resizePanel,
  sashKeyDelta,
  shouldAutoOpenBottom,
} from "../workbench-layout.js"
import { readWorkspacePrefs, writeWorkspacePrefs } from "../workspace-ui.js"
import {
  applyTheme,
  loadThemePreference,
  nextThemePreference,
  resolveTheme,
  saveThemePreference,
  watchSystemTheme,
} from "../theme.js"
import {
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  moveTab,
  openTab,
  readTabs,
  reconcileTabs,
  writeTabs,
} from "../editor-tabs.js"
import { derivePageStatus, summarizePageStatuses } from "../page-status.js"

// The actions the shell answers through the "nixio:workbench" event (see src/nixio-commands.js).
export const WORKBENCH_ACTIONS = Object.freeze([
  "toggle-sidebar",
  "toggle-bottom",
  "toggle-agent",
  "toggle-properties",
  "zen",
  "maximize-canvas",
  "view-settings",
  "view-glossary",
  "command-palette",
])

const SVG_NS = "http://www.w3.org/2000/svg"

function icon(doc, path) {
  const svg = doc.createElementNS?.(SVG_NS, "svg") ?? doc.createElement("svg")
  svg.setAttribute("viewBox", "0 0 16 16")
  svg.setAttribute("width", "14")
  svg.setAttribute("height", "14")
  svg.setAttribute("fill", "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "1.4")
  svg.setAttribute("stroke-linecap", "round")
  svg.setAttribute("aria-hidden", "true")
  const shape = doc.createElementNS?.(SVG_NS, "path") ?? doc.createElement("path")
  shape.setAttribute("d", path)
  svg.append(shape)
  return svg
}

const PATHS = Object.freeze({
  page: "M4 2.5h5l3 3v8H4zM9 2.5v3h3",
  close: "M4.5 4.5l7 7M11.5 4.5l-7 7",
  error: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM6 6l4 4M10 6l-4 4",
  warning: "M8 2.3l6 10.6H2zM8 6.6v3M8 11.4v.1",
  info: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 7.2v3.6M8 5.2v.1",
})

function isEditable(target) {
  return Boolean(target?.closest?.("input, textarea, select, [contenteditable]"))
}

// Owns the IDE shell around the editor: title bar menus, activity bar, sidebar views, splitters,
// bottom panel, editor tabs, status bar, theme and layout shortcuts. It never touches project
// data; every editing action goes through the existing buttons (data-proxy) or injected callbacks.
export function setupWorkbench({
  byId,
  doc = globalThis.document,
  win = globalThis.window,
  storage = globalThis.localStorage,
  t = (key) => key,
  state,
  selectPage = () => {},
  selectedPage = () => null,
  projectInfo = () => ({ name: "", saved: true }),
  translationSignature = () => null,
  setHistoryOpen = () => {},
  collectProblems = () => ({ pageIssues: [], findings: [] }),
  revealProblem = () => {},
  reloadFont = null,
  openAgent = () => byId("open-chat")?.click(),
  importFiles = null,
  openSettings = null,
  // Open QA findings per page (a WeakMap lookup in the editor), for the page status dots.
  openIssues = null,
} = {}) {
  const root = doc.documentElement
  const editor = byId("editor")
  const sidebar = byId("primary-sidebar")
  const bottomPanel = byId("bottom-panel")
  const chatPanel = byId("chat-panel")
  let prefs = readWorkspacePrefs(storage)
  if (openSettings && prefs.sidebarView === "settings") prefs = writeWorkspacePrefs({ ...prefs, sidebarView: "explorer" }, storage)
  const viewportHeight = () => win?.innerHeight ?? 900
  const viewportWidth = () => win?.innerWidth ?? 1440
  // A short window starts with the bottom panel folded even if it was open last time; the stored
  // preference is kept for the next tall session.
  let bottomCollapsed = prefs.bottomCollapsed || viewportHeight() < BOTTOM_AUTO_OPEN_MIN_HEIGHT
  let bottomDismissed = false
  let zen = false
  let maximized = false
  let layout = null
  let problems = null
  let tasksActive = 0
  let tabs = { open: [], active: null }
  let tabsProject = null
  let unplacedReturn = null
  let tabsSignature = ""

  function persist(changes) {
    prefs = writeWorkspacePrefs({ ...readWorkspacePrefs(storage), ...changes }, storage)
  }

  const agentOpen = () => Boolean(chatPanel && !chatPanel.hidden)
  const inLibrary = () => win?.location?.hash === "#library"

  // --- Layout --------------------------------------------------------------------------------
  function applyLayout() {
    layout = fitWorkbench({
      viewportWidth: viewportWidth(),
      sidebarWidth: prefs.sidebarWidth,
      agentWidth: prefs.agentWidth,
      sidebarOpen: !prefs.sidebarCollapsed && !maximized,
      agentOpen: agentOpen() && !maximized,
      zen,
    })
    const style = root.style
    style.setProperty("--sidebar-w", layout.sidebarWidth + "px")
    style.setProperty("--agent-w", layout.agentWidth + "px")
    style.setProperty("--bottom-h", fitBottomHeight(prefs.bottomHeight, editor?.clientHeight) + "px")
    style.setProperty("--properties-h", fitPropertiesHeight(prefs.propertiesHeight, sidebar?.clientHeight) + "px")
    root.dataset.agentMode = layout.agentMode
    root.dataset.sidebarCollapsed = String(prefs.sidebarCollapsed)
    root.dataset.propertiesCollapsed = String(prefs.inspectorCollapsed)
    root.dataset.sidebarView = prefs.sidebarView
    root.dataset.zen = String(zen)
    root.dataset.maximized = String(maximized)
    if (editor) {
      editor.dataset.sidebarCollapsed = String(prefs.sidebarCollapsed)
      editor.dataset.inspectorCollapsed = String(prefs.inspectorCollapsed)
    }
    if (bottomPanel) bottomPanel.hidden = bottomCollapsed
    const bottomSash = byId("bottom-sash")
    if (bottomSash) bottomSash.hidden = bottomCollapsed
    const zenExit = byId("zen-exit")
    if (zenExit) zenExit.hidden = !zen
    syncViews()
    syncButtons()
    syncSashValues()
  }

  function syncViews() {
    for (const view of doc.querySelectorAll("[data-sidebar-view]")) {
      view.hidden = view.dataset.sidebarView !== prefs.sidebarView
    }
    const toggle = byId("toggle-inspector")
    toggle?.setAttribute("aria-expanded", String(!prefs.inspectorCollapsed))
  }

  function syncButtons() {
    byId("toggle-sidebar")?.setAttribute("aria-pressed", String(!prefs.sidebarCollapsed))
    byId("toggle-bottom-panel")?.setAttribute("aria-pressed", String(!bottomCollapsed))
    const library = inLibrary()
    for (const item of doc.querySelectorAll("[data-activity]")) {
      const active = !library && !prefs.sidebarCollapsed && item.dataset.activity === prefs.sidebarView
      item.setAttribute("aria-pressed", String(active))
    }
    for (const item of doc.querySelectorAll("[data-activity-bottom]")) {
      const active = !library && !bottomCollapsed && item.dataset.activityBottom === prefs.bottomTab
      item.setAttribute("aria-pressed", String(active))
    }
    for (const tab of doc.querySelectorAll("[data-bottom-tab]")) {
      const selected = tab.dataset.bottomTab === prefs.bottomTab
      tab.setAttribute("aria-selected", String(selected))
      tab.tabIndex = selected ? 0 : -1
    }
    for (const name of BOTTOM_TABS) {
      const pane = byId("bottom-pane-" + name)
      if (pane) pane.hidden = name !== prefs.bottomTab
    }
  }

  function setSidebarCollapsed(collapsed) {
    persist({ sidebarCollapsed: collapsed })
    applyLayout()
  }

  function showView(view, { toggle = true } = {}) {
    unplacedReturn = null
    // Coming back from the library always reveals the view; only a click on the view already on
    // screen in the editor collapses it. Zen hides every panel, so asking for a view leaves it:
    // otherwise the settings screen would open behind a hidden sidebar and look disabled.
    if (view === "settings" && openSettings) return openSettings()
    const fromLibrary = inLibrary()
    if (fromLibrary) win.location.hash = "editor"
    const next = toggle && !fromLibrary
      ? activateView(prefs, view)
      : { sidebarView: view, sidebarCollapsed: false }
    maximized = false
    zen = false
    persist(next)
    applyLayout()
    if (!next.sidebarCollapsed) {
      const target = doc.querySelector(`[data-sidebar-view="${next.sidebarView}"] .view-title`)
      target?.closest("section")?.scrollTo?.({ top: 0 })
    }
  }

  function refreshUnplaced() {
    const button = byId("open-unplaced")
    if (!button) return
    const page = selectedPage()
    const count = page ? (page.unplaced?.length ?? 0) + (state?.queue?.length ?? 0) : 0
    button.hidden = count === 0
    if (!count) return
    const label = t("ide.script.unplacedCount", { count })
    setText("page-unplaced-count", label)
    button.setAttribute("aria-label", label)
    button.title = t("ide.script.openQueue")
  }

  function showUnplaced(origin) {
    if (byId("queue-section")?.hidden !== false) return
    const previous = unplacedReturn ?? { view: prefs.sidebarView, collapsed: prefs.sidebarCollapsed, origin }
    showView("translate", { toggle: false })
    unplacedReturn = previous
    const heading = byId("queue-heading")
    heading?.scrollIntoView({ block: "nearest" })
    const target = byId("queue")?.querySelector("button:not([disabled])") ?? heading
    target?.focus({ preventScroll: true })
  }

  // --- Bottom panel --------------------------------------------------------------------------
  function setBottomTab(tab, { fromHistory = false } = {}) {
    const previous = prefs.bottomTab
    persist({ bottomTab: BOTTOM_TABS.includes(tab) ? tab : previous })
    if (!fromHistory) {
      if (previous === "history" && prefs.bottomTab !== "history") setHistoryOpen(false)
      if (prefs.bottomTab === "history" && !bottomCollapsed) setHistoryOpen(true)
    }
    if (prefs.bottomTab === "problems" && !bottomCollapsed && !problems) runProblems()
    applyLayout()
  }

  function setBottomCollapsed(collapsed, { fromHistory = false } = {}) {
    if (collapsed === bottomCollapsed) return applyLayout()
    bottomCollapsed = collapsed
    if (collapsed) bottomDismissed = true
    persist({ bottomCollapsed: collapsed })
    if (!fromHistory && prefs.bottomTab === "history") setHistoryOpen(!collapsed)
    if (!collapsed && prefs.bottomTab === "problems" && !problems) runProblems()
    maximized = false
    applyLayout()
  }

  // Reveal (not toggle) a tab: used by the activity bar, the status bar and background tasks.
  function revealBottom(tab, options = {}) {
    if (bottomCollapsed) {
      bottomCollapsed = false
      persist({ bottomCollapsed: false })
    }
    maximized = false
    setBottomTab(tab, options)
  }

  function toggleBottomTab(tab) {
    if (!bottomCollapsed && prefs.bottomTab === tab && !inLibrary()) return setBottomCollapsed(true)
    if (inLibrary()) win.location.hash = "editor"
    revealBottom(tab)
  }

  // --- Problems ------------------------------------------------------------------------------
  function runProblems() {
    const list = byId("problems-list")
    const summary = byId("problems-summary")
    if (!list || !summary) return
    if (!state?.pages?.length) {
      problems = { pageIssues: [], findings: [], empty: true }
    } else {
      try {
        problems = collectProblems()
      } catch {
        problems = { pageIssues: [], findings: [] }
      }
    }
    renderProblems()
  }

  function problemRow(severity, text, onClick, action = null) {
    const li = doc.createElement("li")
    const button = doc.createElement("button")
    button.type = "button"
    button.className = "problem-row"
    button.dataset.severity = severity
    button.append(icon(doc, PATHS[severity] ?? PATHS.info))
    const label = doc.createElement("span")
    label.textContent = text
    button.append(label)
    button.title = text
    button.onclick = () => onClick(button)
    li.append(button)
    if (action) {
      li.className = "problem-item-with-action"
      const actionButton = doc.createElement("button")
      actionButton.type = "button"
      actionButton.className = "button problem-action"
      if (action.fontFamily) actionButton.dataset.fontReload = action.fontFamily
      actionButton.textContent = action.label
      if (action.ariaLabel) actionButton.setAttribute("aria-label", action.ariaLabel)
      actionButton.onclick = () => action.onClick()
      li.append(actionButton)
    }
    return li
  }

  function openProblem(problem, origin) {
    revealProblem(problem)
    if (problem.kind === "unplaced" && byId("queue-section")?.hidden === false) {
      showUnplaced(origin)
    } else {
      byId("stage")?.focus({ preventScroll: true })
    }
  }

  function renderProblems() {
    const list = byId("problems-list")
    const summary = byId("problems-summary")
    const count = byId("bottom-problems-count")
    if (!list || !summary) return
    if (!problems) {
      list.replaceChildren()
      summary.textContent = t("ide.problems.idle")
      if (count) count.hidden = true
      return
    }
    if (problems.empty) {
      list.replaceChildren()
      summary.textContent = t("ide.problems.noProject")
      if (count) count.hidden = true
      return
    }
    const counts = { error: 0, warning: 0, info: 0 }
    const rows = []
    for (const issue of problems.pageIssues) {
      const severity = ["error", "warning", "info"].includes(issue.severity) ? issue.severity : "warning"
      counts[severity]++
      const action = issue.reloadable && issue.family && reloadFont
        ? {
            label: t("fonts.action.reload"),
            ariaLabel: t("fonts.action.reloadFor", { family: issue.family }),
            fontFamily: issue.family,
            onClick: () => reloadFont(issue.family),
          }
        : null
      rows.push(problemRow(severity, issue.text, (origin) => openProblem(issue, origin), action))
    }
    for (const finding of problems.findings) {
      const severity = ["error", "warning", "info"].includes(finding.severity) ? finding.severity : "info"
      counts[severity]++
      rows.push(problemRow(severity, t("ide.problems.finding", { page: finding.pageIndex, message: finding.message }), (origin) => openProblem({ finding }, origin)))
    }
    list.replaceChildren(...rows)
    summary.textContent = rows.length
      ? t("ide.problems.summary", { errors: counts.error, warnings: counts.warning, infos: counts.info })
      : t("ide.problems.clean")
    if (count) {
      count.hidden = rows.length === 0
      count.textContent = String(rows.length)
    }
  }

  // --- Splitters -----------------------------------------------------------------------------
  const sashes = {
    "sidebar-sash": { orientation: "vertical", key: "sidebarWidth", min: WORKBENCH_BOUNDS.sidebarMin, max: WORKBENCH_BOUNDS.sidebarMax, direction: 1, variable: "--sidebar-w" },
    "agent-sash": { orientation: "vertical", key: "agentWidth", min: WORKBENCH_BOUNDS.agentMin, max: WORKBENCH_BOUNDS.agentMax, direction: -1, variable: "--agent-w" },
    "bottom-sash": { orientation: "horizontal", key: "bottomHeight", min: WORKBENCH_BOUNDS.bottomMin, max: WORKBENCH_BOUNDS.bottomMax, direction: -1, variable: "--bottom-h" },
    "properties-sash": { orientation: "horizontal", key: "propertiesHeight", min: WORKBENCH_BOUNDS.propertiesMin, max: WORKBENCH_BOUNDS.propertiesMax, direction: -1, variable: "--properties-h" },
  }

  function currentSize(config) {
    if (config.key === "sidebarWidth") return layout?.sidebarWidth ?? prefs.sidebarWidth
    if (config.key === "agentWidth") return layout?.agentWidth ?? prefs.agentWidth
    if (config.key === "bottomHeight") return fitBottomHeight(prefs.bottomHeight, editor?.clientHeight)
    return fitPropertiesHeight(prefs.propertiesHeight, sidebar?.clientHeight)
  }

  function syncSashValues() {
    for (const [id, config] of Object.entries(sashes)) {
      const sash = byId(id)
      if (!sash) continue
      sash.setAttribute("aria-valuemin", String(config.min))
      sash.setAttribute("aria-valuemax", String(config.max))
      sash.setAttribute("aria-valuenow", String(currentSize(config)))
    }
  }

  function bindSash(id, config) {
    const sash = byId(id)
    if (!sash) return
    let drag = null
    let frame = 0
    let pending = null

    const commit = (size) => {
      persist({ [config.key]: size })
      applyLayout()
    }

    sash.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return
      event.preventDefault()
      sash.setPointerCapture?.(event.pointerId)
      drag = {
        start: config.orientation === "vertical" ? event.clientX : event.clientY,
        size: currentSize(config),
      }
      root.dataset.resizing = config.orientation
    })
    sash.addEventListener("pointermove", (event) => {
      if (!drag) return
      const position = config.orientation === "vertical" ? event.clientX : event.clientY
      pending = resizePanel(drag.size, position - drag.start, config)
      // One style write per frame keeps a fast drag from forcing a layout on every pointer event.
      if (frame) return
      frame = (win?.requestAnimationFrame ?? globalThis.requestAnimationFrame)(() => {
        frame = 0
        if (pending !== null) root.style.setProperty(config.variable, pending + "px")
      })
    })
    const end = () => {
      if (!drag) return
      drag = null
      delete root.dataset.resizing
      if (pending !== null) commit(pending)
      pending = null
    }
    sash.addEventListener("pointerup", end)
    sash.addEventListener("pointercancel", end)
    sash.addEventListener("dblclick", () => commit(WORKBENCH_BOUNDS[config.key.replace(/Width|Height/, "") + "Default"] ?? currentSize(config)))
    sash.addEventListener("keydown", (event) => {
      const delta = sashKeyDelta(event.key, { shift: event.shiftKey, orientation: config.orientation })
      if (!delta) return
      event.preventDefault()
      commit(resizePanel(currentSize(config), delta, config))
    })
  }

  // --- Menus ---------------------------------------------------------------------------------
  let openMenu = null

  function menuItems(popup) {
    return [...popup.querySelectorAll("[role^='menuitem']")].filter((item) => !item.hidden && !item.disabled)
  }

  function proxyTarget(element) {
    const target = byId(element.dataset.proxy)
    const requires = element.dataset.proxyRequires
    const unavailable = !target || (requires && byId(requires)?.hidden !== false)
    return { target, unavailable }
  }

  // Proxies mirror the control they press, so a menu never offers an action its button refuses.
  function syncProxies(scope = doc) {
    for (const element of scope.querySelectorAll("[data-proxy]")) {
      const { target, unavailable } = proxyTarget(element)
      element.hidden = Boolean(unavailable)
      element.disabled = Boolean(target?.disabled)
    }
    const preference = loadThemePreference(storage)
    for (const choice of scope.querySelectorAll("[data-theme-choice]")) {
      choice.setAttribute("aria-checked", String(choice.dataset.themeChoice === preference))
    }
  }

  function closeMenu({ focusTrigger = false } = {}) {
    if (!openMenu) return
    const { trigger, popup } = openMenu
    popup.hidden = true
    trigger.setAttribute("aria-expanded", "false")
    openMenu = null
    if (focusTrigger) trigger.focus()
  }

  function showMenu(trigger, { focus = "first" } = {}) {
    const popup = byId(trigger.getAttribute("aria-controls"))
    if (!popup) return
    closeMenu()
    syncProxies(popup)
    popup.hidden = false
    trigger.setAttribute("aria-expanded", "true")
    openMenu = { trigger, popup }
    const items = menuItems(popup)
    if (focus === "first") items[0]?.focus()
    else if (focus === "last") items.at(-1)?.focus()
  }

  function menubarTriggers() {
    return [...doc.querySelectorAll("#menubar [data-menu-trigger]")]
  }

  function bindMenus() {
    for (const trigger of doc.querySelectorAll("[data-menu-trigger]")) {
      trigger.addEventListener("click", () => {
        if (openMenu?.trigger === trigger) closeMenu()
        else showMenu(trigger, { focus: "none" })
      })
      trigger.addEventListener("keydown", (event) => {
        if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
          event.preventDefault()
          showMenu(trigger)
        } else if (event.key === "ArrowUp") {
          event.preventDefault()
          showMenu(trigger, { focus: "last" })
        } else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
          const triggers = menubarTriggers()
          const index = triggers.indexOf(trigger)
          if (index === -1) return
          event.preventDefault()
          const next = triggers[(index + (event.key === "ArrowRight" ? 1 : -1) + triggers.length) % triggers.length]
          next.focus()
        }
      })
      // Moving across the menubar while a menu is open switches menus, like a desktop menubar.
      trigger.addEventListener("pointerenter", () => {
        if (openMenu && openMenu.trigger !== trigger && menubarTriggers().includes(trigger)) showMenu(trigger, { focus: "none" })
      })
    }
    for (const popup of doc.querySelectorAll(".menu-popup")) {
      popup.addEventListener("keydown", (event) => {
        const items = menuItems(popup)
        const index = items.indexOf(doc.activeElement)
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault()
          const step = event.key === "ArrowDown" ? 1 : -1
          items[(index + step + items.length) % items.length]?.focus()
        } else if (event.key === "Home" || event.key === "End") {
          event.preventDefault()
          ;(event.key === "Home" ? items[0] : items.at(-1))?.focus()
        } else if (event.key === "Escape") {
          event.preventDefault()
          event.stopPropagation()
          closeMenu({ focusTrigger: true })
        } else if ((event.key === "ArrowRight" || event.key === "ArrowLeft") && openMenu) {
          const triggers = menubarTriggers()
          const at = triggers.indexOf(openMenu.trigger)
          if (at === -1) return
          event.preventDefault()
          const next = triggers[(at + (event.key === "ArrowRight" ? 1 : -1) + triggers.length) % triggers.length]
          showMenu(next)
        } else if (event.key === "Tab") {
          closeMenu()
        }
      })
    }
    doc.addEventListener("pointerdown", (event) => {
      if (!openMenu) return
      if (openMenu.popup.contains(event.target) || openMenu.trigger.contains(event.target)) return
      closeMenu()
    })
    // A menu opened by click leaves focus on its trigger, outside the popup that owns the Escape
    // handler above, so dismissing it has to work from the document as well.
    doc.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !openMenu) return
      event.preventDefault()
      closeMenu({ focusTrigger: true })
    })
  }

  // One delegated handler serves every proxy, workbench action and theme choice, wherever it sits
  // (menus, welcome screen, explorer tree, activity bar).
  function onCommandClick(event) {
    const element = event.target?.closest?.("[data-proxy], [data-workbench], [data-theme-choice], [data-activity-target]")
    // Rows wired straight to an element id (Templates…, Export, Shortcuts…) carry no data-* hook of
    // their own, so the menu closes on any row click instead of staying on top of the surface the row
    // opened. Focus only returns to the trigger when that surface is not a dialog that now owns it.
    if (openMenu?.popup.contains(event.target) && event.target.closest?.("[role^='menuitem']")) closeMenu({ focusTrigger: !doc.querySelector("dialog[open]") })
    if (!element || element.disabled) return
    if (element.dataset.proxy) {
      const { target, unavailable } = proxyTarget(element)
      if (!unavailable && !target.disabled) target.click()
    } else if (element.dataset.workbench) {
      runAction(element.dataset.workbench)
    } else if (element.dataset.themeChoice) {
      setThemePreference(element.dataset.themeChoice)
    } else if (element.dataset.activityTarget) {
      showView(element.dataset.activityTarget, { toggle: false })
    }
  }

  // --- Actions -------------------------------------------------------------------------------
  function toggleAgent() {
    byId("open-chat")?.click()
  }

  function setZen(next) {
    zen = next
    if (zen) closeMenu()
    applyLayout()
    if (!zen) byId("stage")?.focus?.({ preventScroll: true })
  }

  function runAction(action) {
    switch (action) {
      case "toggle-sidebar":
        // Leaving a maximized canvas through the sidebar toggle shows the sidebar again.
        if (maximized) {
          maximized = false
          return setSidebarCollapsed(false)
        }
        return setSidebarCollapsed(!prefs.sidebarCollapsed)
      case "toggle-bottom": return setBottomCollapsed(!bottomCollapsed)
      case "toggle-agent": return toggleAgent()
      case "toggle-properties":
        persist({ inspectorCollapsed: !prefs.inspectorCollapsed })
        return applyLayout()
      case "zen": return setZen(!zen)
      case "maximize-canvas":
        maximized = !maximized
        return applyLayout()
      case "view-settings": return showView("settings", { toggle: false })
      case "view-glossary": return showView("glossary", { toggle: false })
      case "command-palette":
        return doc.dispatchEvent(new CustomEvent("nixio:command-palette"))
      default:
        return undefined
    }
  }

  // --- Theme ---------------------------------------------------------------------------------
  function syncThemeControls() {
    const preference = loadThemePreference(storage)
    const button = byId("toggle-theme")
    if (button) {
      const label = t("ide.theme.current", { mode: t("ide.theme." + preference) })
      button.setAttribute("aria-label", label)
      button.title = label
      button.setAttribute("aria-pressed", String(root.dataset.theme === "dark"))
      button.dataset.themePreference = preference
    }
    for (const choice of doc.querySelectorAll("[data-theme-choice]")) {
      choice.setAttribute("aria-checked", String(choice.dataset.themeChoice === preference))
    }
  }

  function setThemePreference(preference) {
    const saved = saveThemePreference(preference, storage)
    applyTheme(resolveTheme(saved), doc)
    syncThemeControls()
    return saved
  }

  // --- Status bar ----------------------------------------------------------------------------
  function setText(id, text) {
    const element = byId(id)
    if (element && element.textContent !== text) element.textContent = text
    return element
  }

  function refreshStatusBar() {
    const info = projectInfo() ?? {}
    const pages = state?.pages ?? []
    const page = selectedPage()
    const index = page ? pages.indexOf(page) : -1
    setText("explorer-project-name", info.name || "")
    const project = setText("status-project", `${info.name || ""} · ${t(info.saved ? "ide.status.saved" : "ide.status.unsaved")}`)
    if (project) project.dataset.dirty = String(!info.saved)
    setText("status-page", index >= 0 ? t("ide.status.page", { current: index + 1, total: pages.length }) : t("ide.status.noPage"))
    setText("status-zoom", page ? byId("zoom-level")?.textContent ?? "" : "")
    const zoom = byId("status-zoom")
    if (zoom) zoom.hidden = !page
    const source = byId("source-language")
    const target = byId("target-language")
    const pair = [source, target].map((select) => select?.selectedOptions?.[0]?.textContent ?? select?.value ?? "")
    setText("status-lang", pair.every(Boolean) ? `${pair[0]} → ${pair[1]}` : "")
    setText("status-ai-text", t(state?.translating ? "ide.status.aiBusy" : "ide.status.aiIdle"))
    const ai = byId("status-ai")
    if (ai) {
      ai.dataset.busy = String(Boolean(state?.translating))
      ai.setAttribute("aria-pressed", String(agentOpen()))
    }
    const summary = summarizePageStatuses(pages, { signature: translationSignature(), openIssuesFor: openIssues })
    setText("status-errors", String(summary.errors))
    setText("status-warnings", String(summary.warnings))
    const problemsButton = byId("status-problems")
    if (problemsButton) {
      const label = t("ide.status.problems", { errors: summary.errors, warnings: summary.warnings })
      problemsButton.setAttribute("aria-label", label)
      problemsButton.title = label
      problemsButton.dataset.state = summary.errors ? "error" : summary.warnings ? "warning" : "clean"
    }
    const tasks = byId("status-tasks")
    if (tasks) {
      tasks.hidden = tasksActive === 0
      tasks.textContent = t("ide.status.tasks", { count: tasksActive })
    }
    const count = byId("bottom-tasks-count")
    if (count) {
      count.hidden = tasksActive === 0
      count.textContent = String(tasksActive)
    }
  }

  // --- Editor tabs ---------------------------------------------------------------------------
  function pageById(id) {
    return state?.pages?.find((page) => page.id === id) ?? null
  }

  function saveTabs(next) {
    const strip = byId("editor-tabs")
    const focused = doc.activeElement?.closest?.("#editor-tabs") ? doc.activeElement.dataset.focusKey : null
    const restoreFocus = strip?.contains(doc.activeElement) || tabMenu?.contains(doc.activeElement)
    tabs = writeTabs(state?.projectId, next, storage)
    tabsSignature = ""
    // Reconciliation represents the displayed page, so change it before rendering a closed tab set.
    const page = pageById(tabs.active)
    if ((selectedPage() ?? null) !== page) selectPage(page)
    renderTabs()
    if (restoreFocus) {
      const target = (focused ? strip?.querySelector(`[data-focus-key="${focused}"]`) : null)
        ?? strip?.querySelector("[aria-selected=\"true\"]")
        ?? byId("empty-add-images")
      target?.focus?.({ preventScroll: true })
    }
  }

  function activateTab(id) {
    const page = pageById(id)
    if (!page) return
    tabs = writeTabs(state?.projectId, openTab(tabs, id), storage)
    if (selectedPage() !== page) selectPage(page)
    else renderTabs()
  }

  function closeTabById(id) {
    saveTabs(closeTab(tabs, id))
  }

  let tabMenu = null

  function showTabMenu(id, x, y) {
    if (!tabMenu) {
      tabMenu = doc.createElement("div")
      tabMenu.className = "menu-popup context-menu"
      tabMenu.setAttribute("role", "menu")
      tabMenu.id = "tab-context-menu"
      tabMenu.hidden = true
      doc.body.append(tabMenu)
      tabMenu.addEventListener("keydown", (event) => {
        const items = menuItems(tabMenu)
        const index = items.indexOf(doc.activeElement)
        if (event.key === "Escape") {
          event.preventDefault()
          tabMenu.hidden = true
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault()
          items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus()
        }
      })
      doc.addEventListener("pointerdown", (event) => {
        if (!tabMenu.hidden && !tabMenu.contains(event.target)) tabMenu.hidden = true
      })
    }
    const entries = [
      ["ide.tabs.close", () => closeTabById(id)],
      ["ide.tabs.closeOthers", () => saveTabs(closeOtherTabs(tabs, id))],
      ["ide.tabs.closeRight", () => saveTabs(closeTabsToRight(tabs, id))],
    ]
    tabMenu.replaceChildren(...entries.map(([key, run]) => {
      const item = doc.createElement("button")
      item.type = "button"
      item.className = "menu-item"
      item.setAttribute("role", "menuitem")
      item.textContent = t(key)
      item.onclick = () => {
        tabMenu.hidden = true
        run()
      }
      return item
    }))
    tabMenu.style.left = x + "px"
    tabMenu.style.top = y + "px"
    tabMenu.hidden = false
    menuItems(tabMenu)[0]?.focus()
  }

  let dragTab = null

  function tabElement(id, info) {
    const page = pageById(id)
    const wrapper = doc.createElement("div")
    wrapper.className = "editor-tab"
    wrapper.setAttribute("role", "presentation")
    wrapper.dataset.pageId = id
    wrapper.draggable = true
    const active = tabs.active === id
    if (active) wrapper.dataset.active = "true"
    const main = doc.createElement("button")
    main.type = "button"
    main.className = "editor-tab-main"
    main.setAttribute("role", "tab")
    main.setAttribute("aria-selected", String(active))
    main.tabIndex = active ? 0 : -1
    main.dataset.focusKey = "tab:" + id
    main.title = page.name
    main.append(icon(doc, PATHS.page))
    const name = doc.createElement("span")
    name.className = "editor-tab-name"
    name.textContent = page.name
    main.append(name)
    if (active && !info.saved) {
      const dot = doc.createElement("span")
      dot.className = "editor-tab-dirty"
      dot.title = t("ide.tabs.unsaved")
      dot.setAttribute("role", "img")
      dot.setAttribute("aria-label", t("ide.tabs.unsaved"))
      main.append(dot)
    }
    main.onclick = () => activateTab(id)
    main.addEventListener("keydown", (event) => {
      const ids = tabs.open
      const at = ids.indexOf(id)
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault()
        const next = ids[(at + (event.key === "ArrowRight" ? 1 : -1) + ids.length) % ids.length]
        byId("editor-tabs")?.querySelector(`[data-page-id="${next}"] .editor-tab-main`)?.focus()
      } else if (event.key === "Delete") {
        event.preventDefault()
        closeTabById(id)
      } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        event.preventDefault()
        const rect = main.getBoundingClientRect()
        showTabMenu(id, rect.left, rect.bottom)
      }
    })
    const close = doc.createElement("button")
    close.type = "button"
    close.className = "editor-tab-close"
    close.tabIndex = -1
    close.setAttribute("aria-label", t("ide.tabs.closeNamed", { name: page.name }))
    close.title = t("ide.tabs.close")
    close.append(icon(doc, PATHS.close))
    close.onclick = (event) => {
      event.stopPropagation()
      closeTabById(id)
    }
    wrapper.append(main, close)
    wrapper.addEventListener("auxclick", (event) => {
      if (event.button !== 1) return
      event.preventDefault()
      closeTabById(id)
    })
    wrapper.addEventListener("contextmenu", (event) => {
      event.preventDefault()
      showTabMenu(id, event.clientX, event.clientY)
    })
    wrapper.addEventListener("dragstart", (event) => {
      dragTab = id
      event.dataTransfer?.setData?.("text/plain", page.name)
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "move"
    })
    wrapper.addEventListener("dragover", (event) => {
      if (!dragTab) return
      event.preventDefault()
    })
    wrapper.addEventListener("drop", (event) => {
      if (!dragTab || dragTab === id) return
      event.preventDefault()
      saveTabs(moveTab(tabs, dragTab, tabs.open.indexOf(id)))
      dragTab = null
    })
    wrapper.addEventListener("dragend", () => {
      dragTab = null
    })
    return wrapper
  }

  function renderTabs() {
    const strip = byId("editor-tabs")
    if (!strip || !state) return
    if (tabsProject !== state.projectId) {
      tabsProject = state.projectId
      tabs = readTabs(state.projectId, storage)
    }
    const current = selectedPage()
    const next = reconcileTabs(tabs, state.pages.map((page) => page.id), current?.id ?? null)
    if (JSON.stringify(next) !== JSON.stringify(tabs)) tabs = writeTabs(state.projectId, next, storage)
    const info = projectInfo() ?? {}
    const signature = JSON.stringify([tabs, info.saved, tabs.open.map((id) => pageById(id)?.name)])
    if (signature === tabsSignature) return
    tabsSignature = signature
    const focused = doc.activeElement?.closest?.("#editor-tabs") ? doc.activeElement?.dataset?.focusKey : null
    strip.replaceChildren(...tabs.open.map((id) => tabElement(id, info)))
    if (focused) strip.querySelector(`[data-focus-key="${focused}"]`)?.focus?.()
    strip.querySelector("[data-active='true']")?.scrollIntoView?.({ block: "nearest", inline: "nearest" })
  }

  // --- Explorer ------------------------------------------------------------------------------
  function pageStatus(page) {
    // A page with an open QA finding needs review even when its translation job is finished.
    const status = derivePageStatus(page, {
      signature: translationSignature(),
      openIssues: openIssues?.(page) ?? 0,
    })
    return { status, label: t("ide.pageStatus." + status) }
  }

  function applyPageFilter() {
    const list = byId("pages")
    const filter = byId("page-filter")
    if (!list) return
    list.dataset.mode = prefs.explorerMode
    const query = String(filter?.value ?? "").trim().toLocaleLowerCase()
    let shown = 0
    for (const row of list.children ?? []) {
      const name = String(row.dataset?.pageName ?? "").toLocaleLowerCase()
      row.hidden = Boolean(query) && !name.includes(query)
      if (!row.hidden) shown++
    }
    const empty = byId("page-filter-empty")
    if (empty) empty.hidden = !query || shown > 0
  }

  function syncExplorerMode() {
    const button = byId("explorer-mode")
    button?.setAttribute("aria-pressed", String(prefs.explorerMode === "thumbs"))
    applyPageFilter()
  }

  // --- Shortcuts -----------------------------------------------------------------------------
  let chord = 0

  function onKeydown(event) {
    if (event.defaultPrevented) return
    if (doc.querySelector("dialog[open]")) return
    const mod = event.ctrlKey || event.metaKey
    const key = String(event.key ?? "").toLowerCase()
    if (chord && Date.now() - chord < 1500 && !mod && key === "z") {
      chord = 0
      event.preventDefault()
      return setZen(!zen)
    }
    chord = 0
    if (!mod || event.altKey) return
    if (!event.shiftKey) {
      if (key === "b") {
        event.preventDefault()
        return runAction("toggle-sidebar")
      }
      if (key === "j") {
        event.preventDefault()
        return runAction("toggle-bottom")
      }
      if (key === "i") {
        event.preventDefault()
        return toggleAgent()
      }
      if (key === "k") {
        event.preventDefault()
        chord = Date.now()
        return undefined
      }
      if (key === "o") {
        event.preventDefault()
        return byId("open-project")?.click()
      }
      if (key === "s") {
        event.preventDefault()
        const save = byId("save-project")
        if (save && !save.disabled) save.click()
        return undefined
      }
      return undefined
    }
    if (key === "e") {
      event.preventDefault()
      return showView("explorer", { toggle: false })
    }
    if (key === "m") {
      event.preventDefault()
      return toggleBottomTab("problems")
    }
    return undefined
  }

  // --- Wiring --------------------------------------------------------------------------------
  for (const [id, config] of Object.entries(sashes)) bindSash(id, config)
  bindMenus()
  doc.addEventListener("click", onCommandClick)
  doc.addEventListener("keydown", onKeydown)
  // Escape closes the focused transient view before the Agent or canvas can consume it.
  doc.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || openMenu || isEditable(event.target)) return
    if (doc.querySelector("dialog[open]")) return
    const inQueue = byId("queue-section")?.contains(event.target)
    const narrowSidebar = viewportWidth() <= 1020 && sidebar?.contains(event.target)
    if (!zen && !inQueue && !narrowSidebar) return
    event.preventDefault()
    event.stopPropagation()
    if (zen) {
      setZen(false)
    } else {
      const previous = inQueue ? unplacedReturn : null
      unplacedReturn = null
      if (previous) {
        persist({ sidebarView: previous.view, sidebarCollapsed: previous.collapsed })
        applyLayout()
      } else {
        setSidebarCollapsed(true)
      }
      const origin = previous?.origin
      const trigger = origin?.isConnected && !origin.hidden ? origin : byId("toggle-sidebar")
      trigger?.focus({ preventScroll: true })
    }
  }, true)

  byId("open-unplaced")?.addEventListener("click", (event) => showUnplaced(event.currentTarget))
  for (const item of doc.querySelectorAll("[data-activity]")) {
    item.addEventListener("click", () => showView(item.dataset.activity))
  }
  for (const item of doc.querySelectorAll("[data-activity-bottom]")) {
    item.addEventListener("click", () => toggleBottomTab(item.dataset.activityBottom))
  }
  for (const tab of doc.querySelectorAll("[data-bottom-tab]")) {
    tab.addEventListener("click", () => setBottomTab(tab.dataset.bottomTab))
    tab.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return
      event.preventDefault()
      const at = BOTTOM_TABS.indexOf(tab.dataset.bottomTab)
      const next = BOTTOM_TABS[(at + (event.key === "ArrowRight" ? 1 : -1) + BOTTOM_TABS.length) % BOTTOM_TABS.length]
      setBottomTab(next)
      byId("bottom-tab-" + next)?.focus()
    })
  }
  byId("toggle-sidebar")?.addEventListener("click", () => runAction("toggle-sidebar"))
  byId("toggle-bottom-panel")?.addEventListener("click", () => runAction("toggle-bottom"))
  byId("bottom-panel-close")?.addEventListener("click", () => setBottomCollapsed(true))
  byId("toggle-inspector")?.addEventListener("click", () => runAction("toggle-properties"))
  byId("toggle-theme")?.addEventListener("click", () => setThemePreference(nextThemePreference(loadThemePreference(storage))))
  byId("command-center")?.addEventListener("click", () => runAction("command-palette"))
  byId("zen-exit")?.addEventListener("click", () => setZen(false))
  byId("problems-refresh")?.addEventListener("click", runProblems)
  byId("status-problems")?.addEventListener("click", () => revealBottom("problems"))
  byId("status-tasks")?.addEventListener("click", () => revealBottom("tasks"))
  byId("status-ai")?.addEventListener("click", toggleAgent)
  byId("status-lang")?.addEventListener("click", () => showView("translate", { toggle: false }))
  byId("status-zoom")?.addEventListener("click", () => byId("fit-page")?.click())
  byId("explorer-mode")?.addEventListener("click", () => {
    persist({ explorerMode: prefs.explorerMode === "thumbs" ? "list" : "thumbs" })
    syncExplorerMode()
  })
  byId("page-filter")?.addEventListener("input", applyPageFilter)

  const welcome = byId("canvas-empty")
  if (welcome && importFiles) {
    welcome.addEventListener("dragover", (event) => {
      event.preventDefault()
      welcome.dataset.dragging = "true"
    })
    welcome.addEventListener("dragleave", () => {
      delete welcome.dataset.dragging
    })
    welcome.addEventListener("drop", (event) => {
      event.preventDefault()
      delete welcome.dataset.dragging
      const files = [...(event.dataTransfer?.files ?? [])]
      if (files.length) importFiles(files)
    })
  }

  doc.addEventListener("nixio:workbench", (event) => {
    if (!WORKBENCH_ACTIONS.includes(event.detail?.action)) return
    event.preventDefault()
    runAction(event.detail.action)
  })
  doc.addEventListener("nixio:theme", (event) => {
    const mode = event.detail?.mode
    if (!["dark", "light", "system"].includes(mode)) return
    event.preventDefault()
    setThemePreference(mode)
  })
  root.dataset.workbenchActions = WORKBENCH_ACTIONS.join(" ")

  // The agent panel opens and closes itself (src/controllers/chat.js); the shell follows its
  // hidden attribute to re-flow the dock and remember the choice.
  if (chatPanel && typeof globalThis.MutationObserver === "function") {
    new globalThis.MutationObserver(() => {
      persist({ agentOpen: agentOpen() })
      applyLayout()
      refreshStatusBar()
    }).observe(chatPanel, { attributes: true, attributeFilter: ["hidden"] })
  }
  const zoomLevel = byId("zoom-level")
  if (zoomLevel && typeof globalThis.MutationObserver === "function") {
    new globalThis.MutationObserver(() => setText("status-zoom", zoomLevel.textContent)).observe(zoomLevel, { childList: true, characterData: true, subtree: true })
  }

  let resizeFrame = 0
  win?.addEventListener?.("resize", () => {
    if (resizeFrame) return
    resizeFrame = (win.requestAnimationFrame ?? globalThis.requestAnimationFrame)(() => {
      resizeFrame = 0
      applyLayout()
    })
  })
  win?.addEventListener?.("hashchange", syncButtons)

  watchSystemTheme(() => {
    if (loadThemePreference(storage) === "system") setThemePreference("system")
  }, win?.matchMedia?.bind?.(win) ?? globalThis.matchMedia)

  applyTheme(resolveTheme(loadThemePreference(storage)), doc)
  syncThemeControls()
  applyLayout()
  syncExplorerMode()
  renderProblems()
  syncProxies()
  if (prefs.agentOpen && !agentOpen() && viewportWidth() >= AGENT_OVERLAY_BELOW) openAgent()

  return {
    refresh() {
      refreshStatusBar()
      renderTabs()
      syncProxies()
    },
    refreshUnplaced,
    refreshProblems: runProblems,
    refreshLocale() {
      syncThemeControls()
      refreshUnplaced()
      tabsSignature = ""
      renderTabs()
      if (problems) runProblems()
      else renderProblems()
      refreshStatusBar()
    },
    renderTabs,
    applyPageFilter,
    pageStatus,
    revealBottom,
    // The history panel opened from its toolbar button or shortcut shows up in the bottom panel.
    onHistoryToggle(open) {
      if (open) revealBottom("history", { fromHistory: true })
      else if (!bottomCollapsed && prefs.bottomTab === "history") setBottomCollapsed(true, { fromHistory: true })
    },
    onTasks(active) {
      const started = active > tasksActive
      tasksActive = active
      if (started && shouldAutoOpenBottom({ viewportHeight: viewportHeight(), collapsed: bottomCollapsed, dismissedThisSession: bottomDismissed })) {
        revealBottom("tasks")
      }
      refreshStatusBar()
    },
    runAction,
    setThemePreference,
    get layout() {
      return layout
    },
  }
}
