// Offline development packaging only. Probes run trusted local build outputs,
// never files extracted from an archive being verified.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { crc32 } from "node:zlib"
import { APP_VERSION, parseSemver } from "../desktop/updater-core.mjs"

const root = fileURLToPath(new URL("..", import.meta.url))
const binaryLimit = 256 * 1024 * 1024
const licenseLimit = 64 * 1024
const sha = bytes => createHash("sha256").update(bytes).digest("hex")
const checksum = (name, digest) => `${digest}  ${name}\n`

function check(ok, reason) {
  if (!ok) throw new Error(reason)
}

check(typeof APP_VERSION === "string" && /^\d/.test(APP_VERSION) && APP_VERSION.trim() === APP_VERSION && parseSemver(APP_VERSION), "Invalid package.json version")
const zipName = `nixio-go-native-${APP_VERSION}-win-x64-dev.zip`

function directory(dir) {
  check(dir && lstatSync(dir).isDirectory(), "Expected a directory, not a link")
}

function readRegular(file, limit) {
  const before = lstatSync(file, { bigint: true })
  check(before.isFile() && before.size > 0 && before.size <= limit, `Invalid file or size: ${path.basename(file)}`)
  const fd = openSync(file, "r")
  try {
    const stat = fstatSync(fd, { bigint: true })
    check(stat.dev === before.dev && stat.ino === before.ino && stat.size === before.size, "Input changed")
    const data = Buffer.allocUnsafe(Number(stat.size))
    readExact(fd, data)
    check(fstatSync(fd, { bigint: true }).mtimeNs === before.mtimeNs && !readSync(fd, Buffer.alloc(1)), "Input changed")
    return data
  } finally {
    closeSync(fd)
  }
}

function readExact(fd, data) {
  let pos = 0
  while (pos < data.length) {
    const n = readSync(fd, data, pos, data.length - pos)
    check(n > 0, "Unexpected end of file")
    pos += n
  }
}

// Go owns the approved inventory. Fail on table format drift rather than
// generating a second set of trusted hashes from whatever happens to ship.
export function fontFiles(dir = path.join(root, "src/assets/fonts")) {
  directory(dir)
  const source = readFileSync(path.join(root, "internal/storage/handoff_fonts.go"), "utf8")
  const table = source.match(/var handoffFontPins = map\[string\]struct \{[^}]*\}\{([^]*?)\n\}/)?.[1] ?? ""
  const rows = [...table.matchAll(/^\s*"([a-z0-9-]+\.(?:woff2|txt))":\s*\{"[^"]+",\s*(\d+),\s*"([a-f0-9]{64})"\},\s*$/gmi)]
  const names = rows.map(row => row[1]).sort()
  check(names.filter(n => n.endsWith(".woff2")).length === 21 && names.filter(n => n.endsWith("-OFL.txt")).length === 4 &&
    JSON.stringify(names) === JSON.stringify(readdirSync(dir).sort()), "Unexpected Go font inventory")
  const files = new Map()
  for (const [, name, size, digest] of rows) {
    const data = readRegular(path.join(dir, name), 1024 * 1024)
    check(data.length === Number(size) && sha(data) === digest, `Font size or digest mismatch: ${name}`)
    files.set(`fonts/${name}`, data)
    if (name.endsWith("-OFL.txt")) files.set(`licenses/${name}`, data)
  }
  return files
}

export function stageFonts(stage) {
  directory(stage)
  const files = fontFiles()
  for (const name of ["fonts", "licenses"]) mkdirSync(path.join(stage, name))
  for (const [name, data] of files) {
    const file = path.join(stage, name)
    writeFileSync(file, data, { flag: "wx" })
    check(readRegular(file, data.length).equals(data), `Staged file mismatch: ${name}`)
  }
}

function probe(run, file, args, input) {
  const result = run(file, args, { cwd: path.dirname(file), input, timeout: 30000, maxBuffer: 4 * 1024 * 1024 + 12, windowsHide: true })
  check(!result.error && result.status === 0 && Buffer.isBuffer(result.stdout), `Probe failed: ${args[0]}`)
  return result.stdout
}

function verifyExecutables(app, worker, platform, run) {
  const version = probe(run, app, ["--version"]).toString().trim()
  check(version.startsWith("nixio-native ") && version.includes(` ${platform}/amd64,`) && version.includes("Gio "), "Unexpected Nixio Go identity")
  const metadata = Buffer.from(JSON.stringify({ operation: "capabilities", version: 1, protocol: { min: 1, max: 1 }, options: {} }))
  const header = Buffer.alloc(12)
  header.write("KTR1")
  header.writeUInt32LE(metadata.length, 4)
  const frame = probe(run, worker, ["--rpc"], Buffer.concat([header, metadata]))
  check(frame.length >= 14 && frame.toString("latin1", 0, 4) === "KTR1" && frame.readUInt32LE(4) === frame.length - 12 && frame.readUInt32LE(8) === 0, "Invalid KTR1 frame")
  const reply = JSON.parse(frame.subarray(12).toString())
  check(reply.ok === true && reply.version === 1 && reply.protocolVersion === 1 && reply.minProtocol === 1 &&
    Number.isInteger(reply.maxProtocol) && reply.maxProtocol >= 1 && Array.isArray(reply.operations) &&
    ["redraw", "png", "project"].every(op => reply.operations.includes(op)), "Incompatible KTR1 worker")
}

function checkPE(data) {
  const pe = data.length >= 64 ? data.readUInt32LE(60) : 0
  check(data.toString("latin1", 0, 2) === "MZ" && pe >= 64 && pe + 26 <= data.length &&
    data.readUInt32LE(pe) === 0x4550 && data.readUInt16LE(pe + 4) === 0x8664 &&
    (data.readUInt16LE(pe + 22) & 0x2002) === 2 && data.readUInt16LE(pe + 24) === 0x20b, "Expected Windows x64 PE executable")
}

export function windowsFiles(app, worker, run = spawnSync) {
  const files = fontFiles()
  for (const [name, file] of [["nixio.exe", app], ["native-worker/KhungThoai.Redraw.exe", worker]]) {
    check(path.isAbsolute(file) && path.extname(file).toLowerCase() === ".exe", "Expected absolute .exe path")
    const data = readRegular(file, binaryLimit)
    checkPE(data)
    files.set(name, data)
  }
  check(!files.get("nixio.exe").equals(files.get("native-worker/KhungThoai.Redraw.exe")), "Identical app and worker")
  // Probe the captured bytes in the bundle layout, without any source-side DLLs.
  const stage = mkdtempSync(path.join(tmpdir(), "nixio-go-probe-"))
  const workerDir = path.join(stage, "native-worker")
  const stagedApp = path.join(stage, "nixio.exe")
  const stagedWorker = path.join(workerDir, "KhungThoai.Redraw.exe")
  let madeWorkerDir = false
  const opened = []
  try {
    mkdirSync(workerDir)
    madeWorkerDir = true
    for (const [file, name] of [[stagedApp, "nixio.exe"], [stagedWorker, "native-worker/KhungThoai.Redraw.exe"]]) {
      const fd = openSync(file, "wx")
      opened.push(file)
      try {
        writeFileSync(fd, files.get(name))
      } finally {
        closeSync(fd)
      }
    }
    verifyExecutables(stagedApp, stagedWorker, "windows", run)
  } finally {
    for (const file of opened) unlinkSync(file)
    if (madeWorkerDir) rmdirSync(workerDir)
    rmdirSync(stage)
  }
  files.set("NOTICE-THIRD-PARTY.txt", Buffer.from(
    `Nixio Go-native Windows x64 development bundle (package.json ${APP_VERSION})\n` +
    "Unsigned internal build. Gio desktop app and self-contained .NET KTR1 worker.\n" +
    "Repository license: MIT. See LICENSE.\n" +
    "Bundled WOFF2 fonts: SIL Open Font License 1.1. See fonts/ and licenses/.\n",
  ))
  files.set("LICENSE", readRegular(path.join(root, "LICENSE"), licenseLimit))
  files.set("SHA256SUMS.txt", Buffer.from([...files.keys()].sort().map(name => checksum(name, sha(files.get(name)))).join("")))
  return files
}

// Fixed, short ASCII names and bounded inputs fit classic ZIP STORE. Emit
// chunks in order so neither writing nor comparison buffers a second ZIP.
function* zipChunks(files) {
  const central = []
  let offset = 0
  for (const name of [...files.keys()].sort()) {
    const data = files.get(name)
    const local = Buffer.alloc(30 + name.length)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x21, 12) // 1980-01-01, DOS local date
    local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.write(name, 30)
    const entry = Buffer.alloc(46 + name.length)
    entry.writeUInt32LE(0x02014b50)
    entry.writeUInt16LE(20, 4)
    local.copy(entry, 6, 4, 30)
    entry.writeUInt32LE(offset, 42)
    entry.write(name, 46)
    central.push(entry)
    offset += local.length + data.length
    yield local
    yield data
  }
  const directoryBytes = Buffer.concat(central)
  yield directoryBytes
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(files.size, 8)
  end.writeUInt16LE(files.size, 10)
  end.writeUInt32LE(directoryBytes.length, 12)
  end.writeUInt32LE(offset, 16)
  yield end
}

function compareArchive(file, files) {
  check(lstatSync(file).isFile(), "Expected a regular ZIP")
  const fd = openSync(file, "r")
  const hash = createHash("sha256")
  const scratch = Buffer.allocUnsafe(64 * 1024)
  try {
    for (const chunk of zipChunks(files)) {
      for (let i = 0; i < chunk.length; i += scratch.length) {
        const expected = chunk.subarray(i, i + scratch.length)
        const actual = scratch.subarray(0, expected.length)
        readExact(fd, actual)
        check(actual.equals(expected), "ZIP differs from verified inputs")
        hash.update(actual)
      }
    }
    check(!readSync(fd, scratch), "Trailing ZIP bytes")
    return hash.digest("hex")
  } finally {
    closeSync(fd)
  }
}

export function verifyPortable(out, files) {
  directory(out)
  const dest = path.join(out, zipName)
  const digest = compareArchive(dest, files)
  check(readRegular(`${dest}.sha256`, 1024).equals(Buffer.from(checksum(zipName, digest))), "ZIP digest mismatch")
  return digest
}

export function writePortable(out, files) {
  // Reserve an entirely new directory. Never clear, reuse or recursively
  // delete a caller-selected output, even after an interrupted run.
  directory(path.dirname(out))
  mkdirSync(out)
  const dest = path.join(out, zipName)
  const temp = `${dest}.partial`
  const fd = openSync(temp, "wx")
  try {
    for (const chunk of zipChunks(files)) writeFileSync(fd, chunk)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  const digest = compareArchive(temp, files)
  writeFileSync(`${dest}.sha256`, checksum(zipName, digest), { flag: "wx" })
  renameSync(temp, dest)
  return dest
}

function main([command, ...args]) {
  if (command === "version" && !args.length) return console.log(APP_VERSION)
  if (command === "stage-fonts" && args.length === 1) return stageFonts(args[0])
  if (command === "check-linux" && args.length === 2) {
    for (const file of args) {
      const elf = readRegular(file, binaryLimit)
      check(elf.length >= 64 && elf.readUInt32BE(0) === 0x7f454c46 && elf[4] === 2 && elf[5] === 1 && elf.readUInt16LE(18) === 62, "Expected Linux x64 ELF")
    }
    return verifyExecutables(args[0], args[1], "linux", spawnSync)
  }
  check(["win-x64", "verify-win-x64"].includes(command) && args.length === 3 && args.every(arg => arg.trim()),
    "Usage: node scripts/package-go-native.mjs win-x64|verify-win-x64 <app.exe> <worker.exe> <output-directory>")
  check(process.platform === "win32" && process.arch === "x64", "Use Windows x64 Node.js")
  const [app, worker, out] = args.map(arg => path.resolve(arg))
  const files = windowsFiles(app, worker)
  if (command === "win-x64") writePortable(out, files)
  console.log(checksum(zipName, verifyPortable(out, files)).trimEnd())
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
