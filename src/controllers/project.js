import { linkKey } from "../series.js"
import { dateLocale, defaultTranslate, DEFAULT_LOCALE } from "../i18n.js"
import { readProject, writeProject, projectExtension } from "../project.js"
import { unavailableModelFlag } from "../model-config.js"
import { defaultLayers } from "../layers.js"
import { filenameStem, saveFile } from "../io.js"
import { loadGlobalPresets, mergePresets, saveGlobalPresets } from "../presets.js"
import {
  loadProjectTemplates,
  mergeTemplates,
  overwriteTemplate,
  parseProjectTemplatesJson,
  removeTemplate,
  renameTemplate,
  saveProjectTemplates,
  serializeProjectTemplatesJson,
  TEMPLATE_SETTING_IDS,
  templateByName,
  upsertTemplate,
} from "../templates.js"
import {
  desktop,
  nativeCapabilities,
  saveDesktopProject,
  openDesktopProject,
} from "../native.js"
import {
  clearWebSnapshot,
  listWebSnapshots,
  loadWebSnapshot,
  onWebSnapshotsChanged,
  saveWebSnapshot,
  webSnapshotAvailable,
  webStorageState,
} from "../web-storage.js"

export function setupProjects({
  state,
  byId,
  projectSettings,
  defaultProjectSettings,
  history,
  openImage,
  selectPage,
  selectedIndex,
  updateFitLabel,
  releaseUnusedImages,
  renderPages,
  render,
  checkpoint,
  status,
  t = defaultTranslate,
  projectBusy,
  hasGesture,
  onCapabilities,
  commitLiveForm,
  registerFontName,
  renderFontOptions,
  notify,
  onProjectSwitch,
  onProjectSaved,
  translationMemory,
  qaReview,
  locale = () => DEFAULT_LOCALE,
}) {
  const projectFile = byId("project-file")
  let projectName
  let nativeReady = false
  let revision = 0
  let savedRevision = 0
  // Which write produced `savedRevision`: a browser snapshot only proves
  // durability while its exact record is still in IndexedDB.
  let savedKind = null
  let savedWebId = null
  let downloadedRevision = -1
  let diskRevision = 0
  // Bumped whenever the editing session is replaced (open or new project) so a
  // write that finishes late can never mark the next session as saved.
  let generation = 0
  let lastSaveReminderAt = 0
  let lastSaveReminderRev = 0
  let notifiedWebRecovery = false
  state.projectId = crypto.randomUUID()
  state.practiceMode = false
  let practiceReturnFit
  let autosaving = false
  let manualSave = null
  let closing = false
  let webAutosaving = false
  let webRetryQueued = false
  let webStorageNote = ""
  let lastWebSnapshot = null
  const isCurrentSession = (snapshot) =>
    snapshot.projectId === state.projectId && snapshot.generation === generation
  // A download only hands the blob to the browser: the save dialog can still be
  // cancelled, so inside the desktop shell it never counts as a saved state.
  const downloadSaved = () => !desktop && revision === downloadedRevision
  const currentRevision = () => ({ projectId: state.projectId, generation, revision })
  const isCurrentRevision = (snapshot) => isCurrentSession(snapshot) && snapshot.revision === revision
  const currentSaved = () =>
    revision === diskRevision ||
    downloadSaved() ||
    (savedKind !== null && revision === savedRevision)
  // The close decision cannot use `currentSaved()` alone: a browser record may
  // have been cleared by another tab, and a marker from an older page instance
  // must not cover this one.
  async function savedDurably() {
    if (revision === diskRevision) return true
    if (savedKind === null || revision !== savedRevision) return false
    if (savedKind !== "web") return true
    const marker = lastWebSnapshot
    if (!marker || marker.id !== savedWebId || !isCurrentSession(marker) || marker.revision !== revision) return false
    return await webSnapshotAvailable(marker.id, marker) &&
      lastWebSnapshot === marker && isCurrentSession(marker) && marker.revision === revision
  }
  function projectBlob() {
    const settings = Object.fromEntries(
      projectSettings.map(({ id, value }) => [id, value]),
    )
    return writeProject({
      projectId: state.projectId,
      pages: state.pages,
      presets: state.presets,
      queue: state.queue,
      settings,
      currentPage: selectedIndex(),
      fit: state.fit,
      templateId: state.templateId ?? undefined,
      // The font a template installed is part of the project, so a reopen keeps typesetting the
      // same way instead of falling back to Arial while still claiming the template.
      defaultFont: state.defaultFont,
      // The pairs travel with the project: a reopened file can reuse them without the provider.
      translationMemory: translationMemory?.snapshot?.(),
      styleGuide: state.styleGuide,
      // Same for the triage decisions: a reopened board shows what was reviewed, and the
      // linter's next run only expires what is really gone.
      qaReview: qaReview?.snapshot?.(),
    })
  }

  async function saveProjectFile() {
    if (projectBusy()) return false
    commitLiveForm?.()
    try {
      const file = projectBlob()
      const snapshotRevision = revision
      const name =
        projectName ?? filenameStem(state.pages[0]?.name ?? "nixio")
      if (state.practiceMode) {
        saveFile(file, name + projectExtension)
        status(t("learn.practiceCopySaved"))
        return { kind: "download", practice: true }
      }
      if (nativeReady) {
        state.savingProject = true
        renderPages()
        const saved = await saveDesktopProject(file, "project", name + projectExtension, state.projectId)
        if (!saved) {
          status(t("status.project.saveCancelled"), true)
          return false
        }
        const backupKept = saved.backup === "kept"
        status(backupKept ? t("update.backupKept") : t("status.project.saved"), backupKept)
        diskRevision = snapshotRevision
        lastSaveReminderRev = snapshotRevision
        refreshDirty()
        // Recovery records of other tabs stay untouched: a manual save of this
        // session says nothing about a diverging snapshot elsewhere.
        await refreshWebRecovery()
        notify?.({
          kind: backupKept ? "info" : "success",
          title: t("project.save.title"),
          message: backupKept
            ? t("update.backupKept")
            : t("project.save.message", { name: name + projectExtension }),
          key: "project-save",
        })
        return { kind: "native", practice: false }
      }
      saveFile(file, name + projectExtension)
      status(t("status.project.created"))
      downloadedRevision = snapshotRevision
      lastSaveReminderRev = snapshotRevision
      refreshDirty()
      notify?.({
        kind: "success",
        title: t("project.save.createdTitle"),
        message: t("project.save.createdMessage", { name: name + projectExtension }),
        key: "project-save",
      })
      return { kind: "download", practice: false }
    } catch (error) {
      status(t("status.project.saveFailed", { error: error.message }), true)
      return false
    } finally {
      state.savingProject = false
      renderPages()
    }
  }

  function save() {
    if (manualSave) return manualSave
    manualSave = saveProjectFile().then((result) => {
      if (!result) return false
      onProjectSaved?.(result)
      return true
    }).finally(() => {
      manualSave = null
    })
    return manualSave
  }
  byId("save-project").onclick = save

  byId("open-project").onclick = () => {
    if (state.practiceMode) return blockPractice()
    if (projectBusy()) return
    if (nativeReady) openNativeProject("dialog")
    else projectFile.click()
  }

  projectFile.onchange = async () => {
    const file = projectFile.files[0]
    projectFile.value = ""
    await loadProject(file)
  }

  async function loadProject(file) {
    if (!file || projectBusy()) return false
    if (state.practiceMode) return blockPractice()
    const loaded = []
    state.openingProject = true
    renderPages()
    status(t("status.project.opening"))
    try {
      const project = await readProject(file)
      for (const field of projectSettings) {
        if (!field.options) continue
        const value = project.settings[field.id]
        if ([...field.options].some((option) => option.value === value)) continue
        // A picker that declares data-keep-unlisted-value (the model field) tolerates a value its
        // options do not list: the catalog here may simply not know the model another machine
        // saved. The id is preserved as an option marked unavailable when the open commits below.
        // Settings with a fixed value set still reject unknown values outright.
        if (field.dataset?.keepUnlistedValue === undefined) {
          throw new Error(t("project.open.unsupportedSettings"))
        }
      }
      for (const saved of project.pages) {
        let page
        try {
          page = await openImage(saved.file)
        } catch {
          throw new Error(t("project.open.unreadableImage", { name: saved.file.name }))
        }
        if (saved.exchangeId) page.id = saved.exchangeId
        page.boxes = saved.boxes.map(({ exchangeId, ...box }) => {
          registerFontName?.(box.font)
          return {
            ...box,
            id: exchangeId ?? crypto.randomUUID(),
          }
        })
        page.unplaced = saved.unplaced.map(line => ({ ...line, exchangeId: line.exchangeId ?? crypto.randomUUID() }))
        page.retouchStrokes = saved.retouchStrokes ?? []
        // A project saved before layers opens as the implicit stack: one layer per effect.
        page.layers = saved.layers ?? defaultLayers()
        page.translationContext = saved.translationContext
        page.translationJob = saved.translationJob
        if (saved.comicLayout) {
          if (page.image.naturalWidth !== saved.comicLayout.width || page.image.naturalHeight !== saved.comicLayout.height) {
            throw new Error(t("comic.invalidPageSize"))
          }
          page.comicLayout = saved.comicLayout
        }
        loaded.push(page)
      }
      for (const preset of project.presets) registerFontName?.(preset.style.font)
      if (project.defaultFont) registerFontName?.(project.defaultFont)
      renderFontOptions?.()
      const hasContent =
        state.pages.length ||
        revision !== diskRevision ||
        state.queue.length ||
        state.styleGuide ||
        state.templateId ||
        // Pairs and triage decisions outlive their pages: deleting every page still leaves data
        // that replacing the session would throw away, so they count as content too.
        qaReview?.size ||
        translationMemory?.size ||
        projectSettings.some(
          ({ value }, index) => value !== defaultProjectSettings[index],
        )
      if (
        hasContent &&
        !window.confirm(
          t("project.open.confirmReplace"),
        )
      ) {
        status(t("status.project.openCancelled"))
        return false
      }
      const suppliedId = project.projectId ?? file.projectId ?? crypto.randomUUID()
      // A file can copy a UUID, but it cannot grant access to a local profile or its save path.
      let linked
      try { linked = globalThis.localStorage?.getItem(linkKey + suppliedId) } catch { linked = true }
      const isolated = linked && !window.confirm(t("prod.reuseSeries"))
      const projectId = isolated ? crypto.randomUUID() : suppliedId
      if (nativeReady)
        await desktop.projectActivate(projectId, isolated ? undefined : file.nativeOpenId)
      commitLiveForm?.()
      generation++
      lastWebSnapshot = null
      savedKind = null
      savedWebId = null
      downloadedRevision = -1
      revision++
      history.clear()
      state.projectId = projectId
      diskRevision = file.recovery || isolated ? -1 : revision
      savedRevision = -1
      state.pages = loaded
      state.queue = project.queue
      state.presets = mergePresets(loadGlobalPresets(), project.presets)
      state.fit = project.fit
      state.templateId = project.templateId ?? null
      state.defaultFont = project.defaultFont ?? "Arial"
      // A file that predates the memory carries no pairs, so the store is replaced with whatever
      // this project has: never with the previous project's pairs. The triage decisions follow the
      // same rule.
      translationMemory?.replace?.(project.translationMemory)
      state.styleGuide = project.styleGuide ?? null
      qaReview?.replace?.(project.qaReview)
      state.zoom = null
      state.selectedBoxIds?.clear()
      updateFitLabel()
      for (const field of projectSettings) {
        if (!field.options || field.dataset?.keepUnlistedValue === undefined) continue
        // Clear the unavailable marks a previous project left on the picker, then re-mark the
        // value this file needs, so the option list never accumulates stale models. The option
        // carries the id as its value: a re-save writes the same string back, and the label says
        // the local catalog cannot serve it until the user picks a listed model.
        for (const option of [...field.options]) {
          if (option.dataset?.[unavailableModelFlag]) option.remove()
        }
        const value = project.settings[field.id]
        if ([...field.options].some((option) => option.value === value)) continue
        const option = document.createElement("option")
        option.value = value
        option.textContent = t("settings.model.unavailableOption", { model: value })
        option.dataset[unavailableModelFlag] = "true"
        field.append(option)
      }
      projectSettings.forEach((field) => {
        field.value = project.settings[field.id]
      })
      // A restored snapshot is named after its timestamp, so the title the shell read from the
      // catalogue wins over the file name; autosave would otherwise rename the project to a UUID.
      projectName = file.projectTitle || filenameStem(file.name)
      selectPage(loaded[project.currentPage])
      onProjectSwitch?.({ reason: "open" })
      status(t("status.project.opened", { count: loaded.length }))
      return true
    } catch (error) {
      status(t("status.project.openFailed", { error: error.message }), true)
      return false
    } finally {
      if (file.nativeOpenId) await desktop.projectDiscardOpen(file.nativeOpenId).catch(() => {})
      state.openingProject = false
      releaseUnusedImages()
      renderPages()
    }
  }

  async function openNativeProject(mode) {
    if (state.practiceMode) return blockPractice()
    if (projectBusy()) return status(t("status.busy"), true)
    state.openingProject = true
    renderPages()
    let file
    try {
      file = await openDesktopProject(mode)
    } catch (error) {
      status(t("status.project.openFailed", { error: error.message }), true)
      return false
    } finally {
      state.openingProject = false
      renderPages()
    }
    return file ? loadProject(file) : false
  }
  byId("recover-project").onclick = async () => {
    if (!desktop?.projectStatus || projectBusy()) return
    try {
      const info = await desktop.projectStatus()
      if (info.projects) showLibrary()
      else openNativeProject("recovery")
    } catch (error) {
      status(t("status.project.openFailed", { error: error.message }), true)
    }
  }
  byId("recover-backup").onclick = () => openNativeProject("backup")

  function displayName() {
    return projectName ?? filenameStem(state.pages[0]?.name ?? t("project.name.default"))
  }

  function refreshDirty() {
    // The label tracks the file the user asked for, not the autosave: a browser
    // snapshot never turns it into "saved", and a download only does outside the
    // desktop shell where no save dialog can cancel it.
    const saved = revision === diskRevision || downloadSaved()
    const label = t(saved ? "project.name.saved" : "project.name.dirty", { name: displayName() })
    byId("project-dirty").textContent = label
    // The command center shows only the name; the save state is its dot, with the full sentence
    // kept as the tooltip.
    const pill = byId("header-project-pill")
    const pillText = byId("header-project-text")
    if (pill) {
      pill.dataset.dirty = saved ? "false" : "true"
      pill.title = label
    }
    if (pillText) pillText.textContent = displayName()
  }

  function projectInfo() {
    return { name: displayName(), saved: revision === diskRevision || downloadSaved() }
  }

  async function showLibrary() {
    if (projectBusy()) return status(t("projectLibrary.waitForTask"), true)
    try {
      const projects = await desktop.projectList()
      const busy = projectBusy()
      const busyReason = t("projectLibrary.busy")
      const busyNote = byId("project-library-busy")
      busyNote.textContent = busy ? busyReason : ""
      busyNote.hidden = !busy
      const destination = byId("recent-projects")
      destination.replaceChildren()
      for (const project of projects) {
        const section = document.createElement("section")
        const heading = document.createElement("h3")
        heading.textContent = project.title
        section.append(heading)
        if (project.saved) {
          const open = document.createElement("button")
          open.className = "button"
          open.textContent = t("projectLibrary.openSaved")
          open.disabled = busy
          if (busy) open.title = busyReason
          open.onclick = () => {
            byId("project-library").close()
            openNativeProject({ projectId: project.id })
          }
          section.append(open)
        }
        if (project.backup) {
          const restore = document.createElement("button")
          restore.className = "button backup-snapshot-disk"
          restore.textContent = t("update.restoreDiskBackup")
          restore.disabled = busy
          if (busy) restore.title = busyReason
          restore.onclick = () => {
            byId("project-library").close()
            openNativeProject({ projectId: project.id, backup: true })
          }
          section.append(restore)
        }
        for (const snapshot of project.snapshots) {
          const restore = document.createElement("button")
          restore.className = snapshot.kind === "update" ? "button backup-snapshot-update" : "button"
          restore.disabled = busy
          if (busy) restore.title = busyReason
          const date = new Date(snapshot.updatedAt).toLocaleString(dateLocale(locale()))
          restore.textContent = snapshot.kind === "update"
            ? t("update.restoreBackup", { date })
            : t("projectLibrary.restoreSnapshot", { date })
          // The label is a locale time, which is ambiguous within a second; the id names the exact
          // revision the button opens, for the recovery smoke test and for assistive tooling.
          restore.dataset.snapshotId = snapshot.id
          restore.onclick = () => {
            byId("project-library").close()
            openNativeProject({
              projectId: project.id,
              snapshotId: snapshot.id,
            })
          }
          section.append(restore)
        }
        destination.append(section)
      }
      const backupNow = byId("project-library-backup-now")
      if (backupNow) {
        backupNow.hidden = !nativeReady || !state.pages.length || state.practiceMode
        backupNow.disabled = busy
        backupNow.title = busy ? busyReason : ""
      }
      const legacy = await desktop.projectStatus()
      const legacyButton = byId("legacy-recovery")
      legacyButton.hidden = !legacy.recovery
      legacyButton.disabled = busy
      legacyButton.title = busy ? busyReason : ""
      byId("project-library-empty").hidden =
        Boolean(projects.length) || legacy.recovery
      byId("project-library").showModal()
    } catch (error) {
      status(error.message, true)
    }
  }
  byId("legacy-recovery").onclick = () => {
    byId("project-library").close()
    openNativeProject("recovery")
  }
  const backupNowButton = byId("project-library-backup-now")
  if (backupNowButton) {
    backupNowButton.onclick = async () => {
      if (state.practiceMode) return blockPractice()
      backupNowButton.disabled = true
      try {
        await createUpdateBackup()
        status(t("projectLibrary.backupCreated"))
        await showLibrary()
      } catch (error) {
        const key = error?.message === "updateBusy" ? "update.updateBusy" : "update.updateBackupFailed"
        status(t(key), true)
      } finally {
        backupNowButton.disabled = projectBusy() || hasGesture()
      }
    }
  }
  byId("recent-projects-button").onclick = showLibrary

  let projectTemplates = loadProjectTemplates()

  function currentTemplateDraft(name) {
    const settings = {}
    for (const field of projectSettings) {
      if (TEMPLATE_SETTING_IDS.includes(field.id)) settings[field.id] = field.value
    }
    const format = byId("zip-format")?.value
    return {
      name,
      settings,
      presets: state.presets,
      fit: state.fit,
      font: state.defaultFont,
      ...(format ? { exportProfile: { format } } : {}),
    }
  }

  // A template only rewrites settings, presets, view defaults and the export
  // pick: pages, their files and the queue stay exactly as they are, and the
  // whole change lands as one named history entry.
  function applyTemplate(template) {
    if (!template || projectBusy() || hasGesture?.()) return false
    commitLiveForm?.()
    if (checkpoint) checkpoint(undefined, { label: t("project.history.applyTemplate", { name: template.name }), kind: "template" })
    for (const field of projectSettings) {
      const value = template.settings?.[field.id]
      if (value === undefined) continue
      if (field.options && ![...field.options].some((option) => option.value === value)) continue
      field.value = value
    }
    if (template.presets?.length) {
      const presets = mergePresets(state.presets, template.presets)
      state.presets = state.practiceMode ? presets : saveGlobalPresets(presets)
      for (const preset of template.presets) registerFontName?.(preset.style.font)
    }
    if (typeof template.fit === "boolean") {
      state.fit = template.fit
      updateFitLabel?.()
    }
    if (template.font) {
      state.defaultFont = template.font
      registerFontName?.(template.font)
    }
    const zipFormat = byId("zip-format")
    const format = template.exportProfile?.format
    if (
      format && zipFormat &&
      (!zipFormat.options || [...zipFormat.options].some((option) => option.value === format))
    ) {
      zipFormat.value = format
    }
    state.templateId = template.id ?? null
    ;(render ?? renderPages)?.()
    onProjectSwitch?.({ reason: "template" })
    status(t("status.template.applied", { name: template.name }))
    return true
  }

  function sessionHasContent() {
    return Boolean(
      projectName || state.pages.length || state.queue.length ||
      revision !== diskRevision || state.styleGuide || state.templateId ||
      (state.defaultFont && state.defaultFont !== "Arial") ||
      history.past?.length || history.future?.length || qaReview?.size || translationMemory?.size ||
      projectSettings.some(({ value }, index) => value !== defaultProjectSettings[index])
    )
  }

  function blockPractice() {
    status(t("learn.practiceBlocked"), true)
    return false
  }

  function resetProjectData(projectId) {
    history.clear()
    state.pages = []
    state.queue = []
    state.presets = loadGlobalPresets()
    state.zoom = null
    state.selectedBoxIds?.clear()
    state.projectId = projectId
    projectName = undefined
    translationMemory?.clear?.()
    state.styleGuide = null
    qaReview?.clear?.()
    state.templateId = null
    state.defaultFont = "Arial"
    generation++
    lastWebSnapshot = null
    savedKind = null
    savedWebId = null
    downloadedRevision = -1
    revision = savedRevision = diskRevision = 0
    projectSettings.forEach((field, index) => {
      field.value = defaultProjectSettings[index]
    })
  }

  async function switchPractice(reason, createPages) {
    const start = reason === "practice"
    const exit = reason === "practice-exit"
    if (closing || projectBusy() || hasGesture() || manualSave || autosaving || webAutosaving) return false
    commitLiveForm?.()
    if (start ? state.practiceMode || sessionHasContent() : !state.practiceMode) return blockPractice()
    if (!start && !window.confirm(t("learn.practiceConfirm"))) return false
    const token = currentRevision()
    const projectId = crypto.randomUUID()
    const canSwitch = () => isCurrentRevision(token) && !closing && !hasGesture()
    state.openingProject = true
    renderPages()
    try {
      const result = exit ? [] : await createPages()
      const pages = Array.isArray(result) ? result : result?.pages
      if (!Array.isArray(pages) || (!exit && !pages.length)) throw new Error("Missing practice pages")
      if (!canSwitch() || (start && sessionHasContent()))
        return blockPractice()
      if (exit && nativeReady) {
        await desktop.projectActivate(projectId)
        commitLiveForm?.()
        if (!canSwitch()) return blockPractice()
      }
      if (start) practiceReturnFit = state.fit
      resetProjectData(projectId)
      state.practiceMode = !exit
      state.fit = exit ? practiceReturnFit : true
      if (exit) practiceReturnFit = undefined
      state.pages = pages
      if (!exit) {
        diskRevision = -1
        const settings = { "translation-glossary": result.glossary, ...result.settings }
        for (const field of projectSettings) {
          const value = settings[field.id]
          if (typeof value !== "string") continue
          if (field.options && ![...field.options].some((option) => option.value === value)) continue
          field.value = value
        }
      }
      updateFitLabel()
      selectPage(pages[0])
      refreshDirty()
      onProjectSwitch?.({ reason })
      return true
    } catch {
      status(t("learn.practiceFailed"), true)
      return false
    } finally {
      state.openingProject = false
      releaseUnusedImages()
      renderPages()
    }
  }

  async function startNewProject(template = null) {
    if (state.practiceMode) return blockPractice()
    if (projectBusy()) return
    commitLiveForm?.()
    if (
      (state.pages.length || revision !== diskRevision) &&
      !window.confirm(t("project.new.confirmReplace"))
    )
      return
    resetProjectData(crypto.randomUUID())
    if (nativeReady) await desktop.projectActivate(state.projectId)
    selectPage()
    releaseUnusedImages()
    refreshDirty()
    onProjectSwitch?.({ reason: "new" })
    if (template) applyTemplate(template)
  }
  byId("new-project").onclick = () => startNewProject()

  const templateDialog = byId("template-dialog")
  const templateSelect = byId("template-select")
  const templateNameInput = byId("template-name")

  function selectedTemplate() {
    return templateByName(projectTemplates, templateSelect.value) ?? null
  }

  function syncTemplateNameField() {
    const template = selectedTemplate()
    if (templateNameInput) templateNameInput.value = template?.name ?? ""
    const locked = Boolean(template?.builtin) || projectBusy()
    for (const id of ["rename-template", "overwrite-template", "delete-template"]) {
      const button = byId(id)
      if (button) button.disabled = locked
    }
    const save = byId("save-template")
    if (save) save.disabled = projectBusy()
  }

  function refreshTemplateDialog() {
    const selected = templateSelect.value
    templateSelect.replaceChildren(
      ...projectTemplates.map((template) =>
        new Option(template.name + (template.builtin ? t("project.template.builtinSuffix") : ""), template.name)),
    )
    templateSelect.value = projectTemplates.some((template) => template.name === selected)
      ? selected
      : projectTemplates[0]?.name ?? ""
    syncTemplateNameField()
  }

  byId("open-templates").onclick = () => {
    refreshTemplateDialog()
    templateDialog.showModal()
  }
  if (templateSelect) templateSelect.onchange = syncTemplateNameField

  byId("apply-template").onclick = () => {
    const template = selectedTemplate()
    if (!template) return status(t("status.template.needSelect"), true)
    applyTemplate(template)
  }
  byId("new-project-template").onclick = () => {
    const template = selectedTemplate()
    if (!template) return status(t("status.template.needSelect"), true)
    templateDialog.close()
    startNewProject(template)
  }

  function persistTemplates(next, selectName) {
    projectTemplates = saveProjectTemplates(next)
    refreshTemplateDialog()
    if (projectTemplates.some((item) => item.name === selectName)) {
      templateSelect.value = selectName
    }
    return projectTemplates
  }

  byId("save-template").onclick = () => {
    if (projectBusy()) return status(t("status.busy"), true)
    const name = templateNameInput?.value.trim() ?? ""
    if (!name) return status(t("status.template.needName"), true)
    try {
      persistTemplates(upsertTemplate(projectTemplates, currentTemplateDraft(name)), name)
      status(t("status.template.saved", { name }))
    } catch (error) {
      status(error.message, true)
    }
  }

  byId("rename-template").onclick = () => {
    if (projectBusy()) return
    try {
      persistTemplates(renameTemplate(projectTemplates, templateSelect.value, templateNameInput?.value ?? ""), templateNameInput?.value.trim())
      status(t("status.template.renamed"))
    } catch (error) {
      status(error.message, true)
    }
  }

  byId("overwrite-template").onclick = () => {
    if (projectBusy()) return
    const name = templateSelect.value
    try {
      persistTemplates(overwriteTemplate(projectTemplates, name, currentTemplateDraft(name)), name)
      status(t("status.template.overwritten", { name }))
    } catch (error) {
      status(error.message, true)
    }
  }

  byId("delete-template").onclick = () => {
    if (projectBusy()) return
    const name = templateSelect.value
    if (!window.confirm(t("project.template.confirmRemove", { name }))) return
    try {
      persistTemplates(removeTemplate(projectTemplates, name))
      status(t("status.template.removed", { name }))
    } catch (error) {
      status(error.message, true)
    }
  }

  byId("export-templates").onclick = () => {
    const json = serializeProjectTemplatesJson(projectTemplates)
    saveFile(new Blob([json], { type: "application/json;charset=utf-8" }), "nixio-templates.json")
    status(t("status.template.exported"))
  }

  byId("import-templates").onclick = () => {
    if (!projectBusy()) byId("templates-file")?.click()
  }
  byId("templates-file")?.addEventListener("change", async (event) => {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file || projectBusy()) return
    try {
      const imported = parseProjectTemplatesJson(await file.text())
      projectTemplates = saveProjectTemplates(mergeTemplates(projectTemplates, imported))
      refreshTemplateDialog()
      status(t("status.template.imported", { imported: imported.length, total: projectTemplates.filter((item) => !item.builtin).length }))
    } catch (error) {
      status(t("status.template.importFailed", { error: error.message }), true)
    }
  })

  async function refreshRecovery() {
    const info = await desktop.projectStatus()
    byId("recover-project").hidden = !info.recovery && !info.projects
    byId("recover-backup").hidden = !info.backup
  }

  async function autosave() {
    if (
      state.practiceMode ||
      !nativeReady ||
      autosaving ||
      projectBusy() ||
      hasGesture() ||
      currentSaved()
    )
      return false
    autosaving = true
    const snapshot = { revision, projectId: state.projectId, generation }
    try {
      const saved = await saveDesktopProject(
        projectBlob(),
        "autosave",
        displayName() + projectExtension,
        state.projectId,
      )
      if (!saved) return false
      // A different project or a reloaded session must not inherit this marker.
      if (!isCurrentSession(snapshot)) {
        await refreshRecovery()
        return false
      }
      savedRevision = snapshot.revision
      savedKind = "native"
      savedWebId = null
      byId("autosave-status").textContent = t("project.autosave.savedAt", {
        time: new Date().toLocaleTimeString(dateLocale(locale())),
      })
      await refreshRecovery()
      return true
    } catch (error) {
      byId("autosave-status").textContent = t("project.autosave.failed", { error: error.message })
      return false
    } finally {
      autosaving = false
    }
  }
  let nativeStartup
  if (desktop?.native) {
    byId("local-processing").hidden = false
    // Nixio #107: the line changes once the worker answers, so it is a live region; an OCR error
    // becomes an alert because the reader must hear it without moving focus back here.
    const setNativeStatus = (text, error = false) => {
      const element = byId("native-status")
      element.setAttribute("role", error ? "alert" : "status")
      element.setAttribute("aria-live", error ? "assertive" : "polite")
      element.textContent = text
    }
    setNativeStatus(t("project.native.checking"))
    nativeStartup = nativeCapabilities()
      .then(async (capabilities) => {
        if (capabilities) {
          let projectId
          while (!state.practiceMode && projectId !== state.projectId) {
            projectId = state.projectId
            await desktop.projectActivate(projectId)
          }
        }
        nativeReady = Boolean(capabilities)
        const nativeLanguages = capabilities?.languages ?? []
        onCapabilities(nativeReady, nativeLanguages)
        setNativeStatus(
          capabilities
            ? (capabilities.ocrError ?? t("project.native.ocrReady"))
            : t("project.native.notBuilt"),
          Boolean(capabilities?.ocrError),
        )
        byId("local-ocr-language").replaceChildren(
          ...nativeLanguages.map((language) => new Option(language, language)),
        )
        byId("native-mask-control").hidden = !nativeReady
        byId("desktop-recovery").hidden = !nativeReady
        if (nativeReady) {
          // The C# worker owns autosave again, so a stale browser note is noise.
          webStorageNote = ""
          await refreshRecovery()
          byId("autosave-status").textContent = t("project.autosave.interval")
        }
        await refreshWebRecovery()
        renderPages()
      })
      .catch((error) => status(error.message, true))
  }

  function webStorageMessage(reason) {
    if (reason === "blocked") return t("project.webStorage.blocked")
    if (reason === "unsupported") return t("project.webStorage.unsupported")
    if (reason === "unavailable") return t("project.webStorage.unavailable")
    if (reason === "project-capacity") return t("project.webStorage.projectCapacity")
    if (reason === "capacity") return t("project.webStorage.capacity")
    return t("project.webStorage.writeFailed")
  }

  function snapshotLabel(snapshot) {
    return [
      snapshot.name,
      `${snapshot.pageCount} trang`,
      new Date(snapshot.savedAt).toLocaleString(dateLocale(locale())),
      snapshot.legacy ? t("project.snapshot.legacy") : null,
      snapshot.mine ? null : t("project.snapshot.otherSession"),
    ]
      .filter(Boolean)
      .join(" · ")
  }

  const webSnapshotDue = () =>
    !(
      lastWebSnapshot &&
      lastWebSnapshot.projectId === state.projectId &&
      lastWebSnapshot.generation === generation &&
      lastWebSnapshot.revision === revision
    )

  async function refreshWebRecovery() {
    const statusLine = byId("web-autosave-status")
    if (!statusLine) return
    const snapshots = await listWebSnapshots()
    const storage = webStorageState()
    const hint = webStorageNote || (storage.blocked ? webStorageMessage("blocked") : "")
    const panel = byId("web-recovery")
    if (panel) panel.hidden = !snapshots.length && !hint
    const actions = byId("web-recovery-actions")
    if (actions) actions.hidden = !snapshots.length
    const select = byId("web-recovery-select")
    if (select) {
      const previous = typeof select.value === "string" ? select.value : ""
      select.replaceChildren(
        ...snapshots.map((snapshot) => new Option(snapshotLabel(snapshot), snapshot.id)),
      )
      const keep = snapshots.some((snapshot) => snapshot.id === previous)
        ? previous
        : (snapshots[0]?.id ?? "")
      select.value = keep
    }
    const recover = byId("recover-web")
    if (recover) recover.disabled = !snapshots.length
    const clear = byId("clear-web-recovery")
    if (clear) clear.disabled = !snapshots.length
    if (hint) {
      statusLine.textContent = hint
      return
    }
    if (!snapshots.length) {
      statusLine.textContent = ""
      return
    }
    const newest = snapshots[0]
    const time = new Date(newest.savedAt).toLocaleTimeString(dateLocale(locale()))
    statusLine.textContent =
      snapshots.length === 1
        ? t("project.webRecovery.one", { pages: newest.pageCount, time })
        : t("project.webRecovery.many", { count: snapshots.length, time })
    if (!notifiedWebRecovery && !state.pages.length) {
      notifiedWebRecovery = true
      notify?.({
        kind: "info",
        title: t("project.webRecovery.title"),
        message: t("project.webRecovery.message", {
          count: snapshots.length,
          pages: newest.pageCount,
          time,
        }),
        key: "web-recovery",
        silentToast: true,
        actions: [
          {
            label: t("project.webRecovery.restore"),
            primary: true,
            onClick: () => byId("recover-web")?.click(),
          },
        ],
      })
    }
  }

  function flushQueuedWebAutosave() {
    if (!webRetryQueued) return
    webRetryQueued = false
    setTimeout(() => {
      webAutosave()
    }, 0)
  }

  function queueWebAutosave() {
    webRetryQueued = true
    // A running write owns the flag until its own finally, otherwise the retry
    // would be skipped and the new generation would wait for the next timer.
    if (!webAutosaving) flushQueuedWebAutosave()
  }

  // Work that exists before the first page is imported (a pasted script, a glossary, a style
  // guide, remembered pairs, triage decisions or changed settings) is session content too: the
  // desktop worker autosaves it, so the browser snapshot must not wait for an image to exist.
  function hasSessionContent() {
    return Boolean(
      state.pages.length ||
      state.queue.length ||
      state.styleGuide ||
      state.templateId ||
      translationMemory?.size ||
      qaReview?.size ||
      projectSettings.some(({ value }, index) => value !== defaultProjectSettings[index]),
    )
  }

  async function webAutosave({ fallback = false } = {}) {
    if (state.practiceMode || (nativeReady && !fallback)) return false
    if (
      webAutosaving ||
      projectBusy() ||
      hasGesture() ||
      (!hasSessionContent() && !fallback) ||
      !webSnapshotDue()
    )
      return false
    return Boolean(await writeWebSnapshot())
  }

  // Writes the form state that is on screen right now and only claims the
  // revision that was actually written.
  async function writeWebSnapshot() {
    if (state.practiceMode || webAutosaving) return null
    webAutosaving = true
    const snapshot = { revision, projectId: state.projectId, generation }
    try {
      const result = await saveWebSnapshot(projectBlob(), {
        name: displayName() + projectExtension,
        pageCount: state.pages.length,
        projectId: snapshot.projectId,
        revision: snapshot.revision,
        generation: snapshot.generation,
      })
      if (!result.ok) {
        webStorageNote = webStorageMessage(result.reason)
        await refreshWebRecovery()
        return null
      }
      webStorageNote = ""
      if (!isCurrentSession(snapshot)) {
        // The session changed during the write. Keep the snapshot visible, but do
        // not mark the new generation as saved and save it right away instead of
        // waiting for the next timer or a pagehide that may never come.
        await refreshWebRecovery()
        queueWebAutosave()
        return null
      }
      lastWebSnapshot = { ...snapshot, id: result.id }
      savedRevision = snapshot.revision
      savedKind = "web"
      savedWebId = result.id
      await refreshWebRecovery()
      return result
    } catch {
      webStorageNote = webStorageMessage("error")
      await refreshWebRecovery()
      return null
    } finally {
      webAutosaving = false
      flushQueuedWebAutosave()
    }
  }

  // Another tab may clear or replace the record this session counted as saved.
  // The notification is best effort, so the marker is re-checked against the
  // store rather than taken at face value.
  async function refreshSavedMarker() {
    if (savedKind !== "web" || !savedWebId) return
    const marker = lastWebSnapshot
    if (!marker || marker.id !== savedWebId) return
    const available = await webSnapshotAvailable(marker.id, marker)
    if (available || lastWebSnapshot !== marker) return
    savedKind = null
    savedWebId = null
    lastWebSnapshot = null
    refreshDirty()
  }

  refreshWebRecovery()
  onWebSnapshotsChanged(() => {
    refreshWebRecovery()
    refreshSavedMarker()
  })
  const heartbeat = setInterval(() => {
    autosave()
    webAutosave()
  }, 20000)
  // Keep the timer from holding a non-browser host (tests, tooling) open.
  heartbeat?.unref?.()
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") webAutosave()
    else {
      refreshWebRecovery()
      refreshSavedMarker()
    }
  })
  window.addEventListener("pagehide", () => {
    webAutosave()
  })

  const recoverWebBtn = byId("recover-web")
  if (recoverWebBtn) {
    recoverWebBtn.onclick = async () => {
      if (state.practiceMode) return blockPractice()
      if (projectBusy()) return
      const file = await loadWebSnapshot(byId("web-recovery-select")?.value || undefined)
      if (!file) return status(t("status.project.noRecovery"), true)
      await loadProject(file)
    }
  }
  const clearWebBtn = byId("clear-web-recovery")
  if (clearWebBtn) {
    clearWebBtn.onclick = async () => {
      const id = byId("web-recovery-select")?.value
      if (!id) return
      const cleared = await clearWebSnapshot(id)
      // The deleted snapshot is no longer durable, so the next flush has to write
      // a fresh one instead of trusting the old marker.
      lastWebSnapshot = null
      if (savedKind === "web") {
        savedKind = null
        savedWebId = null
      }
      await refreshWebRecovery()
      refreshDirty()
      status(
        cleared
          ? t("project.webRecovery.cleared")
          : t("project.webRecovery.clearFailed"),
        !cleared,
      )
    }
  }

  const waitForWrites = async (timeout = 5000) => {
    const deadline = Date.now() + timeout
    const pending = () => autosaving || webAutosaving || Boolean(manualSave)
    while (pending() && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 50))
    return !pending()
  }

  async function flushForClose() {
    // The script text area and the setting fields are only copied into `state`
    // here; without this the close could store an older draft than the screen.
    commitLiveForm?.()
    await waitForWrites()
    // A manual save still running after the bounded wait must not be awaited
    // again: the decision moves on to the explicit discard question instead of
    // hanging on the worker.
    if (await savedDurably()) return "saved"
    if (manualSave) return "unsaved"
    if (projectBusy()) return "busy"
    if (nativeReady && (await autosave()) && (await savedDurably())) return "saved"
    // Native autosave is unavailable, pending or failed: keep a durable browser
    // snapshot so closing the window cannot silently drop the edits.
    if (await flushWebForClose()) return "saved"
    return (await savedDurably()) ? "saved" : "unsaved"
  }

  // Writes the state that is on screen and refuses to report success until that
  // exact revision is readable in the store. Edits that land during the write are
  // flushed again instead of being covered by the older snapshot.
  async function flushWebForClose() {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (webAutosaving) {
        await waitForWrites(2000)
        if (webAutosaving) return false
      }
      commitLiveForm?.()
      if (projectBusy() || hasGesture()) return false
      if (!(await writeWebSnapshot())) return false
      if (await savedDurably()) return true
    }
    return false
  }

  async function resumeAfterUpdate(reference) {
    await nativeStartup
    if (!nativeReady || !(await openNativeProject(reference))) throw new Error("updateBackupFailed")
  }

  async function createUpdateBackup() {
    if (state.practiceMode || projectBusy() || hasGesture()) throw new Error("updateBusy")
    commitLiveForm?.()
    if (!(await waitForWrites()) || state.practiceMode || projectBusy() || hasGesture()) throw new Error("updateBusy")
    if (!nativeReady) throw new Error("updateBackupFailed")
    commitLiveForm?.()
    const snapshot = { revision, generation, projectId: state.projectId }
    state.savingProject = true
    renderPages()
    try {
      const result = await saveDesktopProject(projectBlob(), "update-backup", displayName() + projectExtension, snapshot.projectId)
      if (!result?.backupId || !isCurrentSession(snapshot) || revision !== snapshot.revision) throw new Error("updateBackupFailed")
      // This copy is independently verified. It does not change the file's manual-save status.
      return result.backupId
    } finally {
      state.savingProject = false
      renderPages()
    }
  }

  async function requestClose() {
    if (closing) return
    closing = true
    try {
      let outcome
      if (state.practiceMode) {
        commitLiveForm?.()
        outcome = await waitForWrites() && !projectBusy() && !hasGesture() ? "practice" : "busy"
      } else {
        outcome = await flushForClose()
      }
      if (outcome === "busy") {
        status(t("status.project.closeBusy"), true)
        closing = false
        return
      }
      if (
        outcome === "practice"
          ? !window.confirm(t("learn.practiceConfirm"))
          : (outcome !== "saved" || !currentSaved()) &&
            !window.confirm(t("project.close.confirmDiscard"))
      ) {
        status(t("status.project.closeCancelled"))
        closing = false
        return
      }
      await desktop.closeWindow()
    } catch (error) {
      closing = false
      status(t("status.project.closeFailed", { error: error.message }), true)
    }
  }

  desktop?.onClose?.(() => {
    requestClose()
  })

  return {
    projectInfo,
    projectBlob,
    loadProject,
    save,
    practice: {
      start: (createPages) => switchPractice("practice", createPages),
      exit: () => switchPractice("practice-exit"),
      reset: (createPages) => switchPractice("practice-reset", createPages),
    },
    createUpdateBackup,
    resumeAfterUpdate,
    changed() {
      revision++
      refreshDirty()
      if (state.practiceMode) return
      const unsavedEdits = revision - diskRevision
      const sinceLast = revision - lastSaveReminderRev
      const now = Date.now()
      if (
        state.pages.length &&
        unsavedEdits >= 15 &&
        sinceLast >= 15 &&
        now - lastSaveReminderAt >= 3 * 60 * 1000
      ) {
        lastSaveReminderAt = now
        lastSaveReminderRev = revision
        notify?.({
          kind: "info",
          title: t("project.reminder.title"),
          message: t("project.reminder.message", {
            count: unsavedEdits,
            extension: projectExtension,
          }),
          key: "unsaved-reminder",
          actions: [
            { label: t("project.reminder.save"), primary: true, onClick: () => byId("save-project")?.click() },
          ],
        })
      }
    },
    refreshDirty,
    get ready() {
      return nativeReady
    },
    get generation() { return generation },
    get revision() {
      return revision
    },
  }
}
