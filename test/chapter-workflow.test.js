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
