import { BOTTOM_TABS, EXPLORER_MODES, SIDEBAR_VIEWS, WORKBENCH_BOUNDS, clampSize, pickOption } from "./workbench-layout.js"

export const WORKSPACE_PREFS_KEY = "nixio-workspace-ui-v1"

// inspectorWidth predates the IDE shell, where properties share the sidebar column; it is still
// normalized so a stored value round-trips for builds that read it.
export const WORKSPACE_BOUNDS = Object.freeze({
  sidebarMin: WORKBENCH_BOUNDS.sidebarMin,
  sidebarMax: WORKBENCH_BOUNDS.sidebarMax,
  sidebarDefault: WORKBENCH_BOUNDS.sidebarDefault,
  inspectorMin: 268,
  inspectorMax: 420,
  inspectorDefault: 304,
})

const NAVIGATION_TOOLS = new Set(["text", "pan"])
const DETECTION_TOOLS = new Set(["bubble", "region", "erase", "restore", "wand"])
const RETOUCH_TOOLS = new Set(["paint", "clone", "inpaint", "retouch-erase", "eyedropper"])
const BRUSH_TOOLS = new Set(["erase", "restore", "paint", "clone", "inpaint", "retouch-erase"])
const SOFTNESS_TOOLS = new Set(["paint", "clone", "retouch-erase"])

function clampInt(value, min, max, fallback) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, Math.round(num)))
}

export function defaultWorkspacePrefs() {
  const b = WORKBENCH_BOUNDS
  return {
    sidebarCollapsed: false,
    inspectorCollapsed: false,
    chatWide: false,
    sidebarWidth: WORKSPACE_BOUNDS.sidebarDefault,
    inspectorWidth: WORKSPACE_BOUNDS.inspectorDefault,
    sidebarView: SIDEBAR_VIEWS[0],
    // The bottom panel starts collapsed: the canvas owns the height until a task needs the panel.
    bottomCollapsed: true,
    bottomTab: BOTTOM_TABS[0],
    bottomHeight: b.bottomDefault,
    agentOpen: false,
    agentWidth: b.agentDefault,
    propertiesHeight: b.propertiesDefault,
    explorerMode: EXPLORER_MODES[0],
  }
}

export function normalizeWorkspacePrefs(raw) {
  const defaults = defaultWorkspacePrefs()
  if (!raw || typeof raw !== "object") return defaults
  const b = WORKBENCH_BOUNDS
  return {
    sidebarCollapsed: Boolean(raw.sidebarCollapsed),
    inspectorCollapsed: Boolean(raw.inspectorCollapsed),
    chatWide: Boolean(raw.chatWide),
    sidebarWidth: clampInt(raw.sidebarWidth, WORKSPACE_BOUNDS.sidebarMin, WORKSPACE_BOUNDS.sidebarMax, defaults.sidebarWidth),
    inspectorWidth: clampInt(raw.inspectorWidth, WORKSPACE_BOUNDS.inspectorMin, WORKSPACE_BOUNDS.inspectorMax, defaults.inspectorWidth),
    sidebarView: pickOption(raw.sidebarView, SIDEBAR_VIEWS, defaults.sidebarView),
    bottomCollapsed: raw.bottomCollapsed === undefined ? defaults.bottomCollapsed : Boolean(raw.bottomCollapsed),
    bottomTab: pickOption(raw.bottomTab, BOTTOM_TABS, defaults.bottomTab),
    bottomHeight: clampSize(raw.bottomHeight, b.bottomMin, b.bottomMax, defaults.bottomHeight),
    agentOpen: Boolean(raw.agentOpen),
    agentWidth: clampSize(raw.agentWidth, b.agentMin, b.agentMax, defaults.agentWidth),
    propertiesHeight: clampSize(raw.propertiesHeight, b.propertiesMin, b.propertiesMax, defaults.propertiesHeight),
    explorerMode: pickOption(raw.explorerMode, EXPLORER_MODES, defaults.explorerMode),
  }
}

export function readWorkspacePrefs(storage = globalThis.localStorage) {
  if (!storage?.getItem) return defaultWorkspacePrefs()
  try {
    const raw = storage.getItem(WORKSPACE_PREFS_KEY)
    if (!raw) return defaultWorkspacePrefs()
    return normalizeWorkspacePrefs(JSON.parse(raw))
  } catch {
    return defaultWorkspacePrefs()
  }
}

export function writeWorkspacePrefs(prefs, storage = globalThis.localStorage) {
  const normalized = normalizeWorkspacePrefs(prefs)
  if (!storage?.setItem) return normalized
  try {
    storage.setItem(WORKSPACE_PREFS_KEY, JSON.stringify(normalized))
  } catch {
    // Private browsing or storage quota errors must never break editing.
  }
  return normalized
}

export function activeToolProfile(tool) {
  const id = String(tool || "text")
  const group = NAVIGATION_TOOLS.has(id)
    ? "navigation"
    : DETECTION_TOOLS.has(id)
      ? "detection"
      : RETOUCH_TOOLS.has(id)
        ? "retouch"
        : "navigation"
  const showBrush = BRUSH_TOOLS.has(id)
  const showColor = id === "paint" || id === "eyedropper"
  const showOpacity = id === "paint" || id === "clone"
  const showSoftness = SOFTNESS_TOOLS.has(id)
  const showCloneHint = id === "clone"
  return {
    tool: id,
    group,
    showBrush,
    showColor,
    showOpacity,
    showSoftness,
    showCloneHint,
    hasBrushOptions: showBrush || showColor || showOpacity || showSoftness || showCloneHint,
  }
}

export function summarizeChatConfig({
  allowEdits = false,
  reviewChanges = false,
  planMode = false,
  allowWeb = false,
} = {}) {
  const badges = []
  if (planMode) badges.push("plan")
  if (allowEdits) badges.push(reviewChanges ? "edits-review" : "edits-direct")
  else badges.push("readonly")
  if (allowWeb) badges.push("web")
  return badges
}

export function deriveQaRowMeta(finding, decision) {
  const severity = finding?.severity === "error" || finding?.severity === "warning" || finding?.severity === "info"
    ? finding.severity
    : "info"
  const state = decision?.state || "open"
  const resolved = state !== "open"
  return { severity, state, resolved }
}
