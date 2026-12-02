const { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } = require("node:fs")
const { randomUUID } = require("node:crypto")
const path = require("node:path")

// The renderer keeps its own copy of the last check so the dialog can stay quiet, but clearing
// storage (or a fresh profile) must not restart API calls against the unauthenticated GitHub
// budget. The timestamp that decides therefore lives here, in main, across launches.
const cooldownMs = 24 * 60 * 60 * 1000
const maxStateBytes = 256

function readLastCheck(file) {
  try {
    const info = lstatSync(file)
    if (!info.isFile() || info.size > maxStateBytes) return 0
    const raw = readFileSync(file, "utf8")
    const value = JSON.parse(raw)?.checkedAt
    return Number.isSafeInteger(value) && value > 0 ? value : 0
  } catch {
    return 0
  }
}

function markChecked(file, now = Date.now()) {
  const directory = path.dirname(file)
  const temporary = path.join(directory, ".update-check-" + randomUUID())
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const fd = openSync(temporary, "wx", 0o600)
    try {
      writeFileSync(fd, JSON.stringify({ checkedAt: now }))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temporary, file)
    return true
  } catch {
    return false
  } finally {
    try { rmSync(temporary, { force: true }) } catch {}
  }
}

class CheckThrottle {
  constructor(directory, { now = Date.now, cooldown = cooldownMs } = {}) {
    this.file = path.join(directory, "update-check.json")
    this.now = now
    this.cooldown = cooldown
  }

  // `force` is the renderer's hint from a button press; the value is only ever compared, never
  // trusted for anything else.
  allows(force) {
    if (force === true) return true
    const lastCheckedAt = readLastCheck(this.file)
    const elapsed = this.now() - lastCheckedAt
    // A timestamp in the future (clock moved back, or a restored profile) would otherwise hold the
    // cooldown until the machine catches up, so it counts as expired.
    return !lastCheckedAt || elapsed >= this.cooldown || elapsed < 0
  }

  record() {
    return markChecked(this.file, this.now())
  }
}

module.exports = { CheckThrottle, readLastCheck, markChecked, cooldownMs }
