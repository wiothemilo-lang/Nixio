const { createHash, randomUUID } = require("node:crypto")
const path = require("node:path")
const { Transform } = require("node:stream")
const { pipeline } = require("node:stream/promises")
const { validId, validSnapshot } = require("./recovery-catalog.cjs")
const { coreFiles, parts, coreAssetName, validVersion, newerVersion, workerName, validManifest, readPackage, matchesFile } = require("./core-package.cjs")
const {
  createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, openSync, closeSync,
  readFileSync, readdirSync, renameSync, rmSync, writeFileSync, fsyncSync,
} = coreFiles
const { mkdtemp, rename, rm, writeFile } = coreFiles.promises

const stateKeys = ["active", "previous", "pending", "booting", "failed"]
const coreDirectory = "update-core"
const validRecovery = (reference) => validId(reference?.projectId) && validSnapshot(reference?.snapshotId) &&
  reference.snapshotId.startsWith("update-")

function readJson(file) {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.size > 4096) throw new Error("Invalid core data")
  return JSON.parse(readFileSync(file, "utf8"))
}

class CoreUpdate {
  constructor(userData, runtime, baseVersion) {
    this.directory = path.join(userData, coreDirectory)
    this.stateFile = path.join(this.directory, "state.json")
    this.runtime = runtime
    this.baseVersion = baseVersion
  }

  state() {
    let state
    try { state = readJson(this.stateFile) } catch {}
    const versions = Object.fromEntries(stateKeys.map((key) => [key, validVersion(state?.[key]) ? state[key] : null]))
    const recovery = validRecovery(state?.recovery)
      ? { projectId: state.recovery.projectId, snapshotId: state.recovery.snapshotId } : null
    return { ...versions, recovery }
  }

  save(state) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const temporary = path.join(this.directory, ".state-" + randomUUID())
    try {
      const fd = openSync(temporary, "wx", 0o600)
      try {
        writeFileSync(fd, JSON.stringify(state))
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(temporary, this.stateFile)
    } finally {
      try { rmSync(temporary, { force: true }) } catch {}
    }
  }

  files(directory) {
    return {
      app: path.join(directory, "app.asar"),
      worker: path.join(directory, workerName(this.runtime.platform)),
    }
  }

  verified(version) {
    if (!newerVersion(version, this.baseVersion)) return null
    try {
      const directory = path.join(this.directory, version)
      if (!lstatSync(directory).isDirectory()) return null
      const manifest = readJson(path.join(directory, "manifest.json"))
      const files = this.files(directory)
      if (!validManifest(manifest, version, this.runtime) || !parts.every((part) =>
        lstatSync(files[part]).isFile() && matchesFile(files[part], manifest[part]))) return null
      return { version, ...files }
    } catch {
      return null
    }
  }

  async stage(file, { version, digest }, recovery = null) {
    const before = this.state()
    if (!coreAssetName(version, this.runtime) || !newerVersion(version, before.active || this.baseVersion) ||
        before.failed === version || before.booting || before.pending) throw new Error("updateUnavailable")

    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const slot = path.join(this.directory, version)
    const temporary = await mkdtemp(path.join(this.directory, ".stage-"))
    try {
      const fd = openSync(file, "r")
      try {
        const { manifest, offset, header } = readPackage(fd, version, this.runtime)
        const hash = createHash("sha256").update(header)
        const files = this.files(temporary)
        let start = offset
        for (const part of parts) {
          const { size } = manifest[part]
          const input = createReadStream(file, { fd, autoClose: false, start, end: start + size - 1 })
          const verify = new Transform({
            transform(chunk, _encoding, done) {
              hash.update(chunk)
              done(null, chunk)
            },
          })
          await pipeline(input, verify, createWriteStream(files[part], { flags: "wx", mode: part === "worker" ? 0o700 : 0o600 }))
          if (!matchesFile(files[part], manifest[part])) throw new Error("updateIntegrityFailed")
          start += size
        }
        if ("sha256:" + hash.digest("hex") !== digest) throw new Error("updateIntegrityFailed")
        await writeFile(path.join(temporary, "manifest.json"), JSON.stringify(manifest), { flag: "wx", mode: 0o600 })
      } finally {
        closeSync(fd)
      }
      await rm(slot, { recursive: true, force: true })
      await rename(temporary, slot)
      this.save({ ...before, recovery, pending: version })
    } finally {
      await rm(temporary, { recursive: true, force: true }).catch(() => {})
    }
  }

  select() {
    if (!existsSync(this.stateFile)) {
      this.prune(this.state())
      return null
    }
    const state = this.state()
    const before = JSON.stringify(state)
    const rememberFailure = (version) => {
      if (!state.failed || newerVersion(version, state.failed)) state.failed = version
    }
    if (state.booting) {
      const failed = state.booting
      rememberFailure(failed)
      if (state.active === failed) {
        state.active = state.previous
        state.previous = null
      }
      state.booting = null
      state.pending = null
    }

    let selected = this.verified(state.pending)
    if (state.pending && !selected && newerVersion(state.pending, this.baseVersion)) rememberFailure(state.pending)
    if (!selected && state.active) {
      selected = this.verified(state.active)
      if (!selected) {
        if (newerVersion(state.active, this.baseVersion)) rememberFailure(state.active)
        selected = this.verified(state.previous)
        state.previous = null
        state.active = selected?.version ?? null
      }
    }
    state.pending = null
    state.booting = selected?.version ?? null
    if (JSON.stringify(state) !== before) this.save(state)
    this.prune(state)
    return selected
  }

  healthy(version) {
    const state = this.state()
    if (state.booting !== version) throw new Error("Unexpected core version")
    const applied = state.active !== version
    if (applied) {
      state.previous = state.active
      state.active = version
    }
    state.booting = null
    this.save(state)
    this.prune(state)
    return applied
  }

  rollback(recovery = null) {
    const state = this.state()
    if (!state.active || state.pending || state.booting) throw new Error("updateUnavailable")
    const failed = newerVersion(state.failed, state.active) ? state.failed : state.active
    this.save({ ...state, recovery, failed, active: this.verified(state.previous)?.version ?? null, previous: null })
  }

  takeRecovery() {
    const state = this.state()
    if (!state.recovery) return null
    this.save({ ...state, recovery: null })
    return state.recovery
  }

  prune(state) {
    try {
      const kept = new Set([state.active, state.previous, state.pending, state.booting])
      for (const entry of readdirSync(this.directory)) {
        if ((validVersion(entry) && !kept.has(entry)) || entry.startsWith(".stage-") || entry.startsWith(".state-")) {
          rmSync(path.join(this.directory, entry), { force: true, recursive: true })
        }
      }
    } catch {
      // A locked or unwritable slot can be cleaned up on a later launch.
    }
  }
}

// The manager belongs to the installed bootstrap, which can predate the downloaded main.
// Use its existing state/save contract so older installations can acknowledge recovery too.
function acknowledgeRecovery(manager, reference) {
  const state = manager.state()
  if (!validRecovery(reference) || reference.projectId !== state.recovery?.projectId ||
      reference.snapshotId !== state.recovery?.snapshotId) return false
  manager.save({ ...state, recovery: null })
  return true
}

module.exports = { CoreUpdate, acknowledgeRecovery }
