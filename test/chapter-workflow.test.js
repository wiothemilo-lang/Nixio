import test from "node:test"
import assert from "node:assert/strict"
import { workflow, recipe, defaults, recover, recipes } from "../src/chapter-workflow.js"
import { isCurrent } from "../src/production-data.js"

const identity = { project: crypto.randomUUID(), fingerprint: "original", generation: 2, pages: [crypto.randomUUID()] }
const config = { version: 1, steps: ["validate", "fit"], name: "Example", limits: defaults }
const record = () => ({ ...identity, config, cursor: 0, history: [], pending: false, version: 1, attempts: 0,
  used: { tokens: 0, cents: 0, calls: 0, unpriced: 0 } })

test("validate built-ins, dependencies, unknown commands, resource caps and native OCR", () => {
  for (const list of Object.values(recipes)) recipe({ ...config, steps: list.split(" ") })
  for (const change of [{ steps: ["validate", "ocr"] }, { steps: ["validate", "export"] },
    { steps: ["validate", "translate"] }, { steps: ["validate", "fit", "fit"] },
    { command: "unknown" }, { limits: { ...defaults, calls: Infinity } }]) {
    assert.throws(() => recipe({ ...config, ...change }))
  }
  recipe({ ...config, steps: ["validate", "ocr"] }, true)
})

test("recipes cannot include credential-shaped text or private paths in their names", () => {
  for (const name of ["api_key=example", "C:\\Users\\private", "Authorization: Bearer demo"]) {
    assert.throws(() => recipe({ ...config, name }), /private/)
  }
})

test("cancelling while a reservation is being persisted prevents paid dispatch", async () => {
  const data = record()
  data.config = { ...config, steps: ["validate", "review", "translate"] }
  let sends = 0
  const engine = workflow({ record: data, update() {}, current: () => true,
    save() { if (data.used.calls) engine.cancel() },
    async execute(job, record, reserve) {
      if (job.stage !== "translate") return
      await reserve()
      sends++
    } })
  await engine.run()
  assert.equal(sends, 0)
  assert.equal(data.used.calls, 0)
  assert.equal(engine.info().state, "cancelled")
  assert.equal(data.cursor, 2)
})

test("pause only after commit, reject overlapping runs and recover at the next page operation", async () => {
  let release
  const data = record()
  const options = { record: data, execute: () => new Promise(resolve => { release = resolve }),
    current: () => true, save() {}, update() {} }
  const run = workflow(options)
  const first = run.run()
  await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(run.run())
  run.pause()
  assert.equal(data.cursor, 0)
  release()
  await first
  assert.equal(run.info().state, "paused")
  assert.equal(data.cursor, 1)
  const restored = recover(data, { ...identity, generation: 1 })
  assert.equal(restored.generation, 1)
  assert.throws(() => recover(data, { ...identity, fingerprint: "different" }))
  assert.throws(() => recover({ ...data, cursor: 9 }, identity))
  assert.throws(() => recover({ ...data, history: ["skip"] }, identity))
  const next = workflow({ ...options, record: restored, execute: job => assert.equal(job.stage, "fit") })
  await next.run()
  assert.equal(next.info().state, "done")
  await assert.rejects(next.run())
})

test("failure retries and cancellation never replay a committed stage", async () => {
  const data = record()
  const log = []
  const engine = workflow({ record: data, current: () => true, save() {}, update() {},
    execute(job) {
      log.push(job.stage)
      if (log.length === 2) throw Error("failed")
      if (log.length === 3) engine.cancel()
    } })
  await engine.run()
  assert.equal(engine.info().state, "failed")
  await engine.run("retry")
  assert.deepEqual(log, ["validate", "fit", "fit"])
  const cancelled = workflow({ record: record(), current: () => true, execute() { cancelled.cancel() }, save() {}, update() {} })
  await cancelled.run()
  assert.equal(cancelled.info().state, "cancelled")
  await assert.rejects(cancelled.run())
})

test("same project reopened or input edited invalidates a pending async commit", () => {
  const page = {}
  const state = { projectId: "p", pages: [page] }
  const projects = { generation: 3, revision: 8 }
  for (const key of ["generation", "revision"]) {
    const valid = isCurrent(state, projects, page)
    assert.equal(valid(), true)
    projects[key]++
    assert.equal(valid(), false)
  }
  const valid = isCurrent(state, projects, page)
  state.projectId = "other"
  assert.equal(valid(), false)
})

test("source review pauses freely and a failed dispatch exhausts a one-call budget", async () => {
  const data = record()
  data.config = { ...config, steps: ["validate", "review", "translate"], limits: { ...defaults, calls: 1 } }
  let sends = 0
  let review = false
  const options = {
    record: data, save() {}, current: () => true, update() {},
    async execute(job, record, reserve) {
      if (job.stage === "review" && !review) throw Error("declined")
      if (job.stage === "translate") {
        await reserve()
        sends++
        throw Error("failed")
      }
    },
  }
  const engine = workflow(options)
  await engine.run()
  assert.equal(engine.info().state, "paused")
  assert.equal(data.attempts, 0)
  assert.equal(data.pending, false)
  review = true
  await engine.run()
  assert.equal(sends, 1)
  assert.equal(data.used.calls, 1)
  await engine.run("retry")
  assert.equal(sends, 1)
  assert.equal(engine.info().error, "budget")
  const restored = recover(data, identity)
  assert.equal(restored.used.calls, 1)
  assert.throws(() => recover({ ...data, used: { ...data.used, calls: .5 } }, identity))
})

test("stale projects cannot commit an awaited operation or erase a newer checkpoint", async () => {
  let valid = true
  const data = record()
  const engine = workflow({ record: data, current: () => valid, update() {}, save() { valid = false },
    execute: assert.fail })
  await engine.run()
  assert.equal(engine.info().error, "stale")
  assert.equal(data.cursor, 0)
})

test("a failed durable write after execution never repeats completed work", async () => {
  const data = record()
  let offline = true
  const seen = []
  const engine = workflow({ record: data, current: () => true, update() {},
    save(_, committed) { if (offline && committed) throw Error("storage") },
    execute: job => seen.push(job.stage) })
  await engine.run()
  assert.equal(engine.info().state, "failed")
  offline = false
  await engine.run("retry")
  assert.deepEqual(seen, ["validate", "fit"])
  assert.equal(engine.info().state, "done")
})

test("retrying a failed checkpoint cannot rebase it onto unrelated manual edits", async () => {
  let unchanged = true
  const data = record()
  let writes = 0
  const engine = workflow({ record: data, current: () => unchanged, update() {}, execute() {},
    save(_, committed) {
      if (committed && ++writes === 1) throw Error("storage")
    } })
  await engine.run()
  unchanged = false
  await engine.run("retry")
  assert.equal(engine.info().error, "stale")
  assert.equal(writes, 1)
})

test("bounded image work respects page, native and memory ceilings and preserves commit order", async () => {
  const { imageBatch } = await import("../src/chapter-workflow.js")
  const pages = Array.from({ length: 5 }, () => ({ image: { naturalWidth: 1024, naturalHeight: 1024 } }))
  for (const [parallel, images, memoryMB, expected] of [[1,3,64,1],[3,2,64,2],[4,3,32,2]]) {
    const seen = []
    const batch = imageBatch(pages, "raw", { pages: parallel, images, memoryMB }, async p => {
      seen.push(p)
      if (p === pages[1]) throw Error("stop")
      return p
    })
    assert.equal(await batch.take(pages[0]), pages[0])
    assert.equal(seen.length, expected)
    await assert.rejects(batch.take(pages[1]), /stop/)
    await batch.drain()
  }
})

test("checkpoint and reservation storage failures do not exhaust a zero-retry stage", async () => {
  for (const duringReservation of [false, true]) {
    const data = record()
    data.config = { ...config, steps: ["validate", "review", "translate"], limits: { ...defaults, retries: 0 } }
    let offline = true
    let sends = 0
    const run = workflow({ record: data, current: () => true, update() {},
      save() {
        if (offline && data.cursor === 2 && data.pending && !!data.used.calls === duringReservation) throw Error("storage")
      },
      async execute(job, record, reserve) {
        if (job.stage === "translate") {
          await reserve()
          sends++
        }
      } })
    await run.run()
    assert.equal(run.info().error, "storage")
    assert.equal(data.attempts, 0)
    assert.equal(data.used.calls, 0)
    offline = false
    await run.run("retry")
    assert.equal(run.info().state, "done")
    assert.equal(sends, 1)
  }
})

test("recovered paid work with budget remaining requires fresh approval before dispatch", async t => {
  const { workflowActions } = await import("../src/workflow-view.js")
  const data = record()
  data.config = { ...config, steps: ["validate", "review", "translate"] }
  Object.assign(data, { pending: true, cursor: 2, history: ["done", "done"] })
  data.used.calls = 1
  const saved = recover(data, identity)
  let approved = false
  let sends = 0
  const previous = globalThis.window
  t.after(() => { globalThis.window = previous })
  globalThis.window = { confirm: () => approved }
  const page = { id: data.pages[0], boxes: [{ text: "source" }] }
  const { execute } = workflowActions({
    state: { pages: [page] }, projects: { generation: 2 }, tr: key => key, projectBusy: () => false,
    textLayerLocked: () => false,
    translation: { settings: () => ({}), async translateChangedBoxes(_, options) {
      await options.beforeDispatch(() => {})
      sends++
      const { recordBoxTranslation } = await import("../src/incremental-translation.js")
      recordBoxTranslation(page.boxes[0], { page, source: "source", settings: {} })
      return true
    } },
  })
  const run = workflow({ record: saved, execute, current: () => true, update() {}, save() {} })
  await run.run()
  assert.equal(run.info().state, "paused")
  assert.equal(sends, 0)
  assert.equal(saved.used.calls, 1)
  approved = true
  await run.run()
  assert.equal(sends, 1)
  assert.equal(saved.used.calls, 2)
  assert.equal(run.info().state, "done")
})

test("dismissing a desktop ZIP save pauses export without spending a retry", async t => {
  const { workflowActions } = await import("../src/workflow-view.js")
  const previous = globalThis.window
  t.after(() => { globalThis.window = previous })
  globalThis.window = { confirm: () => true }
  const data = record()
  data.config = { ...config, steps: ["validate", "preflight", "export"], limits: { ...defaults, retries: 0 } }
  Object.assign(data, { cursor: 2, history: ["done", "done"] })
  let writes = 0
  const { execute } = workflowActions({ state: { pages: [] }, projects: {}, projectBusy: () => false, tr: key => key,
    translation: { settings: () => ({}) }, exportUi: { exportWorkflow: () => ++writes === 1 ? "declined" : "done" } })
  const engine = workflow({ record: data, execute, current: () => true, save() {}, update() {} })
  await engine.run()
  assert.equal(engine.info().state, "paused")
  assert.equal(data.attempts, 0)
  assert.equal(data.cursor, 2)
  await engine.run()
  assert.equal(engine.info().state, "done")
  assert.equal(writes, 2)
})
