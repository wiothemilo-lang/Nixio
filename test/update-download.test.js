import assert from "node:assert/strict"
import test from "node:test"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { Readable } from "node:stream"
import downloads from "../desktop/update-download.cjs"

const { verifiedAssets, downloadPackage, UpdateDownload } = downloads
const data = Buffer.from("valid test package")
const name = "Nixio-1.4.2-win-x64-setup.exe"
const url = "https://github.com/wiothemilo-lang/Nixio/releases/download/v1.4.2/" + name
const asset = {
  name, url, downloadUrl: url, size: data.length,
  digest: "sha256:" + createHash("sha256").update(data).digest("hex"),
}

function result(assets = [asset]) {
  return { ok: true, hasUpdate: true, latestVersion: "1.4.2", release: { tagName: "v1.4.2", assets } }
}

async function temporary(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nixio-update-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function response(statusCode, headers, body = []) {
  return Object.assign(Readable.from(body), { statusCode, headers })
}

test("verified update selection checks architecture, exact release path and a bounded SHA-256 manifest", () => {
  assert.deepEqual(verifiedAssets(result(), "win32", "x64"), [asset])
  assert.deepEqual(verifiedAssets(result(), "win32", "arm64"), [])
  assert.deepEqual(verifiedAssets(result(), "darwin", "x64"), [])
  for (const candidate of [
    { ...asset, digest: "" },
    { ...asset, size: 700 * 1024 * 1024 },
    { ...asset, downloadUrl: url.replace("wiothemilo-lang", "different-owner") },
    { ...asset, downloadUrl: url.replace("v1.4.2", "v1.4.1") },
  ]) assert.deepEqual(verifiedAssets(result([candidate]), "win32", "x64"), [])
})

test("update package follows a pinned release CDN and publishes only matching bytes", async (t) => {
  const directory = await temporary(t)
  const visited = []
  const file = await downloadPackage(asset, directory, {
    signal: new AbortController().signal,
    lookup: async (host) => { visited.push(host); return "93.184.216.34" },
    request: async (target, address) => {
      assert.equal(address, "93.184.216.34")
      if (target.hostname === "github.com") return response(302, { location: "https://release-assets.githubusercontent.com/package" })
      return response(200, { "content-length": String(asset.size) }, [data.subarray(0, 5), data.subarray(5)])
    },
  })
  assert.deepEqual(visited, ["github.com", "release-assets.githubusercontent.com"])
  assert.deepEqual(await readFile(file), data)
  assert.deepEqual(await readdir(directory), [name])
})

test("mismatched, truncated, redirected, and canceled downloads do not publish temporary data", async (t) => {
  const directory = await temporary(t)
  const aborted = new AbortController()
  aborted.abort()
  for (const [reply, signal, message] of [
    [() => response(200, {}, [Buffer.alloc(asset.size)]), undefined, "updateIntegrityFailed"],
    [() => response(200, {}, [data.subarray(0, 3)]), undefined, "updateIntegrityFailed"],
    [() => response(302, { location: "https://other.example.org/package" }), undefined, "updateDownloadFailed"],
    [() => response(200, {}, [data]), aborted.signal, "This operation was aborted"],
  ]) {
    await assert.rejects(downloadPackage(asset, directory, {
      signal: signal ?? new AbortController().signal,
      request: async () => reply(),
      lookup: async () => "93.184.216.34",
    }), { message })
    assert.deepEqual(await readdir(directory), [])
  }
})

test("the updater re-verifies a staged package before revealing it and rejects modified bytes", async (t) => {
  const directory = await temporary(t)
  const file = path.join(directory, name)
  const updater = new UpdateDownload(directory, { platform: "win32", arch: "x64", download: async () => file })
  updater.select(result())
  await writeFile(file, data)
  assert.deepEqual(await updater.stage(name), { name })
  const revealed = []
  await updater.handoff(name, (target) => revealed.push(target))
  assert.deepEqual(revealed, [file])
  await writeFile(file, Buffer.alloc(data.length))
  await assert.rejects(updater.handoff(name, () => assert.fail("corrupt file revealed")), { message: "updateIntegrityFailed" })
})

test("canceling while DNS is pending releases the updater without a partial package", async (t) => {
  const directory = await temporary(t)
  let lookupStarted
  const pending = new Promise((resolve) => { lookupStarted = resolve })
  const updater = new UpdateDownload(directory, {
    platform: "win32",
    arch: "x64",
    download: (candidate, destination, options) => downloadPackage(candidate, destination, {
      ...options,
      lookup: () => {
        lookupStarted()
        return new Promise(() => {})
      },
      request: () => assert.fail("network request after cancellation"),
    }),
  })
  updater.select(result())
  const downloading = updater.stage(name)
  await pending
  updater.cancel()
  await assert.rejects(downloading, { message: "updateCanceled" })
  assert.deepEqual(await readdir(path.join(directory, "updates")), [])
})

test("only the current Electron runtime gets the verified core asset and a failed core is suppressed", () => {
  const coreName = "Nixio-1.4.2-win-x64-core-e45.5.0.nxupdate"
  const coreUrl = url.replace(name, coreName)
  const release = result([asset, { ...asset, name: coreName, url: coreUrl, downloadUrl: coreUrl }])
  const runtime = { platform: "win32", arch: "x64", electron: "45.5.0" }
  assert.deepEqual(verifiedAssets(release, "win32", "x64", runtime).map((item) => item.name), [coreName, name])
  assert.deepEqual(verifiedAssets(release, "win32", "x64", runtime, "1.4.2"), [asset])
  assert.deepEqual(verifiedAssets(release, "win32", "x64", { ...runtime, electron: "46.0.0" }), [asset])
})
