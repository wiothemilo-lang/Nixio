import test from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  appResources,
  buildDebianControl,
  buildDebianPostinst,
  buildDesktopEntry,
  buildInnoSetupScript,
  buildLinuxLauncher,
  buildMimeXml,
  buildRpmSpec,
  buildTarArgs,
  electronVersion,
  normalizeTreePermissions,
  normalizeVersion,
  rpmVersionParts,
} from "../scripts/package-release.mjs"

const root = fileURLToPath(new URL("..", import.meta.url))

test("the packaged app keeps every module its main process requires", async () => {
  // The packager drops src/, so a main-process module that reaches into it loads fine in dev and
  // dies only in the shipped app.
  const ignore = /ignore: (\/\^.*\/),\n/.exec(await readFile(path.join(root, "scripts/desktop-build.mjs"), "utf8"))[1]
  const excluded = new RegExp(ignore.slice(1, ignore.lastIndexOf("/")))
  assert.equal(excluded.test("/src/updater-core.js"), true)
  assert.equal(excluded.test("/desktop/updater-core.mjs"), false)

  const directory = path.join(root, "desktop")
  for (const file of (await readdir(directory)).filter((name) => name.endsWith(".cjs"))) {
    const source = await readFile(path.join(directory, file), "utf8")
    assert.doesNotMatch(source, /require\("\.\.\/src\//, file)
  }
})

test("normalizeVersion and rpmVersionParts handle stable and prerelease semver", () => {
  assert.equal(normalizeVersion("v1.0.0"), "1.0.0")
  assert.deepEqual(rpmVersionParts("1.0.0"), { version: "1.0.0", release: "1" })
  assert.deepEqual(rpmVersionParts("1.2.0-beta.1"), { version: "1.2.0", release: "0.1.beta.1" })
  assert.throws(() => normalizeVersion("invalid"))
})

test("Debian control & postinst support both Debian 12 and Ubuntu 24.04 t64 libraries", () => {
  const control = buildDebianControl({ version: "1.0.0", arch: "amd64", installedSizeKb: 123456 })
  assert.match(control, /^Package: nixio/m)
  assert.match(control, /^Version: 1\.0\.0/m)
  assert.match(control, /libgtk-3-0 \| libgtk-3-0t64/)
  assert.match(control, /libasound2 \| libasound2t64/)
  assert.match(control, /Recommends: tesseract-ocr/)

  const postinst = buildDebianPostinst()
  assert.match(postinst, /chmod 4755 "\/opt\/nixio\/chrome-sandbox"/)
  assert.match(buildDesktopEntry(), /Exec=\/usr\/bin\/nixio %U/)
  assert.match(buildLinuxLauncher(), /exec \/opt\/nixio\/Nixio/)
  assert.match(buildMimeXml(), /\*\.khungthoai/)
})

test("Fedora RPM spec configures non-stripping Electron build, Fedora deps, and sandbox permissions", () => {
  const spec = buildRpmSpec({
    version: "1.0.0",
    sourceDir: "/tmp/Nixio-linux-x64",
    iconPath: "/tmp/icon.svg",
  })
  assert.match(spec, /%define _build_id_links none/)
  assert.match(spec, /AutoReqProv:\s+no/)
  assert.match(spec, /Requires:\s+gtk3, nss, libXScrnSaver, mesa-libgbm, alsa-lib/)
  assert.match(spec, /Recommends:\s+tesseract/)
  assert.match(spec, /chmod 0755 "%\{buildroot\}\/opt\/nixio"/)
  assert.match(spec, /chmod -R a\+rX "%\{buildroot\}\/opt\/nixio"/)
  assert.match(spec, /chmod 4755 "\/opt\/nixio\/chrome-sandbox"/)
})

test("Linux packages normalise 0700 packager directories to world-readable/traversable modes", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX file modes only apply on Unix")
  const { chmod, stat } = await import("node:fs/promises")
  const dir = await mkdtemp(path.join(os.tmpdir(), "nixio-perms-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sub = path.join(dir, "resources")
  const bin = path.join(dir, "Nixio")
  const data = path.join(sub, "app.asar")
  await mkdir(sub, { mode: 0o700 })
  await writeFile(bin, "#!/bin/sh\n")
  await writeFile(data, "asar")
  await chmod(dir, 0o700)
  await chmod(sub, 0o700)
  await chmod(bin, 0o700)
  await chmod(data, 0o600)

  normalizeTreePermissions(dir)

  assert.equal((await stat(dir)).mode & 0o777, 0o755)
  assert.equal((await stat(sub)).mode & 0o777, 0o755)
  assert.equal((await stat(bin)).mode & 0o777, 0o755)
  assert.equal((await stat(data)).mode & 0o777, 0o644)
  assert.ok(buildTarArgs({ archivePath: "a.tar", stageDir: "/s", folderName: "f", epochSeconds: 1700000000 }).includes("--mode=a+rX"))
})

test("Inno Setup script generates Windows 10/11 64-bit installer with stable AppId and .khungthoai association", () => {
  const iss = buildInnoSetupScript({
    version: "1.0.0",
    sourceDir: "C:\\work\\Nixio-win32-x64",
    outputDir: "C:\\work\\release-dist",
    outputBaseName: "Nixio-1.0.0-win-x64-setup",
  })
  assert.match(iss, /AppId=\{\{7B6A2E3F-9C4D-4E5A-8B1F-4A9E6D2C8F01\}/)
  assert.match(iss, /ArchitecturesInstallIn64BitMode=x64compatible/)
  assert.match(iss, /PrivilegesRequired=lowest/)
  assert.match(iss, /\.khungthoai/)
})

test("core packages read the app where the packager actually put it", async (t) => {
  // macOS keeps the payload inside the bundle; Windows and Linux keep a resources directory beside
  // the binary. The core package must follow the same layout or the release job fails to build one.
  const out = path.join(path.sep, "out")
  assert.equal(
    appResources(path.join(out, "Nixio-darwin-arm64"), "osx"),
    path.join(out, "Nixio-darwin-arm64", "Nixio.app", "Contents", "Resources"),
  )
  for (const family of ["linux", "win"]) {
    assert.equal(appResources(path.join(out, `Nixio-${family}-x64`), family), path.join(out, `Nixio-${family}-x64`, "resources"))
  }

  // The pinned Electron version is read from the build output, then from the installed Electron for
  // platforms whose output has no version file, and never guessed.
  const root = await mkdtemp(path.join(os.tmpdir(), "nixio-electron-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, "node_modules", "electron", "dist"), { recursive: true })
  await writeFile(path.join(root, "node_modules", "electron", "dist", "version"), "45.5.0\n")
  assert.equal(electronVersion("/nonexistent", root), "45.5.0")
  await writeFile(path.join(root, "version"), "v45.6.1")
  assert.equal(electronVersion(root, root), "45.6.1")
  assert.throws(() => electronVersion("/nonexistent", "/nonexistent"), /Could not determine/)
})
