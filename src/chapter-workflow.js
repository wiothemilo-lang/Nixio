import { fields, requireData, string, uuid } from "./production-data.js"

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
export const limits = { retries: 5, memoryMB: 2048, calls: 100, tokens: 2000000, cents: 10000, strength: 100 }
export const defaults = { retries: 2, memoryMB: 384, calls: 10, tokens: 50000, cents: 100, strength: 65 }

export function recipe(data, nativeOcr = false) {
  fields(data, ["version", "name", "steps", "limits"])
  requireData(data.version === 1 && string(data.name, 60).trim() && Array.isArray(data.steps))
  const list = data.steps
  requireData(list.length <= stages.length && list[0] === "validate" && list.length > 1)
  for (const [i, key] of list.entries()) {
    requireData(stages.includes(key) && (!i || stages.indexOf(key) > stages.indexOf(list[i - 1])))
  }
  requireData(!list.includes("ocr") || nativeOcr, "noOcr")
  requireData(!list.includes("export") || list.includes("preflight"), "dependency")
  requireData(!list.includes("translate") || list.includes("review"), "dependency")
  fields(data.limits, Object.keys(limits))
  for (const [key, max] of Object.entries(limits)) {
    const n = data.limits[key]
    requireData(Number.isInteger(n) && n >= (key === "memoryMB" ? 32 : 0) && n <= max)
  }
  return structuredClone(data)
}

export function planJobs(config, ids) {
  requireData(ids.length && ids.length <= 50 && new Set(ids).size === ids.length)
  return config.steps.flatMap(stage => ["preflight", "export"].includes(stage)
    ? [{ stage, page: null }] : ids.map(page => ({ stage, page: uuid(page) })))
}

export function recover(record, identity, nativeOcr) {
  fields(record, ["version", "project", "generation", "fingerprint", "pages", "config", "cursor", "attempts", "history", "used", "pending"])
  requireData(record.version === 1 && uuid(record.project) === identity.project && record.fingerprint === identity.fingerprint &&
    Number.isSafeInteger(record.generation) && record.generation >= 0 &&
    JSON.stringify(record.pages) === JSON.stringify(identity.pages), "stale")
  const config = recipe(record.config, nativeOcr)
  const jobs = planJobs(config, record.pages)
  requireData(Number.isInteger(record.cursor) && record.cursor >= 0 && record.cursor < jobs.length &&
    Number.isInteger(record.attempts) && record.attempts >= 0 && record.attempts <= config.limits.retries + 1 &&
    typeof record.pending === "boolean" && Array.isArray(record.history) && record.history.length === record.cursor &&
    record.history.every((status, i) => status === "done" || (status === "skip" && optional(jobs[i].stage))))
  fields(record.used, ["tokens", "calls", "cents", "unpriced"])
  requireData(Object.values(record.used).every(n => Number.isFinite(n) && n >= 0))
  return structuredClone({ ...record, generation: identity.generation })
}

const optional = stage => !["validate", "review", "preflight", "export"].includes(stage)
export function workflow({ record, execute, save, update, usage = () => ({}), current }) {
  const jobs = planJobs(record.config, record.pages)
  const cap = record.config.limits
  let state = "paused"
  let request = null
  let error = ""
  let elapsed = 0
  let measured = 0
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
    if (!skip) requireData(record.attempts <= cap.retries, "exhausted")
    request = null
    error = ""
    transition("running", ["paused", "failed"])
    try {
      while (job()) {
        const start = performance.now()
        const skipped = skip
        requireData(await current(record), "stale")
        if (request) break
        const paid = job().stage === "translate"
        if (!skipped) {
          const used = record.used
          if (paid) requireData(used.calls < cap.calls && used.cents < cap.cents && used.tokens < cap.tokens && !used.unpriced, "budget")
          record.pending = true
          await save(record)
          if (request) break
          const before = usage()
          try {
            await execute(job(), record)
          } finally {
            const after = usage()
            for (const key of Object.keys(used)) used[key] += Math.max(0, (after[key] || 0) - (before[key] || 0))
          }
        }
        record.history.push(skipped ? "skip" : "done")
        record.pending = false
        record.cursor++
        record.attempts = 0
        await save(record, true)
        elapsed += performance.now() - start
        measured++
        update(info())
        if (request || skipped) break
        await new Promise(resolve => setTimeout(resolve, 0))
      }
      transition(!job() ? "done" : request || "paused", ["running"])
    } catch (failure) {
      error = failure.message
      if (error !== "declined") record.attempts++
      if (error !== "stale") {
        try { await save(record) } catch { error = "storage" }
      }
      transition(request === "cancelled" ? "cancelled" : error === "declined" ? "paused" : "failed", ["running"])
    }
  }
  return {
    run, info,
    pause() { requireData(state === "running"); request = "paused" },
    cancel() {
      if (state === "running") request = "cancelled"
      else transition("cancelled", ["paused", "failed"])
    },
  }
}
