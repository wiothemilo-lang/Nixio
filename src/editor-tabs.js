// Editor tabs are a view preference, not project data: the open set and its order live in
// localStorage per project id, so a .khungthoai file never changes because a tab was closed.

export const EDITOR_TABS_KEY = "nixio-editor-tabs-v1"
// A chapter holds at most 50 pages; the tab strip keeps the most recent dozen so it stays scannable.
export const editorTabLimit = 12
// Only a handful of projects keep their tab sets; the oldest entry is dropped first.
const projectLimit = 20

export function emptyTabs() {
  return { open: [], active: null }
}

export function normalizeTabs(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.open)) return emptyTabs()
  const open = [...new Set(raw.open.filter((id) => typeof id === "string" && id))].slice(-editorTabLimit)
  const active = open.includes(raw.active) ? raw.active : open.at(-1) ?? null
  return { open, active }
}

// Opening an already open page only activates it, so the strip order is the user's, not the
// navigation history. A new page lands right after the active tab, like an IDE.
export function openTab(tabs, id) {
  const current = normalizeTabs(tabs)
  if (typeof id !== "string" || !id) return current
  if (current.open.includes(id)) return { ...current, active: id }
  const at = current.active ? current.open.indexOf(current.active) + 1 : current.open.length
  const open = [...current.open.slice(0, at), id, ...current.open.slice(at)]
  // Past the limit the tab farthest from the new one goes, never the one just opened.
  while (open.length > editorTabLimit) {
    const index = open.indexOf(id) < open.length / 2 ? open.length - 1 : 0
    open.splice(index, 1)
  }
  return { open, active: id }
}

// Closing the active tab activates its right neighbour, or the left one at the end of the strip.
export function closeTab(tabs, id) {
  const current = normalizeTabs(tabs)
  const index = current.open.indexOf(id)
  if (index === -1) return current
  const open = current.open.filter((tab) => tab !== id)
  if (current.active !== id) return { open, active: current.active }
  return { open, active: open[Math.min(index, open.length - 1)] ?? null }
}

export function closeOtherTabs(tabs, id) {
  const current = normalizeTabs(tabs)
  if (!current.open.includes(id)) return current
  return { open: [id], active: id }
}

export function closeTabsToRight(tabs, id) {
  const current = normalizeTabs(tabs)
  const index = current.open.indexOf(id)
  if (index === -1) return current
  const open = current.open.slice(0, index + 1)
  return { open, active: open.includes(current.active) ? current.active : id }
}

export function moveTab(tabs, id, toIndex) {
  const current = normalizeTabs(tabs)
  const from = current.open.indexOf(id)
  if (from === -1) return current
  const open = current.open.filter((tab) => tab !== id)
  const target = Math.max(0, Math.min(open.length, Math.round(Number(toIndex) || 0)))
  open.splice(target, 0, id)
  return { open, active: current.active }
}

// Pages can disappear under the strip (delete, undo, project switch); their tabs go with them and
// the page on screen is always represented.
export function reconcileTabs(tabs, pageIds, currentId = null) {
  const known = new Set(pageIds)
  const current = normalizeTabs(tabs)
  let next = { open: current.open.filter((id) => known.has(id)), active: known.has(current.active) ? current.active : null }
  if (currentId && known.has(currentId)) next = openTab(next, currentId)
  else if (!next.active) next = { ...next, active: next.open.at(-1) ?? null }
  return next
}

function readAll(storage) {
  try {
    const raw = storage?.getItem?.(EDITOR_TABS_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function readTabs(projectId, storage = globalThis.localStorage) {
  if (!projectId) return emptyTabs()
  return normalizeTabs(readAll(storage)[projectId])
}

export function writeTabs(projectId, tabs, storage = globalThis.localStorage) {
  const normalized = normalizeTabs(tabs)
  if (!projectId || !storage?.setItem) return normalized
  const all = readAll(storage)
  delete all[projectId]
  all[projectId] = normalized
  const ids = Object.keys(all)
  for (const old of ids.slice(0, Math.max(0, ids.length - projectLimit))) delete all[old]
  try {
    storage.setItem(EDITOR_TABS_KEY, JSON.stringify(all))
  } catch {
    // Storage quota or private mode: tabs simply do not survive a reload.
  }
  return normalized
}
