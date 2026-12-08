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

export function setupUpdates({
  byId, i18n, notifications, projects, status, updateDesktop = globalThis.window?.khungThoaiDesktop,
}) {
  const t = (key, params) => i18n.t(key, params)
  const notify = (options) => notifications.notify(options)

  const updateDialog = byId("update-dialog")
  let activeUpdateResult = null
  let updatePhase = null
  let stagedUpdate = null
  let coreDownloadFailed = false
  let installerBackupFailed = false
  let checkingUpdate = false
  let showCheckResult = false
  let progressMessage = null
  let autoDownloadCore = readUpdatePrefs().autoDownloadCore
  const updateProgress = byId("update-progress")
  const updateReveal = byId("update-reveal")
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
  let coreUpdateState = null
  const updateErrorKeys = new Set([
    "updateUnavailable", "updateCanceled", "updateIntegrityFailed", "updateBackupFailed", "updateApplyFailed", "updateBusy",
  ])

  function showUpdateProgress(key, params) {
    progressMessage = key ? msg("update." + key, params) : null
    renderProgress()
  }

  function renderProgress() {
    updateProgress.hidden = !progressMessage
    updateProgress.textContent = progressMessage ? t(progressMessage.key, progressMessage.params) : ""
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
    nameSpan.textContent = canVerify ? t("update.downloadVerified", { name: asset.name }) : "↓ " + asset.name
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

  function syncUpdateDialog() {
    const busy = updatePhase !== null || checkingUpdate
    const downloading = updatePhase === "download"
    for (const button of byId("update-assets").querySelectorAll("button")) button.disabled = busy
    for (const button of byId("update-other-assets").querySelectorAll("button")) button.disabled = busy
    const rec = recommendUpdate(activeUpdateResult, { desktopBridge: updateDesktop })
    updateLight.hidden = !rec.core || isCoreAsset(stagedUpdate) || downloading
    updateLight.disabled = busy
    const lightKey = coreDownloadFailed ? "update.retryCore" : "update.downloadCore"
    updateLightLabel.dataset.i18n = lightKey
    updateLightLabel.textContent = t(lightKey)
    updateRecommendedInstaller.hidden = downloading || Boolean(stagedUpdate) ||
      (Boolean(rec.core) && !coreDownloadFailed) || !rec.recommendedInstaller
    updateRecommendedInstaller.disabled = busy
    updateRecheck.disabled = busy
    updateReveal.hidden = !stagedUpdate
    updateReveal.disabled = busy
    const handoffKey = isCoreAsset(stagedUpdate) ? "update.backupAndRestart" :
      installerBackupFailed ? "update.openInstallerFolder" : "update.backupAndOpen"
    updateReveal.dataset.i18n = handoffKey
    updateReveal.textContent = t(handoffKey)
    updateRollback.hidden = !coreUpdateState?.canRollback
    updateRollback.disabled = busy
    updateCancel.hidden = !downloading
    if (!downloading) updateCancel.disabled = false
    const installCmd = stagedUpdate && !isCoreAsset(stagedUpdate) ? installCommandForAsset(stagedUpdate) : ""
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
    byId("update-dismiss-version").disabled = busy
    updateClose.disabled = updatePhase === "backup"
    const closeKey = downloading ? "update.continueInBackground" : "dialog.close"
    updateClose.dataset.i18n = closeKey
    updateClose.textContent = t(closeKey)
    byId("update-recommendation").hidden = byId("update-target-row").hidden &&
      byId("update-guidance").hidden && updateLight.hidden && updateRecommendedInstaller.hidden &&
      updateReveal.hidden && !downloading && !progressMessage
  }

  function showUpdateError(error) {
    showUpdateProgress(updateErrorKeys.has(error?.message) ? error.message : "updateDownloadFailed")
  }

  async function stageUpdatePackage(name) {
    if (updatePhase || checkingUpdate) return
    stagedUpdate = null
    installerBackupFailed = false
    updatePhase = "download"
    showUpdateProgress("downloadProgress", { percent: 0 })
    syncUpdateDialog()
    if (updateDialog.open) updateClose.focus()
    try {
      await updateDesktop.stageUpdate(name)
      stagedUpdate = name
      if (isCoreAsset(name)) coreDownloadFailed = false
      const readyMessage = isCoreAsset(name) ? "verifiedCore" : "verified"
      showUpdateProgress(readyMessage)
      if (!updateDialog.open) notifyUpdate("update.readyTitle", "update." + readyMessage)
    } catch (error) {
      const canceled = error?.message === "updateCanceled"
      if (isCoreAsset(name) && !canceled) {
        coreDownloadFailed = true
        const installers = byId("update-installers")
        if (!installers.hidden) installers.open = true
      }
      showUpdateError(error)
      if (!canceled && !updateDialog.open) notifyUpdate("update.downloadFailedTitle", progressMessage.key, "warning")
    } finally {
      updatePhase = null
      syncUpdateDialog()
    }
  }

  updateDesktop?.onUpdateProgress?.((percent) => {
    if (updatePhase === "download") showUpdateProgress("downloadProgress", { percent })
  })
  updateLight.onclick = () => {
    const { core } = recommendUpdate(activeUpdateResult, { desktopBridge: updateDesktop })
    if (core) return stageUpdatePackage(core.name)
  }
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
    updateCancel.disabled = true
    try {
      await updateDesktop.cancelUpdate()
    } catch (error) {
      showUpdateError(error)
      updateCancel.disabled = false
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
  updateDialog.addEventListener("cancel", (event) => { if (updatePhase === "backup") event.preventDefault() })
  async function finishUpdate(action) {
    if (updatePhase || checkingUpdate) return
    const revealsInstaller = action === "reveal"
    const revealOnly = revealsInstaller && installerBackupFailed
    let backupId
    updatePhase = "backup"
    if (!revealOnly) showUpdateProgress("backingUp")
    syncUpdateDialog()
    try {
      backupId = revealOnly ? null : await projects.createUpdateBackup()
      if (revealsInstaller) {
        await updateDesktop.revealUpdate(stagedUpdate, backupId)
        showUpdateProgress(revealOnly ? "folderOpenedWithoutBackup" : "folderOpened")
      } else {
        showUpdateProgress("restarting")
        if (action === "apply") await updateDesktop.applyUpdate(stagedUpdate, backupId)
        else await updateDesktop.rollbackUpdate(backupId)
      }
    } catch (error) {
      if (["updateUnavailable", "updateIntegrityFailed"].includes(error?.message)) {
        stagedUpdate = null
        installerBackupFailed = false
        showUpdateError(error)
      } else if (revealsInstaller && !revealOnly && error?.message !== "updateBusy" &&
        (!backupId || error?.message === "updateBackupFailed")) {
        installerBackupFailed = true
        showUpdateProgress("installerBackupUnavailable")
      } else {
        showUpdateError(error)
      }
    } finally {
      updatePhase = null
      syncUpdateDialog()
    }
  }

  updateReveal.onclick = () => {
    if (stagedUpdate) return finishUpdate(isCoreAsset(stagedUpdate) ? "apply" : "reveal")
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
      ? t("update.dialog.versions", { current: result.currentVersion, latest: result.latestVersion, released: dateText })
      : t(result.ok ? "update.dialog.current" : "update.dialog.currentOnly", { current: result.currentVersion, released: dateText })
    byId("update-release-notes").hidden = !result.hasUpdate
    renderUpdateNotes(byId("update-notes"), release.notes, t("update.dialog.notesHint"))

    const rec = recommendUpdate(result, { desktopBridge: updateDesktop })
    const targetRow = byId("update-target-row")
    const targetBadge = byId("update-target-badge")
    const targetLabel = byId("update-target-label")
    const targetText = describeUpdateTarget(rec.target, t)
    targetRow.hidden = !result.hasUpdate || !targetText
    if (!targetRow.hidden) {
      const badgeKey = rec.recommendedKind ? "update.recommendedBadge" : "update.detectedBadge"
      targetBadge.dataset.i18n = badgeKey
      targetBadge.textContent = t(badgeKey)
      targetLabel.textContent = targetText
    }

    const guidance = byId("update-guidance")
    const guidanceParts = []
    if (rec.reason) guidanceParts.push(t("update." + rec.reason, { version: result.latestVersion }))
    if (result.hasUpdate && rec.target?.rosetta) guidanceParts.push(t("update.rosettaHint"))
    if (result.hasUpdate && !rec.core && !rec.matchingInstallers.length && rec.otherInstallers.length) {
      guidanceParts.push(t("update.noMatchingInstaller"))
    }
    guidance.hidden = guidanceParts.length === 0
    guidance.textContent = guidanceParts.join(" ")

    byId("update-light-size").textContent = rec.core ? formatBytes(rec.core.size) : ""
    const verified = new Set(result.verifiedPackages ?? [])
    if (rec.recommendedInstaller) {
      const canVerifyRec = updateDesktop?.stageUpdate && verified.has(rec.recommendedInstaller.name)
      byId("update-recommended-label").textContent = t(
        canVerifyRec ? "update.downloadRecommended" : "update.downloadDirect",
        { name: rec.recommendedInstaller.name },
      )
      byId("update-recommended-size").textContent = formatBytes(rec.recommendedInstaller.size)
    } else {
      byId("update-recommended-label").textContent = ""
      byId("update-recommended-size").textContent = ""
    }

    const assetsEl = byId("update-assets")
    const otherInstallersEl = byId("update-other-installers")
    const otherAssetsEl = byId("update-other-assets")
    const recommendedName = rec.recommendedInstaller?.name || ""
    assetsEl.hidden = !result.hasUpdate || !rec.matchingInstallers.length
    otherInstallersEl.hidden = !result.hasUpdate || !rec.otherInstallers.length
    const installers = byId("update-installers")
    installers.hidden = !result.hasUpdate || (assetsEl.hidden && otherInstallersEl.hidden)
    const summaryEl = byId("update-installers-summary")
    const summaryKey = rec.matchingInstallers.length && rec.otherInstallers.length
      ? "update.matchingInstallers"
      : "update.fullInstallers"
    summaryEl.dataset.i18n = summaryKey
    summaryEl.textContent = t(summaryKey)

    if (!assetsEl.hidden) {
      assetsEl.replaceChildren(
        ...rec.matchingInstallers.map((asset) => renderInstallerButton(asset, { verified, recommendedName })),
      )
    } else {
      assetsEl.replaceChildren()
    }
    if (!otherInstallersEl.hidden) {
      otherAssetsEl.replaceChildren(
        ...rec.otherInstallers.map((asset) => renderInstallerButton(asset, { verified, recommendedName: "" })),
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
      showUpdateProgress("checkOffline")
      return
    }
    const previousAsset = activeUpdateResult?.release?.assets?.find(({ name }) => name === stagedUpdate)
    const currentAsset = result.release?.assets?.find(({ name }) => name === stagedUpdate)
    if (!result.hasUpdate || !result.verifiedPackages?.includes(stagedUpdate) ||
        previousAsset?.digest !== currentAsset?.digest) {
      stagedUpdate = null
      installerBackupFailed = false
    }
    if (activeUpdateResult?.latestVersion !== result.latestVersion) coreDownloadFailed = false
    activeUpdateResult = result
    showUpdateProgress(stagedUpdate ? (isCoreAsset(stagedUpdate) ? "verifiedCore" :
      installerBackupFailed ? "installerBackupUnavailable" : "verified") : null)
    renderUpdateDialog()
    const rec = recommendUpdate(result, { desktopBridge: updateDesktop })
    const installers = byId("update-installers")
    installers.open = (!rec.core || coreDownloadFailed) && !installers.hidden
    byId("update-other-installers").open = !rec.matchingInstallers.length
    byId("update-release-notes").open = false
  }

  function openUpdateDialog() {
    if (!activeUpdateResult) return
    if (!updateDialog.open) updateDialog.showModal()
  }

  function notifyUpdate(title, message, kind = "update", params = {}) {
    notify({
      kind,
      title: t(title, params),
      message: t(message, params),
      key: "app-update",
      actions: [{ label: t("update.view"), primary: true, onClick: openUpdateDialog }],
    })
  }

  byId("update-open-release").onclick = () => {
    const url = activeUpdateResult?.release?.url || RELEASES_PAGE_URL
    openExternalUrl(url).catch(() => {})
  }
  byId("update-dismiss-version").onclick = () => {
    if (activeUpdateResult?.latestVersion) {
      dismissUpdateVersion(activeUpdateResult.latestVersion)
      status(msg("status.update.dismissedFor", { version: activeUpdateResult.latestVersion }))
    }
    updateDialog.close()
  }
  updateClose.onclick = () => updateDialog.close()

  async function runUpdateCheck({ force = false } = {}) {
    if (updatePhase) {
      if (force) openUpdateDialog()
      return
    }
    if (force) {
      showCheckResult = true
      status(msg("status.update.checking"))
      if (updateDialog.open) {
        progressMessage = msg("status.update.checking")
        renderProgress()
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
    const { core } = recommendUpdate(result, { desktopBridge: updateDesktop })
    if (autoDownloadCore && core && !stagedUpdate) return stageUpdatePackage(core.name)
    notifyUpdate("notify.update.available.title", "notify.update.available.message", "update", {
      version: result.latestVersion, current: result.currentVersion,
    })
  }

  byId("check-update").onclick = () => stagedUpdate ? openUpdateDialog() : runUpdateCheck({ force: true })
  byId("notifications-check-update").onclick = () => {
    notifications.closePanel()
    runUpdateCheck({ force: true })
  }

  function start() {
    setTimeout(runUpdateCheck, 4000)
    updateDesktop?.updateReady?.().then(async (outcome) => {
      coreUpdateState = await updateDesktop.updateState()
      syncUpdateDialog()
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
