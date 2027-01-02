import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { crc32 } from "node:zlib"
import { APP_VERSION } from "../desktop/updater-core.mjs"
import { fontFiles, stageFonts, windowsFiles, writePortable, verifyPortable } from "../scripts/package-go-native.mjs"

const root = fileURLToPath(new URL("..", import.meta.url))
const fonts = path.join(root, "src/assets/fonts")
const sha = data => createHash("sha256").update(data).digest("hex")

function temporary(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "Nixio thử 日本語 "))
  t.after(() => rmSync(dir, { recursive: true }))
  return dir
}

test("Linux stages the pinned fonts and both copies of each OFL without replacing existing files", t => {
  const dir = temporary(t)
  stageFonts(dir)
  const names = readdirSync(fonts).sort()
  assert.equal(names.filter(n => n.endsWith(".woff2")).length, 21)
  assert.equal(names.filter(n => n.endsWith("-OFL.txt")).length, 4)
  assert.deepEqual(readdirSync(path.join(dir, "fonts")).sort(), names)
  for (const name of names) {
    const original = readFileSync(path.join(fonts, name))
    assert.deepEqual(readFileSync(path.join(dir, "fonts", name)), original)
    if (name.endsWith(".txt")) assert.deepEqual(readFileSync(path.join(dir, "licenses", name)), original)
  }
  assert.throws(() => stageFonts(dir))
  const script = readFileSync(path.join(root, "scripts/package-go-native.sh"), "utf8")
  assert.match(script, /package-go-native\.mjs stage-fonts/)
  assert.match(script, /sha256sum -c SHA256SUMS\.txt/)
  assert.doesNotMatch(script, /rm -rf|\|\| true|0\.0\.0-dev/)
})

test("font staging rejects drift, omissions and unexpected files before packaging", t => {
  const dir = path.join(temporary(t), "fonts")
  cpSync(fonts, dir, { recursive: true })
  for (const name of ["mali-OFL.txt", "mali-400-latin.woff2"]) {
    const file = path.join(dir, name)
    const data = readFileSync(file)
    data[0] ^= 1
    writeFileSync(file, data)
    assert.throws(() => fontFiles(dir), /digest/)
    renameSync(file, `${file}.old`)
    assert.throws(() => fontFiles(dir), /inventory/)
    copyFileSync(path.join(fonts, name), file)
    assert.throws(() => fontFiles(dir), /inventory/)
    rmSync(`${file}.old`)
  }
})

// Tiny PE header fixtures exercise the packager without launching any executable.
function fixtures(t) {
  const dir = temporary(t)
  const app = path.join(dir, "thử nghiệm.exe")
  const worker = path.join(dir, "KhungThoai.Redraw.exe")
  const pe = Buffer.alloc(512)
  pe.write("MZ")
  pe.writeUInt32LE(128, 60)
  pe.write("PE\0\0", 128)
  pe.writeUInt16LE(0x8664, 132)
  pe.writeUInt16LE(2, 150)
  pe.writeUInt16LE(0x20b, 152)
  writeFileSync(app, pe)
  pe[511] = 1
  writeFileSync(worker, pe)
  return { dir, app, worker }
}

function probe(file, args, options) {
  assert.equal(options.cwd, path.dirname(file))
  assert.equal(path.basename(file), args[0] === "--version" ? "nixio.exe" : "KhungThoai.Redraw.exe")
  if (args[0] === "--version") return { status: 0, stdout: Buffer.from("nixio-native dev (Go go1.24.3 windows/amd64, Gio v0.10.3)\n") }
  assert.deepEqual(args, ["--rpc"])
  assert.equal(options.input.toString("ascii", 0, 4), "KTR1")
  assert.equal(JSON.parse(options.input.subarray(12)).operation, "capabilities")
  const json = Buffer.from(JSON.stringify({ ok: true, version: 1, protocolVersion: 1, minProtocol: 1, maxProtocol: 1, operations: ["png", "redraw", "project"] }))
  const header = Buffer.alloc(12)
  header.write("KTR1")
  header.writeUInt32LE(json.length, 4)
  return { status: 0, stdout: Buffer.concat([header, json]) }
}

// Inspect both directories independently of the byte-for-byte verifier.
function inspect(zip) {
  const end = zip.length - 22
  assert.equal(zip.readUInt32LE(end), 0x06054b50)
  let pos = zip.readUInt32LE(end + 16)
  let local = 0
  const files = new Map()
  while (pos < end) {
    assert.equal(zip.readUInt32LE(pos), 0x02014b50)
    assert.equal(zip.readUInt32LE(pos + 42), local)
    assert.equal(zip.readUInt32LE(local), 0x04034b50)
    assert.equal(zip.readUInt16LE(local + 8), 0)
    assert.equal(zip.readUInt32LE(local + 10), 0x00210000)
    const length = zip.readUInt16LE(pos + 28)
    const name = zip.toString("utf8", pos + 46, pos + 46 + length)
    assert.equal(zip.toString("utf8", local + 30, local + 30 + length), name)
    assert.ok(!files.has(name))
    const data = local + 30 + length
    local = data + zip.readUInt32LE(pos + 24)
    const payload = zip.subarray(data, local)
    assert.equal(zip.readUInt32LE(pos + 16), crc32(payload))
    files.set(name, payload)
    pos += 46 + length
  }
  assert.equal(pos, end)
  assert.equal(local, zip.readUInt32LE(end + 16))
  assert.equal(files.size, zip.readUInt16LE(end + 10))
  return files
}

test("Windows dev ZIP is deterministic and verifies every entry and the external digest", t => {
  const { dir, app, worker } = fixtures(t)
  const files = windowsFiles(app, worker, probe)
  const out = path.join(dir, "bản A")
  const a = writePortable(out, files)
  const b = writePortable(path.join(dir, "bản B"), windowsFiles(app, worker, probe))
  assert.equal(path.basename(a), `nixio-go-native-${APP_VERSION}-win-x64-dev.zip`)
  const bytes = readFileSync(a)
  assert.deepEqual(bytes, readFileSync(b))
  assert.equal(verifyPortable(out, files), sha(bytes))
  const entries = inspect(bytes)
  assert.deepEqual(entries.get("nixio.exe"), readFileSync(app))
  assert.deepEqual(entries.get("native-worker/KhungThoai.Redraw.exe"), readFileSync(worker))
  for (const name of readdirSync(fonts)) assert.deepEqual(entries.get(`fonts/${name}`), readFileSync(path.join(fonts, name)))
  for (const name of readdirSync(fonts).filter(name => name.endsWith("-OFL.txt"))) {
    assert.deepEqual(entries.get(`licenses/${name}`), entries.get(`fonts/${name}`))
  }
  assert.equal(entries.size, 34)
  const sums = entries.get("SHA256SUMS.txt").toString().trimEnd().split("\n")
  entries.delete("SHA256SUMS.txt")
  assert.deepEqual(sums, [...entries.keys()].sort().map(name => `${sha(entries.get(name))}  ${name}`))
  assert.ok(!bytes.includes(Buffer.from(dir)))
  assert.throws(() => writePortable(out, files))
  assert.deepEqual(readFileSync(a), bytes)
  writeFileSync(`${a}.sha256`, "wrong\n")
  assert.throws(() => verifyPortable(out, files))
  bytes[100] ^= 1
  writeFileSync(a, bytes)
  writeFileSync(`${a}.sha256`, `${sha(bytes)}  ${path.basename(a)}\n`)
  assert.throws(() => verifyPortable(out, files))
})

test("Windows packaging rejects wrong binaries, failed probes and occupied output", t => {
  const { dir, app, worker } = fixtures(t)
  const files = windowsFiles(app, worker, probe)
  assert.throws(() => writePortable(dir, files))
  assert.throws(() => writePortable(app, files))
  assert.throws(() => windowsFiles(app, app, probe))
  assert.throws(() => windowsFiles(app, worker, () => ({ status: 1 })))
  assert.throws(() => windowsFiles(app, worker, () => ({ status: 0, stdout: Buffer.from("nixio-native dev (Go go1 linux/amd64, Gio v0.10.3)") })))
  assert.throws(() => windowsFiles(app, worker, (file, args, options) => args[0] === "--version" ? probe(file, args, options) : { status: 0, stdout: Buffer.from("KTR1") }), /KTR1 frame/)
  const data = readFileSync(worker)
  data.writeUInt16LE(0xaa64, 132)
  writeFileSync(worker, data)
  assert.throws(() => windowsFiles(app, worker, probe), /x64/)
  writeFileSync(worker, "\x7fELF")
  assert.throws(() => windowsFiles(app, worker, probe), /x64/)
  mkdirSync(path.join(dir, "empty"))
  assert.throws(() => windowsFiles(app, path.join(dir, "empty"), probe))
})

test("development bundles preserve the approved repository license alongside font notices", t => {
  const { app, worker } = fixtures(t)
  const files = windowsFiles(app, worker, probe)
  assert.deepEqual(files.get("LICENSE"), readFileSync(path.join(root, "LICENSE")))
  assert.match(files.get("NOTICE-THIRD-PARTY.txt").toString(), /Repository license: MIT\. See LICENSE\./)
  const linux = readFileSync(path.join(root, "scripts/package-go-native.sh"), "utf8")
  assert.match(linux, /cp "\$ROOT_DIR\/LICENSE" "\$STAGE_DIR\/LICENSE"/)
  assert.match(linux, /Repository license: MIT\. See LICENSE\./)
  assert.doesNotMatch(linux, /does not currently contain a root LICENSE/)
})

// Run only the archive phase with inert files, never the Go build or worker.
if (process.platform === "linux" || process.env.NIXIO_TEST_GNU_BASH) {
  test("GNU tar phase produces identical bundles and verifies extracted checksums", t => {
    const dir = temporary(t)
    const script = readFileSync(path.join(root, "scripts/package-go-native.sh"), "utf8")
    const start = script.indexOf('echo "[3/4]')
    assert.ok(start > 0)
    const archives = []
    for (const name of ["A", "B"]) {
      const out = path.join(dir, name)
      const stage = path.join(out, "nixio-fixture-linux-x64")
      mkdirSync(path.join(stage, "native-worker"), { recursive: true })
      stageFonts(stage)
      copyFileSync(path.join(root, "LICENSE"), path.join(stage, "LICENSE"))
      writeFileSync(path.join(stage, "nixio"), "app")
      writeFileSync(path.join(stage, "native-worker/KhungThoai.Redraw"), "worker")
      const result = spawnSync(process.env.NIXIO_TEST_GNU_BASH || "bash", ["-s"], {
        cwd: out, encoding: "utf8", input: `set -euo pipefail
export LC_ALL=C
OUT_BASE="$PWD"
STAGE_NAME=nixio-fixture-linux-x64
STAGE_DIR="$OUT_BASE/$STAGE_NAME"
TARBALL="$OUT_BASE/fixture.tar.gz"
SOURCE_DATE_EPOCH=1766620800
${script.slice(start)}
mkdir extracted
tar -xzf fixture.tar.gz -C extracted
(cd "extracted/$STAGE_NAME" && sha256sum -c SHA256SUMS.txt)
`,
      })
      assert.equal(result.status, 0, result.error?.message || result.stderr)
      assert.match(result.stdout, /fonts\/mali-OFL.txt: OK/)
      assert.match(result.stdout, /LICENSE: OK/)
      archives.push(readFileSync(path.join(out, "fixture.tar.gz")))
    }
    assert.deepEqual(archives[0], archives[1])
  })
}
