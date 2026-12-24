const { app, BrowserWindow, ipcMain, net, protocol, session, dialog, shell, safeStorage, webContents } = require("electron")
const path = require("node:path")
const { pathToFileURL } = require("node:url")
const { NativeWorker } = require("./native-worker.cjs")
const { TaskQueue } = require("./task-queue.cjs")
const { ProjectFiles } = require("./project-files.cjs")
const { webSearch, fetchUrl, isSafePublicHttpsUrl } = require("./web-search.cjs")
const { checkForUpdates } = require("./updater.cjs")
const { CheckThrottle } = require("./update-throttle.cjs")
const { CoreUpdate, acknowledgeRecovery } = require("./core-update.cjs")
const { UpdateDownload, detectDesktopTarget } = require("./update-download.cjs")
const { coreAssetName } = require("./core-package.cjs")
const { hasCoreForOtherElectron } = require("./updater-core.mjs")
const { version } = require("../package.json")
const { CredentialStore } = require("./credential-store.cjs")
const { CREDENTIAL_CHANNELS, CredentialService, sanitizeCredentialError, trustedChannel } = require("./credential-ipc.cjs")
const { PROVIDER_CHANNELS, ProviderTransport, providerChannel, sanitizeProviderError } = require("./provider-transport.cjs")
const { MODEL_CONFIG_CHANNELS, ModelConfigStore, sanitizeModelConfigError } = require("./model-config.cjs")
const { CHATGPT_CHANNELS, ChatGptAuth, sanitizeChatGptError } = require("./chatgpt-auth.cjs")
const { createLocalAgentTools, LOCAL_AGENT_CHANNELS } = require("./local-agent-tools.cjs")

const origin = "app://khung-thoai"
const entry = origin + "/index.html"
const files = path.resolve(__dirname, "../dist")
const policy = [
  "default-src 'self'",
  "img-src 'self' https: blob: data:",
  "connect-src 'self' https: http://localhost:* http://127.0.0.1:*",
  "style-src 'self' 'unsafe-inline'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ")

function workerExecutable() {
  if (boot.worker) return boot.worker
  const platform = { win32: "win", darwin: "osx", linux: "linux" }[process.platform]
  const rid = platform + "-" + process.arch
  const directory = app.isPackaged
    ? path.join(process.resourcesPath, "native-worker")
    : path.join(__dirname, "..", "native", "out", rid, "native-worker")
  return path.join(directory, "KhungThoai.Redraw" + (platform === "win" ? ".exe" : ""))
}

let boot
let worker
let imageWorker
let tasks
let projects
let providerTransport
let mainWindow
let updates
let closeApproved = false

function localFile(url) {
  const { hostname, pathname } = new URL(url)
  if (hostname !== "khung-thoai") return null
  const name = decodeURIComponent(pathname === "/" ? "/index.html" : pathname)
  const target = path.resolve(files, "." + name)
  const relative = path.relative(files, target)
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? target : null
}

function createWindow() {
  closeApproved = false
  mainWindow = new BrowserWindow({
    width: 1420,
    height: 930,
    minWidth: 650,
    minHeight: 520,
    show: false,
    autoHideMenuBar: true,
    title: "Nixio",
    icon: path.join(__dirname, "assets", "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
    },
  })

  const contents = mainWindow.webContents
  // Hash navigation between #editor and #library is an in-place navigation: it must not tear
  // down queued native work or an open project session. Real navigations are blocked below.
  contents.on("did-start-navigation", (_event, url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace && url !== entry) { tasks?.close(); providerTransport?.cancelAll(); projects?.cancelAll().catch(() => {}) }
  })
  contents.setWindowOpenHandler(() => ({ action: "deny" }))
  contents.on("will-navigate", (event) => event.preventDefault())
  contents.on("will-attach-webview", (event) => event.preventDefault())
  mainWindow.on("close", (event) => {
    if (closeApproved || mainWindow.webContents.isDestroyed() || mainWindow.webContents.isCrashed()) return
    event.preventDefault()
    mainWindow.webContents.send("khung-thoai:closing")
  })
  if (boot.healthy) {
    contents.once("render-process-gone", boot.restartPrevious)
    contents.once("did-fail-load", (_event, _code, _description, _url, isMainFrame) => {
      if (isMainFrame && boot.healthy) boot.restartPrevious()
    })
  }
  mainWindow.once("ready-to-show", () => { if (!boot.healthy) mainWindow.show() })
  mainWindow.on("closed", () => { providerTransport?.cancelAll(); updates?.cancel(); mainWindow = null })
  mainWindow.loadURL(entry)
}

function start(context) {
  boot = context
  // The installed bootstrap can predate this core. Runtime operations must use this build's fixes.
  if (boot.manager) boot.manager = new CoreUpdate(app.getPath("userData"), boot.manager.runtime, boot.manager.baseVersion)
  app.whenReady().then(startApplication).catch((error) => {
    if (boot.healthy) boot.restartPrevious()
    else console.error(error)
  })
}

function startApplication() {
  if (process.platform === "darwin") app.dock.setIcon(path.join(__dirname, "assets", "icon.png"))
  const workerOptions = boot.worker
    ? { ocrDirectory: path.join(process.resourcesPath, "native-worker", "ocr") }
    : {}
  worker = new NativeWorker(workerExecutable(), workerOptions)
  imageWorker = new NativeWorker(workerExecutable(), workerOptions)
  tasks = new TaskQueue(() => new NativeWorker(workerExecutable(), { ...workerOptions, isolated: true }), (update) => {
    if (mainWindow && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send("khung-thoai:task", update)
  })
  projects = new ProjectFiles(worker, app.getPath("userData"), () => mainWindow, dialog, (options, data) => tasks.submit(require("node:crypto").randomUUID(), "png", options, data))
  const updateTarget = detectDesktopTarget({
    platform: process.platform,
    arch: process.arch,
    execPath: process.execPath,
    isPackaged: app.isPackaged,
    runningUnderARM64Translation: Boolean(app.runningUnderARM64Translation),
  })
  updates = new UpdateDownload(app.getPath("userData"), {
    core: boot.manager?.runtime,
    target: updateTarget,
    progress: (percent) => {
      const contents = mainWindow?.webContents
      if (contents && !contents.isDestroyed()) contents.send("khung-thoai:update-progress", percent)
    },
  })
  const throttle = new CheckThrottle(app.getPath("userData"))
  const trusted = (event) => event.sender === mainWindow?.webContents && !event.senderFrame?.parent &&
    event.senderFrame?.url.split("#", 1)[0] === entry
  const handle = (channel, action, onError) => ipcMain.handle(channel, trustedChannel(trusted, action, onError))
  // API keys live in the OS vault under userData and never reach the renderer: these channels only
  // accept a newly typed key and return status plus opaque handles.
  const credentialStore = new CredentialStore({ userData: app.getPath("userData"), safeStorage, platform: process.platform })
  const credentials = new CredentialService({ store: credentialStore })
  // ChatGPT sign-in tokens use their own OS-protected directory, so the API-key channels can never
  // name, list or remove them; the browser opener only ever receives the fixed authorize URL.
  const chatgpt = new ChatGptAuth({
    store: new CredentialStore({
      userData: app.getPath("userData"),
      safeStorage,
      platform: process.platform,
      directoryName: "oauth-sessions",
      maxSecretLength: 32 * 1024,
    }),
    openExternal: (url) => shell.openExternal(url),
  })
  // Provider traffic is built in main from a provider name and an operation, so a selected-provider
  // call is never a generic privileged fetch. Frames reach only the window that opened the stream.
  providerTransport = new ProviderTransport({
    credentials: credentialStore,
    chatgpt,
    emit: (senderKey, payload) => {
      const id = Number(senderKey.slice(1))
      const contents = Number.isInteger(id) ? webContents.fromId(id) : null
      if (contents && !contents.isDestroyed()) contents.send(PROVIDER_CHANNELS.event, payload)
    },
  })
  // The model catalogue is a plain document in userData; the renderer never names the path.
  const modelConfig = new ModelConfigStore({ userData: app.getPath("userData") })
  handle(MODEL_CONFIG_CHANNELS.read, () => modelConfig.read(), sanitizeModelConfigError)
  handle(MODEL_CONFIG_CHANNELS.write, (text) => modelConfig.write(text), sanitizeModelConfigError)
  const localAgentTools = createLocalAgentTools({ reveal: file => shell.showItemInFolder(file) })
  handle(LOCAL_AGENT_CHANNELS.scan, () => localAgentTools.scan(), () => "localAgentScanFailed")
  handle(LOCAL_AGENT_CHANNELS.reveal, id => localAgentTools.revealLocation(id), () => "localAgentRevealFailed")
  handle(CREDENTIAL_CHANNELS.status, (provider, endpoint) => credentials.status(provider, endpoint), sanitizeCredentialError)
  handle(CREDENTIAL_CHANNELS.save, (provider, endpoint, secret) => credentials.save(provider, endpoint, secret), sanitizeCredentialError)
  handle(CREDENTIAL_CHANNELS.remove, (provider, endpoint) => credentials.remove(provider, endpoint), sanitizeCredentialError)
  handle(CHATGPT_CHANNELS.status, () => chatgpt.status(), sanitizeChatGptError)
  handle(CHATGPT_CHANNELS.signIn, () => chatgpt.signIn(), sanitizeChatGptError)
  handle(CHATGPT_CHANNELS.cancel, () => chatgpt.cancel(), sanitizeChatGptError)
  handle(CHATGPT_CHANNELS.signOut, () => {
    const result = chatgpt.signOut()
    providerTransport.cancelProvider("chatgpt")
    return result
  }, sanitizeChatGptError)
  handle(CHATGPT_CHANNELS.models, () => chatgpt.models(), sanitizeChatGptError)
  const provider = (channel, action) => ipcMain.handle(channel, providerChannel(trusted, action, sanitizeProviderError))
  provider(PROVIDER_CHANNELS.request, (senderKey, request) => providerTransport.execute(senderKey, request))
  provider(PROVIDER_CHANNELS.stream, (senderKey, request) => providerTransport.stream(senderKey, request))
  provider(PROVIDER_CHANNELS.activate, (senderKey, ticket) => providerTransport.activate(senderKey, ticket))
  provider(PROVIDER_CHANNELS.cancel, (senderKey, target) => providerTransport.cancel(senderKey, target))
  handle("khung-thoai:redraw-texture", (input) => imageWorker.available ? imageWorker.redraw(input) : undefined)
  handle("khung-thoai:native", (operation, options, data, taskId) => {
    if (!["rank_filter", "scan_geometry", "spatial_filter", "bubbles", "tone", "wand", "mask_adjust", "capabilities", "mask", "inpaint", "content_aware_cleanup", "seamless_clone", "clean_raw", "preprocess", "ocr", "png", "webtoon", "qa_pixel_metrics", "image_diff", "region_analysis"].includes(operation)) throw new Error("Unknown renderer operation.")
    if (["ocr", "preprocess", "png", "qa_pixel_metrics", "image_diff", "region_analysis"].includes(operation) && taskId) return tasks.submit(taskId, operation, options, data)
    return imageWorker.call(operation, options, data)
  })
  handle("khung-thoai:task-cancel", (id) => tasks.cancel(id))
  handle("khung-thoai:close", () => { closeApproved = true; mainWindow.close() })
  handle("khung-thoai:project-list", () => projects.catalog.list())
  handle("khung-thoai:project-activate", (id, candidate) => projects.activate(id, candidate))
  handle("khung-thoai:project-status", () => projects.status())
  handle("khung-thoai:project-open", (mode) => projects.open(mode))
  handle("khung-thoai:project-read", (id) => projects.read(id))
  handle("khung-thoai:project-discard-open", (id) => projects.discardOpen(id))
  handle("khung-thoai:project-cancel-read", (id) => projects.cancelRead(id))
  handle("khung-thoai:project-begin", (mode, name, projectId, expectedSize) => {
    if (mode === "update-backup") {
      return projects.begin(mode, name, projectId, expectedSize).catch(() => { throw new Error("updateBackupFailed") })
    }
    if (mode === "profile-zip") {
      return projects.begin(mode, name).catch(() => { throw new Error("PROFILE_ZIP_FAILED") })
    }
    if (!["autosave", "project", "zip"].includes(mode)) throw new Error("Invalid save mode.")
    return projects.begin(mode, name, projectId)
  })
  handle("khung-thoai:project-write", (id, operation, options, data) => projects.write(id, operation, options, data))
  // An AbortSignal cannot travel through IPC, so the renderer sends a request id and aborts
  // the in-flight desktop request by that id when the agent turn is cancelled.
  const egressRequests = new Map()
  const cancelable = (options, run) => {
    const id = typeof options?.id === "string" ? options.id : ""
    if (!id) return run(undefined)
    const controller = new AbortController()
    egressRequests.set(id, controller)
    return run(controller.signal).finally(() => { egressRequests.delete(id) })
  }
  handle("khung-thoai:web-search", (query, options) => cancelable(options, (signal) => webSearch(query, { ...options, signal })))
  handle("khung-thoai:fetch-url", (url, options) => cancelable(options, (signal) => fetchUrl(url, { ...options, signal })))
  handle("khung-thoai:abort-request", (id) => { egressRequests.get(id)?.abort(); return true })
  handle("khung-thoai:app-info", () => ({
    version,
    platform: process.platform,
    arch: process.arch,
    isPackaged: app.isPackaged,
    updateTarget,
  }))
  handle("khung-thoai:check-update", async (force) => {
    if (!throttle.allows(force)) {
      return { ok: true, skipped: true, reason: "cooldown", currentVersion: version, hasUpdate: false }
    }
    const result = await checkForUpdates(version)
    if (result.ok) throttle.record()
    const failed = boot.manager?.state().failed
    const verifiedPackages = await updates.select(result, failed)
    const wanted = boot.manager && coreAssetName(result.latestVersion, boot.manager.runtime)
    return {
      ...result,
      verifiedPackages,
      detectedTarget: updateTarget,
      coreUpdateSupported: Boolean(boot.manager),
      coreUpdateFailed: Boolean(failed && failed === result.latestVersion),
      // The release carries a core package for this runtime that did not survive verification.
      coreUnverified: Boolean(wanted && !verifiedPackages.includes(wanted) &&
        result.release?.assets?.some((asset) => asset.name === wanted)),
      coreElectronMismatch: hasCoreForOtherElectron(result, boot.manager?.runtime),
    }
  })
  handle("khung-thoai:update-state", () => {
    const state = boot.manager?.state()
    return { canRollback: Boolean(state?.active && !state.pending && !state.booting), failedVersion: state?.failed ?? null }
  })
  let confirmingBoot = false
  let bootResultSent = false
  const bootResult = (applied = false) => {
    if (bootResultSent) return null
    bootResultSent = true
    let recovery
    try { recovery = boot.manager?.state().recovery } catch {}
    return { applied, version, failed: boot.failed, recovery }
  }
  handle("khung-thoai:update-ready", async () => {
    if (confirmingBoot) return
    if (!boot.healthy) return bootResult()
    confirmingBoot = true
    try {
      await worker.call("capabilities")
      const applied = boot.healthy()
      boot.healthy = null
      mainWindow.webContents.removeListener("render-process-gone", boot.restartPrevious)
      mainWindow.show()
      return bootResult(applied)
    } catch {
      boot.restartPrevious()
    }
  })
  handle("khung-thoai:update-recovered", (reference) =>
    boot.manager ? acknowledgeRecovery(boot.manager, reference) : false, () => "updateBackupFailed")
  const updateErrors = new Set(["updateUnavailable", "updateCanceled", "updateIntegrityFailed", "updateBackupFailed", "updateApplyFailed"])
  const updateError = (error) => updateErrors.has(error?.message) ? error.message : "updateDownloadFailed"
  handle("khung-thoai:update-stage", (name) => updates.stage(name), updateError)
  handle("khung-thoai:update-cancel", () => updates.cancel(), updateError)
  handle("khung-thoai:update-reveal", (name, backupId) =>
    updates.revealInstaller(name, backupId, (id) => projects.updateBackupReady(id),
      (file) => shell.showItemInFolder(file)), updateError)
  let applying = false
  const restartForUpdate = async (backupId, prepare) => {
    if (!boot.manager || applying || boot.healthy) throw new Error("updateUnavailable")
    applying = true
    try {
      const recovery = await projects.updateBackupReference(backupId)
      if (!recovery) throw new Error("updateBackupFailed")
      await prepare(recovery)
      app.relaunch()
      closeApproved = true
      app.quit()
    } catch (error) {
      throw new Error(updateErrors.has(error?.message) ? error.message : "updateApplyFailed")
    } finally {
      applying = false
    }
  }
  handle("khung-thoai:update-apply", (name, backupId) => restartForUpdate(backupId, (recovery) =>
    updates.handoff(name, async (file, asset) => {
      if (coreAssetName(asset.version, boot.manager.runtime) !== name) throw new Error("updateUnavailable")
      await boot.manager.stage(file, asset, recovery)
      await updates.discard(file)
    })), updateError)
  handle("khung-thoai:update-rollback", (backupId) => restartForUpdate(backupId, (recovery) => boot.manager.rollback(recovery)), updateError)
  handle("khung-thoai:open-external", async (url) => {
    const safe = isSafePublicHttpsUrl(url)
    if (!safe) throw new Error("Chỉ cho phép mở liên kết HTTPS công khai.")
    await shell.openExternal(safe.toString())
    return true
  })

  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.defaultSession.setPermissionCheckHandler(() => false)
  protocol.handle("app", async ({ url }) => {
    try {
      const target = localFile(url)
      if (!target) return new Response(null, { status: 404 })
      const response = await net.fetch(pathToFileURL(target).toString())
      const headers = new Headers(response.headers)
      headers.set("Content-Security-Policy", policy)
      return new Response(response.body, { status: response.status, headers })
    } catch {
      return new Response(null, { status: 404 })
    }
  })

  createWindow()
  app.on("activate", () => { if (!mainWindow) createWindow() })
  app.on("second-instance", () => {
    if (!mainWindow || boot.healthy) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
}

app.on("will-quit", () => { tasks?.close(); imageWorker?.close(); worker?.close() })
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit()
})

module.exports = { start }
