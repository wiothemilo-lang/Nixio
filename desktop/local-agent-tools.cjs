const { constants } = require("node:fs")
const { access, stat } = require("node:fs/promises")
const { homedir } = require("node:os")
const path = require("node:path")

const LOCAL_AGENT_CHANNELS = Object.freeze({
  scan: "khung-thoai:local-agent-scan",
  reveal: "khung-thoai:local-agent-reveal",
})
const commands = Object.freeze({ codex: "codex", claude: "claude", antigravity: "agy" })
const pathDirectoryLimit = 96

function pathOptions(platform, env, home) {
  const windows = platform === "win32"
  const paths = windows ? path.win32 : path.posix
  const envPath = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? ""
  const isLocalDirectory = value => windows ? /^[a-z]:[\\/]/i.test(value) : paths.isAbsolute(value)
  const unique = directories => {
    const seen = new Set()
    return directories.flatMap(raw => {
      const directory = raw.trim().replace(/^"(.*)"$/, "$1")
      if (!isLocalDirectory(directory)) return []
      const normalized = paths.normalize(directory)
      const key = windows ? normalized.toLowerCase() : normalized
      if (seen.has(key)) return []
      seen.add(key)
      return [normalized]
    })
  }
  const common = [home && paths.join(home, ".local", "bin")]
  if (windows) {
    common.push(env.APPDATA && paths.join(env.APPDATA, "npm"))
    common.push(env.LOCALAPPDATA && paths.join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links"))
  } else {
    if (platform === "darwin") common.push("/opt/homebrew/bin")
    common.push("/usr/local/bin", "/usr/bin")
  }
  const fromPath = unique(envPath.split(paths.delimiter)).slice(0, pathDirectoryLimit)
  return {
    paths, windows, fromPath, common: unique(common.filter(Boolean)),
    antigravity: windows && env.LOCALAPPDATA ? unique([paths.join(env.LOCALAPPDATA, "agy", "bin")]) : [],
  }
}

async function executableFile(file, windows) {
  try {
    if (!(await stat(file)).isFile()) return false
    await access(file, windows ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

// Detect launcher files by exact command name and system search locations. A GUI process can
// have a different PATH from the terminal, so also look at documented installation directories.
function createLocalAgentTools({ platform = process.platform, env = process.env, home = homedir(), reveal, isExecutable = executableFile } = {}) {
  let found = new Map()
  let inFlight = null

  async function lookup(id, command, { paths, windows, fromPath, common, antigravity }) {
    const names = windows ? [command + ".exe", command + ".cmd", command + ".bat"] : [command]
    const directories = new Set([...fromPath, ...(id === "antigravity" ? antigravity : []), ...common])
    const pathKeys = new Set(fromPath.map(directory => windows ? directory.toLowerCase() : directory))
    const seen = new Set()
    for (const directory of directories) {
      const key = windows ? directory.toLowerCase() : directory
      if (seen.has(key)) continue
      seen.add(key)
      for (const name of names) {
        const file = paths.join(directory, name)
        if (await isExecutable(file, windows)) return { id, file, source: pathKeys.has(key) ? "path" : "install" }
      }
    }
    return { id }
  }

  function scan() {
    if (inFlight) return inFlight
    const options = pathOptions(platform, env, home)
    inFlight = Promise.all(Object.entries(commands).map(([id, command]) => lookup(id, command, options)))
      .then(results => {
        found = new Map(results.filter(result => result.file).map(({ id, file }) => [id, file]))
        return results.map(({ id, source }) => ({ id, source: source ?? "missing" }))
      }).finally(() => { inFlight = null })
    return inFlight
  }

  async function revealLocation(id) {
    const file = found.get(id)
    if (!file || !(await isExecutable(file, platform === "win32"))) return false
    reveal(file)
    return true
  }
  return { scan, revealLocation }
}

module.exports = { createLocalAgentTools, LOCAL_AGENT_CHANNELS }
