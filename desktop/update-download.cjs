const { createHash, randomUUID } = require("node:crypto")
const { createReadStream, createWriteStream } = require("node:fs")
const { mkdir, readdir, rename, stat, unlink } = require("node:fs/promises")
const https = require("node:https")
const path = require("node:path")
const { Transform } = require("node:stream")
const { pipeline } = require("node:stream/promises")
const { resolvePublicAddress } = require("./web-search.cjs")
const { coreAssetName, extension, maxCoreSize } = require("./core-package.cjs")
const { REPO_SLUG } = require("./updater.cjs")

const maxPackageBytes = 512 * 1024 * 1024
const cdnHosts = new Set(["release-assets.githubusercontent.com", "objects.githubusercontent.com"])
const redirects = new Set([301, 302, 303, 307, 308])

function releasePackageNames(version, platform, arch) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return []
  if (platform === "win32" && arch === "x64") return [
    `Nixio-${version}-win-x64-setup.exe`, `Nixio-${version}-win-x64-portable.zip`,
  ]
  if (platform === "darwin" && ["x64", "arm64"].includes(arch)) return [`Nixio-${version}-mac-${arch}.dmg`]
  if (platform === "linux" && arch === "x64") return [
    `nixio_${version}_amd64.deb`, `nixio-${version}-1.x86_64.rpm`, `nixio-${version}-linux-x64.tar.gz`,
  ]
  return []
}

function verifiedAssets(result, platform, arch, core, failed) {
  if (!result?.hasUpdate || result.release?.tagName !== "v" + result.latestVersion) return []
  const names = releasePackageNames(result.latestVersion, platform, arch)
  const preferred = core && failed !== result.latestVersion && coreAssetName(result.latestVersion, core)
  if (preferred) names.unshift(preferred)
  return names.flatMap((name) => {
    const asset = result.release.assets.find((item) => item.name === name)
    const url = `https://github.com/${REPO_SLUG}/releases/download/${result.release.tagName}/${name}`
    if (asset?.downloadUrl !== url || !/^sha256:[a-f0-9]{64}$/.test(asset.digest ?? "") ||
        !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > (name === preferred ? maxCoreSize : maxPackageBytes)) return []
    return [{ ...asset, url, ...(name === preferred && { version: result.latestVersion }) }]
  })
}

function requestPackage(url, address, signal) {
  return new Promise((resolve, reject) => {
    const request = https.get({
      host: address, port: 443, servername: url.hostname,
      path: url.pathname + url.search, agent: false, signal,
      headers: { Host: url.host, "User-Agent": "Nixio updater", "Accept-Encoding": "identity" },
    }, resolve)
    request.on("error", reject)
    request.setTimeout(45000, () => request.destroy(new Error("updateDownloadFailed")))
  })
}

function resolveAddress(host, signal, lookup) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    Promise.resolve().then(() => lookup(host)).then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", abort)
    })
  })
}

async function packageResponse(asset, signal, request, lookup) {
  let url = new URL(asset.url)
  for (let hop = 0; hop <= 4; hop++) {
    signal.throwIfAborted()
    const address = await resolveAddress(url.hostname, signal, lookup)
    signal.throwIfAborted()
    const response = await request(url, address, signal)
    if (!redirects.has(response.statusCode)) return response
    const location = response.headers.location
    response.destroy()
    if (!location) break
    url = new URL(location, url)
    if (url.protocol !== "https:" || url.port || url.username || url.password || !cdnHosts.has(url.hostname)) break
  }
  throw new Error("updateDownloadFailed")
}

async function fileDigest(file) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest("hex")
}

async function downloadPackage(asset, directory, {
  signal, progress = () => {}, request = requestPackage, lookup = resolvePublicAddress,
}) {
  signal.throwIfAborted()
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const destination = path.join(directory, asset.name)
  if ((await stat(destination).catch(() => null))?.size === asset.size &&
      "sha256:" + await fileDigest(destination).catch(() => "") === asset.digest) {
    signal.throwIfAborted()
    progress(100)
    return destination
  }
  const temporary = destination + "." + randomUUID() + ".part"
  try {
    const response = await packageResponse(asset, signal, request, lookup)
    const length = response.headers["content-length"]
    if (response.statusCode !== 200 || (length !== undefined && Number(length) !== asset.size) ||
        (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")) {
      response.destroy()
      throw new Error("updateDownloadFailed")
    }
    let received = 0
    let lastPercent = -1
    const hash = createHash("sha256")
    const verify = new Transform({
      transform(chunk, _encoding, next) {
        received += chunk.length
        if (received > asset.size) return next(new Error("updateIntegrityFailed"))
        hash.update(chunk)
        const percent = Math.floor(received * 100 / asset.size)
        if (percent !== lastPercent) {
          lastPercent = percent
          progress(percent)
        }
        next(null, chunk)
      },
    })
    await pipeline(response, verify, createWriteStream(temporary, { flags: "wx", mode: 0o600 }), { signal })
    if (received !== asset.size || "sha256:" + hash.digest("hex") !== asset.digest) throw new Error("updateIntegrityFailed")
    signal.throwIfAborted()
    await rename(temporary, destination)
    return destination
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

class UpdateDownload {
  constructor(directory, { platform = process.platform, arch = process.arch, core, progress, download = downloadPackage } = {}) {
    this.directory = path.join(directory, "updates")
    this.platform = platform
    this.arch = arch
    this.core = core
    this.progress = progress
    this.download = download
    this.available = []
    this.staged = null
    this.active = null
    this.handingOff = false
  }

  select(result, failed) {
    if (result?.ok) this.available = verifiedAssets(result, this.platform, this.arch, this.core, failed)
    return this.available.map(({ name }) => name)
  }

  async stage(name) {
    const asset = this.available.find((candidate) => candidate.name === name)
    if (!asset || this.active || this.handingOff) throw new Error("updateUnavailable")
    const controller = new AbortController()
    this.active = controller
    this.staged = null
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60 * 1000)])
      const file = await this.download(asset, this.directory, { signal, progress: this.progress })
      await this.pruneCoreDownloads(name)
      signal.throwIfAborted()
      this.staged = { file, asset }
      return { name }
    } catch (error) {
      if (controller.signal.aborted) throw new Error("updateCanceled")
      throw new Error(error?.message === "updateIntegrityFailed" ? "updateIntegrityFailed" : "updateDownloadFailed")
    } finally {
      this.active = null
    }
  }

  cancel() { this.active?.abort() }

  async handoff(name, useFile) {
    const staged = this.staged
    const stillAvailable = () => this.available.some((asset) => asset.name === name && asset.digest === staged?.asset.digest)
    if (this.active || this.handingOff || staged?.asset.name !== name || !stillAvailable()) throw new Error("updateUnavailable")
    this.handingOff = true
    try {
      const { file, asset } = staged
      // Core extraction verifies the original release digest on the same byte stream it installs.
      if (!name.endsWith(extension) && ((await stat(file).catch(() => null))?.size !== asset.size ||
          "sha256:" + await fileDigest(file).catch(() => "") !== asset.digest)) {
        this.staged = null
        throw new Error("updateIntegrityFailed")
      }
      if (!stillAvailable()) throw new Error("updateUnavailable")
      await useFile(file, asset)
    } finally {
      this.handingOff = false
    }
  }

  async pruneCoreDownloads(keep) {
    const files = await readdir(this.directory).catch(() => [])
    await Promise.all(files.filter((file) => file !== keep && /\.nxupdate(?:\.[a-f0-9-]+\.part)?$/.test(file))
      .map((file) => unlink(path.join(this.directory, file)).catch(() => {})))
  }

  async discard(file) {
    if (this.staged?.file === file) this.staged = null
    await unlink(file).catch(() => {})
  }
}

module.exports = { UpdateDownload, verifiedAssets, downloadPackage, fileDigest }
