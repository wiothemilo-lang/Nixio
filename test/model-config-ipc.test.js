import assert from "node:assert/strict"
import test from "node:test"
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { bundleModelConfig } from "../scripts/lib/bundle-model-config.mjs"
import { serializeModelConfig } from "../src/model-config.js"
import {
  MAX_BYTES,
  MODEL_CONFIG_CHANNELS,
  ModelConfigStore,
  configFilePath,
  sanitizeModelConfigError,
} from "../desktop/model-config.cjs"

const local = { id: "a", label: "A", baseUrl: "http://localhost:1/v1" }
const catalogue = (provider = local) => ({ version: 1, providers: [provider] })
const first = serializeModelConfig(catalogue())
const second = serializeModelConfig(catalogue({ ...local, models: ["second"] }))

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

test("a written catalogue is normalized in a private file and leaves no temp behind", async () => {
  const { userData, store } = await workspace()
  try {
    const text = JSON.stringify(catalogue({ ...local, ignored: "discard" }))
    assert.deepEqual(await store.write(text), { saved: true })
    assert.equal(await readFile(path.join(userData, "model-config.json"), "utf8"), first)
    assert.deepEqual(await store.read(), { text: first })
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
    await store.write(first)
    await store.write(second)
    assert.deepEqual(await store.read(), { text: second })
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test("an oversized document is refused before it is written and stays readable when stored", async () => {
  const { userData, store } = await workspace()
  try {
    await assert.rejects(() => store.write("x".repeat(MAX_BYTES + 1)), /MODEL_CONFIG_TOO_LARGE/)
    await store.write(first)
    await assert.rejects(() => store.write("x".repeat(MAX_BYTES + 1)), /MODEL_CONFIG_TOO_LARGE/)
    assert.deepEqual(await store.read(), { text: first }, "the previous catalogue survives a refused write")
    assert.deepEqual(await readdir(userData), ["model-config.json"])
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test("normalization cannot expand a compact catalogue beyond the storage limit", async (t) => {
  const { userData, store } = await workspace()
  t.after(() => rm(userData, { recursive: true, force: true }))
  const models = Array.from({ length: 40 }, (_, i) => ({
    id: "m" + i, name: "a".repeat(128), apiId: "b".repeat(128), variants: ["low", "medium", "high"],
  }))
  const providers = Array.from({ length: 16 }, (_, i) => ({ ...local, id: "p" + i, models }))
  const text = JSON.stringify({ version: 1, providers })
  assert.ok(Buffer.byteLength(text) <= MAX_BYTES)
  await assert.rejects(() => store.write(text), /MODEL_CONFIG_TOO_LARGE/)
  await writeFile(configFilePath(userData), text)
  assert.deepEqual(await store.read(), { text: null, tooLarge: true })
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
    await assert.rejects(() => store.write(second), /MODEL_CONFIG_WRITE_FAILED/)
    assert.deepEqual(await readdir(userData), ["model-config.json"])
    assert.equal(await readFile(path.join(userData, "model-config.json"), "utf8"), "old")
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test("invalid writes preserve the old file and hand-edited errors expose no payload", async (t) => {
  const { userData, store } = await workspace()
  t.after(() => rm(userData, { recursive: true, force: true }))
  const file = configFilePath(userData)
  for (const [text, failure] of [
    ["{", { error: "syntax", path: "$" }],
    [JSON.stringify(catalogue({ ...local, baseUrl: "https://user:private@example.org" })),
      { error: "providers", path: "$.providers[0].baseUrl" }],
    [JSON.stringify(catalogue({ ...local, models: [{ id: "m", vision: "yes" }] })),
      { error: "providers", path: "$.providers[0].models[0].vision" }],
    [JSON.stringify(catalogue({ ...local, headers: { Authorization: "private" } })),
      { error: "opencode", path: "$.providers[0].headers", detail: { code: "secret-in-config", path: "$.providers[0].headers" } }],
    [JSON.stringify({ provider: { local: { options: { apiKey: "private" } } } }),
      { error: "opencode", path: "$.provider.local.options.apiKey", detail: { code: "secret-in-config", path: "$.provider.local.options.apiKey" } }],
    [JSON.stringify({ provider: { "/private/file": {} } }),
      { error: "opencode", path: "$", detail: { code: "provider-id", path: "$" } }],
  ]) {
    await store.write(first)
    assert.deepEqual(await store.write(text), { saved: false, ...failure })
    assert.equal(await readFile(file, "utf8"), first)
    await writeFile(file, text)
    assert.deepEqual(await store.read(), { text: null, ...failure })
  }
})

test("a packaged store validates without src and strips ignored fields from hand edits", async (t) => {
  const { userData } = await workspace()
  t.after(() => rm(userData, { recursive: true, force: true }))
  const directory = path.join(userData, "desktop")
  await mkdir(directory)
  const entry = path.join(directory, "model-config.cjs")
  await copyFile(new URL("../desktop/model-config.cjs", import.meta.url), entry)
  await bundleModelConfig({ buildPath: userData })
  const packaged = await import(pathToFileURL(entry))
  const store = new packaged.ModelConfigStore({ userData })
  const text = JSON.stringify(catalogue({ ...local, ignored: "private" }))
  await writeFile(configFilePath(userData), text)
  assert.deepEqual(await store.read(), { text: first, warnings: ["$.providers[0].ignored"] })
  assert.equal(await readFile(configFilePath(userData), "utf8"), text)
  assert.deepEqual(await store.write(text), { saved: true })
  assert.equal(await readFile(configFilePath(userData), "utf8"), first)
})

test("only stable codes leave the store", () => {
  assert.equal(sanitizeModelConfigError(new Error("MODEL_CONFIG_TOO_LARGE")), "MODEL_CONFIG_TOO_LARGE")
  assert.equal(sanitizeModelConfigError(new Error("ENOENT: no such file /home/x")), "MODEL_CONFIG_WRITE_FAILED")
  assert.equal(sanitizeModelConfigError(undefined), "MODEL_CONFIG_WRITE_FAILED")
})

test("the channels stay on the khung-thoai prefix", () => {
  assert.deepEqual(Object.values(MODEL_CONFIG_CHANNELS), ["khung-thoai:config-read", "khung-thoai:config-write"])
})
