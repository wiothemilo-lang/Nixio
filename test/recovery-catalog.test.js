import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { randomUUID } from "node:crypto"
import catalog from "../desktop/recovery-catalog.cjs"

test("project recovery keeps separate histories, recent paths and ten snapshots per project", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "khung-thoai-catalog-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const library = new catalog.RecoveryCatalog(folder)
  const first = randomUUID()
  const second = randomUUID()
  const savedFirst = path.join(folder, "chapter-1.khungthoai")
  const savedSecond = path.join(folder, "chapter-2.khungthoai")
  await writeFile(savedFirst, "first")
  await writeFile(savedSecond, "second")
  for (let index = 0; index < 12; index++) {
    const file = await library.prepare(first)
    await writeFile(file, "snapshot-" + index)
    await library.committed(first, "Chapter 1", savedFirst)
  }
  await library.update(second, { title: "Chapter 2", path: savedSecond, updatedAt: Date.now() + 1 })
  const projects = await library.list()
  assert.equal(projects.length, 2)
  assert.equal(projects[0].id, second)
  assert.equal(projects[0].saved, true)
  assert.equal(projects[1].saved, true)
  assert.ok(projects.every((project) => !Object.hasOwn(project, "path")), "the renderer list must not carry file paths")
  assert.equal(projects[1].snapshots.length, 10)
  assert.equal(await library.resolve(second), savedSecond)
  assert.ok((await library.resolve(first, projects[1].snapshots[0].id)).startsWith(library.folder(first)))
  assert.throws(() => library.folder("../escape"), /không hợp lệ/)
  await assert.rejects(library.resolve(first, "../escape"), /không hợp lệ/)
})

test("update snapshots and sibling backups survive autosave rotation and damaged metadata is isolated", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "nixio-pre-update-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const library = new catalog.RecoveryCatalog(folder)
  const id = randomUUID()
  const saved = path.join(folder, "original.khungthoai")
  await writeFile(saved + ".bak", "last primary")
  for (let index = 0; index < 5; index++) {
    await writeFile(await library.prepare(id, { update: true }), "protected update copy")
    await library.committed(id, "Protected", saved, { update: true })
  }
  for (let index = 0; index < 12; index++) {
    await writeFile(await library.prepare(id), "ordinary copy")
    await library.committed(id, "Protected")
  }
  const [project] = await library.list()
  assert.equal(project.saved, false)
  assert.equal(project.backup, true)
  assert.equal(project.snapshots.length, 13)
  assert.equal(project.snapshots.filter(({ kind }) => kind === "update").length, 3)
  assert.equal(await library.resolve(id, null, true), saved + ".bak")
  await writeFile(path.join(library.folder(id), "metadata.json"), "null")
  const [recovered] = await library.list()
  assert.equal(recovered.snapshots.length, 13)
  assert.equal(recovered.id, id)
})
