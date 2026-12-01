import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  MAX_BYTES,
  MODEL_CONFIG_CHANNELS,
  ModelConfigStore,
  configFilePath,
  sanitizeModelConfigError,
} from "../desktop/model-config.cjs"

async function workspace() {
  const userData = await mkdtemp(path.join(os.tmpdir(), "nixio-config-"))
  return { userData, store: new ModelConfigStore({ userData }) }
}

test("a first run has no file and reading it creates nothing", async () => {
  const { userData, store } = await workspace()
  try {
    assert.deepEqual(await store.read(), { text: null })
    assert.deepEqual(await readdir(userData), [])
    assert.equal(path.basename(configFilePath(userData)), "model-config.json")
    assert.equal(configFilePath(userData), path.join(userData, "model-config.json"))
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test("a written catalogue reads back byte for byte in a private file and leaves no temp behind", async () => {
  const { userData, store } = await workspace()
  try {
    const text = JSON.stringify({ version: 1, providers: [{ id: "a", label: "A", baseUrl: "http://localhost:1/v1" }] }, null, 2)
    assert.deepEqual(await store.write(text), { saved: true })
    assert.equal(await readFile(path.join(userData, "model-config.json"), "utf8"), text)
    assert.deepEqual(await store.read(), { text })
    assert.deepEqual(await readdir(userData), ["model-config.json"])
    if (process.platform !== "win32") {
      assert.equal((await stat(path.join(userData, "model-config.json"))).mode & 0o777, 0o600)
    }
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test("rewriting replaces the document instead of appending to it", async () => {
  const { userData, store } = await workspace()
  try {
    await store.write("first")
    await store.write("second")
    assert.deepEqual(await store.read(), { text: "second" })
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test("an oversized document is refused before it is written and stays readable when stored", async () => {
  const { userData, store } = await workspace()
  try {
    await assert.rejects(() => store.write("x".repeat(MAX_BYTES + 1)), /MODEL_CONFIG_TOO_LARGE/)
    await store.write("small")
    await assert.rejects(() => store.write("x".repeat(MAX_BYTES + 1)), /MODEL_CONFIG_TOO_LARGE/)
    assert.deepEqual(await store.read(), { text: "small" }, "the previous catalogue survives a refused write")
    assert.deepEqual(await readdir(userData), ["model-config.json"])
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test("an oversized file already on disk reports itself and yields no text", async () => {
  const { userData, store } = await workspace()
  try {
    const fs = await import("node:fs/promises")
    await fs.writeFile(path.join(userData, "model-config.json"), "x".repeat(MAX_BYTES + 1))
    assert.deepEqual(await store.read(), { text: null, tooLarge: true })
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test("a failing rename leaves the previous file whole and drops the temp file", async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), "nixio-config-"))
  const fs = {
    readFile: (file, encoding) => import("node:fs/promises").then((real) => real.readFile(file, encoding)),
    mkdir: () => Promise.resolve(),
    writeFile: (file, text, options) => import("node:fs/promises").then((real) => real.writeFile(file, text, options)),
    rename: () => Promise.reject(new Error("disk full")),
    rm: (file, options) => import("node:fs/promises").then((real) => real.rm(file, options)),
  }
  try {
    const store = new ModelConfigStore({ userData, fileSystem: fs })
    await import("node:fs/promises").then((real) => real.writeFile(path.join(userData, "model-config.json"), "old"))
    await assert.rejects(() => store.write("new"), /MODEL_CONFIG_WRITE_FAILED/)
    assert.deepEqual(await readdir(userData), ["model-config.json"])
    assert.equal(await readFile(path.join(userData, "model-config.json"), "utf8"), "old")
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test("only stable codes leave the store", () => {
  assert.equal(sanitizeModelConfigError(new Error("MODEL_CONFIG_TOO_LARGE")), "MODEL_CONFIG_TOO_LARGE")
  assert.equal(sanitizeModelConfigError(new Error("ENOENT: no such file /home/x")), "MODEL_CONFIG_WRITE_FAILED")
  assert.equal(sanitizeModelConfigError(undefined), "MODEL_CONFIG_WRITE_FAILED")
})

test("the channels stay on the khung-thoai prefix", () => {
  assert.deepEqual(Object.values(MODEL_CONFIG_CHANNELS), ["khung-thoai:config-read", "khung-thoai:config-write"])
})
