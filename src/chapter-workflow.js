import { fields, inspectPrivate, requireData, string, uuid } from "./production-data.js"

export const stages = ["validate", "raw", "bubbles", "ocr", "review", "memory", "translate", "terms",
  "redraw", "place", "fit", "layout", "qa", "preflight", "export"]
export const recipes = {
  manga: "validate bubbles review memory translate terms redraw place fit layout qa",
  quality: "validate raw review redraw fit layout qa",
  webtoon: "validate bubbles place fit layout qa preflight export",
  translation: "validate review memory translate terms",
  offline: "validate bubbles place fit layout qa",
  final: "validate layout qa preflight export",
}
export const limits = { pages: 4, images: 3, retries: 5, memoryMB: 2048, calls: 100, tokens: 2000000, cents: 10000, strength: 100 }
export const defaults = { pages: 1, images: 1, retries: 2, memoryMB: 384, calls: 10, tokens: 50000, cents: 100, strength: 65 }

export function recipe(data, nativeOcr = false) {
  fields(data, ["version", "name", "steps", "limits"])
  requireData(data.version === 1 && string(data.name, 60).trim() && Array.isArray(data.steps))
  inspectPrivate(data.name)
  const list = data.steps
  requireData(list.length <= stages.length && list[0] === "validate" && list.length > 1)
  for (const [i, key] of list.entries()) {
    requireData(stages.includes(key) && (!i || stages.indexOf(key) > stages.indexOf(list[i - 1])))
  }
  requireData(!list.includes("ocr") || nativeOcr, "noOcr")
  requireData(!list.includes("export") || list.includes("preflight"), "dependency")
  requireData(!list.includes("translate") || list.includes("review"), "dependency")
  // Earlier recipes run with the original serial limits.
  data = { ...data, limits: { pages: 1, images: 1, ...data.limits } }
  fields(data.limits, Object.keys(limits))
  for (const [key, max] of Object.entries(limits)) {
    const n = data.limits[key]
    requireData(Number.isInteger(n) && n >= (key === "memoryMB" ? 32 : ["pages", "images"].includes(key) ? 1 : 0) && n <= max)
  }
  return structuredClone(data)
}

export function planJobs(config, ids) {
  requireData(ids.length && ids.length <= 50 && new Set(ids).size === ids.length)
  return config.steps.flatMap(stage => ["preflight", "export"].includes(stage)
    ? [{ stage, page: null }] : ids.map(page => ({ stage, page: uuid(page) })))
}

export function recover(record, identity, nativeOcr) {
  fields(record, [...(Object.hasOwn(record, "modelIndex") ? ["modelIndex"] : []), "version", "project", "generation", "fingerprint", "pages", "config", "cursor", "attempts", "history", "used", "pending"])
  requireData(record.version === 1 && uuid(record.project) === identity.project && record.fingerprint === identity.fingerprint &&
    Number.isSafeInteger(record.generation) && record.generation >= 0 &&
    JSON.stringify(record.pages) === JSON.stringify(identity.pages), "stale")
  const config = recipe(record.config, nativeOcr)
  const jobs = planJobs(config, record.pages)
  requireData(Number.isInteger(record.cursor) && record.cursor >= 0 && record.cursor < jobs.length &&
    Number.isInteger(record.attempts) && record.attempts >= 0 && record.attempts <= config.limits.retries + 1 &&
    typeof record.pending === "boolean" && Array.isArray(record.history) && record.history.length === record.cursor &&
    record.history.every((status, i) => status === "done" || (status === "skip" && optional(jobs[i].stage))))
  if (Object.hasOwn(record, "modelIndex")) {
    requireData(jobs[record.cursor].stage === "translate" && Number.isInteger(record.modelIndex) &&
      record.modelIndex >= 0 && record.modelIndex <= record.attempts)
  }
  fields(record.used, ["tokens", "calls", "cents", "unpriced"])
  requireData(Object.values(record.used).every(n => Number.isFinite(n) && n >= 0))
  requireData(Number.isInteger(record.used.calls) && record.used.calls <= config.limits.calls &&
    Number.isInteger(record.used.tokens) && Number.isInteger(record.used.unpriced))
  return structuredClone({ ...record, config, generation: identity.generation })
}

export function checkBudget({ used, config: { limits } }) {
  requireData(used.calls < limits.calls && used.cents < limits.cents &&
    used.tokens < limits.tokens && !used.unpriced, "budget")
}

export const optional = stage => !["validate", "review", "preflight", "export"].includes(stage)
export function workflow({ record, execute, save, update, usage = () => ({}), current }) {
  const jobs = planJobs(record.config, record.pages)
  const cap = record.config.limits
  let state = "paused"
  let request = null
  let error = ""
  let elapsed = 0
  let measured = 0
  let unsaved = false
  const job = () => jobs[record.cursor]
  const info = () => ({ state, error, job: job(), cursor: record.cursor, total: jobs.length, used: record.used,
    history: record.history, eta: measured ? Math.ceil(elapsed / measured * (jobs.length - record.cursor) / 1000) : null })
  function transition(next, from) {
    requireData(from.includes(state))
    state = next
    update(info())
  }
  async function run(action = "resume") {
    const skip = action === "skip"
    requireData(!skip || (job() && optional(job().stage)))
    requireData(["resume", "retry", "skip"].includes(action) && (skip || (state === "failed") === (action === "retry")))
    if (!skip && !unsaved) requireData(record.attempts <= cap.retries, "exhausted")
    requireData(!skip || !unsaved, "storage")
    request = null
    error = ""
    let executing = false
    transition("running", ["paused", "failed"])
    try {
      if (unsaved) {
        // A failed write has already captured the post-stage fingerprint. Never
        // adopt changes made while storage was unavailable on a later retry.
        requireData(await current(record), "stale")
        await save(record, true)
        unsaved = false
      }
      while (job()) {
        const start = performance.now()
        const skipped = skip
        requireData(await current(record), "stale")
        if (request) break
        const paid = job().stage === "translate"
        if (!skipped) {
          const used = record.used
          let reserved = false
          async function reserve(check = () => {}) {
            requireData(paid && !reserved, "budget")
            checkBudget(record)
            reserved = true
            used.calls++
            try {
              await save(record)
              requireData(await current(record), "stale")
              if (request) throw Error("declined")
              check()
            } catch (error) {
              // Only a dispatched request consumes an attempt. Persist the rollback below.
              used.calls--
              executing = false
              throw error
            }
          }
          record.pending = true
          await save(record)
          requireData(await current(record), "stale")
          if (request) break
          const before = usage()
          try {
            executing = true
            await execute(job(), record, reserve)
            executing = false
          } finally {
            const after = usage()
            for (const key of ["tokens", "cents", "unpriced"]) used[key] += Math.max(0, (after[key] || 0) - (before[key] || 0))
          }
        }
        record.history.push(skipped ? "skip" : "done")
        record.pending = false
        record.cursor++
        record.attempts = 0
        delete record.modelIndex
        unsaved = true
        await save(record, true)
        unsaved = false
        elapsed += performance.now() - start
        measured++
        update(info())
        if (request || skipped) break
        await new Promise(resolve => setTimeout(resolve, 0))
      }
      transition(!job() ? "done" : request || "paused", ["running"])
    } catch (failure) {
      error = failure.message
      if (unsaved && error !== "stale") error = "storage"
      if (error === "declined") record.pending = false
      else if (executing && !unsaved && !["stale", "budget", "storage"].includes(error)) record.attempts++
      if (!unsaved && error !== "stale") {
        try { await save(record) } catch { error = "storage" }
      }
      transition(request === "cancelled" ? "cancelled" : error === "declined" ? "paused" : "failed", ["running"])
    }
  }
  return {
    run, info,
    pause() {
      requireData(state === "running" && request !== "cancelled")
      request = "paused"
    },
    cancel() {
      if (state === "running") request = "cancelled"
      else transition("cancelled", ["paused", "failed"])
    },
  }
}

// Only independent image reads can overlap. Apply results in plan order so a
// checkpoint never claims an unfinished page, even when workers finish out of order.
export function imageBatch(pages, stage, cap, compute) {
  const tasks = new Map()
  const estimate = page => stage === "bubbles" ? 8 * 1048576 :
    page.image.naturalWidth * page.image.naturalHeight * 16
  async function take(page) {
    const i = pages.indexOf(page)
    requireData(i >= 0, "stale")
    if (!tasks.size) {
      let free = cap.memoryMB * 1048576
      for (const next of pages.slice(i, i + Math.min(cap.pages, cap.images))) {
        free -= estimate(next)
        if (free < 0) break
        const image = next.image
        const promise = Promise.resolve().then(() => compute(next))
          .then(value => ({ value }), error => ({ error }))
        tasks.set(next, { image, promise })
      }
    }
    const task = tasks.get(page)
    requireData(task, "overMemory")
    const result = await task.promise
    tasks.delete(page)
    requireData(task.image === page.image, "stale")
    if ("error" in result) throw result.error
    return result.value
  }
  async function drain() {
    await Promise.all([...tasks.values()].map(t => t.promise))
    tasks.clear()
  }
  return { take, drain }
}
