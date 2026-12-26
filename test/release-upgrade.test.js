import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import corePackage from "../desktop/core-package.cjs"
import signature from "../desktop/release-signature.cjs"
import { packageCoreUpdate } from "../scripts/package-release.mjs"
import { signPackage } from "../scripts/sign-release.mjs"
import { readProject } from "../src/project.js"
import {
  CHECK_MODES,
  SAMPLE_DIALOGUE_TEXT,
  boolFlag,
  buildGitHubReleasePayload,
  buildSampleProjectBytes,
  checkInstalledLinuxPermissions,
  findInstallerAssetName,
  hashFileSha256,
  isPrereleaseVersion,
  parseSha256Sums,
  selectPreviousStableRelease,
  verifyAllCoreAssets,
  verifyAssetChecksums,
  verifySignedCoreAsset,
} from "../scripts/lib/release-upgrade.mjs"

test("boolFlag treats explicit false strings as false instead of truthy", () => {
  assert.equal(boolFlag({}, "require-signed"), false)
  assert.equal(boolFlag({ "require-signed": true }, "require-signed"), true)
  assert.equal(boolFlag({ "require-signed": "true" }, "require-signed"), true)
  assert.equal(boolFlag({ "require-signed": "false" }, "require-signed"), false)
  assert.equal(boolFlag({ "require-signed": "0" }, "require-signed"), false)
  assert.equal(boolFlag({ "require-signed": "no" }, "require-signed"), false)
  assert.equal(boolFlag({ "require-signed": "yes" }, "require-signed"), true)
  assert.equal(boolFlag({ "require-signed": "" }, "require-signed"), false)
  assert.equal(boolFlag({ "require-signed": "  " }, "require-signed"), false)
})

test("selectPreviousStableRelease picks the highest stable release strictly below candidate", () => {
  const releases = [
    { tag_name: "v1.5.0-beta.1", draft: false, prerelease: true, assets: [] },
    { tag_name: "v1.4.5", draft: false, prerelease: false, assets: [] },
    { tag_name: "v1.4.6-draft", draft: true, prerelease: false, assets: [] },
    { tag_name: "v1.4.3", draft: false, prerelease: false, assets: [{ name: "nixio-1.4.3-1.x86_64.rpm" }] },
    { tag_name: "v1.4.4", draft: false, prerelease: false, assets: [{ name: "nixio-1.4.4-1.x86_64.rpm" }] },
    { tag_name: "v1.4.4-rc.1", draft: false, prerelease: false, assets: [] },
  ]

  // Upgrading to v1.4.5 selects v1.4.4 (ignoring v1.4.5 itself, prereleases and drafts).
  const for145 = selectPreviousStableRelease(releases, "1.4.5")
  assert.equal(for145.tagName, "v1.4.4")
  assert.equal(for145.version, "1.4.4")

  // Re-running v1.4.4 selects v1.4.3 instead of comparing v1.4.4 against itself.
  const for144 = selectPreviousStableRelease(releases, "1.4.4")
  assert.equal(for144.tagName, "v1.4.3")

  // A prerelease candidate still upgrades from the latest published stable release.
  const forBeta = selectPreviousStableRelease(releases, "1.5.0-beta.2")
  assert.equal(forBeta.tagName, "v1.4.5")
  assert.equal(isPrereleaseVersion("1.5.0-beta.2"), true)
  assert.equal(isPrereleaseVersion("1.4.5"), false)

  assert.equal(selectPreviousStableRelease(releases, "1.4.3"), null)
  assert.throws(() => selectPreviousStableRelease(releases, "not-a-semver"))
})

test("parseSha256Sums and verifyAssetChecksums validate exact digests and reject corruption", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "nixio-sums-"))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const rpmPath = path.join(dir, "nixio-1.4.5-1.x86_64.rpm")
  const debPath = path.join(dir, "nixio_1.4.5_amd64.deb")
  await writeFile(rpmPath, "rpm-bytes")
  await writeFile(debPath, "deb-bytes")
  const rpmSha = await hashFileSha256(rpmPath)
  const debSha = await hashFileSha256(debPath)

  const sumsText = `${rpmSha}  nixio-1.4.5-1.x86_64.rpm\n${debSha} *nixio_1.4.5_amd64.deb\n`
  const parsed = parseSha256Sums(sumsText)
  assert.equal(parsed.get("nixio-1.4.5-1.x86_64.rpm"), rpmSha)
  assert.equal(parsed.get("nixio_1.4.5_amd64.deb"), debSha)

  await writeFile(path.join(dir, "SHA256SUMS.txt"), sumsText, "utf8")
  const verified = await verifyAssetChecksums(dir, { requiredFiles: ["nixio-1.4.5-1.x86_64.rpm"] })
  assert.equal(verified.count, 2)

  await assert.rejects(
    verifyAssetChecksums(dir, { requiredFiles: ["missing.deb"] }),
    /missing from SHA256SUMS\.txt/,
  )

  // Tampering with an asset after SHA256SUMS.txt is generated must fail.
  await writeFile(rpmPath, "tampered-rpm-bytes")
  await assert.rejects(verifyAssetChecksums(dir), /SHA-256 mismatch/)

  assert.throws(() => parseSha256Sums("not-a-valid-line"), /Malformed SHA256SUMS/)
  assert.throws(() => parseSha256Sums(`${"a".repeat(64)}  ../escape.rpm`), /Invalid asset name/)
  assert.throws(
    () => parseSha256Sums(`${"a".repeat(64)}  dup.rpm\n${"b".repeat(64)}  dup.rpm\n`),
    /Conflicting SHA256SUMS/,
  )
})

test("verifySignedCoreAsset and verifyAllCoreAssets validate final .nxupdate archives, signatures, and checksums", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "nixio-core-verify-"))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const pair = signature.generateKeyPair()
  const privateKey = signature.parsePrivateKey(pair.privateKey)
  const runtime = { platform: "linux", arch: "x64", electron: "45.5.0" }
  const resources = path.join(dir, "resources")
  const assetsDir = path.join(dir, "release-assets")
  await mkdir(path.join(resources, "native-worker"), { recursive: true })
  await mkdir(assetsDir, { recursive: true })
  await writeFile(path.join(resources, "app.asar"), "candidate-asar-payload")
  await writeFile(path.join(resources, "native-worker", corePackage.workerName("linux")), "candidate-worker-payload")

  const coreFile = await packageCoreUpdate({ version: "1.4.5", runtime, resources, outDir: assetsDir })
  const coreName = path.basename(coreFile)
  const sigFile = signPackage(coreFile, privateKey, pair.publicKey)
  const sigName = path.basename(sigFile)

  const coreSha = await hashFileSha256(coreFile)
  const sigSha = await hashFileSha256(sigFile)
  await writeFile(
    path.join(assetsDir, "SHA256SUMS.txt"),
    `${coreSha}  ${coreName}\n${sigSha}  ${sigName}\n`,
    "utf8",
  )

  const verifiedAll = await verifyAllCoreAssets(assetsDir, {
    expectedVersion: "1.4.5",
    requireSigned: true,
    publicKey: pair.publicKey,
  })
  assert.equal(verifiedAll.checksumCount, 2)
  assert.equal(verifiedAll.corePackages.length, 1)
  assert.equal(verifiedAll.corePackages[0].signed, true)
  assert.equal(verifiedAll.corePackages[0].sha256, coreSha)

  // Foreign public key must be rejected.
  const foreign = signature.generateKeyPair()
  await assert.rejects(
    verifySignedCoreAsset({ assetsDir, fileName: coreName, publicKey: foreign.publicKey, requireSigned: true }),
    /Invalid Ed25519 signature/,
  )

  // Missing signature fails when requireSigned is true, and reports signed=false when optional.
  await rm(sigFile)
  await assert.rejects(
    verifySignedCoreAsset({ assetsDir, fileName: coreName, publicKey: pair.publicKey, requireSigned: true }),
    /Missing signature file/,
  )
  const unsigned = await verifySignedCoreAsset({ assetsDir, fileName: coreName, publicKey: pair.publicKey, requireSigned: false })
  assert.equal(unsigned.signed, false)

  // Payload tampering is caught even when signature checks are off.
  const original = await readFile(coreFile)
  const tampered = Buffer.from(original)
  tampered[tampered.length - 1] ^= 0xff
  await writeFile(coreFile, tampered)
  await assert.rejects(
    verifySignedCoreAsset({ assetsDir, fileName: coreName, publicKey: pair.publicKey, requireSigned: false }),
    /digest mismatch/,
  )
})

test("findInstallerAssetName and buildGitHubReleasePayload resolve exact per-platform asset names", async (t) => {
  const names = [
    "nixio-1.4.5-1.x86_64.rpm",
    "nixio_1.4.5_amd64.deb",
    "nixio-1.4.5-linux-x64.tar.gz",
    "Nixio-1.4.5-win-x64-setup.exe",
    "Nixio-1.4.5-win-x64-portable.zip",
    "Nixio-1.4.5-mac-arm64.dmg",
    "Nixio-1.4.5-mac-arm64.zip",
    "nixio-1.5.0-0.1.beta.1.x86_64.rpm",
  ]
  assert.equal(findInstallerAssetName(names, "rpm", "1.4.5", "x64"), "nixio-1.4.5-1.x86_64.rpm")
  assert.equal(findInstallerAssetName(names, "rpm", "1.5.0-beta.1", "x64"), "nixio-1.5.0-0.1.beta.1.x86_64.rpm")
  assert.equal(findInstallerAssetName(names, "deb", "1.4.5", "x64"), "nixio_1.4.5_amd64.deb")
  assert.equal(findInstallerAssetName(names, "linux-tar", "1.4.5", "x64"), "nixio-1.4.5-linux-x64.tar.gz")
  assert.equal(findInstallerAssetName(names, "win-setup", "1.4.5", "x64"), "Nixio-1.4.5-win-x64-setup.exe")
  assert.equal(findInstallerAssetName(names, "mac-dmg", "1.4.5", "arm64"), "Nixio-1.4.5-mac-arm64.dmg")
  assert.equal(findInstallerAssetName(names, "mac-dmg", "1.4.5", "x64"), null)

  const dir = await mkdtemp(path.join(os.tmpdir(), "nixio-payload-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path.join(dir, "nixio_1.4.5_amd64.deb"), "deb")
  const payload = await buildGitHubReleasePayload({ tagName: "v1.4.5", version: "1.4.5", assetsDir: dir })
  assert.equal(payload.tag_name, "v1.4.5")
  assert.equal(payload.assets.length, 1)
  assert.match(payload.assets[0].digest, /^sha256:[a-f0-9]{64}$/)
  assert.match(payload.assets[0].browser_download_url, /\/releases\/download\/v1\.4\.5\/nixio_1\.4\.5_amd64\.deb$/)
})

test("checkInstalledLinuxPermissions catches #191 0700 regressions and accepts world-readable trees", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX permission bits only apply on Unix")
  const dir = await mkdtemp(path.join(os.tmpdir(), "nixio-install-perms-"))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const optDir = path.join(dir, "opt-nixio")
  const launcher = path.join(dir, "nixio")
  const workerDir = path.join(optDir, "resources", "native-worker")
  await mkdir(workerDir, { recursive: true })
  await writeFile(launcher, "#!/bin/sh\n")
  await writeFile(path.join(optDir, "Nixio"), "bin")
  await writeFile(path.join(optDir, "resources", "app.asar"), "asar")
  await writeFile(path.join(workerDir, "KhungThoai.Redraw"), "worker")

  // Simulate #191 regression where /opt/nixio was packaged with mode 0700.
  await chmod(optDir, 0o700)
  await chmod(launcher, 0o755)
  await chmod(path.join(optDir, "Nixio"), 0o700)
  await chmod(path.join(optDir, "resources", "app.asar"), 0o600)
  await chmod(path.join(workerDir, "KhungThoai.Redraw"), 0o700)

  const broken = await checkInstalledLinuxPermissions(optDir, launcher)
  assert.equal(broken.ok, false)
  assert.ok(broken.failures.some((msg) => msg.includes("install directory")))
  assert.ok(broken.failures.some((msg) => msg.includes("app.asar")))

  // Repair permissions to match post-#191 RPM/DEB packaging.
  await chmod(optDir, 0o755)
  await chmod(path.join(optDir, "resources"), 0o755)
  await chmod(workerDir, 0o755)
  await chmod(path.join(optDir, "Nixio"), 0o755)
  await chmod(path.join(optDir, "resources", "app.asar"), 0o644)
  await chmod(path.join(workerDir, "KhungThoai.Redraw"), 0o755)

  const healthy = await checkInstalledLinuxPermissions(optDir, launcher)
  assert.equal(healthy.ok, true, healthy.failures.join("\n"))
  assert.ok(healthy.checkedFiles >= 3)
  assert.ok(healthy.checkedDirs >= 2)
})

test("buildSampleProjectBytes produces a valid .khungthoai archive and distinguishes final-artifact checks", async () => {
  const sample = await buildSampleProjectBytes()
  const parsed = await readProject(new Blob([sample.buffer]))
  assert.equal(parsed.projectId, sample.projectId)
  assert.equal(parsed.pages.length, 1)
  assert.equal(parsed.pages[0].boxes[0].text, SAMPLE_DIALOGUE_TEXT)
  assert.equal(CHECK_MODES.finalArtifact, "final-release-artifact")
  assert.notEqual(CHECK_MODES.finalArtifact, CHECK_MODES.fixture)
})
