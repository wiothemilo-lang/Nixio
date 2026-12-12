const fsp = require("node:fs/promises")
const path = require("node:path")
const { parseModelConfig, serializeModelConfig } = require("./model-config-core.mjs")

const CHANNEL_PREFIX = "khung-thoai:"

// The model catalogue lives in one fixed file under userData, so the renderer never names a path and
// the same document is found again after a restart on every platform.
const MODEL_CONFIG_CHANNELS = Object.freeze({
  read: CHANNEL_PREFIX + "config-read",
  write: CHANNEL_PREFIX + "config-write",
})

const FILE_NAME = "model-config.json"
// The document is a small catalogue; anything larger is a hand edit gone wrong (or a paste of the
// wrong file) and is refused instead of being handed to the renderer.
const MAX_BYTES = 256 * 1024
const TOO_LARGE = "MODEL_CONFIG_TOO_LARGE"
const WRITE_FAILED = "MODEL_CONFIG_WRITE_FAILED"

function configPath(userData) {
  if (typeof userData !== "string" || !userData) throw new Error("model config needs a userData directory.")
  return path.join(userData, FILE_NAME)
}

// Only bounded field paths, never arbitrary key text, file paths or rejected values.
function diagnosticPath(path) {
  return path?.length <= 256 && /^\$(?:\.[a-zA-Z0-9_-]{1,64}|\[\d+\])*$/.test(path) ? path : "$"
}

function normalize(text) {
  const parsed = parseModelConfig(text)
  if (!parsed.ok) {
    const path = diagnosticPath(parsed.path)
    const failure = { error: parsed.error, path }
    if (parsed.detail) failure.detail = { code: parsed.detail.code, path }
    return failure
  }
  const warnings = parsed.warnings.slice(0, 64).map(diagnosticPath)
  return { text: serializeModelConfig(parsed.config), ...(warnings.length && { warnings }) }
}

class ModelConfigStore {
  constructor({ userData, fileSystem = fsp }) {
    this.file = configPath(userData)
    this.fs = fileSystem
  }

  // Returns `{ text: null }` for a first run, so "no file yet" is not an error the caller must parse.
  async read() {
    let text
    try {
      text = await this.fs.readFile(this.file, "utf8")
    } catch (error) {
      if (error?.code === "ENOENT") return { text: null }
      throw new Error(WRITE_FAILED)
    }
    if (Buffer.byteLength(text) > MAX_BYTES) return { text: null, tooLarge: true }
    const result = normalize(text)
    if (result.error) return { text: null, ...result }
    if (Buffer.byteLength(result.text) > MAX_BYTES) return { text: null, tooLarge: true }
    return result
  }

  // Temp file + rename in the same directory: a crash mid-write leaves the previous catalogue whole.
  async write(text) {
    if (typeof text !== "string") throw new Error(WRITE_FAILED)
    if (Buffer.byteLength(text) > MAX_BYTES) throw new Error(TOO_LARGE)
    const result = normalize(text)
    if (result.error) return { saved: false, ...result }
    if (Buffer.byteLength(result.text) > MAX_BYTES) throw new Error(TOO_LARGE)
    const directory = path.dirname(this.file)
    const temp = this.file + "." + process.pid + ".tmp"
    try {
      await this.fs.mkdir(directory, { recursive: true })
      await this.fs.writeFile(temp, result.text, { encoding: "utf8", mode: 0o600 })
      await this.fs.rename(temp, this.file)
    } catch {
      await this.fs.rm(temp, { force: true }).catch(() => {})
      throw new Error(WRITE_FAILED)
    }
    return { saved: true }
  }
}

// Only stable codes leave the store, so a stack or a path never reaches the renderer.
function sanitizeModelConfigError(error) {
  const code = typeof error?.message === "string" ? error.message : ""
  if (code === TOO_LARGE) return TOO_LARGE
  return WRITE_FAILED
}

// Exported so a test can assert the fixed destination without guessing the layout.
function configFilePath(userData) {
  return configPath(userData)
}

module.exports = { MODEL_CONFIG_CHANNELS, ModelConfigStore, configFilePath, sanitizeModelConfigError, MAX_BYTES }
