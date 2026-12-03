const { app, protocol } = require("electron")
const { execFileSync } = require("node:child_process")
const path = require("node:path")
const { CoreUpdate } = require("./core-update.cjs")
const { coreAssetName } = require("./core-package.cjs")
const { version } = require("../package.json")

function canLoadUserCode() {
  if (process.platform !== "win32") {
    // A root-run app must not execute code a normal user can rewrite in the profile.
    return process.getuid() > 0 && process.getuid() === process.geteuid() && process.getgid() === process.getegid()
  }
  // An elevated process must never run executable code from a medium-integrity profile.
  try {
    const ntdll = process.report.getReport().sharedObjects.find((file) => /[\\/]System32[\\/]ntdll\.dll$/i.test(file))
    if (!ntdll || !path.isAbsolute(ntdll)) return false
    const system = path.dirname(ntdll)
    const groups = execFileSync(path.join(system, "whoami.exe"), ["/groups", "/fo", "csv", "/nh"], {
      encoding: "utf8", cwd: system, timeout: 2000, windowsHide: true,
    })
    return groups.includes('"S-1-16-8192"')
  } catch {
    return false
  }
}

const runtime = { platform: process.platform, arch: process.arch, electron: process.versions.electron }
let manager
let selected
let failed
if (app.isPackaged && !app.requestSingleInstanceLock()) {
  app.exit(0)
} else {
  if (app.isPackaged && coreAssetName(version, runtime) && canLoadUserCode()) {
    manager = new CoreUpdate(app.getPath("userData"), runtime, version)
    try {
      const before = manager.state().failed
      selected = manager.select()
      const after = manager.state().failed
      if (before !== after) failed = after
    } catch {}
  }
  protocol.registerSchemesAsPrivileged([
    { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  ])

  if (selected) {
    let restarting = false
    const restartPrevious = () => {
      if (restarting) return
      restarting = true
      clearTimeout(deadline)
      app.relaunch()
      app.exit(1)
    }
    const deadline = setTimeout(restartPrevious, 35000)
    const boot = {
      manager,
      failed,
      worker: selected.worker,
      healthy() {
        const applied = manager.healthy(selected.version)
        clearTimeout(deadline)
        return applied
      },
      restartPrevious,
    }
    try {
      if (require(path.join(selected.app, "package.json")).version !== selected.version) {
        throw new Error("Core version does not match its application")
      }
      require(path.join(selected.app, "desktop", "main.cjs")).start(boot)
    } catch {
      clearTimeout(deadline)
      restartPrevious()
    }
  } else {
    require("./main.cjs").start({ manager, failed })
  }
}
