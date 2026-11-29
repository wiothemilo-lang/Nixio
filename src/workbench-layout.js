// Pure layout math for the IDE workbench: panel sizes, collapse rules and the keyboard steps of the
// splitters. The controller in src/controllers/workbench.js owns the DOM; everything here is plain
// data so the clamping and the small-screen rules can be tested without a browser.

export const WORKBENCH_BOUNDS = Object.freeze({
  activityWidth: 40,
  sidebarMin: 200,
  sidebarMax: 520,
  sidebarDefault: 264,
  agentMin: 300,
  agentMax: 720,
  agentDefault: 380,
  bottomMin: 120,
  bottomMax: 640,
  bottomDefault: 220,
  propertiesMin: 120,
  propertiesMax: 900,
  propertiesDefault: 340,
  // The canvas keeps at least this much width before docked panels start to shrink.
  canvasMin: 420,
})

// Below this window width the agent stops docking beside the canvas and floats over it instead, so
// a 1366×768 laptop keeps the page legible while the agent stays one toggle away.
export const AGENT_OVERLAY_BELOW = 1200
// The bottom panel never opens by itself on short screens: a 720px-tall window has no height to
// spare for a panel the user did not ask for.
export const BOTTOM_AUTO_OPEN_MIN_HEIGHT = 820

export const SIDEBAR_VIEWS = Object.freeze(["explorer", "translate", "glossary", "properties", "settings"])
export const BOTTOM_TABS = Object.freeze(["tasks", "problems", "history"])
export const EXPLORER_MODES = Object.freeze(["list", "thumbs"])

export function clampSize(value, min, max, fallback = min) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, Math.round(num)))
}

export function pickOption(value, options, fallback = options[0]) {
  return options.includes(value) ? value : fallback
}

// One arrow press moves a splitter 8px, Shift makes it 32px; Home/End jump to the bounds. Arrow keys
// across the splitter's axis are ignored so they keep scrolling whatever sits around it.
export function sashKeyDelta(key, { shift = false, orientation = "vertical" } = {}) {
  const step = shift ? 32 : 8
  if (orientation === "vertical") {
    if (key === "ArrowLeft") return -step
    if (key === "ArrowRight") return step
  } else {
    if (key === "ArrowUp") return -step
    if (key === "ArrowDown") return step
  }
  if (key === "Home") return -Infinity
  if (key === "End") return Infinity
  return 0
}

// A splitter that grows the panel when dragged towards the canvas uses direction 1 (left sidebar),
// one that grows it when dragged away from the canvas uses -1 (agent on the right, bottom panel).
export function resizePanel(size, delta, { min, max, direction = 1 }) {
  if (delta === Infinity || delta === -Infinity) {
    return (delta * direction) > 0 ? max : min
  }
  return clampSize(size + delta * direction, min, max, size)
}

// Decides how the visible panels share the window width. Docked panels shrink (never below their
// minimum) before the canvas drops under canvasMin; below AGENT_OVERLAY_BELOW the agent floats.
export function fitWorkbench({
  viewportWidth,
  sidebarWidth = WORKBENCH_BOUNDS.sidebarDefault,
  agentWidth = WORKBENCH_BOUNDS.agentDefault,
  sidebarOpen = true,
  agentOpen = false,
  zen = false,
} = {}) {
  const width = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440
  const b = WORKBENCH_BOUNDS
  let sidebar = clampSize(sidebarWidth, b.sidebarMin, b.sidebarMax, b.sidebarDefault)
  let agent = clampSize(agentWidth, b.agentMin, b.agentMax, b.agentDefault)
  if (zen) return { sidebarWidth: sidebar, agentWidth: agent, agentMode: "overlay", canvasWidth: width }
  const agentMode = width < AGENT_OVERLAY_BELOW ? "overlay" : "dock"
  const chrome = b.activityWidth
  const docked = () => chrome + (sidebarOpen ? sidebar : 0) + (agentOpen && agentMode === "dock" ? agent : 0)
  let overflow = docked() + b.canvasMin - width
  if (overflow > 0 && agentOpen && agentMode === "dock") {
    const give = Math.min(overflow, agent - b.agentMin)
    agent -= give
    overflow -= give
  }
  if (overflow > 0 && sidebarOpen) {
    const give = Math.min(overflow, sidebar - b.sidebarMin)
    sidebar -= give
    overflow -= give
  }
  if (agentMode === "overlay") agent = Math.min(agent, Math.max(b.agentMin, width - 48))
  return { sidebarWidth: sidebar, agentWidth: agent, agentMode, canvasWidth: Math.max(0, width - docked()) }
}

// The properties pane shares the sidebar height with the active view; it keeps a minimum for both.
export function fitPropertiesHeight(height, sidebarHeight) {
  const b = WORKBENCH_BOUNDS
  const available = Number.isFinite(sidebarHeight) && sidebarHeight > 0 ? sidebarHeight : 800
  const max = Math.max(b.propertiesMin, Math.min(b.propertiesMax, available - 140))
  return clampSize(height, b.propertiesMin, max, Math.min(b.propertiesDefault, max))
}

export function fitBottomHeight(height, editorHeight) {
  const b = WORKBENCH_BOUNDS
  const available = Number.isFinite(editorHeight) && editorHeight > 0 ? editorHeight : 900
  const max = Math.max(b.bottomMin, Math.min(b.bottomMax, Math.round(available * 0.6)))
  return clampSize(height, b.bottomMin, max, Math.min(b.bottomDefault, max))
}

// Background work may reveal the bottom panel, but only on a tall window and only while the user
// has not hidden it on purpose during this session.
export function shouldAutoOpenBottom({ viewportHeight, collapsed, dismissedThisSession = false } = {}) {
  if (!collapsed || dismissedThisSession) return false
  return Number(viewportHeight) >= BOTTOM_AUTO_OPEN_MIN_HEIGHT
}

// Clicking the active activity-bar item collapses the sidebar; clicking another one switches the
// view and always reveals the sidebar.
export function activateView({ sidebarView, sidebarCollapsed }, next) {
  const target = pickOption(next, SIDEBAR_VIEWS, sidebarView)
  if (target === sidebarView && !sidebarCollapsed) return { sidebarView, sidebarCollapsed: true }
  return { sidebarView: target, sidebarCollapsed: false }
}
