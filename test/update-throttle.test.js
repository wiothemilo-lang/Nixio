import assert from "node:assert/strict"
import test from "node:test"
import os from "node:os"
import path from "node:path"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import throttle from "../desktop/update-throttle.cjs"

const { CheckThrottle, cooldownMs } = throttle
const hour = 60 * 60 * 1000

async function temporary(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nixio-throttle-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test("the check throttle allows the first check, then holds the cooldown across launches", async (t) => {
  const directory = await temporary(t)
  let now = 1000
  const first = new CheckThrottle(directory, { now: () => now })
  assert.equal(first.allows(false), true)
  first.record()
  assert.equal(JSON.parse(await readFile(path.join(directory, "update-check.json"), "utf8")).checkedAt, 1000)

  // A second launch reads the timestamp the first one wrote, not its own memory.
  now += hour
  assert.equal(new CheckThrottle(directory, { now: () => now }).allows(false), false)
  // A button press still goes through.
  assert.equal(new CheckThrottle(directory, { now: () => now }).allows(true), true)

  now += cooldownMs
  const later = new CheckThrottle(directory, { now: () => now })
  assert.equal(later.allows(false), true)
  later.record()
  assert.equal(JSON.parse(await readFile(path.join(directory, "update-check.json"), "utf8")).checkedAt, now)
  assert.deepEqual((await readdir(directory)).sort(), ["update-check.json"])
})

test("a timestamp from the future does not hold the cooldown until the clock catches up", async (t) => {
  const directory = await temporary(t)
  await writeFile(path.join(directory, "update-check.json"), JSON.stringify({ checkedAt: 5_000_000_000_000 }))
  assert.equal(new CheckThrottle(directory, { now: () => 1000 }).allows(false), true)
  // And it is rewritten, so the next launch starts from the corrected clock.
  assert.equal(new CheckThrottle(directory, { now: () => 2000 }).record(), true)
  assert.equal(JSON.parse(await readFile(path.join(directory, "update-check.json"), "utf8")).checkedAt, 2000)
})

test("a corrupt or hostile check file never blocks a check and is replaced, not grown", async (t) => {
  const directory = await temporary(t)
  const file = path.join(directory, "update-check.json")
  for (const content of ["", "not json", "{}", '{"checkedAt":"soon"}', '{"checkedAt":-4}', "x".repeat(4000)]) {
    await writeFile(file, content)
    const guard = new CheckThrottle(directory)
    assert.equal(guard.allows(false), true, content.slice(0, 12))
    assert.equal(guard.record(), true)
    assert.ok((await readFile(file, "utf8")).length < 64)
  }
  // A directory squatting on the file name is not fatal either: the write fails, so every check
  // runs, and that is the safe direction.
  await rm(file)
  await mkdir(file)
  assert.equal(new CheckThrottle(directory).allows(false), true)
  assert.equal(new CheckThrottle(directory).record(), false)
})

test("a read-only state directory keeps the check working for the running session", async (t) => {
  const directory = await temporary(t)
  const guard = new CheckThrottle(path.join(directory, "missing", "deeper"))
  assert.equal(guard.record(), true)
  assert.equal(guard.allows(false), false)
})

test("an oversized check file is refused instead of accepting a truncated JSON prefix", async (t) => {
  const directory = await temporary(t)
  const file = path.join(directory, "update-check.json")
  await writeFile(file, JSON.stringify({ checkedAt: 1000 }).padEnd(1024, " "))
  assert.equal(new CheckThrottle(directory, { now: () => 2000 }).allows(false), true)
})
