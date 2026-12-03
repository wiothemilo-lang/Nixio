const { createHash } = require("node:crypto")
// Electron's patched filesystem exposes app.asar as a directory. Verify the raw archive.
const coreFiles = process.versions.electron ? require("original-fs") : require("node:fs")
const { closeSync, fstatSync, openSync, readSync } = coreFiles
const { coreExtension, newerVersion, validVersion } = require("./updater-core.mjs")

// The renderer, the release parser and this package format must spell the extension the same way.
const extension = coreExtension
const magic = Buffer.from("NIXIOCORE1\n")
const maxManifestSize = 4096
const maxPartSize = 48 * 1024 * 1024
const maxCoreSize = magic.length + 4 + maxManifestSize + 2 * maxPartSize
const parts = Object.freeze(["app", "worker"])

function workerName(platform) {
  return "KhungThoai.Redraw" + (platform === "win32" ? ".exe" : "")
}

// The manifest pins platform, architecture and Electron, so every pair the packaged app can start
// on may be offered a core package; a mismatch is refused at stage time anyway.
const platformWords = Object.freeze({ win32: "win", darwin: "mac", linux: "linux" })

function coreAssetName(version, { platform, arch, electron }) {
  const word = platformWords[platform]
  if (!word || !["x64", "arm64"].includes(arch) ||
      !validVersion(version) || !validVersion(electron)) return null
  return `Nixio-${version}-${word}-${arch}-core-e${electron}${extension}`
}

const validParts = (manifest) => parts.every((part) => {
  const entry = manifest?.[part]
  return Number.isSafeInteger(entry?.size) && entry.size > 0 && entry.size <= maxPartSize &&
    typeof entry.sha256 === "string" && /^[a-f0-9]{64}$/.test(entry.sha256)
})

function validManifest(manifest, version, runtime) {
  return manifest?.version === version && manifest.platform === runtime.platform &&
    manifest.arch === runtime.arch && manifest.electron === runtime.electron &&
    Boolean(coreAssetName(version, runtime)) && validParts(manifest)
}

function packageHeader(manifest) {
  const json = Buffer.from(JSON.stringify(manifest))
  if (json.length > maxManifestSize) throw new Error("Core manifest is too large")
  const length = Buffer.alloc(4)
  length.writeUInt32LE(json.length)
  return Buffer.concat([magic, length, json])
}

// Without a version and runtime only the framing is checked, which is what the release signer needs
// before the archive is ever installed.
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
  if (version ? !validManifest(manifest, version, runtime) : !validParts(manifest)) throw invalid()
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
