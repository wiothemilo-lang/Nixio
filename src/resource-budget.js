// Local resource budget, bounded thumbnail LRU cache, priority job scheduler, and honest
// measured-vs-estimated diagnostics (P07 + E12 + H-T09).
// Never fabricates exact OS RAM when unavailable and never clears user project data.

export const PRIORITY_ORDER = Object.freeze({ visible: 0, qa: 1, batch: 2 })
export const DEFAULT_THUMBNAIL_BUDGET_BYTES = 16 * 1024 * 1024
export const DEFAULT_THUMBNAIL_MAX_ITEMS = 250
export const LOW_SPEC_MEMORY_MB = 160
export const STANDARD_MEMORY_MB = 384

export function createThumbnailLru({
  maxBytes = DEFAULT_THUMBNAIL_BUDGET_BYTES,
  maxItems = DEFAULT_THUMBNAIL_MAX_ITEMS,
} = {}) {
  const map = new Map()
  let totalBytes = 0
  let hits = 0
  let misses = 0
  let evictions = 0

  function remove(key) {
    const entry = map.get(key)
    if (!entry) return false
    map.delete(key)
    totalBytes = Math.max(0, totalBytes - entry.bytes)
    return true
  }

  return {
    get(key) {
      const entry = map.get(key)
      if (!entry) {
        misses++
        return undefined
      }
      map.delete(key)
      map.set(key, entry)
      hits++
      return entry.value
    },
    set(key, value) {
      if (maxItems <= 0) return false
      const bytes = typeof Blob !== "undefined" && value instanceof Blob
        ? value.size
        : ArrayBuffer.isView(value) || value instanceof ArrayBuffer
          ? value.byteLength
          : typeof value === "string"
            ? value.length * 2
            : 1024
      if (bytes > maxBytes) return false
      if (map.has(key)) remove(key)
      map.set(key, { value, bytes })
      totalBytes += bytes
      while (map.size > maxItems || totalBytes > maxBytes) {
        const oldest = map.keys().next().value
        if (oldest === undefined) break
        remove(oldest)
        evictions++
      }
      return true
    },
    delete(key) {
      return remove(key)
    },
    clear() {
      const count = map.size
      map.clear()
      totalBytes = 0
      return count
    },
    stats() {
      return { items: map.size, estimatedBytes: totalBytes, maxBytes, maxItems, hits, misses, evictions }
    },
  }
}

/**
 * Priority task scheduler (visible > qa > batch) with backpressure, pause/resume, and cancel.
 * Guarantees concurrency=1 for heavy work in low-spec mode and rejects late results on cancel.
 */
export function createPriorityScheduler({ concurrency = 1 } = {}) {
  let limit = Math.max(1, Math.min(4, Math.trunc(concurrency) || 1))
  let paused = false
  let running = 0
  let seq = 0
  const queue = []
  const active = new Map()
  const samples = []

  function recordDuration(kind, durationMs) {
    samples.push({ kind, durationMs: Math.round(durationMs * 100) / 100, at: Date.now() })
    if (samples.length > 60) samples.shift()
  }

  function drain() {
    if (paused) return
    while (running < limit && queue.length) {
      queue.sort((a, b) => (PRIORITY_ORDER[a.priority] ?? 2) - (PRIORITY_ORDER[b.priority] ?? 2) || a.seq - b.seq)
      const item = queue.shift()
      if (item.controller.signal.aborted) {
        item.reject(new DOMException("Task cancelled.", "AbortError"))
        continue
      }
      running++
      active.set(item.seq, item)
      const start = performance.now()
      Promise.resolve()
        .then(() => item.run(item.controller.signal))
        .then((result) => {
          recordDuration(item.kind, performance.now() - start)
          if (item.controller.signal.aborted) item.reject(new DOMException("Task cancelled.", "AbortError"))
          else item.resolve(result)
        }, (error) => {
          recordDuration(item.kind, performance.now() - start)
          item.reject(error)
        })
        .finally(() => {
          active.delete(item.seq)
          running = Math.max(0, running - 1)
          drain()
        })
    }
  }

  function cancel(id) {
    let matched = false
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].id !== id) continue
      const [item] = queue.splice(i, 1)
      item.controller.abort()
      item.reject(new DOMException("Task cancelled.", "AbortError"))
      matched = true
    }
    for (const item of active.values()) {
      if (item.id !== id) continue
      item.controller.abort()
      matched = true
    }
    return matched
  }

  return {
    schedule({ id = crypto.randomUUID(), kind = "batch", priority = "batch", run }) {
      if (typeof run !== "function") throw new TypeError("Scheduled task requires a run function.")
      const controller = new AbortController()
      let resolve, reject
      const promise = new Promise((res, rej) => { resolve = res; reject = rej })
      queue.push({ id, kind, priority, seq: ++seq, run, controller, resolve, reject })
      drain()
      return { id, promise, cancel: () => cancel(id) }
    },
    cancel,
    cancelAll(kind = null) {
      let cancelled = 0
      for (let i = queue.length - 1; i >= 0; i--) {
        if (kind && queue[i].kind !== kind) continue
        const [item] = queue.splice(i, 1)
        item.controller.abort()
        item.reject(new DOMException("Task cancelled.", "AbortError"))
        cancelled++
      }
      for (const item of active.values()) {
        if (kind && item.kind !== kind) continue
        item.controller.abort()
        cancelled++
      }
      return cancelled
    },
    pause() { paused = true },
    resume() { paused = false; drain() },
    setConcurrency(next) {
      limit = Math.max(1, Math.min(4, Math.trunc(next) || 1))
      drain()
    },
    status() {
      const durations = samples.map((s) => s.durationMs)
      const sorted = [...durations].sort((a, b) => a - b)
      const p50Ms = sorted.length ? sorted[Math.floor(sorted.length / 2)] : null
      const p95Ms = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : null
      return {
        paused,
        concurrency: limit,
        running,
        queued: queue.length,
        observedSamples: samples.length,
        p50Ms,
        p95Ms,
      }
    },
  }
}

export function createResourceBudgetManager({
  lowSpec = false,
  pixelCache = null,
  thumbnailCache = createThumbnailLru(),
  scheduler = createPriorityScheduler({ concurrency: lowSpec ? 1 : 2 }),
  getCapabilities = () => null,
  getActiveJobs = () => [],
  getDecodedPageCount = () => 0,
  getMemoryInfo = () => {
    const perfMem = globalThis.performance?.memory
    const jsHeapBytes = Number.isFinite(perfMem?.usedJSHeapSize) ? perfMem.usedJSHeapSize : null
    const jsHeapLimitBytes = Number.isFinite(perfMem?.jsHeapSizeLimit) ? perfMem.jsHeapSizeLimit : null
    const deviceMemoryGb = Number.isFinite(globalThis.navigator?.deviceMemory) ? globalThis.navigator.deviceMemory : null
    return { jsHeapBytes, jsHeapLimitBytes, deviceMemoryGb }
  },
} = {}) {
  let isLowSpec = Boolean(lowSpec)
  let pressurePaused = false

  function evaluateRecommendations({ estimatedCacheBytes, activeJobCount, memoryLimitBytes, nativeAvailable, mem }) {
    const recommendations = []
    if (estimatedCacheBytes > memoryLimitBytes * 0.8) {
      recommendations.push({ code: "clear-generated-cache", severity: "warning" })
    }
    if (activeJobCount >= 2 && isLowSpec) {
      recommendations.push({ code: "reduce-background-work", severity: "warning" })
    }
    if (mem.jsHeapBytes && mem.jsHeapLimitBytes && mem.jsHeapBytes / mem.jsHeapLimitBytes > 0.78) {
      recommendations.push({ code: "enable-low-spec", severity: "warning" })
    }
    if (!nativeAvailable) {
      recommendations.push({ code: "web-worker-fallback", severity: "info" })
    }
    return recommendations
  }

  return {
    thumbnailCache,
    scheduler,
    setLowSpec(enabled) {
      isLowSpec = Boolean(enabled)
      scheduler.setConcurrency(isLowSpec ? 1 : 2)
    },
    isLowSpec() {
      return isLowSpec
    },
    applyMemoryPressure(active) {
      pressurePaused = Boolean(active)
      if (pressurePaused) scheduler.pause()
      else scheduler.resume()
      return pressurePaused
    },
    clearGeneratedCaches({ confirm = false } = {}) {
      if (!confirm) return { ok: false, reason: "CONFIRM_REQUIRED", thumbnailsCleared: 0, analysisCleared: 0 }
      const thumbnailsCleared = thumbnailCache.clear()
      const analysisCleared = pixelCache ? pixelCache.clear() : 0
      return { ok: true, thumbnailsCleared, analysisCleared }
    },
    snapshot() {
      const thumbs = thumbnailCache.stats()
      const analysis = pixelCache ? pixelCache.stats() : { entries: 0, estimatedBytes: 0, maxBytes: 0, hits: 0, misses: 0, evictions: 0 }
      const sched = scheduler.status()
      const jobs = Array.isArray(getActiveJobs()) ? getActiveJobs() : []
      const caps = getCapabilities()
      const nativeAvailable = Boolean(caps?.operations?.length)
      const mem = getMemoryInfo()
      const budgetMB = isLowSpec ? LOW_SPEC_MEMORY_MB : STANDARD_MEMORY_MB
      const memoryLimitBytes = budgetMB * 1024 * 1024
      const estimatedCacheBytes = thumbs.estimatedBytes + analysis.estimatedBytes
      const recommendations = evaluateRecommendations({
        estimatedCacheBytes,
        activeJobCount: jobs.length + sched.running,
        memoryLimitBytes,
        nativeAvailable,
        mem,
      })

      return {
        mode: isLowSpec ? "low-spec" : "standard",
        pressurePaused,
        measured: {
          activeJobs: jobs.length,
          schedulerRunning: sched.running,
          schedulerQueued: sched.queued,
          schedulerConcurrency: sched.concurrency,
          decodedPages: Math.max(0, Math.trunc(Number(getDecodedPageCount()) || 0)),
          thumbnailItems: thumbs.items,
          thumbnailHits: thumbs.hits,
          thumbnailMisses: thumbs.misses,
          analysisEntries: analysis.entries,
          analysisHits: analysis.hits,
          analysisMisses: analysis.misses,
          nativeAvailable,
          nativeOperations: nativeAvailable ? caps.operations.length : 0,
          processingP50Ms: sched.p50Ms,
          processingP95Ms: sched.p95Ms,
        },
        estimated: {
          thumbnailCacheBytes: thumbs.estimatedBytes,
          analysisCacheBytes: analysis.estimatedBytes,
          totalCacheBytes: estimatedCacheBytes,
          budgetBytes: memoryLimitBytes,
          jsHeapBytes: mem.jsHeapBytes,
          jsHeapLimitBytes: mem.jsHeapLimitBytes,
          deviceMemoryGb: mem.deviceMemoryGb,
        },
        unknown: {
          exactSystemRamBytes: true,
          gpuMemoryBytes: true,
          jsHeapUnavailable: mem.jsHeapBytes === null,
        },
        recommendations,
      }
    },
  }
}
