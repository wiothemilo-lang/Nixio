// Bounded LRU pixel-analysis cache keyed by (projectId, pageId, revision, kind, paramsHash).
// Enforces per-project and global byte limits, never mutates stored values, and invalidates
// deterministically on source edits, project close, or worker restart.

export const DEFAULT_PIXEL_CACHE_MAX_BYTES = 24 * 1024 * 1024
export const DEFAULT_PIXEL_CACHE_PROJECT_BYTES = 12 * 1024 * 1024
export const DEFAULT_PIXEL_CACHE_MAX_ENTRIES = 128

function estimateEntryBytes(value) {
  if (!value) return 64
  if (ArrayBuffer.isView(value)) return value.byteLength
  if (value instanceof ArrayBuffer) return value.byteLength
  if (typeof value === "string") return value.length * 2
  if (typeof value === "object") {
    let bytes = 128
    if (ArrayBuffer.isView(value.data)) bytes += value.data.byteLength
    if (ArrayBuffer.isView(value.heatmap?.data)) bytes += value.heatmap.data.byteLength
    try {
      bytes += JSON.stringify(value, (_k, v) => ArrayBuffer.isView(v) ? undefined : v).length * 2
    } catch {
      bytes += 512
    }
    return bytes
  }
  return 64
}

function keyOf(descriptor = {}) {
  // Call sites must pass the descriptor object itself: destructuring a string key would
  // silently collapse every page into one shared slot (cross-page cache poisoning).
  if (typeof descriptor === "string") {
    throw new Error("pixel-cache: pass a descriptor object, not a string key")
  }
  const { projectId, pageId, revision, kind, paramsHash = "" } = descriptor
  return JSON.stringify([
    String(projectId ?? ""),
    String(pageId ?? ""),
    String(revision ?? ""),
    String(kind ?? ""),
    String(paramsHash ?? ""),
  ])
}

export function createPixelAnalysisCache({
  maxBytes = DEFAULT_PIXEL_CACHE_MAX_BYTES,
  maxProjectBytes = DEFAULT_PIXEL_CACHE_PROJECT_BYTES,
  maxEntries = DEFAULT_PIXEL_CACHE_MAX_ENTRIES,
} = {}) {
  const entries = new Map()
  let totalBytes = 0
  let hits = 0
  let misses = 0
  let evictions = 0
  const projectBytes = new Map()

  function removeEntry(key) {
    const entry = entries.get(key)
    if (!entry) return false
    entries.delete(key)
    totalBytes = Math.max(0, totalBytes - entry.bytes)
    const nextProj = Math.max(0, (projectBytes.get(entry.projectId) ?? 0) - entry.bytes)
    if (nextProj === 0) projectBytes.delete(entry.projectId)
    else projectBytes.set(entry.projectId, nextProj)
    return true
  }

  function evictIfNeeded(targetProjectId) {
    if (projectBytes.has(targetProjectId) && (projectBytes.get(targetProjectId) ?? 0) > maxProjectBytes) {
      for (const [key, entry] of entries) {
        if (entry.projectId !== targetProjectId) continue
        removeEntry(key)
        evictions++
        if ((projectBytes.get(targetProjectId) ?? 0) <= maxProjectBytes) break
      }
    }
    while (entries.size > maxEntries || totalBytes > maxBytes) {
      const oldestKey = entries.keys().next().value
      if (!oldestKey) break
      removeEntry(oldestKey)
      evictions++
    }
  }

  return {
    get(descriptor) {
      const key = keyOf(descriptor)
      const entry = entries.get(key)
      if (!entry) {
        misses++
        return undefined
      }
      // Refresh LRU order.
      entries.delete(key)
      entries.set(key, entry)
      hits++
      return entry.value
    },

    set(descriptor, value, explicitBytes = null) {
      if (maxEntries <= 0) return false
      const projectId = String(descriptor?.projectId ?? "")
      const pageId = String(descriptor?.pageId ?? "")
      const revision = String(descriptor?.revision ?? "")
      const kind = String(descriptor?.kind ?? "")
      const key = keyOf(descriptor)
      const bytes = Number.isFinite(explicitBytes) && explicitBytes >= 0 ? explicitBytes : estimateEntryBytes(value)
      if (bytes > maxProjectBytes || bytes > maxBytes) return false
      if (entries.has(key)) removeEntry(key)
      entries.set(key, { projectId, pageId, revision, kind, value, bytes })
      totalBytes += bytes
      projectBytes.set(projectId, (projectBytes.get(projectId) ?? 0) + bytes)
      evictIfNeeded(projectId)
      return true
    },

    invalidatePage(projectId, pageId) {
      const pid = String(projectId ?? "")
      const pgid = String(pageId ?? "")
      let removed = 0
      for (const [key, entry] of [...entries]) {
        if (entry.projectId === pid && entry.pageId === pgid) {
          removeEntry(key)
          removed++
        }
      }
      return removed
    },

    invalidateProject(projectId) {
      const pid = String(projectId || "")
      let removed = 0
      for (const [key, entry] of [...entries]) {
        if (entry.projectId === pid) {
          removeEntry(key)
          removed++
        }
      }
      return removed
    },

    clear() {
      const removed = entries.size
      entries.clear()
      projectBytes.clear()
      totalBytes = 0
      return removed
    },

    stats() {
      return {
        entries: entries.size,
        estimatedBytes: totalBytes,
        maxBytes,
        maxProjectBytes,
        maxEntries,
        projects: projectBytes.size,
        hits,
        misses,
        evictions,
      }
    },
  }
}
