import assert from "node:assert/strict"
import test from "node:test"
import { createHarness } from "../scripts/lib/autosave-harness.mjs"
import { createTranslator } from "../src/i18n.js"

// Desktop shell with a working C# worker: native autosave owns recovery and the
// close flush must reuse it instead of the browser snapshot.
const harness = createHarness({ capabilities: {} })
const { setupProjects } = await import("../src/controllers/project.js")
const { setupSettingsModels } = await import("../src/controllers/settings-models.js")
const { writeProject, readProject } = await import("../src/project.js")
const { modelConfigStorageKey } = await import("../src/model-config.js")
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

// --- A1: a project whose model the local catalogue does not list ---------------------------------
//
// Machine A saves a project that points at a custom Gemini model; machine B only has the default
// catalog. The file must still open, keep the model id selectable (marked unavailable) and re-save
// the same id, while settings with a fixed value set keep rejecting unknown values.

function fakeOption(value, label) {
  return {
    value,
    textContent: label,
    dataset: {},
    parentNode: null,
    remove() {
      const select = this.parentNode
      if (!select) return
      const index = select.options.indexOf(this)
      if (index >= 0) select.options.splice(index, 1)
      this.parentNode = null
      // A real select loses the selection when the selected option is removed.
      if (select.value === this.value) select.value = ""
    },
  }
}

// A select that behaves like the real element: the value only holds while an option carries it.
function fakeSelect(id, values, { keepUnlisted = false } = {}) {
  const select = {
    id,
    dataset: keepUnlisted ? { keepUnlistedValue: "" } : {},
    options: [],
    append(option) {
      option.parentNode = select
      select.options.push(option)
    },
  }
  let current = ""
  Object.defineProperty(select, "value", {
    get: () => current,
    set(next) {
      current = select.options.some((option) => option.value === next) ? next : ""
    },
  })
  for (const value of values) select.append(fakeOption(value, value))
  if (values.length) select.value = values[0]
  return select
}

// The settings form of a machine whose catalog only knows the shipped models.
function machineBSettings() {
  const geminiModel = fakeSelect("gemini-model", ["auto", "gemini-3.1-flash-lite", "gemini-3.5-flash-lite"], { keepUnlisted: true })
  const direction = fakeSelect("direction", ["ltr", "rtl"])
  const projectSettings = [
    { id: "script-text", value: "" },
    direction,
    geminiModel,
    { id: "source-language", value: "Japanese" },
    { id: "target-language", value: "Vietnamese" },
    { id: "translation-notes", value: "" },
    { id: "translation-glossary", value: "" },
  ]
  return { projectSettings, geminiModel, direction, defaultProjectSettings: projectSettings.map((field) => field.value) }
}

function projectFileWith(settings) {
  const blob = writeProject({
    pages: [{
      file: new File([Uint8Array.of(1, 2, 3)], "trang-1.png", { type: "image/png" }),
      name: "trang-1.png",
      boxes: [{
        x: 0.1, y: 0.1, w: 0.5, h: 0.2, text: "Xin chào",
        size: 24, font: "Arial", color: "#000000", align: "left", rotation: 0, fill: false,
      }],
      unplaced: [],
    }],
    queue: [],
    settings: {
      "script-text": "", direction: "ltr", "gemini-model": "auto",
      "source-language": "Japanese", "target-language": "Vietnamese",
      "translation-notes": "", "translation-glossary": "",
      ...settings,
    },
    currentPage: 0,
    fit: true,
  })
  return new File([blob], "chapter.khungthoai")
}

// The project controller creates option elements through the global document; the harness fake
// cannot remove them again, so option creation gets a faithful fake for these tests.
function fakeOptionCreation(t) {
  const createElement = globalThis.document.createElement
  globalThis.document.createElement = (tag) => (tag === "option" ? fakeOption("", "") : createElement(tag))
  t.after(() => { globalThis.document.createElement = createElement })
}

test("a project saved with a catalog model opens on a machine whose catalog lacks it", async (t) => {
  fakeOptionCreation(t)
  const { projectSettings, geminiModel, defaultProjectSettings } = machineBSettings()
  const api = await boot({ projectSettings, defaultProjectSettings })

  const opened = await harness.resolve(api.loadProject(projectFileWith({ "gemini-model": "gemini-9-custom" })))
  assert.equal(opened, true)
  assert.equal(harness.state.pages.length, 1)
  assert.equal(harness.state.pages[0].boxes[0].text, "Xin chào")

  // The model id stays selectable, marked as unavailable instead of silently dropped.
  assert.equal(geminiModel.value, "gemini-9-custom")
  const preserved = geminiModel.options.find((option) => option.value === "gemini-9-custom")
  assert.ok(preserved, "the model id keeps an option")
  assert.equal(preserved.dataset.unavailableModel, "true")
  assert.match(preserved.textContent, /gemini-9-custom/)
  assert.match(preserved.textContent, /không có trong danh mục/)

  // Edit, re-save and reopen: the model id and the dialogue survive the round trip unchanged.
  harness.state.pages[0].boxes[0].text = "Chào bạn"
  const resaved = api.projectBlob()
  const reread = await readProject(new File([resaved], "again.khungthoai"))
  assert.equal(reread.settings["gemini-model"], "gemini-9-custom")
  assert.equal(reread.pages[0].boxes[0].text, "Chào bạn")

  assert.equal(await harness.resolve(api.loadProject(new File([resaved], "again.khungthoai"))), true)
  assert.equal(geminiModel.value, "gemini-9-custom")
  assert.equal(geminiModel.options.filter((option) => option.value === "gemini-9-custom").length, 1)
  assert.equal(harness.state.pages[0].boxes[0].text, "Chào bạn")
})

test("a project with a value outside a fixed setting set is still rejected", async (t) => {
  fakeOptionCreation(t)
  const { projectSettings, geminiModel, defaultProjectSettings } = machineBSettings()
  const api = await boot({ projectSettings, defaultProjectSettings })

  const opened = await harness.resolve(api.loadProject(projectFileWith({ direction: "sideways" })))
  assert.equal(opened, false)
  assert.match(harness.lastStatus().text, /chưa được hỗ trợ/)
  assert.equal(harness.state.pages.length, 0)
  assert.equal(geminiModel.options.some((option) => option.dataset.unavailableModel), false)
})

test("a preserved model survives catalog reloads and clears once the catalog lists it", async (t) => {
  fakeOptionCreation(t)
  const { projectSettings, geminiModel, defaultProjectSettings } = machineBSettings()
  harness.elements.set("gemini-model", geminiModel)
  const api = await boot({ projectSettings, defaultProjectSettings })
  const model = "gemini-9-custom"
  assert.equal(await harness.resolve(api.loadProject(projectFileWith({ "gemini-model": model }))), true)
  assert.equal(geminiModel.value, model)

  const memoryStorage = (initial) => {
    const map = new Map(Object.entries(initial))
    return {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => map.set(key, String(value)),
    }
  }
  const catalogJson = (models) => JSON.stringify({
    version: 1,
    providers: [{ id: "gemini", label: "Gemini", type: "gemini", models }],
  })
  const storage = memoryStorage({ [modelConfigStorageKey]: catalogJson(["gemini-3.1-flash-lite", "gemini-3.5-flash-lite"]) })
  setupSettingsModels({ byId: harness.byId, t: createTranslator("vi").t, storage, desktop: null })
  await new Promise((resolve) => setTimeout(resolve, 0))

  // A reload whose catalog still lacks the model keeps the marked option and the selection.
  let preserved = geminiModel.options.find((option) => option.value === model)
  assert.equal(preserved.dataset.unavailableModel, "true")
  assert.equal(geminiModel.value, model)

  // The catalog now lists the model: the option becomes a normal choice again.
  storage.setItem(modelConfigStorageKey, catalogJson(["gemini-3.1-flash-lite", "gemini-3.5-flash-lite", model]))
  await harness.byId("model-config-reload").onclick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  preserved = geminiModel.options.find((option) => option.value === model)
  assert.equal(preserved.dataset.unavailableModel, undefined)
  assert.equal(preserved.textContent, model)
  assert.equal(geminiModel.value, model)

  // The catalog drops the model again while the project still uses it: the id is kept as an
  // unavailable choice instead of the field silently clearing.
  storage.setItem(modelConfigStorageKey, catalogJson(["gemini-3.1-flash-lite", "gemini-3.5-flash-lite"]))
  await harness.byId("model-config-reload").onclick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  preserved = geminiModel.options.find((option) => option.value === model)
  assert.ok(preserved, "the selected model is never removed out from under the project")
  assert.equal(preserved.dataset.unavailableModel, "true")
  assert.equal(geminiModel.value, model)
})
