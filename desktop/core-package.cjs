const { createHash } = require("node:crypto")
// Electron's patched filesystem exposes app.asar as a directory. Verify the raw archive.
const coreFiles = process.versions.electron ? require("original-fs") : require("node:fs")
const { closeSync, fstatSync, openSync, readSync } = coreFiles

const extension = ".nxupdate"
const magic = Buffer.from("NIXIOCORE1\n")
const maxManifestSize = 4096
const maxPartSize = 48 * 1024 * 1024
const maxCoreSize = magic.length + 4 + maxManifestSize + 2 * maxPartSize
const parts = Object.freeze(["app", "worker"])

const validVersion = (version) => typeof version === "string" && version.length <= 26 &&
  /^(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})$/.test(version)

function newerVersion(version, current) {
  if (!validVersion(version) || !validVersion(current)) return false
  const numbers = version.split(".").map(Number)
  const baseline = current.split(".").map(Number)
  const different = numbers.findIndex((number, index) => number !== baseline[index])
  return different !== -1 && numbers[different] > baseline[different]
}

function workerName(platform) {
  return "KhungThoai.Redraw" + (platform === "win32" ? ".exe" : "")
}

function coreAssetName(version, { platform, arch, electron }) {
  if (arch !== "x64" || !["win32", "linux"].includes(platform) ||
      !validVersion(version) || !validVersion(electron)) return null
  return `Nixio-${version}-${platform === "win32" ? "win" : "linux"}-x64-core-e${electron}${extension}`
}

function validManifest(manifest, version, runtime) {
  return manifest?.version === version && manifest.platform === runtime.platform &&
    manifest.arch === runtime.arch && manifest.electron === runtime.electron &&
    Boolean(coreAssetName(version, runtime)) && parts.every((part) => {
      const entry = manifest[part]
      return Number.isSafeInteger(entry?.size) && entry.size > 0 && entry.size <= maxPartSize &&
        typeof entry.sha256 === "string" && /^[a-f0-9]{64}$/.test(entry.sha256)
    })
}

function packageHeader(manifest) {
  const json = Buffer.from(JSON.stringify(manifest))
  if (json.length > maxManifestSize) throw new Error("Core manifest is too large")
  const length = Buffer.alloc(4)
  length.writeUInt32LE(json.length)
  return Buffer.concat([magic, length, json])
}

function readPackage(fd, version, runtime) {
  const invalid = () => new Error("updateIntegrityFailed")
  const prefix = Buffer.alloc(magic.length + 4)
  if (readSync(fd, prefix, 0, prefix.length, 0) !== prefix.length ||
      !prefix.subarray(0, magic.length).equals(magic)) throw invalid()
  const length = prefix.readUInt32LE(magic.length)
  if (length < 2 || length > maxManifestSize) throw invalid()
  const bytes = Buffer.alloc(length)
  if (readSync(fd, bytes, 0, length, prefix.length) !== length) throw invalid()
  let manifest
  try { manifest = JSON.parse(bytes.toString("utf8")) } catch { throw invalid() }
  if (!validManifest(manifest, version, runtime)) throw invalid()
  const offset = prefix.length + length
  if (fstatSync(fd).size !== offset + manifest.app.size + manifest.worker.size) throw invalid()
  return { manifest, offset, header: Buffer.concat([prefix, bytes]) }
}

// Boot must select and verify the executable code before Electron registers its custom scheme.
function matchesFile(file, { size, sha256 }) {
  const fd = openSync(file, "r")
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size !== size) return false
    const hash = createHash("sha256")
    const chunk = Buffer.allocUnsafe(Math.min(size, 1024 * 1024))
    let remaining = size
    while (remaining > 0) {
      const length = readSync(fd, chunk, 0, Math.min(remaining, chunk.length), null)
      if (length === 0) return false
      hash.update(chunk.subarray(0, length))
      remaining -= length
    }
    return hash.digest("hex") === sha256
  } finally {
    closeSync(fd)
  }
}

module.exports = { coreFiles, extension, maxCoreSize, parts, coreAssetName, validVersion, newerVersion, workerName, validManifest, packageHeader, readPackage, matchesFile }
