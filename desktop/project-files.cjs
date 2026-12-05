const { RecoveryCatalog, validId } = require("./recovery-catalog.cjs")
const { rename, stat, unlink } = require("node:fs/promises")
const path = require("node:path")
const { createHash, randomUUID } = require("node:crypto")
const { fileDigest } = require("./update-download.cjs")

class ProjectFiles {
  constructor(worker, directory, window, dialog, encodePng) {
    this.worker = worker
    this.encodePng = encodePng
    this.dialog = dialog
    this.catalog = new RecoveryCatalog(directory)
    this.activeId = randomUUID()
    this.candidates = new Map()
    this.recovery = path.join(directory, "recovery.khungthoai")
    this.window = window
    this.readers = new Map()
    this.writers = new Map()
    this.projectPath = null
    this.updateBackup = null
  }

  async status() {
    const exists = async (file) => Boolean(await stat(file).catch(() => null))
    return { recovery: await exists(this.recovery), backup: await exists(this.recovery + ".bak"), projects: (await this.catalog.list()).length }
  }

  async open(mode) {
    let file
    let projectId
    const isRecovery = Boolean(mode?.snapshotId || mode?.backup === true)
    if (typeof mode === "object" && mode?.projectId) {
      projectId = mode.projectId
      file = await this.catalog.resolve(mode.projectId, mode.snapshotId, mode.backup === true)
    } else if (mode === "recovery" || mode === "backup") file = this.recovery + (mode === "backup" ? ".bak" : "")
    else {
      const selection = await this.dialog.showOpenDialog(this.window(), {
        filters: [{ name: "Nixio", extensions: ["khungthoai"] }], properties: ["openFile"],
      })
      if (selection.canceled || !selection.filePaths?.[0]) return null
      file = selection.filePaths[0]
    }
    const { result: info } = await this.worker.call("fileOpen", { path: file })
    const id = randomUUID()
    this.readers.set(id, { nativeId: info.id, size: info.size, offset: 0 })
    if (!isRecovery && !["recovery", "backup"].includes(mode)) this.candidates.set(id, file)
    // A catalogue snapshot is named after its timestamp, so the title the user gave the project
    // travels with the file; without it the renderer would rename the project to that file name.
    const title = projectId ? await this.catalog.title(projectId) : null
    return {
      id, name: path.basename(file), size: info.size, projectId, title,
      recovery: isRecovery || ["recovery", "backup"].includes(mode),
    }
  }

  async read(id) {
    const item = this.readers.get(id)
    if (!item) throw new Error("Phiên đọc dự án đã kết thúc.")
    try {
      const response = await this.worker.call("fileReadNext", { id: item.nativeId })
      if (response.result.size !== item.size) throw new Error("Tệp dự án đã thay đổi trong khi đọc.")
      item.offset += response.data.length
      if (item.offset === item.size) await this.cancelRead(id)
      return response.data
    } catch (error) { await this.cancelRead(id).catch(() => {}); throw error }
  }

  async begin(mode, name, projectId = this.activeId, expectedSize) {
    if (!validId(projectId)) throw new Error("Mã dự án không hợp lệ.")
    const update = mode === "update-backup"
    const archive = mode === "zip" || mode === "profile-zip"
    if (update && (projectId !== this.activeId || !Number.isSafeInteger(expectedSize) || expectedSize < 16 ||
        [...this.writers.values()].some((item) => item.mode === mode))) throw new Error("updateBackupFailed")
    const title = String(name || "Nixio").replace(/\.khungthoai$/i, "")
    let file = mode === "autosave" || update ? await this.catalog.prepare(projectId, { update }) : null
    if (!file) {
      const selection = await this.dialog.showSaveDialog(this.window(), {
        defaultPath: mode === "project" && this.projectPath ? this.projectPath : path.basename(String(name || "nixio.khungthoai")),
        filters: [{ name: mode === "zip" ? "ZIP PNG" : archive ? "ZIP" : "Nixio", extensions: [archive ? "zip" : "khungthoai"] }],
      })
      if (selection.canceled || !selection.filePath) return null
      file = selection.filePath
    }
    const target = update ? file + ".pending" : file
    const operation = mode === "profile-zip" ? "zipProfileBegin" : archive ? "zipBegin" : "fileBegin"
    const { result } = await this.worker.call(operation, { path: target, backup: mode === "project" })
    const id = randomUUID()
    this.writers.set(id, {
      nativeId: result.id, file, mode, projectId, title,
      ...(update && { target, expectedSize, received: 0, hash: createHash("sha256"), writing: false }),
    })
    return { id }
  }

  async write(id, operation, options, data) {
    const item = this.writers.get(id)
    if (!item) throw new Error("Phiên ghi tệp đã kết thúc.")
    if (item.mode === "profile-zip") return this.writeProfileZip(id, item, operation, options, data)
    const allowed = item.mode === "zip" ? ["zipPage", "fileCommit", "fileCancel"] : ["fileAppend", "fileCommit", "fileCancel"]
    if (!allowed.includes(operation)) throw new Error("Thao tác ghi tệp không hợp lệ.")
    if (item.mode === "update-backup") return this.writeUpdateBackup(id, item, operation, data)
    if (operation === "zipPage" && this.encodePng) {
      const response = await this.encodePng(options, data)
      data = response.data
      operation = "zipAppend"
    }
    const closing = operation === "fileCommit" || operation === "fileCancel"
    let response
    try {
      response = await this.worker.call(operation, { ...options, id: item.nativeId }, data)
    } finally {
      // The worker drops the native transfer before Commit finishes, so a failed commit must not
      // leave a dead handle behind in the writer map.
      if (closing) this.writers.delete(id)
    }
    if (operation === "fileCommit") {
      if (item.mode === "project") this.projectPath = item.file
      if (item.mode !== "zip") {
        await this.catalog.committed(item.projectId, item.title, item.mode === "project" ? item.file : null)
      }
    }
    return response.result
  }

  async writeProfileZip(id, item, operation, options, data) {
    if (item.writing || !["zipProfileEntry", "fileCommit", "fileCancel"].includes(operation)) throw new Error("PROFILE_ZIP_FAILED")
    item.writing = true
    try {
      const entry = operation === "zipProfileEntry"
      const { result } = await this.worker.call(
        operation, { id: item.nativeId, ...(entry && { name: options?.name }) }, entry ? data : undefined,
      )
      return result
    } catch {
      throw new Error("PROFILE_ZIP_FAILED")
    } finally {
      item.writing = false
      if (operation !== "zipProfileEntry") this.writers.delete(id)
    }
  }

  async writeUpdateBackup(id, item, operation, data) {
    if (item.writing) throw new Error("updateBackupFailed")
    item.writing = true
    try {
      if (operation === "fileAppend") {
        if (!(data instanceof Uint8Array) || !data.byteLength || item.received + data.byteLength > item.expectedSize) {
          throw new Error("updateBackupFailed")
        }
        await this.worker.call(operation, { id: item.nativeId }, data)
        item.hash.update(data)
        item.received += data.byteLength
        return {}
      }
      if (operation === "fileCancel") {
        await this.worker.call("fileCancel", { id: item.nativeId })
        return {}
      }
      if (item.received !== item.expectedSize) throw new Error("updateBackupFailed")
      await this.worker.call("fileCommit", { id: item.nativeId })
      const digest = item.hash.digest("hex")
      if ((await stat(item.target)).size !== item.expectedSize || await fileDigest(item.target) !== digest ||
          item.projectId !== this.activeId || this.writers.get(id) !== item) throw new Error("updateBackupFailed")
      await rename(item.target, item.file)
      await this.catalog.committed(item.projectId, item.title, null, { update: true })
      this.updateBackup = { id, projectId: item.projectId, file: item.file, size: item.expectedSize, digest }
      return { backupId: id }
    } catch {
      await this.worker.call("fileCancel", { id: item.nativeId }).catch(() => {})
      this.writers.delete(id)
      await unlink(item.target).catch(() => {})
      throw new Error("updateBackupFailed")
    } finally {
      item.writing = false
      if (operation !== "fileAppend") this.writers.delete(id)
    }
  }

  async updateBackupReady(id) {
    const backup = this.updateBackup
    if (!backup || backup.id !== id || backup.projectId !== this.activeId) return false
    const info = await stat(backup.file).catch(() => null)
    if (!info?.isFile() || info.size !== backup.size) return false
    const digest = await fileDigest(backup.file).catch(() => null)
    return backup === this.updateBackup && backup.projectId === this.activeId && digest === backup.digest
  }

  async updateBackupReference(id) {
    if (!(await this.updateBackupReady(id)) || this.updateBackup?.id !== id) return null
    const { projectId, file } = this.updateBackup
    return { projectId, snapshotId: path.basename(file) }
  }

  async activate(id, candidate) {
    if (!validId(id)) throw new Error("Mã dự án không hợp lệ.")
    this.activeId = id
    this.updateBackup = null
    const candidatePath = this.candidates.get(candidate)
    this.candidates.delete(candidate)
    const metadata = await this.catalog.metadata(id)
    // A second activation can overtake the catalog read; only the latest active project may update projectPath.
    if (this.activeId !== id) return
    this.projectPath = candidatePath ?? metadata.path
  }

  async cancelAll() {
    for (const [id, item] of [...this.writers]) {
      if (item.mode === "profile-zip") {
        // The worker serializes this behind any pending entry while the renderer loses its handle.
        this.writers.delete(id)
        await this.worker.call("fileCancel", { id: item.nativeId }).catch(() => {})
      } else {
        await this.write(id, "fileCancel").catch(() => {})
        this.writers.delete(id)
      }
    }
    for (const id of [...this.readers.keys()]) await this.cancelRead(id).catch(() => {})
    this.candidates.clear()
  }

  discardOpen(id) { this.candidates.delete(id) }

  async cancelRead(id) {
    const item = this.readers.get(id)
    this.readers.delete(id)
    if (item) await this.worker.call("fileClose", { id: item.nativeId })
  }
}
module.exports = { ProjectFiles }
