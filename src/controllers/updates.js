import {
  APP_VERSION,
  RELEASES_PAGE_URL,
  checkAppUpdate,
  describeReleaseAsset,
  describeUpdateTarget,
  dismissUpdateVersion,
  formatBytes,
  installCommandForAsset,
  isCoreAsset,
  openExternalUrl,
  parseReleaseNotesBlocks,
  readUpdatePrefs,
  recommendUpdate,
  writeUpdatePrefs,
} from "../updater.js"
import { formatDate, msg } from "../i18n.js"
import { announce } from "../live-region.js"

export function setupUpdates({
  byId, i18n, notifications, projects, status, updateDesktop = globalThis.window?.khungThoaiDesktop,
}) {
  const t = (key, params) => i18n.t(key, params)
  const notify = (options) => notifications.notify(options)

  const updateDialog = byId("update-dialog")
  let activeUpdateResult = null
  let updatePhase = null
  let activeDownload = null
  let stagedUpdate = null
  let coreDownloadFailed = false
  let installerBackupFailed = false
  let installerBackupDone = false
  let backupFailed = false
  let applyFailed = false
  let updateIntent = false
  let checkingUpdate = false
  let showCheckResult = false
  let progressState = null
  let autoDownloadCore = readUpdatePrefs().autoDownloadCore
  const updateProgress = byId("update-progress")
  const updateProgressBar = byId("update-progress-bar")
  const updateProgressText = byId("update-progress-text")
  const updateReveal = byId("update-reveal")
  const updateOpenInstaller = byId("update-open-installer")
  const updateCancel = byId("update-cancel-download")
  const updateRollback = byId("update-rollback")
  const updateLight = byId("update-light")
  const updateLightLabel = byId("update-light-label")
  const updateRecommendedInstaller = byId("update-recommended-installer")
  const updateRecheck = byId("update-recheck")
  const updateInstallCommandBox = byId("update-install-command-box")
  const updateInstallCommand = byId("update-install-command")
  const updateCopyCommand = byId("update-copy-command")
  const updateClose = byId("update-close")
  const autoDownload = byId("update-auto-download")
  let copyCommandTimer = null
  let lastInstallCommand = ""
  let lastPrimary = null
  let coreUpdateState = null
  const updateErrorKeys = new Set([
    "updateUnavailable", "updateCanceled", "updateIntegrityFailed", "updateBackupFailed", "updateApplyFailed", "updateBusy",
  ])

  function showUpdateProgress(key, params = null, { value = null } = {}) {
    progressState = key ? { key, params, value } : null
    renderProgress()
  }

  function renderProgress() {
    updateProgress.hidden = !progressState
    if (!progressState) {
      updateProgressText.textContent = ""
      updateProgressBar.removeAttribute("value")
      return
    }
    updateProgressText.textContent = t(progressState.key, progressState.params)
    if (progressState.value === null) updateProgressBar.removeAttribute("value")
    else updateProgressBar.value = progressState.value
  }

  function appendInlineSpans(parent, spans) {
    for (const span of spans) {
      if (span.type === "strong") {
        const el = document.createElement("strong")
        el.textContent = span.text
        parent.append(el)
      } else if (span.type === "code") {
        const el = document.createElement("code")
        el.textContent = span.text
        parent.append(el)
      } else if (span.type === "link") {
        const el = document.createElement("a")
        el.href = span.href
        el.textContent = span.text
        el.onclick = (event) => {
          event.preventDefault()
          openExternalUrl(span.href).catch(() => {})
        }
        parent.append(el)
      } else {
        parent.append(document.createTextNode(span.text))
      }
    }
  }

  function renderUpdateNotes(container, notes, fallback) {
    const clean = String(notes || "").trim()
    if (!clean) {
      if (!fallback) {
        container.hidden = true
        container.replaceChildren()
        return
      }
      container.hidden = false
      const p = document.createElement("p")
      p.textContent = fallback
      container.replaceChildren(p)
      return
    }
    container.hidden = false
    const blocks = parseReleaseNotesBlocks(clean)
    const nodes = []
    for (const block of blocks) {
      if (block.type === "heading") {
        const el = document.createElement(block.level <= 1 ? "h3" : "h4")
        appendInlineSpans(el, block.spans)
        nodes.push(el)
      } else if (block.type === "list") {
        const ul = document.createElement("ul")
        for (const item of block.items) {
          const li = document.createElement("li")
          appendInlineSpans(li, item)
          ul.append(li)
        }
        nodes.push(ul)
      } else if (block.type === "table") {
        const table = document.createElement("table")
        const thead = document.createElement("thead")
        const headRow = document.createElement("tr")
        for (const cell of block.headers) {
          const th = document.createElement("th")
          appendInlineSpans(th, cell)
          headRow.append(th)
        }
        thead.append(headRow)
        table.append(thead)
        if (block.rows.length) {
          const tbody = document.createElement("tbody")
          for (const row of block.rows) {
            const tr = document.createElement("tr")
            for (const cell of row) {
              const td = document.createElement("td")
              appendInlineSpans(td, cell)
              tr.append(td)
            }
            tbody.append(tr)
          }
          table.append(tbody)
        }
        nodes.push(table)
      } else {
        const p = document.createElement("p")
        appendInlineSpans(p, block.spans)
        nodes.push(p)
      }
    }
    container.replaceChildren(...nodes)
  }

  function renderInstallerButton(asset, { verified, recommendedName }) {
    const btn = document.createElement("button")
    btn.type = "button"
    btn.className = "button"
    const info = document.createElement("span")
    info.className = "update-asset-info"
    const nameSpan = document.createElement("span")
    nameSpan.className = "update-asset-name"
    const canVerify = updateDesktop?.stageUpdate && verified.has(asset.name)
    nameSpan.textContent = canVerify
      ? t("update.downloadVerified", { name: asset.name })
      : t("update.downloadDirect", { name: asset.name })
    const metaRow = document.createElement("span")
    metaRow.className = "update-asset-meta muted"
    const kindLabel = describeReleaseAsset(asset, t)
    if (kindLabel) {
      const kindSpan = document.createElement("span")
      kindSpan.textContent = kindLabel
      metaRow.append(kindSpan)
    }
    if (recommendedName && asset.name === recommendedName) {
      const badge = document.createElement("span")
      badge.className = "update-badge"
      badge.textContent = t("update.bestMatch")
      metaRow.append(badge)
    }
    info.append(nameSpan, ...(metaRow.childNodes.length ? [metaRow] : []))
    const sizeSpan = document.createElement("span")
    sizeSpan.className = "muted"
    sizeSpan.textContent = formatBytes(asset.size)
    btn.append(info, sizeSpan)
    btn.onclick = () => {
      if (canVerify) return stageUpdatePackage(asset.name)
      openExternalUrl(asset.downloadUrl).catch(() => {})
    }
    return btn
  }

  function visiblePrimary() {
    for (const button of [updateLight, updateRecommendedInstaller, updateReveal]) {
      if (!button.hidden) return button
    }
    return null
  }

  function syncUpdateDialog() {
    const busy = updatePhase !== null || checkingUpdate
    const downloading = updatePhase === "download"
    const finishing = updatePhase === "verify" || updatePhase === "backup"
    const rec = recommendUpdate(activeUpdateResult, { desktopBridge: updateDesktop })
    const stagedCore = isCoreAsset(stagedUpdate)
    const stagedInstaller = Boolean(stagedUpdate) && !stagedCore
    const showLight = Boolean(rec.core) && !stagedUpdate && !downloading && !finishing
    const showInstaller = !rec.core && Boolean(rec.recommendedInstaller) && !stagedUpdate && !downloading && !finishing
    const showReveal = Boolean(stagedUpdate) && !downloading && !finishing
    const previousPrimary = lastPrimary

    updateLight.hidden = !showLight
    updateLight.disabled = busy
    const lightKey = coreDownloadFailed ? "update.retryUpdate" : "update.updateAndRestart"
    updateLightLabel.dataset.i18n = lightKey
    updateLightLabel.textContent = t(lightKey)

    updateRecommendedInstaller.hidden = !showInstaller
    updateRecommendedInstaller.disabled = busy
    const verified = new Set(activeUpdateResult?.verifiedPackages ?? [])
    const canVerifyRecommended = Boolean(updateDesktop?.stageUpdate && rec.recommendedInstaller &&
      verified.has(rec.recommendedInstaller.name))
    byId("update-recommended-label").textContent = rec.recommendedInstaller
      ? t(canVerifyRecommended ? "update.downloadRecommended" : "update.downloadDirect", { name: rec.recommendedInstaller.name })
      : ""

    updateReveal.hidden = !showReveal
    updateReveal.disabled = busy
    let handoffKey = ""
    if (stagedCore) {
      handoffKey = backupFailed ? "update.retryBackup" : applyFailed ? "update.retryUpdate" : "update.restartToUpdate"
    } else if (stagedInstaller) {
      handoffKey = installerBackupFailed ? "update.retryBackup" :
        installerBackupDone ? "update.openInstallerFolder" : "update.backupAndOpen"
    }
    if (handoffKey) {
      updateReveal.dataset.i18n = handoffKey
      updateReveal.textContent = t(handoffKey)
    }

    updateOpenInstaller.hidden = !(stagedInstaller && installerBackupFailed)
    updateOpenInstaller.disabled = busy
    updateRecheck.disabled = busy
    updateRollback.hidden = !coreUpdateState?.canRollback
    updateRollback.disabled = busy
    updateCancel.hidden = !downloading
    updateCancel.disabled = Boolean(activeDownload?.cancelRequested)
    updateClose.disabled = finishing
    const closeKey = downloading ? "update.continueInBackground" : "dialog.close"
    updateClose.dataset.i18n = closeKey
    updateClose.textContent = t(closeKey)
    byId("update-dismiss-version").disabled = busy

    const installCmd = stagedUpdate && !stagedCore ? installCommandForAsset(stagedUpdate) : ""
    if (updateInstallCommandBox && updateInstallCommand && updateCopyCommand) {
      updateInstallCommandBox.hidden = !installCmd
      updateInstallCommand.textContent = installCmd
      updateCopyCommand.disabled = busy || !installCmd
      if (installCmd !== lastInstallCommand) {
        lastInstallCommand = installCmd
        if (copyCommandTimer) { clearTimeout(copyCommandTimer); copyCommandTimer = null }
        updateCopyCommand.dataset.i18n = "update.copyCommand"
        updateCopyCommand.textContent = t("update.copyCommand")
      }
    }
    byId("update-recommendation").hidden = byId("update-target-row").hidden &&
      byId("update-guidance").hidden && updateLight.hidden && updateRecommendedInstaller.hidden &&
      updateReveal.hidden && !downloading && !progressState

    const primary = visiblePrimary()
    lastPrimary = primary
    const focused = globalThis.document?.activeElement ?? null
    const body = globalThis.document?.body ?? null
    if (primary && primary !== previousPrimary &&
        (focused === previousPrimary || focused === updateDialog || focused === body || !focused ||
          focused?.hidden || focused?.disabled)) {
      primary.focus()
    } else if (!primary && (focused === previousPrimary || focused?.hidden || focused?.disabled)) {
      if (!updateCancel.hidden && !updateCancel.disabled) updateCancel.focus()
      else updateDialog.focus()
    }
  }

  function showUpdateError(error) {
    const key = updateErrorKeys.has(error?.message) ? error.message : "updateDownloadFailed"
    showUpdateProgress("update." + key)
    announce(t("update." + key), { assertive: true })
    return key
  }

  function notifyUpdate(title, message, kind = "update", params = {}, action = null) {
    notify({
      kind,
      title: t(title, params),
      message: t(message, params),
      key: "app-update",
      actions: [action ?? { label: t("update.view"), primary: true, onClick: openUpdateDialog }],
    })
  }

  function notifyReady(name) {
    const version = activeUpdateResult?.latestVersion || ""
    if (isCoreAsset(name)) {
      notifyUpdate("update.readyTitle", "update.readyToRestartMessage", "update", { version }, {
        label: t("update.restartToUpdate"),
        primary: true,
        onClick: () => {
          openUpdateDialog()
          finishUpdate("apply")
        },
      })
    } else {
      notifyUpdate("update.installerDownloadedTitle", "update.readyInstallerMessage", "update", { version })
    }
  }

  async function stageUpdatePackage(name, { restart = false } = {}) {
    if (updatePhase || checkingUpdate) return
    updateIntent = restart
    backupFailed = false
    applyFailed = false
    installerBackupFailed = false
    installerBackupDone = false
    stagedUpdate = null
    updatePhase = "download"
    activeDownload = { cancelRequested: false }
    showUpdateProgress("update.downloadProgress", { percent: 0 }, { value: 0 })
    announce(t("update.downloading"))
    syncUpdateDialog()
    let shouldApply = false
    try {
      await updateDesktop.stageUpdate(name)
      stagedUpdate = name
      if (isCoreAsset(name)) coreDownloadFailed = false
      shouldApply = restart && updateIntent && updateDialog.open
      if (!shouldApply) {
        const readyKey = isCoreAsset(name) ? "update.readyToRestart" : "update.readyInstaller"
        showUpdateProgress(readyKey)
        announce(t(readyKey))
        if (!updateDialog.open) notifyReady(name)
      }
    } catch (error) {
      const canceled = error?.message === "updateCanceled"
      updateIntent = false
      if (isCoreAsset(name) && !canceled) {
        coreDownloadFailed = true
        byId("update-installers").open = true
      }
      if (canceled) {
        showUpdateProgress("update.updateCanceled")
        announce(t("update.updateCanceled"))
      } else {
        const errorKey = showUpdateError(error)
        if (!updateDialog.open) notifyUpdate("update.downloadFailedTitle", "update." + errorKey, "warning")
      }
    } finally {
      activeDownload = null
      if (!shouldApply) updatePhase = null
      syncUpdateDialog()
    }
    if (shouldApply && updateIntent) {
      updatePhase = null
      await finishUpdate("apply")
    } else if (updatePhase !== null) {
      updatePhase = null
      syncUpdateDialog()
    }
  }

  updateDesktop?.onUpdateProgress?.((percent) => {
    if (updatePhase !== "download" && updatePhase !== "verify") return
    const value = Math.max(0, Math.min(100, Number(percent) || 0))
    if (value >= 100) {
      if (updatePhase === "download") {
        updatePhase = "verify"
        showUpdateProgress("update.verifying")
        announce(t("update.verifying"))
        syncUpdateDialog()
      }
      return
    }
    showUpdateProgress("update.downloadProgress", { percent: value }, { value })
  })

  function startCompatibleUpdate() {
    const { core } = recommendUpdate(activeUpdateResult, { desktopBridge: updateDesktop })
    if (!core) return
    if (isCoreAsset(stagedUpdate)) return finishUpdate("apply")
    return stageUpdatePackage(core.name, { restart: true })
  }

  updateLight.onclick = () => startCompatibleUpdate()
  updateRecommendedInstaller.onclick = () => {
    const rec = recommendUpdate(activeUpdateResult, { desktopBridge: updateDesktop })
    const asset = rec.recommendedInstaller
    if (!asset) return
    const verified = new Set(activeUpdateResult?.verifiedPackages ?? [])
    if (updateDesktop?.stageUpdate && verified.has(asset.name)) return stageUpdatePackage(asset.name)
    openExternalUrl(asset.downloadUrl).catch(() => {})
  }
  updateRecheck.onclick = () => runUpdateCheck({ force: true })
  updateCancel.onclick = async () => {
    const download = activeDownload
    if (updatePhase !== "download" || !download || download.cancelRequested) return
    updateIntent = false
    download.cancelRequested = true
    updateCancel.disabled = true
    try {
      await updateDesktop.cancelUpdate()
    } catch (error) {
      if (activeDownload !== download || updatePhase !== "download") return
      download.cancelRequested = false
      showUpdateError(error)
      syncUpdateDialog()
    }
  }
  autoDownload.checked = autoDownloadCore
  autoDownload.onchange = () => {
    autoDownloadCore = autoDownload.checked
    writeUpdatePrefs({ autoDownloadCore })
  }
  if (updateCopyCommand) {
    updateCopyCommand.onclick = async () => {
      const cmd = updateInstallCommand?.textContent || ""
      if (!cmd || !navigator.clipboard?.writeText) return
      try {
        await navigator.clipboard.writeText(cmd)
        updateCopyCommand.dataset.i18n = "update.commandCopied"
        updateCopyCommand.textContent = t("update.commandCopied")
        if (copyCommandTimer) clearTimeout(copyCommandTimer)
        copyCommandTimer = setTimeout(() => {
          copyCommandTimer = null
          updateCopyCommand.dataset.i18n = "update.copyCommand"
          updateCopyCommand.textContent = t("update.copyCommand")
        }, 2000)
      } catch {}
    }
  }
  updateDialog.addEventListener("cancel", (event) => {
    if (updatePhase === "verify" || updatePhase === "backup") {
      event.preventDefault()
      return
    }
    if (updatePhase === "download") updateIntent = false
  })
  updateDialog.addEventListener("close", () => {
    if (updatePhase === "download") updateIntent = false
  })

  async function finishUpdate(action) {
    if (updatePhase || checkingUpdate) return
    const revealsInstaller = action === "reveal" || action === "reveal-only"
    const revealOnly = action === "reveal-only"
    const coreApply = action === "apply"
    if (action !== "rollback" && !stagedUpdate) return
    if (coreApply && !isCoreAsset(stagedUpdate)) return
    if (revealsInstaller && isCoreAsset(stagedUpdate)) return
    let backupId
    updatePhase = "backup"
    backupFailed = false
    applyFailed = false
    if (!revealOnly) {
      showUpdateProgress("update.backingUp")
      announce(t("update.backingUp"))
    }
    syncUpdateDialog()
    try {
      backupId = revealOnly ? null : await projects.createUpdateBackup()
      if (revealsInstaller) {
        await updateDesktop.revealUpdate(stagedUpdate, backupId)
        showUpdateProgress(revealOnly ? "update.folderOpenedWithoutBackup" : "update.folderOpened")
        installerBackupFailed = false
        installerBackupDone = true
      } else if (coreApply) {
        showUpdateProgress("update.restarting")
        announce(t("update.restarting"))
        await updateDesktop.applyUpdate(stagedUpdate, backupId)
        // The handoff owns the update now. Desktop quits before resolving; a bridge that resolves
        // must not leave a second "restart" action behind.
        stagedUpdate = null
      } else if (action === "rollback") {
        await updateDesktop.rollbackUpdate(backupId)
      }
    } catch (error) {
      if (["updateUnavailable", "updateIntegrityFailed"].includes(error?.message)) {
        stagedUpdate = null
        installerBackupFailed = false
        installerBackupDone = false
        backupFailed = false
        applyFailed = false
        updateIntent = false
        showUpdateError(error)
      } else if (revealsInstaller && !revealOnly && error?.message !== "updateBusy" &&
        (!backupId || error?.message === "updateBackupFailed")) {
        installerBackupFailed = true
        showUpdateProgress("update.installerBackupUnavailable")
        announce(t("update.installerBackupUnavailable"), { assertive: true })
      } else {
        if (coreApply && error?.message === "updateBackupFailed") backupFailed = true
        else if (coreApply && error?.message === "updateApplyFailed") applyFailed = true
        showUpdateError(error)
      }
    } finally {
      updatePhase = null
      if (!stagedUpdate) updateIntent = false
      syncUpdateDialog()
    }
  }

  updateReveal.onclick = () => {
    if (!stagedUpdate) return
    if (isCoreAsset(stagedUpdate)) return finishUpdate("apply")
    return finishUpdate(installerBackupDone ? "reveal-only" : "reveal")
  }
  updateOpenInstaller.onclick = () => {
    if (stagedUpdate && !isCoreAsset(stagedUpdate)) return finishUpdate("reveal-only")
  }
  updateRollback.onclick = () => finishUpdate("rollback")

  function renderUpdateDialog() {
    const result = activeUpdateResult
    if (!result) return
    const release = result.release ?? {}
    byId("update-auto-download-option").hidden = !updateDesktop?.stageUpdate ||
      !updateDesktop?.applyUpdate || result.coreUpdateSupported !== true
    byId("update-dialog-title").textContent = result.hasUpdate
      ? t("update.dialog.available", { version: result.latestVersion })
      : t(result.ok ? "update.dialog.latest" : "update.dialog.offline")
    const dateText = release.publishedAt
      ? " · " + t("update.dialog.released", { date: formatDate(i18n.locale, release.publishedAt) })
      : ""
    byId("update-version-row").textContent = result.hasUpdate
      ? t("update.dialog.youAreOn", { current: result.currentVersion })
      : t(result.ok ? "update.dialog.current" : "update.dialog.currentOnly", { current: result.currentVersion, released: dateText })
    byId("update-notes-date").textContent = result.hasUpdate ? dateText : ""
    byId("update-release-notes").hidden = !result.hasUpdate
    renderUpdateNotes(byId("update-notes"), release.notes, t("update.dialog.notesHint"))

    const rec = recommendUpdate(result, { desktopBridge: updateDesktop })
    const targetRow = byId("update-target-row")
    const targetBadge = byId("update-target-badge")
    const targetLabel = byId("update-target-label")
    const targetText = describeUpdateTarget(rec.target, t)
    targetRow.hidden = !result.hasUpdate || !targetText || Boolean(rec.core && !coreDownloadFailed)
    if (!targetRow.hidden) {
      const badgeKey = rec.recommendedKind ? "update.recommendedBadge" : "update.detectedBadge"
      targetBadge.dataset.i18n = badgeKey
      targetBadge.textContent = t(badgeKey)
      targetLabel.textContent = targetText
    }

    const guidance = byId("update-guidance")
    const guidanceParts = []
    if (rec.reason && rec.reason !== "lightweightHint") {
      guidanceParts.push(t("update." + rec.reason, { version: result.latestVersion }))
    }
    if (result.hasUpdate && rec.core && coreDownloadFailed) guidanceParts.push(t("update.coreDownloadFailed"))
    if (result.hasUpdate && rec.target?.rosetta) guidanceParts.push(t("update.rosettaHint"))
    if (result.hasUpdate && !rec.core && rec.recommendedInstaller && updateDesktop?.stageUpdate) {
      guidanceParts.push(t("update.installerHint"))
    }
    if (result.hasUpdate && !rec.core && !rec.recommendedInstaller && rec.matchingInstallers.length) {
      guidanceParts.push(t("update.chooseInstaller"))
    }
    if (result.hasUpdate && !rec.core && !rec.matchingInstallers.length && rec.otherInstallers.length) {
      guidanceParts.push(t("update.noMatchingInstaller"))
    }
    guidance.hidden = guidanceParts.length === 0
    guidance.textContent = guidanceParts.join(" ")

    byId("update-light-size").textContent = rec.core ? formatBytes(rec.core.size) : ""
    byId("update-recommended-size").textContent = rec.recommendedInstaller
      ? formatBytes(rec.recommendedInstaller.size)
      : ""

    const primaryInstaller = rec.recommendedKind === "installer" ? rec.recommendedInstaller : null
    const matchingInstallers = primaryInstaller
      ? rec.matchingInstallers.filter((asset) => asset.name !== primaryInstaller.name)
      : rec.matchingInstallers
    const assetsEl = byId("update-assets")
    const otherInstallersEl = byId("update-other-installers")
    const otherAssetsEl = byId("update-other-assets")
    const recommendedName = rec.recommendedInstaller?.name || ""
    assetsEl.hidden = !result.hasUpdate || !matchingInstallers.length
    otherInstallersEl.hidden = !result.hasUpdate || !rec.otherInstallers.length
    const installers = byId("update-installers")
    installers.hidden = !result.hasUpdate || (assetsEl.hidden && otherInstallersEl.hidden)
    const summaryEl = byId("update-installers-summary")
    const summaryKey = matchingInstallers.length && rec.otherInstallers.length
      ? "update.matchingInstallers"
      : "update.fullInstallers"
    summaryEl.dataset.i18n = summaryKey
    summaryEl.textContent = t(summaryKey)

    if (!assetsEl.hidden) {
      assetsEl.replaceChildren(
        ...matchingInstallers.map((asset) => renderInstallerButton(asset, { verified: new Set(result.verifiedPackages ?? []), recommendedName })),
      )
    } else {
      assetsEl.replaceChildren()
    }
    if (!otherInstallersEl.hidden) {
      otherAssetsEl.replaceChildren(
        ...rec.otherInstallers.map((asset) => renderInstallerButton(asset, { verified: new Set(result.verifiedPackages ?? []), recommendedName: "" })),
      )
    } else {
      otherAssetsEl.replaceChildren()
    }
    byId("update-dismiss-version").hidden = !result.hasUpdate
    renderProgress()
    syncUpdateDialog()
  }

  function setUpdateResult(result) {
    if (stagedUpdate && !result.ok) {
      showUpdateProgress("update.checkOffline")
      return
    }
    const previousAsset = activeUpdateResult?.release?.assets?.find(({ name }) => name === stagedUpdate)
    const currentAsset = result.release?.assets?.find(({ name }) => name === stagedUpdate)
    if (!result.hasUpdate || !result.verifiedPackages?.includes(stagedUpdate) ||
        previousAsset?.digest !== currentAsset?.digest) {
      stagedUpdate = null
      installerBackupFailed = false
      installerBackupDone = false
      backupFailed = false
      applyFailed = false
      updateIntent = false
    }
    // A fresh successful check starts from a clean retry state: the previous download attempt is
    // no longer the action the primary button should describe.
    if (result.ok && result.hasUpdate) coreDownloadFailed = false
    if (activeUpdateResult?.latestVersion !== result.latestVersion) {
      backupFailed = false
      applyFailed = false
    }
    activeUpdateResult = result
    if (stagedUpdate) {
      showUpdateProgress(isCoreAsset(stagedUpdate) ? "update.readyToRestart" : "update.readyInstaller")
    } else {
      showUpdateProgress(null)
    }
    renderUpdateDialog()
    const rec = recommendUpdate(result, { desktopBridge: updateDesktop })
    const installers = byId("update-installers")
    installers.open = (!rec.core || coreDownloadFailed) && !installers.hidden
    byId("update-other-installers").open = !rec.matchingInstallers.length
    byId("update-release-notes").open = false
  }

  function openUpdateDialog() {
    if (!activeUpdateResult) return
    if (!updateDialog.open) {
      updateDialog.showModal()
      const primary = visiblePrimary()
      if (primary) primary.focus()
      else updateClose.focus()
    }
  }

  byId("update-open-release").onclick = () => {
    const url = activeUpdateResult?.release?.url || RELEASES_PAGE_URL
    openExternalUrl(url).catch(() => {})
  }
  byId("update-dismiss-version").onclick = () => {
    updateIntent = false
    if (activeUpdateResult?.latestVersion) {
      dismissUpdateVersion(activeUpdateResult.latestVersion)
      status(msg("status.update.dismissedFor", { version: activeUpdateResult.latestVersion }))
    }
    updateDialog.close()
  }
  updateClose.onclick = () => {
    if (updatePhase === "verify" || updatePhase === "backup") return
    if (updatePhase === "download") updateIntent = false
    updateDialog.close()
  }

  async function runUpdateCheck({ force = false } = {}) {
    if (updatePhase) {
      if (force) openUpdateDialog()
      return
    }
    if (force) {
      showCheckResult = true
      status(msg("status.update.checking"))
      if (updateDialog.open) {
        showUpdateProgress("status.update.checking")
        announce(t("status.update.checking"))
      }
    }
    if (checkingUpdate) return
    checkingUpdate = true
    syncUpdateDialog()
    const check = (force) => checkAppUpdate({ force, currentVersion: APP_VERSION, desktopBridge: updateDesktop })
    let result
    try {
      result = await check(force)
      if (result.skipped && showCheckResult) result = await check(true)
    } catch {
      result = { ok: false, currentVersion: APP_VERSION }
    } finally {
      checkingUpdate = false
      syncUpdateDialog()
    }
    const manual = showCheckResult
    showCheckResult = false
    if (result.skipped || (!manual && (!result.ok || result.dismissed))) return
    setUpdateResult(result)
    if (manual) {
      openUpdateDialog()
      if (!result.ok) status(msg("status.update.checkFailed"), true)
      else if (result.hasUpdate) status(msg("status.update.available", { version: result.latestVersion }))
      else status(msg("status.update.latest", { version: result.currentVersion }))
      return
    }
    if (!result.hasUpdate) return
    const rec = recommendUpdate(result, { desktopBridge: updateDesktop })
    if (autoDownloadCore && rec.core && !stagedUpdate) return stageUpdatePackage(rec.core.name)
    if (stagedUpdate) return
    if (rec.core) {
      notifyUpdate("notify.update.available.title", "notify.update.desktop.message", "update", {
        version: result.latestVersion, current: result.currentVersion,
      }, {
        label: t("update.updateAndRestart"),
        primary: true,
        onClick: () => {
          openUpdateDialog()
          startCompatibleUpdate()
        },
      })
    } else {
      notifyUpdate("notify.update.available.title", "notify.update.installer.message", "update", {
        version: result.latestVersion, current: result.currentVersion,
      })
    }
  }

  byId("check-update").onclick = () => stagedUpdate ? openUpdateDialog() : runUpdateCheck({ force: true })
  byId("notifications-check-update").onclick = () => {
    notifications.closePanel()
    runUpdateCheck({ force: true })
  }

  function start() {
    setTimeout(runUpdateCheck, 4000)
    updateDesktop?.updateReady?.().then(async (outcome) => {
      // A failed or slow rollback availability query cannot block startup recovery.
      void Promise.resolve().then(() => updateDesktop.updateState()).then((next) => {
        coreUpdateState = next
        syncUpdateDialog()
      }).catch(() => {})
      if (outcome?.applied) notify({
        kind: "success",
        title: t("update.appliedTitle"),
        message: t("update.appliedMessage", { version: outcome.version }),
        key: "app-update-applied",
      })
      if (outcome?.failed) notify({
        kind: "warning",
        title: t("update.rollbackTitle"),
        message: t("update.coreUpdateFailed", { version: outcome.failed }),
        key: "app-update-rollback",
      })
      if (outcome?.recovery) {
        // Keep the restart marker until loading succeeds so another launch can retry recovery.
        try {
          await projects.resumeAfterUpdate(outcome.recovery)
          if (!(await updateDesktop.updateRecovered(outcome.recovery))) throw new Error("updateBackupFailed")
        } catch {
          notify({
            kind: "warning",
            title: t("update.resumeFailedTitle"),
            message: t("update.resumeFailedMessage"),
            key: "app-update-resume",
          })
        }
      }
    }).catch(() => {})
  }

  return { start, refreshLocale: renderUpdateDialog }
}
