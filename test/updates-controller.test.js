import assert from "node:assert/strict"
import test from "node:test"
import { setupUpdates } from "../src/controllers/updates.js"

function element() {
  return {
    dataset: {},
    children: [],
    append(...children) { this.children.push(...children) },
    replaceChildren(...children) { this.children = children },
    querySelectorAll() { return this.children },
    showModal() { this.open = true },
    close() { this.open = false },
    addEventListener() {},
    focus() {},
  }
}

test("a staged update can be reopened without checking again, and installation backs up the current project", async () => {
  globalThis.document = { createElement: element }
  globalThis.localStorage = { getItem: () => null, setItem() {} }
  const elements = new Map()
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, element())
    return elements.get(id)
  }
  const notices = []
  const calls = []
  const core = { name: "Nixio-9.0.0-linux-x64-core-e45.5.0.nxupdate", size: 1024 }
  const { promise, resolve } = Promise.withResolvers()
  let onProgress
  setupUpdates({
    byId,
    i18n: { t: (key, params) => params?.percent === undefined ? key : key + " " + params.percent },
    notifications: { notify: (notice) => notices.push(notice) },
    projects: {
      async createUpdateBackup() {
        calls.push(["backup"])
        return "backup-id"
      },
    },
    status() {},
    updateDesktop: {
      async checkUpdate(force) {
        calls.push(["check", force])
        return {
          ok: true, hasUpdate: true, currentVersion: "1.4.4", latestVersion: "9.0.0",
          release: { assets: [core] },
          verifiedPackages: [core.name],
        }
      },
      async stageUpdate(name) {
        calls.push(["stage", name])
        await promise
      },
      async applyUpdate(name, backup) { calls.push(["apply", name, backup]) },
      onUpdateProgress(callback) { onProgress = callback },
    },
  })

  await byId("check-update").onclick()
  const pending = byId("update-light").onclick()
  byId("update-close").onclick()
  onProgress(45)
  assert.equal(byId("update-dialog").open, false)
  assert.equal(byId("update-progress").textContent, "update.downloadProgress 45")
  assert.deepEqual(calls, [["check", true], ["stage", core.name]])

  resolve()
  await pending
  assert.equal(notices.at(-1)?.title, "update.readyTitle")
  await byId("check-update").onclick()
  assert.equal(byId("update-dialog").open, true)
  assert.equal(byId("update-reveal").hidden, false)
  assert.deepEqual(calls, [["check", true], ["stage", core.name]])
  await byId("update-reveal").onclick()
  assert.deepEqual(calls.slice(2), [["backup"], ["apply", core.name, "backup-id"]])
})
