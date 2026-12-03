import assert from "node:assert/strict"
import test from "node:test"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { closeSync, openSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import corePackage from "../desktop/core-package.cjs"
import updates from "../desktop/core-update.cjs"
import { packageCoreUpdate } from "../scripts/package-release.mjs"

const { coreAssetName, workerName } = corePackage
const { CoreUpdate, acknowledgeRecovery } = updates
const runtime = { platform: "linux", arch: "x64", electron: "45.5.0" }

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "nixio-core-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const resources = path.join(root, "resources")
  const worker = path.join(resources, "native-worker")
  await mkdir(worker, { recursive: true })
  await writeFile(path.join(resources, "app.asar"), "test asar")
  await writeFile(path.join(worker, workerName(runtime.platform)), "test worker")

  const artifact = async (version, target = runtime) => {
    const file = await packageCoreUpdate({ version, runtime: target, resources, outDir: root })
    const content = await readFile(file)
    const digest = "sha256:" + createHash("sha256").update(content).digest("hex")
    return { file, version, digest, content }
  }
  const updater = (base = "1.4.1", options = runtime) => new CoreUpdate(root, options, base)
  return { artifact, root, updater }
}

test("core packages are deterministic and boot only after verified staging", async (t) => {
  const { artifact, updater } = await fixture(t)
  const first = await artifact("1.4.2")
  const second = await artifact("1.4.2")
  assert.deepEqual(first.content, second.content)
  const manager = updater()
  assert.equal(manager.select(), null)
  await manager.stage(first.file, first)
  assert.equal(manager.state().pending, "1.4.2")
  const trial = updater().select()
  assert.equal(trial.version, "1.4.2")
  assert.equal(await readFile(trial.app, "utf8"), "test asar")
  assert.equal(await readFile(trial.worker, "utf8"), "test worker")
  assert.equal(manager.healthy(trial.version), true)
  assert.equal(updater().select().version, trial.version)
  assert.equal(manager.healthy(trial.version), false)
  assert.deepEqual((await readdir(manager.directory)).sort(), ["1.4.2", "state.json"])
})

test("an interrupted trial falls back to the preceding core then the embedded version", async (t) => {
  const { artifact, updater } = await fixture(t)
  const manager = updater()
  for (const version of ["1.4.2", "1.4.3", "1.4.4"]) {
    const candidate = await artifact(version)
    await manager.stage(candidate.file, candidate)
    assert.equal(updater().select().version, version)
    if (version !== "1.4.4") manager.healthy(version)
  }
  assert.equal(updater().select().version, "1.4.3")
  assert.equal(manager.state().failed, "1.4.4")
  assert.equal(updater().select().version, "1.4.2")
  assert.equal(updater().select(), null)
  assert.equal(manager.state().failed, "1.4.4")
  assert.deepEqual(await readdir(manager.directory), ["state.json"])
})

test("manual rollback retains a known working version and blocks re-offering the rejected core", async (t) => {
  const { artifact, updater } = await fixture(t)
  const manager = updater()
  for (const version of ["1.4.2", "1.4.3"]) {
    const candidate = await artifact(version)
    await manager.stage(candidate.file, candidate)
    manager.healthy(manager.select().version)
  }
  manager.rollback()
  assert.equal(updater().select().version, "1.4.2")
  assert.equal(manager.healthy("1.4.2"), false)
  const rejected = await artifact("1.4.3")
  await assert.rejects(manager.stage(rejected.file, rejected), { message: "updateUnavailable" })
  manager.rollback()
  assert.equal(updater().select(), null)
  assert.equal(manager.state().failed, "1.4.3")
})

test("wrong release digest, invalid runtime and truncated packages never become pending", async (t) => {
  const { artifact, updater } = await fixture(t)
  const candidate = await artifact("1.4.2")
  const manager = updater()
  await assert.rejects(manager.stage(candidate.file, { ...candidate, digest: "sha256:" + "0".repeat(64) }), {
    message: "updateIntegrityFailed",
  })
  const mismatch = updater("1.4.1", { ...runtime, electron: "46.0.0" })
  await assert.rejects(mismatch.stage(candidate.file, candidate), { message: "updateIntegrityFailed" })
  await writeFile(candidate.file, candidate.content.subarray(0, -1))
  await assert.rejects(manager.stage(candidate.file, candidate), { message: "updateIntegrityFailed" })
  assert.equal(manager.state().pending, null)
  assert.deepEqual(await readdir(manager.directory), [])
  // Every pair the packaged app can start on gets a name; the manifest pins it at stage time.
  assert.equal(coreAssetName("1.4.2", { ...runtime, arch: "arm64" }), "Nixio-1.4.2-linux-arm64-core-e45.5.0.nxupdate")
  assert.equal(coreAssetName("1.4.2", { ...runtime, platform: "darwin", arch: "arm64" }), "Nixio-1.4.2-mac-arm64-core-e45.5.0.nxupdate")
  assert.equal(coreAssetName("1.4.2-beta.1", runtime), "Nixio-1.4.2-beta.1-linux-x64-core-e45.5.0.nxupdate")
  assert.equal(coreAssetName("1.4.2", { ...runtime, electron: "45.5.0-beta" }), "Nixio-1.4.2-linux-x64-core-e45.5.0-beta.nxupdate")
  assert.equal(coreAssetName("1.4.2", { ...runtime, arch: "ia32" }), null)
})

test("altered core bytes and obsolete overlays fall back to the installed application", async (t) => {
  const { artifact, updater } = await fixture(t)
  const candidate = await artifact("1.4.2")
  const manager = updater()
  await manager.stage(candidate.file, candidate)
  const trial = manager.select()
  manager.healthy(trial.version)
  await writeFile(trial.app, "bad bytes")
  assert.equal(updater().select(), null)
  assert.equal(manager.state().failed, "1.4.2")

  const next = await artifact("1.4.3")
  await manager.stage(next.file, next)
  manager.healthy(manager.select().version)
  const installedUpgrade = updater("1.4.3")
  assert.equal(installedUpgrade.select(), null)
  assert.equal(installedUpgrade.state().active, null)
})

test("a prerelease core is staged, replaced by its successor and by the stable release", async (t) => {
  const { artifact, updater } = await fixture(t)
  const manager = updater("1.4.1")
  for (const version of ["1.4.2-beta.1", "1.4.2-beta.2", "1.4.2"]) {
    const candidate = await artifact(version)
    await manager.stage(candidate.file, candidate)
    assert.equal(updater().select().version, version)
    manager.healthy(version)
  }
  assert.equal(manager.state().active, "1.4.2")
  // SemVer 2.0: a prerelease never displaces the release it belongs to.
  const older = await artifact("1.4.2-beta.1")
  await assert.rejects(manager.stage(older.file, older), { message: "updateUnavailable" })
})

test("the restart recovery reference survives launches until the matching snapshot is acknowledged", async (t) => {
  const { artifact, updater } = await fixture(t)
  const manager = updater()
  const candidate = await artifact("1.4.2")
  const recovery = {
    projectId: "0e3f1f1c-a02c-4ba6-8519-9e74498f21b7",
    snapshotId: "update-1764000000000-6f1e0c0d-7f26-4f0d-9a0f-0e0a2f8f1b2c.khungthoai",
  }
  await manager.stage(candidate.file, candidate, recovery)
  manager.healthy(manager.select().version)
  assert.deepEqual(updater().state().recovery, recovery)
  assert.equal(acknowledgeRecovery(manager, null), false)
  assert.equal(acknowledgeRecovery(manager, { ...recovery, snapshotId: recovery.snapshotId.replace("1764", "1765") }), false)
  assert.deepEqual(manager.state().recovery, recovery)
  assert.equal(acknowledgeRecovery(manager, recovery), true)
  assert.equal(updater().state().recovery, null)
  assert.equal(acknowledgeRecovery(manager, recovery), false)
})

test("recovery acknowledgement works with the state/save contract of an older bootstrap", () => {
  const recovery = {
    projectId: "0e3f1f1c-a02c-4ba6-8519-9e74498f21b7",
    snapshotId: "update-1764000000000-6f1e0c0d-7f26-4f0d-9a0f-0e0a2f8f1b2c.khungthoai",
  }
  let state = { active: "1.4.2", recovery }
  const manager = { state: () => state, save: (next) => { state = next } }
  assert.equal(acknowledgeRecovery(manager, recovery), true)
  assert.deepEqual(state, { active: "1.4.2", recovery: null })
})

test("framing-only validation rejects a null manifest with the integrity error", async (t) => {
  const { root } = await fixture(t)
  const file = path.join(root, "invalid.nxupdate")
  await writeFile(file, corePackage.packageHeader(null))
  const fd = openSync(file)
  try {
    assert.throws(() => corePackage.readPackage(fd), { message: "updateIntegrityFailed" })
  } finally {
    closeSync(fd)
  }
})
