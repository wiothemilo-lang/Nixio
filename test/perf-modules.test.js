import assert from "node:assert/strict"
import test from "node:test"
import { findPairwiseCollisions, firstPriorCollisions } from "../src/spatial-index.js"
import { createPixelAnalysisCache } from "../src/pixel-cache.js"
import { createPriorityScheduler, createResourceBudgetManager, createThumbnailLru } from "../src/resource-budget.js"

test("spatial-index matches O(N^2) collision pairs identically on 200 seeded boxes", () => {
  let seed = 1337
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 0x100000000
  }
  const boxes = Array.from({ length: 200 }, (_, i) => ({
    id: `b${i}`,
    x: rand() * 0.85,
    y: rand() * 0.85,
    w: 0.05 + rand() * 0.14,
    h: 0.04 + rand() * 0.12,
  }))

  // Reference brute-force first prior collision
  const expectedFirst = new Map()
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]
    for (let j = 0; j < i; j++) {
      const a = boxes[j]
      const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
      const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
      if (w > 0 && h > 0 && w * h > Math.min(a.w * a.h, b.w * b.h) * 0.08) {
        expectedFirst.set(i, j)
        break
      }
    }
  }
  const actualFirst = firstPriorCollisions(boxes, 0.08)
  assert.deepEqual([...actualFirst.entries()].sort((a, b) => a[0] - b[0]), [...expectedFirst.entries()].sort((a, b) => a[0] - b[0]))

  const pairs = findPairwiseCollisions(boxes, { minOverlapRatio: 0.08, maxPairs: 50 })
  assert.ok(pairs.length <= 50)
  for (let k = 1; k < pairs.length; k++) {
    assert.ok(
      pairs[k - 1].firstIndex < pairs[k].firstIndex ||
      (pairs[k - 1].firstIndex === pairs[k].firstIndex && pairs[k - 1].secondIndex < pairs[k].secondIndex),
    )
  }
})

test("pixel-cache enforces LRU per-project & global budgets and invalidates on revision/edit/project close", () => {
  const cache = createPixelAnalysisCache({ maxBytes: 1000, maxProjectBytes: 600, maxEntries: 10 })
  assert.equal(cache.get({ projectId: "p1", pageId: "pg1", revision: 1, kind: "qa" }), undefined)
  assert.equal(cache.set({ projectId: "p1", pageId: "pg1", revision: 1, kind: "qa" }, { score: 1 }, 400), true)
  assert.deepEqual(cache.get({ projectId: "p1", pageId: "pg1", revision: 1, kind: "qa" }), { score: 1 })
  // Changed revision misses
  assert.equal(cache.get({ projectId: "p1", pageId: "pg1", revision: 2, kind: "qa" }), undefined)
  // Per-project eviction keeps p1 <= 600 bytes
  cache.set({ projectId: "p1", pageId: "pg2", revision: 1, kind: "qa" }, { score: 2 }, 400)
  assert.equal(cache.get({ projectId: "p1", pageId: "pg1", revision: 1, kind: "qa" }), undefined)
  assert.deepEqual(cache.get({ projectId: "p1", pageId: "pg2", revision: 1, kind: "qa" }), { score: 2 })
  // Second project can coexist within global budget
  cache.set({ projectId: "p2", pageId: "pg1", revision: 1, kind: "qa" }, { score: 3 }, 500)
  assert.equal(cache.stats().projects, 2)
  assert.ok(cache.stats().estimatedBytes <= 1000)
  // Invalidating p1 does not touch p2
  assert.equal(cache.invalidateProject("p1"), 1)
  assert.deepEqual(cache.get({ projectId: "p2", pageId: "pg1", revision: 1, kind: "qa" }), { score: 3 })
  // Oversized entry rejected
  assert.equal(cache.set({ projectId: "p2", pageId: "pg2", revision: 1, kind: "qa" }, { huge: true }, 900), false)
})

test("pixel-cache rejects string keys and keeps production-shaped descriptors isolated per page", () => {
  const cache = createPixelAnalysisCache()
  // Regression guard for the string-key call-site bug: a string descriptor used to collapse
  // every page into one shared slot (cross-page poisoning) instead of failing loudly.
  assert.throws(() => cache.get("pg1:cleanliness:0:3"), /descriptor object/)
  assert.throws(() => cache.set("pg1:qa:800x600", { score: 1 }, 100), /descriptor object/)
  const descriptor = (pageId, kind) => ({ projectId: "p1", pageId, revision: 1, kind, paramsHash: "800x600" })
  assert.equal(cache.set(descriptor("pg1", "cleanliness"), { regions: ["a"] }, 100), true)
  assert.equal(cache.set(descriptor("pg2", "cleanliness"), { regions: ["b"] }, 100), true)
  assert.deepEqual(cache.get(descriptor("pg1", "cleanliness")), { regions: ["a"] })
  assert.deepEqual(cache.get(descriptor("pg2", "cleanliness")), { regions: ["b"] })
  assert.equal(cache.get(descriptor("pg1", "qa")), undefined)
  assert.equal(cache.invalidatePage("p1", "pg1"), 1)
  assert.equal(cache.get(descriptor("pg1", "cleanliness")), undefined)
  assert.deepEqual(cache.get(descriptor("pg2", "cleanliness")), { regions: ["b"] })
})

test("resource-budget scheduler enforces priority ordering, low-spec concurrency, cancel, and confirmed cache clear", async () => {
  const order = []
  const scheduler = createPriorityScheduler({ concurrency: 1 })
  scheduler.pause()
  const batchTask = scheduler.schedule({ kind: "batch", priority: "batch", run: async () => { order.push("batch"); return "b" } })
  const qaTask = scheduler.schedule({ kind: "qa", priority: "qa", run: async () => { order.push("qa"); return "q" } })
  const visibleTask = scheduler.schedule({ kind: "visible", priority: "visible", run: async () => { order.push("visible"); return "v" } })
  const cancelledTask = scheduler.schedule({ kind: "batch", priority: "batch", run: async () => { order.push("cancelled") } })
  cancelledTask.cancel()
  await assert.rejects(() => cancelledTask.promise, /AbortError|cancelled/i)

  scheduler.resume()
  assert.deepEqual(await Promise.all([visibleTask.promise, qaTask.promise, batchTask.promise]), ["v", "q", "b"])
  assert.deepEqual(order, ["visible", "qa", "batch"])

  const thumbs = createThumbnailLru({ maxBytes: 400, maxItems: 5 })
  thumbs.set("p1", "x".repeat(100)) // 200 bytes
  thumbs.set("p2", "y".repeat(100)) // 200 bytes
  thumbs.set("p3", "z".repeat(100)) // evicts p1
  assert.equal(thumbs.get("p1"), undefined)
  assert.ok(thumbs.get("p3"))

  const pixelCache = createPixelAnalysisCache()
  pixelCache.set({ projectId: "p1", pageId: "1", revision: 1, kind: "qa" }, { ok: true }, 200)
  const manager = createResourceBudgetManager({
    lowSpec: true,
    pixelCache,
    thumbnailCache: thumbs,
    scheduler,
    getCapabilities: () => ({ operations: ["qa_pixel_metrics", "image_diff"] }),
    getMemoryInfo: () => ({ jsHeapBytes: null, jsHeapLimitBytes: null, deviceMemoryGb: null }),
  })
  const snap = manager.snapshot()
  assert.equal(snap.mode, "low-spec")
  assert.equal(snap.measured.nativeAvailable, true)
  assert.equal(snap.unknown.exactSystemRamBytes, true)
  assert.equal(snap.unknown.jsHeapUnavailable, true)

  // Clearing cache requires explicit confirmation
  assert.equal(manager.clearGeneratedCaches({ confirm: false }).ok, false)
  assert.equal(thumbs.stats().items, 2)
  const cleared = manager.clearGeneratedCaches({ confirm: true })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.thumbnailsCleared, 2)
  assert.equal(cleared.analysisCleared, 1)
})

test("perf-modules audit regressions: negative maxPairs, empty projectId cache quota, destructured scheduler cancel & duplicate IDs", async () => {
  // Spatial index clamps negative maxPairs to 0
  const boxes = [
    { x: 0.1, y: 0.1, w: 0.3, h: 0.2 },
    { x: 0.12, y: 0.12, w: 0.3, h: 0.2 },
  ]
  assert.deepEqual(findPairwiseCollisions(boxes, { maxPairs: -1 }), [])

  // Pixel cache enforces per-project limit even for empty projectId and prevents '|' key collisions
  const cache = createPixelAnalysisCache({ maxEntries: 10, maxBytes: 1000, maxProjectBytes: 250 })
  cache.set({ projectId: "", pageId: "a|b", revision: 1, kind: "qa" }, { v: 1 }, 150)
  cache.set({ projectId: "", pageId: "a", revision: "b|1", kind: "qa" }, { v: 2 }, 150)
  assert.ok(cache.stats().estimatedBytes <= 250)

  // Destructured cancel() works & duplicate task IDs do not corrupt active tracking
  const sched = createPriorityScheduler({ concurrency: 2 })
  sched.pause()
  const { cancel, promise } = sched.schedule({ id: "dup", priority: "batch", run: async () => "x" })
  cancel()
  await assert.rejects(() => promise, /AbortError|cancelled/i)
  const t1 = sched.schedule({ id: "same", priority: "visible", run: async () => 1 })
  const t2 = sched.schedule({ id: "same", priority: "visible", run: async () => 2 })
  sched.resume()
  assert.deepEqual(await Promise.all([t1.promise, t2.promise]), [1, 2])
  assert.equal(sched.status().running, 0)
})
