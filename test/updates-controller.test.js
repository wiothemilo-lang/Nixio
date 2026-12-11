import assert from "node:assert/strict"
import test from "node:test"
import { setupUpdates } from "../src/controllers/updates.js"
import { createTranslator } from "../src/i18n.js"

function element(id = "") {
  const listeners = new Map()
  const el = {
    id,
    dataset: {},
    children: [],
    hidden: false,
    disabled: false,
    open: false,
    textContent: "",
    value: 0,
    checked: false,
    get childNodes() { return el.children },
    append(...children) {
      for (const child of children) {
        child.parent = el
        el.children.push(child)
      }
    },
    replaceChildren(...children) {
      el.children = children
      for (const child of children) child.parent = el
    },
    querySelectorAll() {
      const found = []
      const walk = (node) => {
        for (const child of node.children ?? []) {
          found.push(child)
          walk(child)
        }
      }
      walk(el)
      return found
    },
    showModal() { el.open = true },
    close() { el.open = false },
    addEventListener(type, handler) { listeners.set(type, handler) },
    dispatch(type, event) { return listeners.get(type)?.(event) },
    focus() { globalThis.document.activeElement = el },
    removeAttribute(name) { if (name === "value") el.value = undefined },
    setAttribute() {},
  }
  return el
}

function makeSetup({ result, prefs = null } = {}) {
  const elements = new Map()
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, element(id))
    return elements.get(id)
  }
  const live = element("live-region")
  const doc = {
    activeElement: null,
    body: element("body"),
    createElement: (tag) => element(tag),
    createTextNode: (text) => ({ text }),
    getElementById: (id) => id === "live-region" ? live : (elements.get(id) ?? null),
  }
  globalThis.document = doc
  globalThis.localStorage = { getItem: () => prefs, setItem() {} }
  const calls = []
  const notices = []
  let onProgress = null
  const projects = {
    async createUpdateBackup() {
      calls.push(["backup"])
      return "backup-id"
    },
  }
  const updateDesktop = {
    async checkUpdate(force) {
      calls.push(["check", force])
      return result
    },
    async stageUpdate(name) { calls.push(["stage", name]) },
    async applyUpdate(name, backupId) { calls.push(["apply", name, backupId]) },
    async revealUpdate(name, backupId) { calls.push(["reveal", name, backupId]) },
    async rollbackUpdate(backupId) { calls.push(["rollback", backupId]) },
    onUpdateProgress(callback) { onProgress = callback },
    async updateReady() { return null },
    async updateState() { return { canRollback: false } },
  }
  const controller = setupUpdates({
    byId,
    i18n: { t: createTranslator("vi").t, locale: "vi" },
    notifications: { notify: (notice) => notices.push(notice) },
    projects,
    status() {},
    updateDesktop,
  })
  return {
    byId, doc, live, calls, notices, projects, updateDesktop, controller,
    emitProgress: (value) => onProgress?.(value),
  }
}

const core = { name: "Nixio-9.0.0-linux-x64-core-e45.5.0.nxupdate", size: 1024 }

function coreResult(overrides = {}) {
  return {
    ok: true,
    hasUpdate: true,
    currentVersion: "1.4.4",
    latestVersion: "9.0.0",
    coreUpdateSupported: true,
    release: { assets: [core] },
    verifiedPackages: [core.name],
    ...overrides,
  }
}

test("one click downloads, verifies, backs up and restarts without a second confirmation", async () => {
  const h = makeSetup({ result: coreResult() })
  h.updateDesktop.stageUpdate = async (name) => {
    h.calls.push(["stage", name])
    h.emitProgress(45)
    h.emitProgress(100)
  }

  await h.byId("check-update").onclick()
  assert.equal(h.byId("update-dialog").open, true)
  assert.equal(h.byId("update-dialog-title").textContent, "Nixio 9.0.0 đã sẵn sàng")
  assert.equal(h.byId("update-version-row").textContent, "Bạn đang dùng v1.4.4")
  assert.equal(h.byId("update-light").hidden, false)
  assert.match(h.byId("update-light-label").textContent, /Cập nhật và khởi động lại/)

  await h.byId("update-light").onclick()
  assert.deepEqual(h.calls, [
    ["check", true], ["stage", core.name], ["backup"], ["apply", core.name, "backup-id"],
  ])
  assert.equal(h.byId("update-reveal").hidden, true)
  assert.match(h.byId("update-progress-text").textContent, /Đang khởi động lại/)
})

test("auto-download only prepares the update and an explicit restart applies it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const h = makeSetup({ result: coreResult(), prefs: JSON.stringify({ autoDownloadCore: true }) })
  h.updateDesktop.stageUpdate = async (name) => {
    h.calls.push(["stage", name])
    h.emitProgress(100)
  }

  h.controller.start()
  t.mock.timers.tick(4000)
  await new Promise((resolve) => setImmediate(resolve))

  assert.deepEqual(h.calls, [["check", false], ["stage", core.name]])
  assert.equal(h.notices.at(-1)?.title, "Bản cập nhật đã sẵn sàng")
  assert.equal(h.byId("update-dialog").open, false)

  await h.byId("check-update").onclick()
  assert.equal(h.byId("update-dialog").open, true)
  assert.equal(h.byId("update-reveal").hidden, false)
  assert.equal(h.byId("update-reveal").dataset.i18n, "update.restartToUpdate")

  await h.byId("update-reveal").onclick()
  assert.deepEqual(h.calls.slice(2), [["backup"], ["apply", core.name, "backup-id"]])
})

test("continue in background keeps the verified download without restarting", async () => {
  const h = makeSetup({ result: coreResult() })
  let finish
  h.updateDesktop.stageUpdate = (name) => new Promise((resolve) => {
    h.calls.push(["stage", name])
    finish = resolve
  })

  await h.byId("check-update").onclick()
  const pending = h.byId("update-light").onclick()
  h.byId("update-close").onclick()
  assert.equal(h.byId("update-dialog").open, false)

  finish()
  await pending
  assert.deepEqual(h.calls, [["check", true], ["stage", core.name]])
  assert.equal(h.notices.at(-1)?.title, "Bản cập nhật đã sẵn sàng")

  await h.byId("check-update").onclick()
  assert.equal(h.byId("update-reveal").hidden, false)
  assert.equal(h.byId("update-reveal").dataset.i18n, "update.restartToUpdate")
})

test("a second click cannot start a second download", async () => {
  const h = makeSetup({ result: coreResult() })
  let finish
  h.updateDesktop.stageUpdate = (name) => new Promise((resolve) => {
    h.calls.push(["stage", name])
    finish = resolve
  })

  await h.byId("check-update").onclick()
  const first = h.byId("update-light").onclick()
  const second = h.byId("update-light").onclick()
  assert.deepEqual(h.calls, [["check", true], ["stage", core.name]])

  finish()
  await Promise.all([first, second])
  assert.deepEqual(h.calls, [
    ["check", true], ["stage", core.name], ["backup"], ["apply", core.name, "backup-id"],
  ])
})

test("cancel stops the download without reporting a failure", async () => {
  const h = makeSetup({ result: coreResult() })
  let rejectStage
  h.updateDesktop.stageUpdate = (name) => new Promise((_resolve, reject) => {
    h.calls.push(["stage", name])
    rejectStage = reject
  })
  h.updateDesktop.cancelUpdate = async () => {
    h.calls.push(["cancel"])
    rejectStage(new Error("updateCanceled"))
  }

  await h.byId("check-update").onclick()
  const pending = h.byId("update-light").onclick()
  await h.byId("update-cancel-download").onclick()
  await pending

  assert.deepEqual(h.calls, [["check", true], ["stage", core.name], ["cancel"]])
  assert.match(h.byId("update-progress-text").textContent, /Đã hủy tải bản cập nhật/)
  assert.equal(h.notices.length, 0)
  assert.equal(h.byId("update-light").hidden, false)
  assert.equal(h.byId("update-light-label").dataset.i18n, "update.updateAndRestart")
})

test("a failed download keeps the app open and retries from the same action", async () => {
  const h = makeSetup({ result: coreResult() })
  let fail = true
  h.updateDesktop.stageUpdate = async (name) => {
    h.calls.push(["stage", name])
    if (fail) {
      fail = false
      throw new Error("updateDownloadFailed")
    }
    h.emitProgress(100)
  }

  await h.byId("check-update").onclick()
  await h.byId("update-light").onclick()
  assert.match(h.byId("update-progress-text").textContent, /Không thể chuẩn bị gói cập nhật/)
  assert.equal(h.byId("update-light-label").dataset.i18n, "update.retryUpdate")
  assert.equal(h.byId("update-installers").open, true)
  assert.deepEqual(h.calls, [["check", true], ["stage", core.name]])

  await h.byId("update-recheck").onclick()
  assert.equal(h.byId("update-light-label").dataset.i18n, "update.updateAndRestart")
  assert.doesNotMatch(h.byId("update-guidance").textContent, /Không tải được bản cập nhật nhẹ/)

  await h.byId("update-light").onclick()
  assert.deepEqual(h.calls.slice(3), [
    ["stage", core.name], ["backup"], ["apply", core.name, "backup-id"],
  ])
})

test("a failed backup preserves the verified update and retries", async () => {
  const h = makeSetup({ result: coreResult() })
  let fail = true
  h.projects.createUpdateBackup = async () => {
    h.calls.push(["backup"])
    if (fail) {
      fail = false
      throw new Error("updateBackupFailed")
    }
    return "backup-id"
  }

  await h.byId("check-update").onclick()
  await h.byId("update-light").onclick()
  assert.deepEqual(h.calls, [["check", true], ["stage", core.name], ["backup"]])
  assert.match(h.byId("update-progress-text").textContent, /Không sao lưu được dự án/)
  assert.equal(h.byId("update-reveal").dataset.i18n, "update.retryBackup")
  assert.equal(h.byId("update-reveal").hidden, false)

  await h.byId("update-reveal").onclick()
  assert.deepEqual(h.calls.slice(3), [["backup"], ["apply", core.name, "backup-id"]])
})

test("an unsigned core offers the verified installer as the single primary action", async () => {
  const installer = { name: "nixio_9.0.0_amd64.deb", size: 2048 }
  const h = makeSetup({
    result: coreResult({
      coreUnverified: true,
      detectedTarget: { platform: "linux", arch: "x64", packageKind: "deb" },
      release: { assets: [core, installer] },
      verifiedPackages: [installer.name],
    }),
  })

  await h.byId("check-update").onclick()
  assert.equal(h.byId("update-light").hidden, true)
  assert.equal(h.byId("update-recommended-installer").hidden, false)
  assert.match(h.byId("update-guidance").textContent, /chữ ký/)
  assert.match(h.byId("update-recommended-label").textContent, /Tải bộ cài phù hợp/)

  await h.byId("update-recommended-installer").onclick()
  assert.deepEqual(h.calls, [["check", true], ["stage", installer.name]])
  assert.equal(h.byId("update-reveal").hidden, false)
  assert.equal(h.byId("update-reveal").dataset.i18n, "update.backupAndOpen")

  await h.byId("update-reveal").onclick()
  assert.deepEqual(h.calls.slice(2), [["backup"], ["reveal", installer.name, "backup-id"]])
})

test("a core built for another Electron points at the installer instead", async () => {
  const installer = { name: "nixio_9.0.0_amd64.deb", size: 2048 }
  const h = makeSetup({
    result: coreResult({
      coreElectronMismatch: true,
      detectedTarget: { platform: "linux", arch: "x64", packageKind: "deb" },
      release: { assets: [{ name: "Nixio-9.0.0-linux-x64-core-e46.0.0.nxupdate", size: 1024 }, installer] },
      verifiedPackages: [installer.name],
    }),
  })

  await h.byId("check-update").onclick()
  assert.equal(h.byId("update-light").hidden, true)
  assert.equal(h.byId("update-recommended-installer").hidden, false)
  assert.match(h.byId("update-guidance").textContent, /Electron khác/)
  assert.match(h.byId("update-recommended-label").textContent, /Tải bộ cài phù hợp/)
})

test("a failed installer backup can still open the folder without one", async () => {
  const installer = { name: "nixio_9.0.0_amd64.deb", size: 2048 }
  const h = makeSetup({
    result: coreResult({
      coreUnverified: true,
      detectedTarget: { platform: "linux", arch: "x64", packageKind: "deb" },
      release: { assets: [core, installer] },
      verifiedPackages: [installer.name],
    }),
  })
  h.projects.createUpdateBackup = async () => {
    h.calls.push(["backup"])
    throw new Error("updateBackupFailed")
  }

  await h.byId("check-update").onclick()
  await h.byId("update-recommended-installer").onclick()
  await h.byId("update-reveal").onclick()

  assert.match(h.byId("update-progress-text").textContent, /Không sao lưu được dự án/)
  assert.equal(h.byId("update-reveal").dataset.i18n, "update.retryBackup")
  assert.equal(h.byId("update-open-installer").hidden, false)

  await h.byId("update-open-installer").onclick()
  assert.deepEqual(h.calls, [
    ["check", true], ["stage", installer.name], ["backup"], ["reveal", installer.name, null],
  ])
  assert.equal(h.byId("update-reveal").dataset.i18n, "update.openInstallerFolder")
  assert.equal(h.byId("update-open-installer").hidden, true)
  assert.match(h.byId("update-progress-text").textContent, /chưa sao lưu dự án/)
})

test("focus follows the primary action when staging replaces it", async () => {
  const installer = { name: "nixio_9.0.0_amd64.deb", size: 2048 }
  const h = makeSetup({
    result: coreResult({
      coreUnverified: true,
      detectedTarget: { platform: "linux", arch: "x64", packageKind: "deb" },
      release: { assets: [core, installer] },
      verifiedPackages: [installer.name],
    }),
  })

  await h.byId("check-update").onclick()
  const recommended = h.byId("update-recommended-installer")
  h.doc.activeElement = recommended
  await recommended.onclick()
  assert.equal(h.doc.activeElement, h.byId("update-reveal"))
})

test("status announcements describe phases, not every download tick", async () => {
  const h = makeSetup({ result: coreResult() })
  let finish
  h.updateDesktop.stageUpdate = () => new Promise((resolve) => { finish = resolve })

  await h.byId("check-update").onclick()
  const pending = h.byId("update-light").onclick()
  assert.match(h.live.textContent, /Đang tải bản cập nhật/)

  h.emitProgress(10)
  h.emitProgress(20)
  h.emitProgress(30)
  assert.match(h.live.textContent, /Đang tải bản cập nhật/)
  assert.doesNotMatch(h.live.textContent, /10|20|30/)

  h.emitProgress(100)
  assert.match(h.live.textContent, /Đang xác minh/)
  finish()
  await pending
})

test("a recheck that changes the release drops the staged package", async () => {
  const next = { name: "Nixio-9.0.1-linux-x64-core-e45.5.0.nxupdate", size: 1024 }
  const h = makeSetup({ result: coreResult() })
  let finish
  h.updateDesktop.stageUpdate = (name) => new Promise((resolve) => {
    h.calls.push(["stage", name])
    finish = resolve
  })

  await h.byId("check-update").onclick()
  const pending = h.byId("update-light").onclick()
  h.byId("update-close").onclick()
  finish()
  await pending
  await h.byId("check-update").onclick()
  assert.equal(h.byId("update-reveal").hidden, false)

  h.updateDesktop.checkUpdate = async (force) => {
    h.calls.push(["check", force])
    return coreResult({
      latestVersion: "9.0.1",
      release: { assets: [next] },
      verifiedPackages: [next.name],
    })
  }
  await h.byId("update-recheck").onclick()
  assert.equal(h.byId("update-reveal").hidden, true)
  assert.equal(h.byId("update-light").hidden, false)
})

test("startup recovery resumes the project even when checking rollback availability fails", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const h = makeSetup({ result: coreResult() })
  const recovery = { version: "9.0.0", backup: "backup-id" }
  h.updateDesktop.updateReady = async () => ({ applied: "9.0.0", version: "9.0.0", recovery })
  h.updateDesktop.updateState = async () => { throw Error("Unavailable") }
  h.projects.resumeAfterUpdate = async (value) => h.calls.push(["resume", value])
  h.updateDesktop.updateRecovered = async (value) => { h.calls.push(["acknowledge", value]); return true }
  h.controller.start()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(h.calls, [["resume", recovery], ["acknowledge", recovery]])
  assert.ok(h.notices.some(notice => notice.key === "app-update-applied"))
})

test("refreshing while a cancel request is pending cannot issue a second cancel", async () => {
  const h = makeSetup({ result: coreResult() })
  let finishDownload, finishCancel
  h.updateDesktop.stageUpdate = () => new Promise((_resolve, reject) => { finishDownload = reject })
  h.updateDesktop.cancelUpdate = () => {
    h.calls.push(["cancel"])
    return new Promise(resolve => { finishCancel = resolve })
  }
  await h.byId("check-update").onclick()
  const download = h.byId("update-light").onclick()
  const cancelButton = h.byId("update-cancel-download")
  const cancel = cancelButton.onclick()
  h.controller.refreshLocale()
  assert.equal(cancelButton.disabled, true)
  await cancelButton.onclick()
  assert.equal(h.calls.filter(([action]) => action === "cancel").length, 1)
  finishCancel()
  finishDownload(Error("updateCanceled"))
  await Promise.all([cancel, download])
})

test("a late cancellation error cannot replace the verified package status", async () => {
  const h = makeSetup({ result: coreResult() })
  let finishDownload, failCancel
  h.updateDesktop.stageUpdate = () => new Promise(resolve => { finishDownload = resolve })
  h.updateDesktop.cancelUpdate = () => new Promise((_resolve, reject) => { failCancel = reject })
  await h.byId("check-update").onclick()
  const download = h.byId("update-light").onclick()
  const cancel = h.byId("update-cancel-download").onclick()
  finishDownload()
  await download
  assert.equal(h.byId("update-reveal").hidden, false)
  const status = h.byId("update-progress-text").textContent
  failCancel(Error("updateBusy"))
  await cancel
  assert.equal(h.byId("update-progress-text").textContent, status)
  assert.ok(!h.calls.some(([action]) => action === "apply"))
})
