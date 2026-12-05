import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import catalog from "../desktop/recovery-catalog.cjs"
import projectFiles from "../desktop/project-files.cjs"

const { ProjectFiles } = projectFiles

async function shell(folder) {
  const library = new catalog.RecoveryCatalog(folder)
  const files = new ProjectFiles(
    { call: async () => ({ result: { id: "native-reader", size: 32 } }) },
    folder,
    () => ({}),
    { showOpenDialog: async () => ({ canceled: true }), showSaveDialog: async () => ({ canceled: true }) },
    null,
  )
  return { library, files }
}

test("opening a recovery snapshot hands the renderer the project title, not the timestamp file name", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "khung-thoai-open-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const { library, files } = await shell(folder)
  const id = randomUUID()
  await library.update(id, { title: "Chapter 1", path: "/chapter-1.khungthoai", updatedAt: Date.now() })
  const snapshot = await library.prepare(id)
  await writeFile(snapshot, "snapshot")

  const opened = await files.open({ projectId: id, snapshotId: path.basename(snapshot) })
  assert.equal(opened.title, "Chapter 1")
  assert.equal(opened.projectId, id)
  // The name stays what it always was: the renderer chooses which of the two to show.
  assert.match(opened.name, /^\d+-[0-9a-f-]{36}\.khungthoai$/i)
})

test("a project without a catalogue entry reports no title, so its file name survives", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "khung-thoai-open-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const { library } = await shell(folder)
  const id = randomUUID()
  assert.equal(await library.title(id), null)
  await library.update(id, { title: "   " })
  assert.equal(await library.title(id), null, "an empty title is no title")
  await library.update(id, { title: "  Chapter 3  " })
  assert.equal(await library.title(id), "Chapter 3")
})

test("an update backup becomes restorable only after a complete matching readback", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "nixio-update-files-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const bytes = Buffer.from("KHUNGTHOAI\n project bytes for testing")
  let target
  let chunks
  let corrupt = true
  const files = new ProjectFiles({ call: async (operation, options, data) => {
    if (operation === "fileBegin") {
      target = options.path
      chunks = []
    }
    if (operation === "fileAppend") chunks.push(data)
    if (operation === "fileCommit") {
      const actual = corrupt ? Buffer.alloc(bytes.length) : Buffer.concat(chunks)
      await writeFile(target, actual)
    }
    return { result: { id: "native-id" } }
  } }, folder)
  const bad = await files.begin("update-backup", "Draft", files.activeId, bytes.length)
  await files.write(bad.id, "fileAppend", {}, bytes)
  await assert.rejects(files.write(bad.id, "fileCommit"), { message: "updateBackupFailed" })
  assert.deepEqual(await files.catalog.snapshots(files.activeId), [])
  assert.equal(await files.updateBackupReady(bad.id), false)

  corrupt = false
  const good = await files.begin("update-backup", "Draft", files.activeId, bytes.length)
  await files.write(good.id, "fileAppend", {}, bytes)
  await assert.rejects(files.write(good.id, "fileAppend", {}, bytes), { message: "updateBackupFailed" })
  assert.equal(await files.updateBackupReady(good.id), false)
  const update = await files.begin("update-backup", "Draft", files.activeId, bytes.length)
  await files.write(update.id, "fileAppend", {}, bytes)
  assert.deepEqual(await files.write(update.id, "fileCommit"), { backupId: update.id })
  assert.equal(await files.updateBackupReady(update.id), true)
  const [snapshot] = await files.catalog.snapshots(files.activeId)
  assert.equal(snapshot.kind, "update")
  assert.deepEqual(await files.updateBackupReference(update.id), { projectId: files.activeId, snapshotId: snapshot.id })
  assert.deepEqual(await readFile(await files.catalog.resolve(files.activeId, snapshot.id)), bytes)
  const backupFile = await files.catalog.resolve(files.activeId, snapshot.id)
  await writeFile(backupFile, Buffer.alloc(bytes.length))
  assert.equal(await files.updateBackupReady(update.id), false, "same-sized damage must block the update")
  assert.equal(await files.updateBackupReference(update.id), null)
  await writeFile(backupFile, bytes)
  assert.equal(await files.updateBackupReady(update.id), true)
  await files.activate(randomUUID())
  assert.equal(await files.updateBackupReady(update.id), false)
  assert.equal(await files.updateBackupReference(update.id), null)
})

test("opening a sibling project backup creates a recovery session", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "nixio-sibling-backup-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const { library, files } = await shell(folder)
  const id = randomUUID()
  const file = path.join(folder, "chapter.khungthoai")
  await library.update(id, { title: "Chapter", path: file })
  await writeFile(file + ".bak", "previous project")
  const reopened = await files.open({ projectId: id, backup: true })
  assert.equal(reopened.recovery, true)
  assert.equal(reopened.name, "chapter.khungthoai.bak")
  assert.equal(reopened.title, "Chapter")
})

test("closing a profile export cancels its native handle even with a slice in flight", async () => {
  let finishSlice
  const pending = new Promise(resolve => { finishSlice = resolve })
  const requests = []
  const files = new ProjectFiles({
    async call(operation, options) {
      requests.push([operation, options])
      if (operation === "zipProfileEntry") await pending
      return { result: { id: "internal" } }
    },
  }, os.tmpdir(), () => null, { showSaveDialog: async () => ({ filePath: "/chosen.zip" }) })
  const { id } = await files.begin("profile-zip", "chapter.zip")
  assert.notEqual(id, "internal")
  const write = files.write(id, "zipProfileEntry", { name: "01.png", path: "/ignored" }, new Uint8Array(8))
  try {
    await files.cancelAll()
    assert.deepEqual(requests.slice(1), [
      ["zipProfileEntry", { id: "internal", name: "01.png" }],
      ["fileCancel", { id: "internal" }],
    ])
    await assert.rejects(files.write(id, "fileCommit"), /Phiên ghi/)
  } finally {
    finishSlice()
    await write
  }
})

test("a failed fileCommit drops its dead writer handle and concurrent activate ignores stale metadata", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "nixio-writer-cleanup-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const files = new ProjectFiles({
    async call(operation) {
      if (operation === "fileCommit") throw new Error("disk full")
      return { result: { id: "native-writer" } }
    },
  }, folder, () => null, {
    showOpenDialog: async () => ({ canceled: false, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: false, filePath: "" }),
  })
  assert.equal(await files.open(), null)
  assert.equal(await files.begin("project", "chapter.khungthoai"), null)

  const { id } = await files.begin("autosave", "Draft")
  await assert.rejects(files.write(id, "fileCommit"), /disk full/)
  assert.equal(files.writers.has(id), false, "a failed commit must not leave a dead writer handle behind")

  const firstId = randomUUID()
  const secondId = randomUUID()
  let resolveFirst
  const firstMeta = new Promise((resolve) => { resolveFirst = resolve })
  const originalMetadata = files.catalog.metadata.bind(files.catalog)
  files.catalog.metadata = async (projectId) => {
    if (projectId === firstId) return firstMeta
    if (projectId === secondId) return { path: "/second.khungthoai" }
    return originalMetadata(projectId)
  }
  const slow = files.activate(firstId)
  await files.activate(secondId)
  resolveFirst({ path: "/first.khungthoai" })
  await slow
  assert.equal(files.activeId, secondId)
  assert.equal(files.projectPath, "/second.khungthoai")
})
