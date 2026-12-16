import assert from "node:assert/strict"
import test from "node:test"
import { createHarness } from "../scripts/lib/autosave-harness.mjs"

const harness = createHarness({ capabilities: {} })
const { setupProjects } = await import("../src/controllers/project.js")
const { readProject } = await import("../src/project.js")
const { listWebSnapshots } = await import("../src/web-storage.js")

async function boot(overrides) {
  harness.reset()
  const projects = harness.start(setupProjects, overrides)
  await harness.drive(() => projects.ready)
  return projects
}

test("native startup and practice transitions never activate a practice UUID", async (t) => {
  const activate = harness.desktop.projectActivate
  t.after(() => { harness.desktop.projectActivate = activate })
  let releaseActivation
  harness.desktop.projectActivate = async (id) => {
    await activate(id)
    await new Promise((resolve) => { releaseActivation = resolve })
  }
  harness.reset()
  const reasons = []
  const projects = harness.start(setupProjects, {
    onProjectSwitch: ({ reason }) => reasons.push(reason),
  })
  const realId = harness.state.projectId
  await harness.drive(() => Boolean(releaseActivation))
  assert.equal(projects.ready, false)
  assert.equal(await projects.practice.start(async () => harness.pages()), true)
  const practiceId = harness.state.projectId
  assert.notEqual(practiceId, realId)
  releaseActivation()
  await harness.drive(() => projects.ready)
  assert.deepEqual(harness.calls.activate, [realId])

  harness.desktop.projectActivate = activate
  assert.equal(await projects.practice.exit(), true)
  const newRealId = harness.state.projectId
  assert.notEqual(newRealId, realId)
  assert.notEqual(newRealId, practiceId)
  assert.deepEqual(harness.calls.activate, [realId, newRealId])
  assert.deepEqual(reasons, ["practice", "practice-exit"])
})

test("practice does not replace a real session containing pages, a script, settings, memory, or QA", async () => {
  const translationMemory = { size: 0 }
  const qaReview = { size: 0 }
  const projects = await boot({ translationMemory, qaReview })
  const id = harness.state.projectId
  const createPages = async () => assert.fail("must not decode sample pages")
  const rejectEntry = async () => {
    assert.equal(await projects.practice.start(createPages), false)
    assert.equal(harness.state.projectId, id)
    assert.deepEqual(harness.lastStatus(), {
      text: "Chế độ thực hành cần một phiên trống. Hãy lưu và đóng dự án trước, hoặc thoát thực hành để mở dự án khác.",
      isError: true,
    })
  }
  const script = projects.projectSettings.find(({ id }) => id === "script-text")
  script.value = "Unsaved script"
  await rejectEntry()
  assert.equal(script.value, "Unsaved script")
  script.value = ""
  const direction = projects.projectSettings.find(({ id }) => id === "direction")
  direction.value = "rtl"
  await rejectEntry()
  direction.value = "ltr"
  translationMemory.size = 1
  await rejectEntry()
  translationMemory.size = 0
  qaReview.size = 1
  await rejectEntry()
  qaReview.size = 0
  const pages = harness.pages()
  harness.state.pages = pages
  await rejectEntry()
  assert.equal(harness.state.pages, pages)
  assert.equal(harness.confirm.calls.length, 0)
})

test("practice installation rechecks a real draft edited during decoding", async () => {
  let releases = 0
  const projects = await boot({ releaseUnusedImages: () => releases++ })
  const script = projects.projectSettings.find(({ id }) => id === "script-text")
  assert.equal(await projects.practice.start(async () => {
    script.value = "Typed while opening practice"
    return harness.pages()
  }), false)
  assert.equal(harness.state.practiceMode, false)
  assert.equal(script.value, "Typed while opening practice")
  assert.equal(releases, 1)
})

test("practice exit preserves edits made while native activation is pending", async (t) => {
  const projects = await boot()
  const pages = harness.pages()
  assert.equal(await projects.practice.start(async () => pages), true)
  const practiceId = harness.state.projectId
  const activate = harness.desktop.projectActivate
  t.after(() => { harness.desktop.projectActivate = activate })
  let complete
  harness.desktop.projectActivate = async (id) => {
    await activate(id)
    await new Promise((resolve) => { complete = resolve })
  }
  const exit = projects.practice.exit()
  await harness.drive(() => Boolean(complete))
  const script = projects.projectSettings.find(({ id }) => id === "script-text")
  script.value = "Edited while leaving"
  projects.changed()
  complete()
  assert.equal(await exit, false)
  assert.equal(harness.state.practiceMode, true)
  assert.equal(harness.state.projectId, practiceId)
  assert.equal(harness.state.pages, pages)
  assert.equal(script.value, "Edited while leaving")
  assert.equal(harness.state.openingProject, false)
  assert.deepEqual(harness.calls.begin, [])

  harness.desktop.projectActivate = activate
  assert.equal(await projects.practice.exit(), true)
  assert.equal(harness.state.practiceMode, false)
  assert.equal(harness.calls.activate.at(-1), harness.state.projectId)
})

test("cancelled or failed practice reset preserves edits; reset and exit discard only the confirmed practice session", async () => {
  const selected = []
  const reasons = []
  const history = { clearCount: 0, clear() { this.clearCount++ } }
  const translationMemory = { size: 0, clear() { this.size = 0 } }
  const qaReview = { size: 0, clear() { this.size = 0 } }
  const released = []
  const projects = await boot({
    history, translationMemory, qaReview,
    selectPage: (page) => selected.push(page),
    releaseUnusedImages: () => released.push(harness.state.pages),
    onProjectSwitch: ({ reason }) => reasons.push(reason),
  })
  const original = harness.pages()
  const field = (name) => projects.projectSettings.find(({ id }) => id === name)
  const glossary = field("translation-glossary")
  field("target-language").options = ["Vietnamese", "English"].map((value) => ({ value }))
  const settings = {
    "source-language": "English",
    "target-language": "English",
    "translation-glossary": "Mimi → Mi Mi",
    "unrelated-setting": "ignored",
  }
  harness.state.fit = false
  assert.equal(await projects.practice.start(async () => ({ pages: original, settings })), true)
  assert.equal(selected.at(-1), original[0])
  assert.equal(field("source-language").value, "English")
  assert.equal(field("target-language").value, "English")
  assert.equal(glossary.value, "Mimi → Mi Mi")
  assert.equal(harness.state.fit, true)
  const id = harness.state.projectId
  glossary.value = "my new glossary"
  qaReview.size = 1
  translationMemory.size = 1
  projects.changed()

  harness.confirm.value = false
  assert.equal(await projects.practice.reset(async () => assert.fail("reset was cancelled")), false)
  assert.equal(await projects.practice.exit(), false)
  assert.deepEqual(harness.confirm.calls, [
    ["Bỏ các thay đổi chưa lưu trong bài thực hành?"],
    ["Bỏ các thay đổi chưa lưu trong bài thực hành?"],
  ])
  harness.confirm.value = true
  assert.equal(await projects.practice.reset(async () => { throw new Error("image decode failed") }), false)
  assert.deepEqual(harness.lastStatus(), { text: "Không thể tải trang thực hành. Hãy thử lại.", isError: true })
  assert.equal(harness.state.projectId, id)
  assert.equal(harness.state.pages, original)
  assert.equal(glossary.value, "my new glossary")
  assert.equal(translationMemory.size, 1)
  assert.equal(qaReview.size, 1)

  const replacement = harness.pages(2)
  assert.equal(await projects.practice.reset(async () => replacement), true)
  assert.notEqual(harness.state.projectId, id)
  assert.equal(harness.state.pages, replacement)
  assert.equal(glossary.value, "")
  assert.equal(field("source-language").value, "Japanese")
  assert.equal(field("target-language").value, "Vietnamese")
  assert.equal(translationMemory.size, 0)
  assert.equal(qaReview.size, 0)
  assert.equal(await projects.practice.reset(async () => ({
    pages: harness.pages(),
    settings: { "target-language": "Unsupported" },
    glossary: "Legacy glossary",
  })), true)
  assert.equal(field("target-language").value, "Vietnamese")
  assert.equal(glossary.value, "Legacy glossary")
  assert.equal(await projects.practice.exit(), true)
  assert.equal(harness.state.practiceMode, false)
  assert.equal(harness.state.fit, false)
  assert.equal(glossary.value, "")
  assert.equal(selected.at(-1), undefined)
  assert.deepEqual(harness.state.pages, [])
  assert.deepEqual(reasons, ["practice", "practice-reset", "practice-reset", "practice-exit"])
  assert.equal(history.clearCount, 4)
  assert.equal(released.at(-1).length, 0)
})

test("practice skips recovery and backups; Save issues a standalone download without native registration", async (t) => {
  const createObjectURL = URL.createObjectURL
  t.after(() => { URL.createObjectURL = createObjectURL })
  const downloads = []
  URL.createObjectURL = (blob) => {
    downloads.push(blob)
    return "blob:practice"
  }
  const saves = []
  const projects = await boot({ onProjectSaved: (result) => saves.push(result) })
  const pages = harness.pages(2)
  assert.equal(await projects.practice.start(async () => pages), true)
  for (let count = 0; count < 17; count++) projects.changed()
  harness.intervals.at(-1)()
  document.visibilityState = "hidden"
  try {
    harness.documentListeners.get("visibilitychange")()
    harness.windowListeners.get("pagehide")()
  } finally {
    document.visibilityState = "visible"
  }
  assert.equal(await harness.byId("project-library-backup-now").onclick(), false)
  await assert.rejects(projects.createUpdateBackup(), { message: "updateBusy" })
  assert.equal(await harness.byId("open-project").onclick(), false)
  assert.equal(await harness.byId("recover-web").onclick(), false)
  assert.equal(await harness.byId("new-project").onclick(), false)
  assert.equal(harness.state.pages, pages)

  assert.equal(await harness.byId("save-project").onclick(), true)
  assert.equal(downloads.length, 1)
  assert.equal((await readProject(downloads[0])).pages.length, 2)
  assert.equal(projects.projectInfo().saved, false)
  assert.deepEqual(saves, [{ kind: "download", practice: true }])
  assert.deepEqual(harness.calls.begin, [])
  assert.deepEqual(await harness.resolve(listWebSnapshots()), [])
})

test("native close asks before discarding practice without writing any recoverable data", async () => {
  const projects = await boot()
  await projects.practice.start(async () => harness.pages())
  projects.changed()
  harness.confirm.value = false
  harness.desktop.closeHandler()
  await harness.drive(() => harness.confirm.calls.length === 1)
  assert.equal(harness.calls.closeWindow, 0)
  assert.equal(harness.state.practiceMode, true)
  harness.confirm.value = true
  harness.desktop.closeHandler()
  await harness.drive(() => harness.calls.closeWindow === 1)
  assert.deepEqual(harness.calls.begin, [])
  assert.deepEqual(await harness.resolve(listWebSnapshots()), [])
})

test("save completion is emitted only after a successful native commit", async () => {
  const saves = []
  const projects = await boot({ onProjectSaved: (result) => saves.push(result) })
  harness.state.pages = harness.pages()
  projects.changed()
  harness.flags.nativeFails = true
  assert.equal(await harness.resolve(projects.save()), false)
  harness.flags.nativeFails = false
  harness.flags.nativeWriteFails = true
  assert.equal(await harness.resolve(projects.save()), false)
  assert.deepEqual(saves, [])
  harness.flags.nativeWriteFails = false
  assert.equal(await harness.resolve(projects.save()), true)
  assert.deepEqual(saves, [{ kind: "native", practice: false }])
})
