import assert from "node:assert/strict"
import { resolveObjectURL } from "node:buffer"
import test from "node:test"
import { NativeWorker } from "../desktop/native-worker.cjs"
import { TaskQueue } from "../desktop/task-queue.cjs"
import { createAgentSession } from "../src/agent-session.js"
import { archiveProjectConversation, listProjectConversations, loadProjectChatSession, saveProjectChatSession } from "../src/chat-storage.js"
import { setupComicPage } from "../src/controllers/comic-page.js"
import { EditHistory } from "../src/history.js"
import { createImageWorkerClient } from "../src/image-worker-client.js"
import { createPixelAnalysisCache } from "../src/pixel-cache.js"
import { createPracticePages } from "../src/practice-fixture.js"

test("an idle persistent KTR1 worker releases its response after delivering it to the caller", async () => {
  const worker = new NativeWorker(import.meta.filename, { isolated: true })
  worker.start = () => assert.fail("must never spawn a child")
  worker.child = { stdin: { write() {} }, kill() {} }
  const queue = new TaskQueue(() => worker, () => {})
  try {
    const pending = queue.submit("audit", "png", {}, new Uint8Array())
    await Promise.resolve()
    const meta = Buffer.from(JSON.stringify({ version: 1, ok: true }))
    const header = Buffer.alloc(12)
    header.write("KTR1")
    header.writeUInt32LE(meta.length, 4)
    header.writeUInt32LE(1 << 20, 8)
    worker.read(header)
    worker.read(meta)
    worker.read(Buffer.alloc(1 << 20, 42))
    const response = await pending
    assert.equal(response.data.length, 1 << 20)
    assert.equal(queue.jobs.size, 0)
    assert.equal(queue.active, null)
    assert.equal(queue.worker, worker)
    assert.equal(worker.queued, 0)
    assert.equal(worker.requestInFlight, null)
    assert.equal(await queue.worker.tail, undefined)
    assert.equal(response.data.at(-1), 42)
  } finally {
    queue.close()
  }
})

function install(t, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, value })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous)
    else delete globalThis[name]
  })
}

test("practice decode failure revokes both SVG URLs and releases the already opened page", async (t) => {
  const urls = []
  const released = []
  const canvas = { getContext: () => ({ drawImage() {} }), toBlob: (done) => done(new Blob(["fixture"], { type: "image/png" })) }
  install(t, "document", { createElement: () => canvas })
  install(t, "Image", class {
    async decode() {
      urls.push(this.src)
      assert.equal(resolveObjectURL(this.src)?.type, "image/svg+xml")
      if (urls.length === 2) throw new Error("decode fixture")
    }
  })
  const first = { image: { naturalWidth: 800 }, boxes: [] }
  await assert.rejects(createPracticePages({ openImage: async () => first, releaseImage: (page) => released.push(page) }), /decode fixture/)
  assert.deepEqual(released, [first])
  assert.equal(new Set(urls).size, 2)
  for (const url of urls) assert.equal(resolveObjectURL(url), undefined)
  assert.deepEqual([canvas.width, canvas.height], [0, 0])
})

test("history enumerates only live undo and redo image owners through eviction and a branch cut", () => {
  const history = new EditHistory()
  const originalFile = new Blob(["original"])
  const page = (index) => ({ url: `scan-${index}`, file: new Blob([String(index)]), originalFile, originalUrl: "original" })
  let state = { pages: [page(0)] }
  for (let index = 1; index <= 100; index++) {
    history.record(state)
    state = { pages: [page(index)] }
  }
  const owners = () => history.snapshots().map(({ pages }) => pages[0])
  assert.equal(owners().length, 40)
  assert.equal(owners()[0].url, "scan-60")
  assert.ok(owners().every((p) => p.originalFile === originalFile && p.originalUrl === "original"))
  const lastFile = state.pages[0].file
  state = history.undo(state)
  assert.ok(owners().some((p) => p.file === lastFile))
  history.record(state)
  assert.ok(!owners().some((p) => p.file === lastFile))
  history.clear()
  assert.equal(owners().length, 0)
})

test("closing the comic editor during resize closes both source and late preview exactly once", async (t) => {
  const nodes = new Map()
  const byId = (id) => {
    if (!nodes.has(id)) nodes.set(id, { style: {}, dataset: {}, options: { length: 2 } })
    return nodes.get(id)
  }
  const dialog = byId("comic-page-dialog")
  dialog.showModal = () => { dialog.open = true }
  const preview = byId("comic-page-preview")
  preview.getContext = () => ({ scale() {}, fillRect() {}, strokeRect() {} })
  byId("comic-page-layout").value = "two"
  const resized = Promise.withResolvers()
  const started = Promise.withResolvers()
  const closed = []
  const source = { width: 3000, height: 2000, close: () => closed.push("source") }
  install(t, "createImageBitmap", async (input, options) => {
    if (!options) return source
    started.resolve({ input, options })
    return resized.promise
  })
  setupComicPage({ byId, state: { pages: [] }, pageLimit: 50, projectBusy: () => false, t: (key) => key, doc: {} })
  await byId("open-comic-page").onclick()
  const input = byId("comic-panel-artwork")
  input.files = [new File(["fixture"], "panel.png", { type: "image/png" })]
  input.onchange()
  const resize = await started.promise
  assert.equal(resize.input, source)
  assert.ok(resize.options.resizeWidth * resize.options.resizeHeight <= 3_000_000)
  dialog.open = false
  dialog.onclose()
  resized.resolve({ close: () => closed.push("preview") })
  await new Promise(setImmediate)
  assert.deepEqual(closed, ["source", "preview"])
  assert.deepEqual([preview.width, preview.height], [1, 1])
})

test("project swap defers active chat, then archives only bounded text without attachment bytes", () => {
  const files = new Map()
  const storage = { getItem: (key) => files.get(key), setItem: (key, value) => files.set(key, value) }
  let project = "A"
  let busy = false
  const session = createAgentSession({
    getProjectId: () => project,
    isTurnActive: () => busy,
    storage: {
      loadProjectChatSession: (id) => loadProjectChatSession(id, storage),
      saveProjectChatSession: (id, fields) => saveProjectChatSession(id, fields, storage),
      loadProjectRejections: () => [],
    },
  })
  session.loadSession()
  session.beginTurn()
  busy = true
  const history = Array.from({ length: 100 }, (_, i) => ({ role: "user", text: `m${i}`, attachment: { data: "omitted-payload" } }))
  session.setHistory(history)
  project = "B"
  assert.equal(session.loadSession(), null)
  assert.equal(session.saveTurnSession({ history }), true)
  session.endTurn()
  busy = false
  assert.equal(session.consumeSyncPending(), true)
  session.loadSession()
  assert.deepEqual(session.getHistory(), [])
  const saved = loadProjectChatSession("A", storage).history
  assert.equal(saved.length, 24)
  assert.deepEqual(saved[0], { role: "user", text: "m76" })
  for (let now = 1; now <= 30; now++) archiveProjectConversation("A", history, storage, { now })
  const archived = listProjectConversations("A", storage)
  assert.deepEqual(archived.map((row) => row.updatedAt), [30, 29, 28, 27, 26, 25, 24, 23])
  assert.ok(archived.every((row) => row.count === 24))
  for (const value of files.values()) assert.ok(!value.includes("omitted-payload"))
})

test("pixel cache enforces default project, global and entry budgets before clearing on switch", () => {
  const cache = createPixelAnalysisCache()
  const mib = 1024 * 1024
  const put = (projectId, pageId, bytes) => cache.set({ projectId, pageId, revision: 1, kind: "fixture" }, { pageId }, bytes)
  assert.equal(put("A", 0, 12 * mib + 1), false)
  for (const project of ["A", "B", "C"]) {
    for (let i = 0; i < 13; i++) assert.equal(put(project, i, mib), true)
    assert.equal(cache.stats().estimatedBytes, (project === "A" ? 12 : 24) * mib)
  }
  assert.equal(cache.stats().projects, 2)
  assert.equal(cache.clear(), 24)
  for (let i = 0; i < 200; i++) put("D", i, 256)
  assert.equal(cache.stats().entries, 128)
  assert.equal(cache.clear(), 128)
  assert.equal(cache.stats().estimatedBytes, 0)
  assert.equal(cache.stats().projects, 0)
})

test("image worker error settles pending requests, ignores retired messages and preserves input", async () => {
  const workers = []
  const client = createImageWorkerClient({ createWorker() {
    const worker = {
      ends: 0,
      addEventListener(name, fn) { this[name] = fn },
      terminate() { this.ends++ },
      postMessage(data, transfer) { this.last = structuredClone(data, { transfer }) },
    }
    workers.push(worker)
    return worker
  } })
  const bytes = new Uint8Array([1, 2, 3, 4])
  const run = () => client.run("fixture", { width: 1, height: 1 }, bytes)
  const pending = Array.from({ length: 100 }, run)
  workers[0].messageerror()
  assert.deepEqual(await Promise.all(pending), Array(100).fill(null))
  assert.equal(bytes.byteLength, 4)
  const next = run()
  const id = workers[1].last.id
  workers[0].message({ data: { id, stale: true } })
  workers[0].error()
  workers[1].message({ data: { id, fresh: true } })
  assert.deepEqual(await next, { id, fresh: true })
  client.close()
  assert.deepEqual(workers.map((w) => w.ends), [1, 1])
})

test("100 full Electron queues settle once and retire their isolated workers despite late reports", async () => {
  let closes = 0
  let starts = 0
  let terminals = 0
  let late
  const tasks = new TaskQueue(() => ({
    call(_op, _opts, _bytes, report) {
      starts++
      const call = Promise.withResolvers()
      late = () => { report(80, "stale"); call.resolve(null) }
      return call.promise
    },
    close() { closes++ },
  }), ({ state, stage }) => {
    assert.notEqual(stage, "stale")
    if (state === "cancelled") terminals++
  })
  for (let cycle = 0; cycle < 100; cycle++) {
    const jobs = Array.from({ length: 16 }, (_, i) => tasks.submit(`job-${i}`, "ocr", {}, new Uint8Array(1024)))
    await assert.rejects(tasks.submit("overflow", "ocr", {}, new Uint8Array()))
    const settled = Promise.allSettled(jobs)
    tasks.close()
    assert.ok((await settled).every(({ status }) => status === "rejected"))
    late()
    assert.equal(tasks.worker, null)
    assert.equal(tasks.active, null)
    assert.equal(tasks.jobs.size, 0)
    assert.equal(tasks.pending.length, 0)
  }
  assert.deepEqual({ starts, closes, terminals }, { starts: 100, closes: 100, terminals: 1600 })
})
