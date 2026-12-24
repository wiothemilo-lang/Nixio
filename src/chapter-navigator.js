// E05: Real chapter navigator — non-destructive filtering/search, virtualized thumbnail windowing
// for 50+ pages, keyboard range multi-select, and jump-to-next-unresolved without mutating page order.

import { normalizedSearch } from "./io.js"

export const NAVIGATOR_FILTERS = Object.freeze(["all", "unresolved", "qa", "draft", "done"])

export function classifyPageNavStatus(page, statusMeta = null) {
  if (!page) return "draft"
  if (statusMeta?.hasBlockers || statusMeta?.hasQaIssues || (page?.unplaced?.length ?? 0) > 0) {
    return "qa"
  }
  if (page.image && !((page.image.naturalWidth || page.image.width || 0) > 0)) return "draft"
  if (!page?.boxes?.length) return "draft"
  const jobState = page.translationJob?.state
  if (jobState === "error" || jobState === "pending" || jobState === "running") return "draft"
  return "done"
}

export function isPageUnresolved(page, statusMeta = null) {
  const status = classifyPageNavStatus(page, statusMeta)
  return status === "qa" || status === "draft"
}

/**
 * Filters pages by name, 1-based page number, or status without mutating the underlying pages array.
 * Returns view entries carrying both original `pageIndex` (1-based) and `page`.
 */
export function filterNavigatorPages(pages = [], { query = "", statusFilter = "all", statusByPageId = null } = {}) {
  const list = Array.isArray(pages) ? pages : []
  const cleanQuery = normalizedSearch(String(query ?? "")).trim()
  const numericQuery = /^\d+$/.test(cleanQuery) ? Number(cleanQuery) : null
  const filter = NAVIGATOR_FILTERS.includes(statusFilter) ? statusFilter : "all"

  const result = []
  for (let i = 0; i < list.length; i++) {
    const page = list[i]
    if (!page) continue
    const pageIndex = i + 1
    const meta = statusByPageId?.get?.(page.id) ?? statusByPageId?.[page.id] ?? null
    const navStatus = classifyPageNavStatus(page, meta)
    const unresolved = isPageUnresolved(page, meta)

    if (filter === "unresolved" && !unresolved) continue
    if (filter !== "all" && filter !== "unresolved" && navStatus !== filter) continue

    if (cleanQuery) {
      const nameMatch = normalizedSearch(page.name ?? "").includes(cleanQuery)
      const indexMatch = numericQuery !== null && pageIndex === numericQuery
      const statusMatch = normalizedSearch(navStatus).includes(cleanQuery)
      if (!nameMatch && !indexMatch && !statusMatch) continue
    }

    result.push({
      page,
      pageId: page.id,
      pageIndex,
      name: page.name ?? "",
      navStatus,
      unresolved,
      boxCount: page.boxes?.length ?? 0,
      unplacedCount: page.unplaced?.length ?? 0,
    })
  }
  return result
}

/**
 * Computes a bounded virtualized slice for rendering 50+ thumbnail rows smoothly.
 */
export function virtualWindow(totalCount, { scrollTop = 0, viewportHeight = 480, itemHeight = 52, overscan = 4 } = {}) {
  const count = Math.max(0, Math.trunc(totalCount) || 0)
  if (count === 0) return { start: 0, end: 0, totalHeight: 0, offsetTop: 0 }
  const rowH = Math.max(16, Number(itemHeight) || 52)
  const viewH = Math.max(rowH, Number(viewportHeight) || 480)
  const top = Math.max(0, Number(scrollTop) || 0)
  const pad = Math.max(0, Math.trunc(overscan) || 0)
  const firstVisible = Math.floor(top / rowH)
  const start = Math.max(0, firstVisible - pad)
  const end = Math.min(count, Math.ceil((top + viewH) / rowH) + pad)
  return {
    start,
    end,
    totalHeight: count * rowH,
    offsetTop: start * rowH,
  }
}

/**
 * Finds the next unresolved page wrapping around from `currentPageId`.
 */
export function findNextUnresolvedPage(pages = [], currentPageId = null, statusByPageId = null) {
  const list = Array.isArray(pages) ? pages : []
  if (!list.length) return null
  const startIdx = list.findIndex((p) => p?.id === currentPageId)
  for (let offset = 1; offset <= list.length; offset++) {
    const idx = (Math.max(-1, startIdx) + offset) % list.length
    const page = list[idx]
    if (!page) continue
    const meta = statusByPageId?.get?.(page.id) ?? statusByPageId?.[page.id] ?? null
    const status = classifyPageNavStatus(page, meta)
    if (status === "qa" || status === "draft") return { page, pageIndex: idx + 1, status }
  }
  return null
}

/**
 * Keyboard range selection over visible navigator rows without mutating underlying page order.
 */
export function selectNavigatorRange(visibleEntries, anchorPageId, targetPageId) {
  if (!Array.isArray(visibleEntries) || !visibleEntries.length) return []
  const targetIdx = visibleEntries.findIndex((e) => e.pageId === targetPageId)
  if (targetIdx < 0) return []
  const anchorIdx = visibleEntries.findIndex((e) => e.pageId === anchorPageId)
  const start = anchorIdx >= 0 ? Math.min(anchorIdx, targetIdx) : targetIdx
  const end = anchorIdx >= 0 ? Math.max(anchorIdx, targetIdx) : targetIdx
  return visibleEntries.slice(start, end + 1).map((e) => e.pageId)
}
