import assert from "node:assert/strict"
import test from "node:test"
import { createHarness } from "../scripts/lib/autosave-harness.mjs"
import { createTranslator } from "../src/i18n.js"

// Desktop shell with a working C# worker: native autosave owns recovery and the
// close flush must reuse it instead of the browser snapshot.
const harness = createHarness({ capabilities: {} })
const { setupProjects } = await import("../src/controllers/project.js")
const storage = await import("../src/web-storage.js")

async function boot(overrides = {}) {
  harness.reset()
  const api = harness.start(setupProjects, overrides)
  await harness.drive(() => api.ready === true)
  return api
}

async function waitFor(check, timeout = 4000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await check()) {
      await harness.drive(() => harness.pending() === 0)
      return
    }
    await harness.tick()
  }
  throw new Error("waitFor timed out")
}

test("a successful native autosave makes the close durable without a prompt", async () => {
  const api = await boot()
  harness.state.pages = harness.pages(1)
  api.changed()

  harness.intervals.at(-1)()
  await waitFor(() => harness.calls.commits.includes("autosave"))
  assert.match(harness.byId("autosave-status").textContent, /Đã tự lưu lúc/)

  harness.desktop.closeHandler()
  await waitFor(() => harness.calls.closeWindow === 1)
  assert.equal(harness.confirm.calls.length, 0)
  // The worker owns recovery: no browser fallback snapshot was needed.
  assert.deepEqual(await harness.resolve(storage.listWebSnapshots()), [])
})

test("closing flushes unsaved edits through the worker before exiting", async () => {
  const api = await boot()
  harness.state.pages = harness.pages(1)
  api.changed()

  harness.desktop.closeHandler()
  await waitFor(() => harness.calls.closeWindow === 1)
  assert.equal(harness.confirm.calls.length, 0)
  assert.ok(harness.calls.commits.includes("autosave"), "the close flush wrote a snapshot")
})

test("a failed native autosave still keeps a durable browser snapshot before closing", async () => {
  const api = await boot()
  harness.state.pages = harness.pages(1)
  api.changed()
  harness.flags.nativeFails = true

  harness.desktop.closeHandler()
  await waitFor(() => harness.calls.closeWindow === 1)
  assert.equal(harness.confirm.calls.length, 0)

  const saved = await harness.resolve(storage.listWebSnapshots())
  assert.equal(saved.length, 1)
  assert.equal(saved[0].projectId, harness.state.projectId)
})

test("a native autosave that finishes after a project switch does not mark the new session saved", async () => {
  const api = await boot()
  harness.state.pages = harness.pages(1)
  api.changed()

  harness.flags.holdWrites = true
  harness.intervals.at(-1)()
  await waitFor(() => harness.calls.written.length === 1)

  harness.byId("new-project").onclick()
  await harness.drive(() => harness.calls.activate.length >= 2)
  harness.confirm.calls.length = 0
  harness.state.pages = harness.pages(1)
  api.changed()

  harness.flags.holdWrites = false
  harness.releaseWrites()
  await waitFor(() => harness.calls.commits.length === 1)
  assert.doesNotMatch(harness.byId("autosave-status").textContent, /Đã tự lưu lúc/)

  harness.desktop.closeHandler()
  await waitFor(() => harness.calls.closeWindow === 1)
  assert.equal(harness.confirm.calls.length, 0)
  assert.ok(harness.calls.commits.length >= 2, "the close flushed the new session too")
})

test("a manual native save keeps the session durable so closing needs no prompt", async () => {
  const api = await boot()
  harness.state.pages = harness.pages(1)
  api.changed()

  harness.byId("save-project").onclick()
  await waitFor(() => harness.calls.commits.includes("project"))

  harness.desktop.closeHandler()
  await waitFor(() => harness.calls.closeWindow === 1)
  assert.equal(harness.confirm.calls.length, 0)
  assert.equal(harness.calls.commits.filter((mode) => mode === "project").length, 1)
})

test("cancelling the native save dialog reports that nothing was saved", async () => {
  const api = await boot()
  harness.state.pages = harness.pages(1)
  api.changed()
  harness.flags.nativeFails = true

  harness.byId("save-project").onclick()
  await waitFor(() => harness.lastStatus()?.text === "Đã hủy lưu dự án.")
  assert.equal(harness.lastStatus().isError, true)
  assert.equal(harness.calls.commits.includes("project"), false)
})

test("the recent projects dialog explains busy tasks and refuses to open", async () => {
  const api = await boot({ t: createTranslator("vi").t })
  harness.state.pages = harness.pages(1)
  api.changed()
  harness.flags.busy = true

  harness.byId("recent-projects-button").onclick()
  await harness.drive(() => harness.pending() === 0)
  assert.equal(harness.lastStatus().text, "Hãy chờ tác vụ hiện tại hoàn tất.")
  assert.equal(harness.lastStatus().isError, true)

  harness.flags.busy = false
  harness.statuses.length = 0
  harness.desktop.projectList = async () => {
    harness.flags.busy = true
    return [
      {
        id: "p1",
        title: "Dự án A",
        saved: true,
        snapshots: [{ id: "s1", updatedAt: 0 }],
      },
    ]
  }
  harness.byId("recent-projects-button").onclick()
  await harness.drive(() => harness.pending() === 0)

  const section = harness.byId("recent-projects").children[0]
  const open = section.children.find((child) => child.textContent === "Mở tệp đã lưu")
  const restore = section.children.find((child) => child.textContent.startsWith("Khôi phục"))
  assert.equal(open.disabled, true)
  assert.equal(restore.disabled, true)
  assert.match(open.title, /tác vụ/)
  assert.equal(harness.byId("project-library-busy").hidden, false)
  assert.match(harness.byId("project-library-busy").textContent, /tác vụ/)

  harness.statuses.length = 0
  open.click()
  assert.equal(harness.lastStatus().text, "Hãy chờ tác vụ hiện tại hoàn tất.")
})

test("a manual native save leaves another tab's browser recovery record intact", async () => {
  const otherTab = await import("../src/web-storage.js?tab=native-other")
  const api = await boot()
  const projectId = harness.state.projectId
  const seeded = await harness.resolve(
    otherTab.saveWebSnapshot(new Blob([new Uint8Array([1, 2, 3])]), {
      projectId,
      name: "tab-khac.khungthoai",
      pageCount: 1,
      revision: 4,
    }),
  )
  assert.equal(seeded.ok, true)

  harness.state.pages = harness.pages(1)
  api.changed()
  harness.byId("save-project").onclick()
  await waitFor(() => harness.calls.commits.includes("project"))

  const kept = await harness.resolve(storage.listWebSnapshots())
  assert.equal(kept.length, 1, "the file on disk never deletes a browser snapshot")
  assert.equal(kept[0].id, seeded.id)
  assert.equal(kept[0].revision, 4)
})

test("update recovery reports a missing or unreadable snapshot instead of claiming success", async (t) => {
  const api = await boot()
  const open = harness.desktop.projectOpen
  t.after(() => { harness.desktop.projectOpen = open })
  const reference = { projectId: harness.state.projectId, snapshotId: "update-snapshot" }

  await assert.rejects(harness.resolve(api.resumeAfterUpdate(reference)), { message: "updateBackupFailed" })
  harness.desktop.projectOpen = async () => { throw new Error("snapshot missing") }
  await assert.rejects(harness.resolve(api.resumeAfterUpdate(reference)), { message: "updateBackupFailed" })
  assert.match(harness.lastStatus().text, /snapshot missing/)
  assert.equal(harness.state.openingProject, false)
})

test("update recovery reports invalid project bytes and succeeds only after loading the snapshot", async (t) => {
  const api = await boot()
  const { writeProject } = await import("../src/project.js")
  const open = harness.desktop.projectOpen
  const read = harness.desktop.projectRead
  t.after(() => {
    harness.desktop.projectOpen = open
    harness.desktop.projectRead = read
  })
  const reference = { projectId: harness.state.projectId, snapshotId: "update-snapshot" }
  let bytes = new Uint8Array([1, 2, 3])
  harness.desktop.projectOpen = async () => ({
    id: "snapshot-reader", name: "backup.khungthoai", size: bytes.length, recovery: true,
  })
  harness.desktop.projectRead = async () => bytes
  await assert.rejects(harness.resolve(api.resumeAfterUpdate(reference)), { message: "updateBackupFailed" })
  assert.equal(harness.state.pages.length, 0)

  const project = writeProject({
    pages: harness.pages(1), queue: [], currentPage: 0, fit: true,
    settings: Object.fromEntries(api.projectSettings.map(({ id, value }) => [id, value])),
  })
  bytes = new Uint8Array(await project.arrayBuffer())
  await harness.resolve(api.resumeAfterUpdate(reference))
  assert.equal(harness.state.pages.length, 1)
  assert.equal(harness.state.openingProject, false)
})

test("a discarded open handle cannot leave the project stuck busy after recovery", async (t) => {
  const api = await boot()
  const { writeProject } = await import("../src/project.js")
  const original = {
    projectOpen: harness.desktop.projectOpen,
    projectRead: harness.desktop.projectRead,
    projectDiscardOpen: harness.desktop.projectDiscardOpen,
  }
  t.after(() => { Object.assign(harness.desktop, original) })
  const project = writeProject({
    pages: harness.pages(1), queue: [], currentPage: 0, fit: true,
    settings: Object.fromEntries(api.projectSettings.map(({ id, value }) => [id, value])),
  })
  const bytes = new Uint8Array(await project.arrayBuffer())
  harness.desktop.projectOpen = async () => ({
    id: "snapshot-reader", name: "backup.khungthoai", size: bytes.length, recovery: true,
  })
  harness.desktop.projectRead = async () => bytes
  harness.desktop.projectDiscardOpen = async () => { throw new Error("bridge closed during cleanup") }
  await harness.resolve(api.resumeAfterUpdate({ projectId: harness.state.projectId, snapshotId: "snapshot" }))
  assert.equal(harness.state.openingProject, false)
  assert.equal(harness.state.pages.length, 1)
})

test("project library lets the user create a verified backup snapshot on demand", async (t) => {
  const api = await boot()
  const originalList = harness.desktop.projectList
  const originalWrite = harness.desktop.projectWrite
  let snapshots = []
  t.after(() => {
    harness.desktop.projectList = originalList
    harness.desktop.projectWrite = originalWrite
  })
  harness.desktop.projectList = async () => [{
    id: harness.state.projectId,
    title: "Dự án hiện tại",
    saved: false,
    snapshots,
  }]
  harness.desktop.projectWrite = async (id, operation, ...rest) => {
    const result = await originalWrite(id, operation, ...rest)
    if (operation === "fileCommit") return { ...result, backupId: "snap-update-1" }
    return result
  }

  // With no pages open, the manual backup button stays hidden.
  harness.byId("recent-projects-button").onclick()
  await harness.drive(() => harness.pending() === 0)
  const backupBtn = harness.byId("project-library-backup-now")
  assert.equal(backupBtn.hidden, true)

  // With pages open, clicking it writes a verified update backup and refreshes the list.
  harness.state.pages = harness.pages(1)
  api.changed()
  harness.byId("recent-projects-button").onclick()
  await harness.drive(() => harness.pending() === 0)
  assert.equal(backupBtn.hidden, false)
  assert.equal(backupBtn.disabled, false)

  snapshots = [{ id: "snap-update-1", kind: "update", updatedAt: 1700000000000 }]
  backupBtn.onclick()
  await waitFor(() => harness.calls.commits.includes("update-backup"))
  assert.equal(harness.lastStatus().isError, false)
  assert.equal(harness.lastStatus().text, "Đã tạo và xác minh bản sao lưu dự án.")

  const section = harness.byId("recent-projects").children[0]
  const updateSnapshotBtn = section.children.find((child) => child.dataset?.snapshotId === "snap-update-1")
  assert.ok(updateSnapshotBtn)
  assert.equal(updateSnapshotBtn.className, "button backup-snapshot-update")
})

test("the recovery library translates saved-project and snapshot actions", async (t) => {
  harness.reset()
  const i18n = createTranslator("en")
  const api = harness.start(setupProjects, { t: i18n.t, locale: () => i18n.locale })
  await harness.drive(() => api.ready === true)
  const originalList = harness.desktop.projectList
  t.after(() => { harness.desktop.projectList = originalList })
  harness.desktop.projectList = async () => [{
    id: harness.state.projectId,
    title: "Project",
    saved: true,
    snapshots: [{ id: "autosave-1", updatedAt: 1700000000000 }],
  }]

  await harness.resolve(harness.byId("recent-projects-button").onclick())
  const section = harness.byId("recent-projects").children[0]
  assert.equal(section.children[1].textContent, "Open saved file")
  assert.match(section.children[2].textContent, /^Restore /)
})

test("opening a file with a linked UUID requires consent before reusing the local profile", async t => {
  const api = await boot()
  const { writeProject } = await import("../src/project.js")
  const projectId = crypto.randomUUID()
  const data = writeProject({
    projectId, pages: harness.pages(1), queue: [], currentPage: 0, fit: true,
    settings: Object.fromEntries(api.projectSettings.map(({ id, value }) => [id, value])),
  })
  t.mock.method(globalThis.localStorage, "getItem", key => key === "nixio.chapter.1." + projectId ? "linked" : null)
  const open = () => harness.resolve(api.loadProject(new File([data], "copy.khungthoai")))
  harness.confirm.value = false
  assert.equal(await open(), true)
  assert.notEqual(harness.state.projectId, projectId)
  harness.confirm.value = true
  assert.equal(await open(), true)
  assert.equal(harness.state.projectId, projectId)
})
