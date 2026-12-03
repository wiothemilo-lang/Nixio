import assert from "node:assert/strict"
import test from "node:test"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { Readable } from "node:stream"
import downloads from "../desktop/update-download.cjs"

const require = createRequire(import.meta.url)
const { verifiedAssets, downloadPackage, UpdateDownload, detectDesktopTarget } = downloads
const { coreAssetName } = require("../desktop/core-package.cjs")
const signatureModule = require("../desktop/release-signature.cjs")

const keyPair = signatureModule.generateKeyPair()
const signingKey = signatureModule.parsePrivateKey(keyPair.privateKey)

// Signs the release the way the publish job does and hands verifiedAssets the pinned transport,
// so the selection can be checked without a network or a real key in the repo.
async function coreSelection(release, runtime, { signature, digest, foreign } = {}) {
  const coreName = coreAssetName(release.latestVersion, runtime)
  const coreAsset = release.release.assets.find((item) => item.name === coreName)
  const payload = signatureModule.corePayload({
    version: release.latestVersion, platform: runtime.platform, arch: runtime.arch,
    electron: runtime.electron, sha256: digest ?? coreAsset.digest.slice(7),
  })
  const signer = foreign ? signatureModule.parsePrivateKey(signatureModule.generateKeyPair().privateKey) : signingKey
  const encoded = signature ?? signatureModule.signPayload(signer, payload)
  const hosts = []
  const selected = await verifiedAssets(release, runtime.platform, runtime.arch, runtime, undefined, {
    key: keyPair.publicKey,
    lookup: async (host) => {
      hosts.push(host)
      return "93.184.216.34"
    },
    request: async () => response(200, {}, [Buffer.from(encoded)]),
  })
  selected.hosts = hosts
  return selected
}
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

test("verified update selection checks architecture, exact release path and a bounded SHA-256 manifest", async () => {
  assert.deepEqual(await verifiedAssets(result(), "win32", "x64"), [asset])
  assert.deepEqual(await verifiedAssets(result(), "win32", "arm64"), [])
  assert.deepEqual(await verifiedAssets(result(), "darwin", "x64"), [])
  for (const candidate of [
    { ...asset, digest: "" },
    { ...asset, size: 700 * 1024 * 1024 },
    { ...asset, downloadUrl: url.replace("wiothemilo-lang", "different-owner") },
    { ...asset, downloadUrl: url.replace("v1.4.2", "v1.4.1") },
  ]) assert.deepEqual(await verifiedAssets(result([candidate]), "win32", "x64"), [])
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

test("revealing a full installer without a backup never reveals core or modified bytes", async (t) => {
  const directory = await temporary(t)
  const file = path.join(directory, name)
  const updater = new UpdateDownload(directory, { platform: "win32", arch: "x64", download: async () => file })
  await updater.select(result())
  await writeFile(file, data)
  await updater.stage(name)
  const revealed = []
  const show = path => revealed.push(path)
  const ready = async id => id === "verified-backup"
  await assert.rejects(updater.revealInstaller(name, undefined, ready, show), { message: "updateBackupFailed" })
  await assert.rejects(updater.revealInstaller(name, "stale-backup", ready, show), { message: "updateBackupFailed" })
  await assert.rejects(updater.revealInstaller("update.nxupdate", null, ready, show), { message: "updateUnavailable" })
  assert.deepEqual(revealed, [])
  await updater.revealInstaller(name, null, async () => assert.fail("a reveal-only request does not use a backup"), show)
  await updater.revealInstaller(name, "verified-backup", ready, show)
  assert.deepEqual(revealed, [file, file])
  await writeFile(file, Buffer.alloc(data.length))
  await assert.rejects(updater.revealInstaller(name, null, ready, show), { message: "updateIntegrityFailed" })
  assert.deepEqual(revealed, [file, file])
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
  await updater.select(result())
  const downloading = updater.stage(name)
  await pending
  updater.cancel()
  await assert.rejects(downloading, { message: "updateCanceled" })
  assert.deepEqual(await readdir(path.join(directory, "updates")), [])
})

test("staging drops crashed partial downloads and a superseded core but keeps installers", async (t) => {
  const directory = await temporary(t)
  const updates = path.join(directory, "updates")
  await mkdir(updates, { recursive: true })
  const coreName = "Nixio-1.4.2-win-x64-core-e45.5.0.nxupdate"
  const files = [
    coreName,
    "Nixio-1.4.1-win-x64-core-e45.5.0.nxupdate",
    coreName + ".7f3c1a5e-7b00-4f6e-9d21-3f0aa1b2c3d4.part",
    "Nixio-1.4.1-win-x64-setup.exe",
  ]
  for (const file of files) await writeFile(path.join(updates, file), "x")
  const updater = new UpdateDownload(directory, { platform: "win32", arch: "x64" })
  await updater.pruneCoreDownloads(coreName)
  assert.deepEqual((await readdir(updates)).sort(), ["Nixio-1.4.1-win-x64-setup.exe", coreName].sort())
})

test("only the current Electron runtime gets the verified core asset and a failed core is suppressed", async () => {
  const coreName = "Nixio-1.4.2-win-x64-core-e45.5.0.nxupdate"
  const coreUrl = url.replace(name, coreName)
  const core = { ...asset, name: coreName, url: coreUrl, downloadUrl: coreUrl }
  const release = result([asset, core, { ...asset, name: coreName + ".sig", size: 88 }])
  const runtime = { platform: "win32", arch: "x64", electron: "45.5.0" }
  const signed = await coreSelection(release, runtime)
  assert.deepEqual(signed.map((item) => item.name), [coreName, name])
  assert.deepEqual(await verifiedAssets(release, "win32", "x64", runtime, "1.4.2", signed.options), [asset])
  assert.deepEqual(await verifiedAssets(release, "win32", "x64", { ...runtime, electron: "46.0.0" }, undefined, signed.options), [asset])
})

test("a core package is offered only with a signature from the release key", async () => {
  const runtime = { platform: "win32", arch: "x64", electron: "45.5.0" }
  const coreName = "Nixio-1.4.2-win-x64-core-e45.5.0.nxupdate"
  const coreUrl = url.replace(name, coreName)
  const core = { ...asset, name: coreName, url: coreUrl, downloadUrl: coreUrl }
  const coreSignature = { ...asset, name: coreName + ".sig", url: coreUrl + ".sig", downloadUrl: coreUrl + ".sig", size: 88 }
  const signedRelease = result([asset, core, coreSignature])

  // No .sig asset at all: the installer is still offered, the core is not.
  const unsigned = await coreSelection({ ...signedRelease, release: { ...signedRelease.release, assets: [asset, core] } }, runtime)
  assert.deepEqual(unsigned.map((item) => item.name), [name])

  // A .sig asset that the key does not sign.
  const forged = await coreSelection(signedRelease, runtime, { signature: Buffer.from("forged").toString("base64") })
  assert.deepEqual(forged.map((item) => item.name), [name])

  // A signature from another key.
  const foreign = await coreSelection(signedRelease, runtime, { foreign: true })
  assert.deepEqual(foreign.map((item) => item.name), [name])

  // A signature for a different digest (same release, other bytes).
  const swapped = await coreSelection(signedRelease, runtime, { digest: "b".repeat(64) })
  assert.deepEqual(swapped.map((item) => item.name), [name])

  // And the happy path, where the signature fetch is pinned like any other request.
  const accepted = await coreSelection(signedRelease, runtime)
  assert.deepEqual(accepted.map((item) => item.name), [coreName, name])
  assert.equal(accepted[0].signed, true)
  assert.deepEqual(accepted.hosts, ["github.com"])
})

test("a release tagged without the leading v still offers its verified packages", async () => {
  const bare = result()
  bare.release = { ...bare.release, tagName: "1.4.2", assets: [{ ...asset, downloadUrl: asset.downloadUrl.replace("v1.4.2", "1.4.2") }] }
  assert.deepEqual((await verifiedAssets(bare, "win32", "x64")).map((item) => item.name), [name])
})

test("a prerelease release still offers its verified installer under the RPM name the packager writes", async () => {
  const rpm = "nixio-1.6.0-0.1.beta.1.x86_64.rpm"
  const signed = {
    ...asset, name: rpm,
    url: `https://github.com/wiothemilo-lang/Nixio/releases/download/v1.6.0-beta.1/${rpm}`,
    downloadUrl: `https://github.com/wiothemilo-lang/Nixio/releases/download/v1.6.0-beta.1/${rpm}`,
  }
  const prerelease = {
    ok: true, hasUpdate: true, latestVersion: "1.6.0-beta.1",
    release: { tagName: "v1.6.0-beta.1", assets: [signed] },
  }
  assert.deepEqual((await verifiedAssets(prerelease, "linux", "x64")).map((item) => item.name), [rpm])
  // The name spelled from the tag instead of the split version does not exist.
  assert.deepEqual(await verifiedAssets({ ...prerelease, release: { tagName: "v1.6.0-beta.1", assets: [{ ...signed, name: "nixio-1.6.0-beta.1-1.x86_64.rpm" }] } }, "linux", "x64"), [])
})

test("an older signature check cannot replace a newer release selection", async (t) => {
  const directory = await temporary(t)
  let finishOlder
  const older = [{ ...asset, name: "older.exe" }]
  const newer = [{ ...asset, name: "newer.exe" }]
  const updater = new UpdateDownload(directory, {
    verify: (release) => release.latestVersion === "1.4.2"
      ? new Promise((resolve) => { finishOlder = resolve })
      : Promise.resolve(newer),
  })
  const pending = updater.select(result())
  assert.deepEqual(await updater.select({ ...result(), latestVersion: "1.4.3" }), ["newer.exe"])
  finishOlder(older)
  assert.deepEqual(await pending, ["older.exe"])
  assert.deepEqual(updater.available, newer)
})

test("a release tag with build metadata still offers its verified installer", async () => {
  const tag = "v1.4.2+build.7"
  const tagged = {
    ...result(),
    release: {
      tagName: tag,
      assets: [{ ...asset, downloadUrl: url.replace("v1.4.2", tag) }],
    },
  }
  assert.deepEqual((await verifiedAssets(tagged, "win32", "x64")).map((item) => item.name), [name])
  tagged.release.assets[0].downloadUrl = url.replace("v1.4.2", encodeURIComponent(tag))
  assert.deepEqual((await verifiedAssets(tagged, "win32", "x64")).map((item) => item.name), [name])
})

test("a no-update result supersedes an older pending package selection", async (t) => {
  const directory = await temporary(t)
  let finishOlder
  const updater = new UpdateDownload(directory, {
    verify: (release) => release.hasUpdate
      ? new Promise((resolve) => { finishOlder = resolve })
      : Promise.resolve([]),
  })
  const pending = updater.select(result())
  assert.deepEqual(await updater.select({ ...result(), hasUpdate: false }), [])
  finishOlder([asset])
  await pending
  assert.deepEqual(updater.available, [])
  await assert.rejects(updater.stage(name), { message: "updateUnavailable" })
})

test("a build-metadata tag keeps signature verification for its lightweight package", async () => {
  const runtime = { platform: "win32", arch: "x64", electron: "45.5.0" }
  const tag = "v1.4.2+build.7"
  const coreName = coreAssetName("1.4.2", runtime)
  const make = (name) => ({
    ...asset, name,
    downloadUrl: "https://github.com/wiothemilo-lang/Nixio/releases/download/" + encodeURIComponent(tag) + "/" + name,
  })
  const tagged = result([make(name), make(coreName), { ...make(coreName + ".sig"), size: 89 }])
  tagged.release.tagName = tag
  const selected = await coreSelection(tagged, runtime)
  assert.deepEqual(selected.map((item) => item.name), [coreName, name])
  assert.equal(selected[0].signed, true)
})

test("detectDesktopTarget identifies Linux distro and portable vs installed modes without leaking paths", () => {
  const ubuntuInstalled = detectDesktopTarget({
    platform: "linux",
    arch: "x64",
    execPath: "/opt/nixio/Nixio",
    isPackaged: true,
    readFileSyncImpl: () => 'NAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\n',
  })
  assert.deepEqual(ubuntuInstalled, {
    platform: "linux", arch: "x64", runningArch: "x64", packageKind: "deb", installKind: "installed", rosetta: false,
  })

  const fedoraInstalled = detectDesktopTarget({
    platform: "linux",
    arch: "x64",
    execPath: "/opt/nixio/Nixio",
    isPackaged: true,
    readFileSyncImpl: () => 'NAME="Fedora Linux"\nID=fedora\n',
  })
  assert.equal(fedoraInstalled.packageKind, "rpm")

  const archInstalled = detectDesktopTarget({
    platform: "linux",
    arch: "x64",
    execPath: "/opt/nixio/Nixio",
    isPackaged: true,
    readFileSyncImpl: () => 'NAME="Arch Linux"\nID=arch\n',
  })
  assert.equal(archInstalled.packageKind, "tar.gz")

  // A packaged Linux run outside /opt/nixio uses the portable archive regardless of distro.
  const ubuntuPortable = detectDesktopTarget({
    platform: "linux",
    arch: "x64",
    execPath: "/home/user/Apps/nixio-1.4.4-linux-x64/Nixio",
    isPackaged: true,
    readFileSyncImpl: () => "ID=ubuntu\nID_LIKE=debian\n",
  })
  assert.deepEqual(ubuntuPortable, {
    platform: "linux", arch: "x64", runningArch: "x64", packageKind: "tar.gz", installKind: "portable", rosetta: false,
  })

  const winInstalled = detectDesktopTarget({
    platform: "win32",
    arch: "x64",
    execPath: "C:\\Users\\test\\AppData\\Local\\Programs\\Nixio\\Nixio.exe",
    isPackaged: true,
    readdirSyncImpl: () => ["Nixio.exe", "unins000.exe"],
  })
  assert.deepEqual(winInstalled, {
    platform: "win32", arch: "x64", runningArch: "x64", packageKind: "setup", installKind: "installed", rosetta: false,
  })

  const winPortable = detectDesktopTarget({
    platform: "win32",
    arch: "x64",
    execPath: "D:\\Portable\\Nixio\\Nixio.exe",
    isPackaged: true,
    readdirSyncImpl: () => ["Nixio.exe", "resources"],
  })
  assert.deepEqual(winPortable, {
    platform: "win32", arch: "x64", runningArch: "x64", packageKind: "portable-zip", installKind: "portable", rosetta: false,
  })

  const macInstalled = detectDesktopTarget({
    platform: "darwin",
    arch: "arm64",
    execPath: "/Applications/Nixio.app/Contents/MacOS/Nixio",
    isPackaged: true,
  })
  assert.deepEqual(macInstalled, {
    platform: "darwin", arch: "arm64", runningArch: "arm64", packageKind: "dmg", installKind: "installed", rosetta: false,
  })

  const macRosetta = detectDesktopTarget({
    platform: "darwin",
    arch: "x64",
    execPath: "/Users/test/Downloads/Nixio.app/Contents/MacOS/Nixio",
    isPackaged: true,
    runningUnderARM64Translation: true,
  })
  assert.deepEqual(macRosetta, {
    platform: "darwin", arch: "arm64", runningArch: "x64", packageKind: "zip", installKind: "portable", rosetta: true,
  })
})

test("verifiedAssets orders matching installers according to detected target and supports macOS portable zip", async () => {
  const mk = (fileName) => ({
    ...asset,
    name: fileName,
    url: `https://github.com/wiothemilo-lang/Nixio/releases/download/v1.4.2/${fileName}`,
    downloadUrl: `https://github.com/wiothemilo-lang/Nixio/releases/download/v1.4.2/${fileName}`,
  })
  const linuxRelease = result([
    mk("nixio_1.4.2_amd64.deb"),
    mk("nixio-1.4.2-1.x86_64.rpm"),
    mk("nixio-1.4.2-linux-x64.tar.gz"),
  ])
  assert.deepEqual(
    (await verifiedAssets(linuxRelease, "linux", "x64", null, undefined, {
      target: { platform: "linux", arch: "x64", packageKind: "tar.gz" },
    })).map((item) => item.name),
    ["nixio-1.4.2-linux-x64.tar.gz", "nixio_1.4.2_amd64.deb", "nixio-1.4.2-1.x86_64.rpm"],
  )
  assert.deepEqual(
    (await verifiedAssets(linuxRelease, "linux", "x64", null, undefined, {
      target: { platform: "linux", arch: "x64", packageKind: "rpm" },
    })).map((item) => item.name),
    ["nixio-1.4.2-1.x86_64.rpm", "nixio-1.4.2-linux-x64.tar.gz", "nixio_1.4.2_amd64.deb"],
  )

  const macRelease = result([
    mk("Nixio-1.4.2-mac-x64.dmg"),
    mk("Nixio-1.4.2-mac-x64.zip"),
    mk("Nixio-1.4.2-mac-arm64.dmg"),
    mk("Nixio-1.4.2-mac-arm64.zip"),
  ])
  assert.deepEqual(
    (await verifiedAssets(macRelease, "darwin", "x64", null, undefined, {
      target: { platform: "darwin", arch: "arm64", packageKind: "zip", rosetta: true },
    })).map((item) => item.name),
    ["Nixio-1.4.2-mac-arm64.zip", "Nixio-1.4.2-mac-arm64.dmg", "Nixio-1.4.2-mac-x64.zip", "Nixio-1.4.2-mac-x64.dmg"],
  )
})
