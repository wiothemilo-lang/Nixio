import { pageSeriesSettings, seriesContext, seriesReader } from "../series.js"
import {
  imageTranslatorForProvider,
  scriptAlignerForProvider,
  translateBoxesForProvider,
  translationNotes,
  translationSignature,
} from "../translation.js"
import {
  boxStyleSignature,
  createTranslationMemoryStore,
  normalizeSourceText,
  sourceTextOf,
  translationMemoryEntryLimit,
  translationMemoryScope,
} from "../translation-memory.js"
import {
  applyBoxTranslations,
  hasFingerprints,
  recordBoxTranslation,
  resumeWork,
  staleBoxes,
} from "../incremental-translation.js"
import { resolveProvider } from "../provider-registry.js"
import { resolveSkillPrompt } from "../agent-skills.js"
import { glossaryStatusText, parseTerminologyGraph } from "../terminology-graph.js"
import { groupDialogue } from "../io.js"
import { createCredentialSettings } from "../credential-settings.js"
import { PROVIDER_BRIDGE_CODES, providerCredentialsInMain } from "../provider-bridge.js"
import { selectedUnavailableModel } from "../model-config.js"
import { translate } from "../i18n.js"
import { setupAiProviders } from "./ai-providers.js"

const llmStorageKey = "khung-thoai-llm-config"
const providerIds = ["gemini", "openai", "anthropic", "chatgpt"]
const providerFieldIds = { gemini: "gemini-fields", openai: "openai-fields", anthropic: "anthropic-fields", chatgpt: "chatgpt-fields" }
const llmPresets = {
  ollama: { baseUrl: "http://localhost:11434/v1", model: "qwen2.5:7b" },
  lmstudio: { baseUrl: "http://localhost:1234/v1", model: "" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", model: "google/gemini-2.5-flash" },
  openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
}

export function setupTranslation({
  state,
  byId,
  status,
  checkpoint,
  renderPages,
  renderInspector,
  renderCanvas,
  render,
  selectedPage,
  pageForScript,
  applyTranslation,
  projectBusy,
  onSettingsChange,
  configWritesReady,
  notify,
  notifyOverflowIfAny,
  translationMemory,
  usageLedger,
  projectVersion = () => ({}),
  textLayerLocked = () => false,
  t = (key, params) => translate("vi", key, params),
}) {
  let translationController
  // The project owns the pairs; a caller that does not supply a store (tests, the browser panel
  // alone) still gets a working memory for this session.
  const memory = translationMemory ?? createTranslationMemoryStore()

  function loadStoredLlmConfig() {
    try {
      const saved = JSON.parse(localStorage.getItem(llmStorageKey) || "null")
      if (!saved || typeof saved !== "object") return
      if (providerIds.includes(saved.provider)) {
        byId("translation-provider").value = saved.provider
      }
      if (typeof saved.baseUrl === "string" && saved.baseUrl) byId("llm-base-url").value = saved.baseUrl
      if (typeof saved.llmModel === "string") byId("llm-model").value = saved.llmModel
      if (typeof saved.anthropicModel === "string" && saved.anthropicModel) byId("anthropic-model").value = saved.anthropicModel
      // The ChatGPT list is per account and arrives later; keep the saved choice until it does.
      if (typeof saved.chatgptModel === "string" && saved.chatgptModel) {
        const select = byId("chatgpt-model")
        select.dataset.saved = saved.chatgptModel
        if (![...select.options].some((option) => option.value === saved.chatgptModel)) {
          const option = document.createElement("option")
          option.value = saved.chatgptModel
          option.textContent = saved.chatgptModel
          select.append(option)
        }
        select.value = saved.chatgptModel
      }
    } catch {
      // Ignore storage access errors in private browsing.
    }
  }

  // The startup migration erases plaintext keys from this record, so a write that landed before it
  // finished would put them back. Every write therefore waits for `configWritesReady`; the record
  // itself is captured when the user makes the change, not when the promise settles.
  const configReady = configWritesReady ? Promise.resolve(configWritesReady).catch(() => {}) : null

  function writeStoredLlmConfig(record) {
    const write = () => {
      try {
        localStorage.setItem(llmStorageKey, JSON.stringify(record))
      } catch {
        // Ignore storage access errors.
      }
    }
    if (!configReady) {
      write()
      return Promise.resolve()
    }
    return configReady.then(write, write)
  }

  function saveStoredLlmConfig() {
    return writeStoredLlmConfig({
      provider: byId("translation-provider").value,
      baseUrl: byId("llm-base-url").value.trim(),
      llmModel: byId("llm-model").value.trim(),
      // Only written once chosen, so a record from an older version round-trips unchanged.
      ...(byId("anthropic-model").value && { anthropicModel: byId("anthropic-model").value }),
      ...(byId("chatgpt-model").value && { chatgptModel: byId("chatgpt-model").value }),
    })
  }

  function selectedProvider() {
    const value = byId("translation-provider").value
    return providerIds.includes(value) ? value : "gemini"
  }

  function syncProviderFields() {
    const provider = selectedProvider()
    for (const [id, fields] of Object.entries(providerFieldIds)) byId(fields).hidden = id !== provider
  }

  // --- Credential vault (Nixio #60) ------------------------------------------------------------
  //
  // The password fields are write-only: a value typed here is handed to main once, on submit, and the
  // field is emptied before the answer arrives. No result, status or error ever carries a key back, so
  // nothing can prefill these inputs. A browser has no vault at all and keeps the value on screen for
  // this session only.
  const credentials = createCredentialSettings()
  // The vault controls need the three credential channels, which only the desktop preload exposes.
  const vaultOwnsKeys = credentials.available
  const credentialInputIds = { gemini: "gemini-key", openai: "llm-key", anthropic: "anthropic-key" }
  const credentialStatusIds = { gemini: "gemini-key-status", openai: "llm-key-status", anthropic: "anthropic-key-status" }
  const credentialRemoveIds = { gemini: "gemini-key-remove", openai: "llm-key-remove", anthropic: "anthropic-key-remove" }
  let boundScopeKey = null

  // ChatGPT has no key to bind: its sign-in lives in main, so it has no credential scope here.
  function credentialProvider() {
    const provider = selectedProvider()
    return Object.hasOwn(credentialInputIds, provider) ? provider : null
  }

  // Gemini has one fixed destination, so its key is bound to the provider alone; an OpenAI-compatible
  // key is bound to the exact Base URL that is on screen right now.
  function scopeEndpoint(provider) {
    return provider === "openai" ? byId("llm-base-url").value.trim() : undefined
  }

  function clearCredentialInputs() {
    for (const id of Object.values(credentialInputIds)) byId(id).value = ""
  }

  function clearCredentialStatus(provider) {
    const element = byId(credentialStatusIds[provider])
    element.textContent = ""
    element.dataset.error = "false"
    byId(credentialRemoveIds[provider]).disabled = true
  }

  function renderCredentialStatus(outcome) {
    const provider = Object.hasOwn(credentialStatusIds, outcome?.provider ?? "")
      ? outcome.provider
      : credentialProvider()
    if (!provider) return
    const element = byId(credentialStatusIds[provider])
    element.textContent = outcome?.message || ""
    element.dataset.error = outcome?.ok === false ? "true" : "false"
    byId(credentialRemoveIds[provider]).disabled = outcome?.stored !== true
  }

  // The status line and a provider request both read these same two inputs, so the scope the screen
  // describes is the scope main binds the stored key to. Every question is issued with a sequence
  // number per provider and only the answer to the newest question is rendered: a scope probe issued
  // before a save would otherwise answer after it and replace "đã lưu khóa" with a plain status. The
  // call itself is made synchronously, so a save is bound to the scope that was on screen when the
  // user clicked, never to one they switched to while it was in flight.
  const credentialIssued = new Map()
  let credentialSequence = 0

  function issueCredential(provider, operation) {
    const sequence = ++credentialSequence
    credentialIssued.set(provider, sequence)
    return operation().then((outcome) => {
      // A superseded answer means the user already moved on, and the helper reports it without
      // claiming anything about the scope that is now on screen.
      if (credentialIssued.get(provider) === sequence && outcome?.superseded !== true) {
        renderCredentialStatus(outcome)
      }
      return outcome
    })
  }

  function bindCredentialScope(provider = credentialProvider(), { refresh = true } = {}) {
    if (!provider) {
      clearCredentialInputs()
      boundScopeKey = null
      return { ok: false }
    }
    const applied = credentials.setScope(provider, scopeEndpoint(provider))
    const scopeKey = applied.ok ? applied.scopeKey : null
    if (scopeKey !== boundScopeKey) {
      // A value typed for the previous provider or endpoint must not be saved under this one.
      clearCredentialInputs()
      for (const name of Object.keys(credentialStatusIds)) clearCredentialStatus(name)
      boundScopeKey = scopeKey
    }
    if (refresh) {
      // `refresh` still answers when the scope is unusable, so the status line explains why.
      void issueCredential(provider, () => credentials.refresh()).catch(() => {})
    }
    return applied
  }

  async function saveCredential(provider) {
    // Bind first: this is what clears a value that was typed for a different endpoint.
    const applied = bindCredentialScope(provider, { refresh: false })
    if (!applied.ok) return issueCredential(provider, () => credentials.refresh())
    const input = byId(credentialInputIds[provider])
    const secret = input.value
    // Emptied before the round trip, so a rejected save cannot leave the key in the field.
    input.value = ""
    return issueCredential(provider, () => credentials.save(secret))
  }

  async function removeCredential(provider) {
    const applied = bindCredentialScope(provider, { refresh: false })
    if (!applied.ok) return issueCredential(provider, () => credentials.refresh())
    return issueCredential(provider, () => credentials.remove())
  }

  function syncCredentialControls() {
    for (const id of ["gemini-key-actions", "llm-key-actions", "anthropic-key-actions"]) byId(id).hidden = !vaultOwnsKeys
    for (const id of Object.values(credentialRemoveIds)) byId(id).disabled = true
  }

  const aiProviders = setupAiProviders({ byId, t, onChange: () => onSettingsChange?.() })

  loadStoredLlmConfig()
  syncProviderFields()
  if (selectedProvider() === "chatgpt") void aiProviders.refreshChatGpt()
  syncCredentialControls()
  bindCredentialScope()

  byId("translation-provider").onchange = () => {
    syncProviderFields()
    if (selectedProvider() === "chatgpt") void aiProviders.refreshChatGpt()
    bindCredentialScope()
    saveStoredLlmConfig()
    onSettingsChange?.()
  }
  for (const id of ["anthropic-model", "chatgpt-model"]) {
    byId(id).onchange = () => {
      saveStoredLlmConfig()
      onSettingsChange?.()
    }
  }
  byId("llm-preset").onchange = () => {
    const preset = llmPresets[byId("llm-preset").value]
    if (!preset) return
    byId("llm-base-url").value = preset.baseUrl
    if (preset.model && !byId("llm-model").value.trim()) byId("llm-model").value = preset.model
    bindCredentialScope()
    saveStoredLlmConfig()
    onSettingsChange?.()
  }
  byId("llm-base-url").onchange = () => {
    bindCredentialScope()
    saveStoredLlmConfig()
    onSettingsChange?.()
  }
  byId("llm-model").onchange = () => {
    saveStoredLlmConfig()
    onSettingsChange?.()
  }
  for (const provider of Object.keys(credentialInputIds)) {
    byId(credentialInputIds[provider] + "-save").onclick = () => saveCredential(provider)
    byId(credentialInputIds[provider] + "-remove").onclick = () => removeCredential(provider)
  }

  const readSeries = seriesReader()
  function readTranslationSettings() {
    const provider = byId("translation-provider").value
    const settings = {
      provider,
      model: byId("gemini-model").value,
      baseUrl: byId("llm-base-url").value.trim(),
      llmModel: byId("llm-model").value.trim(),
      anthropicModel: byId("anthropic-model").value,
      chatgptModel: byId("chatgpt-model").value,
      source: byId("source-language").value,
      target: byId("target-language").value,
      notes: byId("translation-notes").value.trim(),
      styleGuide: state.styleGuide,
      skillPrompt: resolveSkillPrompt(byId("chat-skill")?.value, byId("chat-skill-custom")?.value),
      direction: byId("direction").value,
      glossary: byId("translation-glossary").value.trim(),
    }
    const linked = readSeries(state.projectId, settings)
    if (linked) {
      settings.seriesRevision = linked.revision
      settings.seriesProject = state.projectId
    }
    return settings
  }

  // --- Translation memory panel (Nixio #63) ----------------------------------------------------
  //
  // The panel only ever reports the store and offers the near matches for the page on screen. The
  // pairs themselves are applied by `translateExistingBoxes` below, so the count and the action here
  // describe the same store the translation path reads.
  function memoryScope() {
    return translationMemoryScope(pageSeriesSettings(readTranslationSettings(), selectedPage()))
  }

  // A plan is recomputed only when something that can change its answer changed: the store, the
  // page, or the text of its boxes. `render()` runs on every canvas frame, so this stays O(boxes).
  let memoryPlanKey = null
  let memoryPlan = { hits: [], suggestions: [], pending: [] }

  function pageMemoryPlan(page) {
    const settings = pageSeriesSettings(readTranslationSettings(), page)
    const key = [
      settings.seriesRevision, settings.seriesSelection,
      memory.revision, page?.id ?? "", settings.source, settings.target, settings.glossary,
      (page?.boxes ?? []).map((box) => box.text).join("\u0000"),
    ].join("\u0001")
    if (key !== memoryPlanKey) {
      memoryPlanKey = key
      memoryPlan = page
        ? memory.plan(page.boxes, { scope: memoryScope(), page: page.name })
        : { hits: [], suggestions: [], pending: [] }
    }
    return memoryPlan
  }

  function syncMemory() {
    const summary = memory.summary(memoryScope())
    const page = selectedPage()
    const suggestions = page ? pageMemoryPlan(page).suggestions.length : 0
    // Reaching the cap is data loss the user did not ask for; say how many pairs the store dropped
    // instead of letting the new count hide it behind a number that never changes.
    const evicted = memory.evicted ?? 0
    byId("translation-memory-status").textContent = summary.total || suggestions
      ? t("translation.memory.status", { total: summary.total, reviewed: summary.reviewed }) +
        (suggestions ? t("translation.memory.suggestions", { count: suggestions }) : ".") +
        (evicted ? " " + t("translation.memory.evicted", { count: evicted, limit: translationMemoryEntryLimit }) : "")
      : t("translation.memory.statusEmpty")
    const button = byId("use-approved-translation")
    button.disabled = !suggestions || projectBusy()
    button.textContent = suggestions
      ? t("translation.memory.use", { count: suggestions })
      : t("translation.memory.usePlain")
  }

  // Accepting a suggestion writes the pair into the boxes and records it as reviewed, so the next
  // identical line is reused without the provider ever being asked again.
  function useApprovedTranslation() {
    const page = selectedPage()
    if (!page || projectBusy()) return
    const plan = pageMemoryPlan(page)
    if (!plan.suggestions.length) return status(t("status.memory.none"), true)
    checkpoint(undefined, { label: t("translation.memory.useCheckpoint", { name: page.name }), kind: "translate" })
    const accepted = memory.accept(plan.suggestions, { scope: memoryScope(), page: page.name })
    const applied = memory.apply(plan.suggestions)
    // A box that took a remembered translation is stamped like one the provider answered: the
    // next run then knows which line this text came from instead of treating it as a new source.
    const settings = pageSeriesSettings(readTranslationSettings(), page)
    for (const suggestion of plan.suggestions) {
      if (suggestion.box) recordBoxTranslation(suggestion.box, { source: suggestion.source, settings, page })
    }
    status(t("status.memory.applied", { applied, name: page.name, accepted: accepted.length }))
    render()
  }

  // Main answers a request that has no stored credential through a fixed code, so the article status
  // stays Vietnamese while the renderer never repeats main's own wording or a raw provider header.
  function providerFailureText(error, provider) {
    if (error?.code === PROVIDER_BRIDGE_CODES.CREDENTIAL) {
      return resolveProvider({ provider }).credential.vaultMessage
    }
    return error?.message || String(error)
  }

  function prepareCredentials(settings) {
    // On the desktop main attaches the stored key, so the password fields are never read for a
    // request: an unconfigured provider is rejected by main instead of by a value left on screen. A
    // browser has no vault and keeps using the field for this session only.
    return resolveProvider(settings).prepareCredential(settings, {
      vaultKeys: vaultOwnsKeys || providerCredentialsInMain(),
      readField: (id) => byId(id).value.trim(),
    })
  }

  // A project opened from another machine can keep a model this catalogue does not list; the id
  // stays on the picker marked unavailable, and no paid request may leave with it until the user
  // chooses a listed model.
  function refuseUnavailableModel(settings) {
    if (settings.provider !== "gemini") return false
    const model = selectedUnavailableModel(byId("gemini-model"))
    if (!model) return false
    status(t("settings.model.unavailableNotice", { model }), true)
    return true
  }

  // Earlier dialogue from the page before this one, when it was translated with the same settings.
  function carriedContext(page, signature) {
    const previousPage = state.pages[state.pages.indexOf(page) - 1]
    return previousPage?.translationContext?.signature === signature
      ? previousPage.translationContext.lines
      : []
  }

  // A translation call is a paid call like an agent step, so it lands in the same project ledger the
  // chat panel reads (#65 d). The page id keeps the per-page rollup honest across a chapter batch.
  function recordUsage(page, call) {
    usageLedger?.record({ ...call, pageId: page?.id })
  }

  function budgetStopMessage() {
    const gate = usageLedger?.gate?.()
    return gate?.blocked ? gate.message : ""
  }

  // The soft budget refuses the next batch instead of starting pages the project cannot pay for.
  function stopForBudget() {
    const message = budgetStopMessage()
    if (!message) return false
    status(message, true)
    notify?.({ kind: "error", title: t("translation.aiBlocked"), message, key: "usage-budget-stop" })
    return true
  }

  // A late reply belongs to the operation, generation and inputs that issued it.
  // Account for a billed response even if the user has since edited this project.
  function startOperation(signature) {
    const project = state.projectId
    const { generation, revision } = projectVersion()
    const controller = new AbortController()
    translationController = controller
    const sameProject = () => state.projectId === project && generation === projectVersion().generation
    const active = () => translationController === controller && sameProject()
    return {
      controller, active,
      usage(page, call) {
        if (sameProject()) recordUsage(page, call)
      },
      check(page) {
        controller.signal.throwIfAborted()
        if (!active() || revision !== projectVersion().revision || !state.pages.includes(page) ||
            textLayerLocked(page) || signature !== translationSignature(readTranslationSettings())) {
          throw new Error(t("prod.stale"))
        }
      },
      finish() {
        if (translationController !== controller) return
        state.translating = false
        translationController = null
        render()
      },
    }
  }

  async function processPages(pages, read, action, kind = "translate") {
    if (projectBusy() || !pages.length) return false
    if (stopForBudget()) return false
    const reading = readTranslationSettings()
    if (refuseUnavailableModel(reading)) return false
    let settings
    try {
      settings = prepareCredentials(reading)
    } catch (error) {
      status(error.message, true)
      return false
    }
    const signature = translationSignature(settings)
    let context = carriedContext(pages[0], signature)
    let completed = 0
    let placed = 0
    let skipped = 0
    checkpoint(undefined, { label: t("translation.checkpoint.pages", { count: pages.length }), kind: "translate" })
    const operation = startOperation(signature)
    state.translating = true
    for (const page of pages)
      page.translationJob = { kind, signature, state: "pending" }
    renderPages()
    renderInspector()
    let activePage
    let budgetStopped = false
    try {
      for (const page of pages) {
        if (usageLedger?.gate?.().blocked) {
          budgetStopped = true
          break
        }
        activePage = page
        operation.check(page)
        const pageSettings = pageSeriesSettings(settings, page)
        const scope = translationMemoryScope(pageSettings)
        page.translationJob = { kind, signature, state: "running" }
        renderPages()
        const report = (message) => status(page.name + " · " + message)
        const lines = await read(page, {
          ...settings,
          notes: [translationNotes(settings), seriesContext(state.projectId, page, settings)].filter(Boolean).join("\n"),
          context,
          report,
          signal: operation.controller.signal,
          onUsage: (call) => operation.usage(page, call),
        })
        operation.check(page)
        if (lines.length) {
          // A whole-page pass rewrites every box it places, so each one is stamped with the input it
          // came from and a later box job knows it does not have to send it again. Lines this pass
          // could not place join the ones other features left on the page (OCR overlaps, an earlier
          // script alignment) instead of replacing them.
          placed += applyTranslation(page, lines, (box, line) =>
            recordBoxTranslation(box, { source: line.source, settings: pageSettings, page }))
          skipped += page.unplaced.length
          // Page translation learns the same pairs the box path does, so a later identical line is
          // already in the memory when the user asks for it there.
          for (const { source, text } of lines) {
            if (!source || !text) continue
            memory.record({ source, target: text }, { scope, page: page.name })
          }
          context = [
            ...context,
            ...lines
              .filter(({ source }) => source)
              .map(({ source, text }) => ({
                source: source.slice(0, 240),
                text: text.slice(0, 240),
              })),
          ].slice(-8)
        }
        // A pass that read no lines says nothing about lines another feature left unplaced, so
        // those stay on the page.
        page.translationContext = { signature, lines: context }
        page.translationJob = { kind, signature, state: "done" }
        completed++
        if (selectedPage() === page) {
          renderCanvas()
          renderInspector()
        }
      }
      const budgetMessage = budgetStopped ? budgetStopMessage() : ""
      status(
        budgetMessage
          ? t("status.translate.budgetStopped", { budget: budgetMessage, completed, total: pages.length })
          : t("translation.progress.done", {
              action,
              completed,
              total: pages.length,
              placed,
              skipped,
            }),
        Boolean(budgetMessage),
      )
      if (budgetMessage) {
        notify?.({ kind: "error", title: t("translation.aiBlocked"), message: budgetMessage, key: "usage-budget-stop" })
      } else if (pages.length > 1) {
        notify?.({
          kind: "success",
          title: t("translation.batch.doneTitle", { action }),
          message: t("translation.batch.done", {
            completed,
            total: pages.length,
            placed,
            skipped,
          }),
          key: "batch-translate",
        })
      }
      const active = selectedPage()
      if (active && pages.includes(active)) notifyOverflowIfAny?.(active, t("translation.after.batch"))
      return true
    } catch (error) {
      if (!operation.active()) return false
      const stopped = operation.controller.signal.aborted
      const reason = providerFailureText(error, settings.provider)
      if (activePage)
        activePage.translationJob = {
          kind,
          signature,
          state: stopped ? "pending" : "error",
          error: stopped ? undefined : reason,
        }
      status(
        stopped
          ? t("translation.progress.stopped", { completed })
          : t("translation.progress.failed", {
              action,
              completed,
              total: pages.length,
              error: reason,
            }),
        !stopped,
      )
      if (!stopped && pages.length > 1) {
        notify?.({
          kind: "error",
          title: t("translation.batch.errorTitle", { action }),
          message: t("translation.batch.error", {
            completed,
            total: pages.length,
            error: reason,
          }),
          key: "batch-translate",
        })
      }
      return false
    } finally {
      operation.finish()
    }
  }

  // One page of a box job: only the boxes that were stale are sent, and only the boxes that answered
  // are written back and stamped. The job signature becomes the current one, so the page stops
  // reporting "settings changed" once its boxes are up to date.
  async function translateBoxesOnPage(page, boxes, settings, signature, operation) {
    const context = carriedContext(page, signature)
    // The memory is keyed on the source text, and a translation overwrites that text, so the sources
    // are read before anything writes to a box. An approved pair is applied without a provider call
    // and only the boxes the memory cannot answer are sent.
    settings = pageSeriesSettings(settings, page)
    const scope = translationMemoryScope(settings)
    // A box that already shows a translation is re-translated from the line its stamp records,
    // not from the translation on screen.
    const sources = new Map(boxes.map((box) => [box.id, normalizeSourceText(sourceTextOf(box))]))
    const plan = memory.plan(boxes, { scope, page: page.name })
    function applyMemory() {
      const reused = memory.apply(plan.hits)
      for (const hit of plan.hits) {
        recordBoxTranslation(hit.box, { source: sources.get(hit.boxId) ?? "", settings, page })
      }
      return reused
    }
    // Keep the durable project unchanged until the single approved request is complete.
    if (!settings.singleAttempt) page.translationJob = { kind: "translate", signature, state: "running" }
    renderPages()
    if (!plan.pending.length) {
      const reused = applyMemory()
      page.translationJob = { kind: "translate", signature, state: "done" }
      status(t("status.memory.reusedAll", { reused, total: boxes.length }))
      return { updated: 0, kept: Math.max(0, page.boxes.length - reused), reused }
    }
    const report = (message) => status(page.name + " · " + message)
    if (settings.singleAttempt) {
      settings.checkBudget?.()
      const beforeDispatch = settings.beforeDispatch
      const check = () => {
        operation.check(page)
        if (usageLedger?.gate?.().blocked) throw Error("budget")
      }
      check()
      settings = prepareCredentials({ ...settings, beforeDispatch: async () => {
        check()
        await beforeDispatch?.(check)
      } })
    }
    const requestBoxes = plan.pending.map((box) => ({ id: box.id, text: sources.get(box.id) ?? "" }))
    const translated = await translateBoxesForProvider(settings.provider, page, requestBoxes, {
      ...settings,
      notes: [translationNotes(settings), seriesContext(state.projectId, page, settings)].filter(Boolean).join("\n"),
      context,
      report,
      signal: operation.controller.signal,
      onUsage: (call) => operation.usage(page, call),
    })
    operation.check(page)
    if (settings.singleAttempt) {
      const answered = new Set(translated.filter(item => item.text?.trim()).map(item => item.boxId))
      if (translated.length !== plan.pending.length || !plan.pending.every(box => answered.has(box.id))) {
        throw Error("failed")
      }
    }
    const reused = applyMemory()
    const applied = applyBoxTranslations(page, plan.pending, translated, settings, { reused })
    // A provider answer is remembered unreviewed: it is offered next time, never trusted silently.
    const byBoxId = new Map(translated.map((item) => [item.boxId, item]))
    for (const box of plan.pending) {
      const match = byBoxId.get(box.id)
      if (!match?.text) continue
      memory.record(
        { source: sources.get(box.id) ?? "", target: match.text },
        { scope, page: page.name, style: boxStyleSignature(box) },
      )
    }
    page.translationContext = {
      signature,
      lines: [
        ...context,
        ...translated
          .filter(({ source }) => source)
          .map(({ source, text }) => ({ source: source.slice(0, 240), text: text.slice(0, 240) })),
      ].slice(-8),
    }
    page.translationJob = { kind: "translate", signature, state: "done" }
    return { updated: applied.updated, kept: applied.kept, reused }
  }
  // Incremental translation job. Only boxes whose inputs changed since their last translation are
  // sent, so a second press costs no request at all and a glossary edit re-translates just the boxes
  // that cite the term. Pages are still walked in page order and keep the same job states, progress
  // checkpoint and stop button as the whole-page job.
  async function translateChangedBoxes(pages, options = {}) {
    const { singleAttempt = false, checkBudget, beforeDispatch, modelIndex, onFallback } = options
    if (projectBusy() || !pages.length) return false
    if (!singleAttempt && stopForBudget()) return false
    let settings = readTranslationSettings()
    if (refuseUnavailableModel(settings)) return false
    try {
      if (!singleAttempt) settings = prepareCredentials(settings)
    } catch (error) {
      status(error.message, true)
      return false
    }
    const signature = translationSignature(settings)
    if (singleAttempt) settings = { ...settings, maxRetries: 0, singleAttempt, checkBudget, beforeDispatch, modelIndex, onFallback }
    const plan = pages
      .map((page) => ({ page, boxes: staleBoxes(page, settings) }))
      .filter(({ boxes }) => boxes.length)
    if (!plan.length) {
      // Nothing is stale, but a page whose settings moved past its boxes still reports a stale job;
      // its text already matches the current settings, so the job signature can catch up for free.
      let refreshed = false
      for (const page of pages) {
        if (!hasFingerprints(page) || (page.translationJob?.signature === signature && page.translationJob.state === "done")) continue
        page.translationJob = { kind: "translate", signature, state: "done" }
        refreshed = true
      }
      if (refreshed) renderPages()
      status(t("status.translate.nothingStale"))
      return true
    }
    checkpoint(undefined, {
      label: plan.length === 1
        ? t("translation.checkpoint.page", { name: plan[0].page.name })
        : t("translation.checkpoint.changedPages", { count: plan.length }),
      kind: "translate",
    })
    const operation = startOperation(signature)
    state.translating = true
    renderInspector()
    let updated = 0
    let kept = 0
    let previousJob
    let reusedMemory = 0
    let completed = 0
    let activePage
    let budgetStopped = false
    try {
      for (const { page, boxes } of plan) {
        // The gate is read per page: one press can spend across several pages, so a limit reached
        // mid-job must stop the next page rather than only the next press.
        // Workflow calls check the ledger after resolving free memory hits and again at dispatch.
        if (!singleAttempt && usageLedger?.gate?.().blocked) {
          budgetStopped = true
          break
        }
        activePage = page
        previousJob = page.translationJob
        operation.check(page)
        const applied = await translateBoxesOnPage(page, boxes, settings, signature, operation)
        updated += applied.updated
        kept += applied.kept
        reusedMemory += applied.reused
        completed++
        if (selectedPage() === page) {
          renderCanvas()
          renderInspector()
        }
      }
      // A run the memory answered on its own says so: the user did not spend a call for it.
      const budgetMessage = budgetStopped ? budgetStopMessage() : ""
      if (budgetMessage) {
        status(t("status.translate.budgetStopped", { budget: budgetMessage, completed, total: plan.length }), true)
        notify?.({ kind: "error", title: t("translation.aiBlocked"), message: budgetMessage, key: "usage-budget-stop" })
      } else if (!updated && reusedMemory) {
        status(t("status.memory.reused", { reused: reusedMemory }))
      } else {
        const reused = reusedMemory ? " " + t("translation.boxes.reused", { count: reusedMemory }) : ""
        status(
          (plan.length === 1
            ? t("translation.boxes.done", { updated, kept })
            : t("translation.boxes.doneBatch", {
                updated,
                completed,
                total: pages.length,
                kept,
              })) + reused,
        )
      }
      for (const { page } of plan) notifyOverflowIfAny?.(page, t("translation.after.boxes"))
      return true
    } catch (error) {
      if (!operation.active()) return false
      const stopped = operation.controller.signal.aborted
      const reason = providerFailureText(error, settings.provider)
      if (activePage && singleAttempt) {
        activePage.translationJob = previousJob
        if (["declined", "budget", "storage", "stale"].includes(error.message)) throw error
      } else if (activePage)
        activePage.translationJob = {
          kind: "translate",
          signature,
          state: stopped ? "pending" : "error",
          error: stopped ? undefined : reason,
        }
      status(
        stopped
          ? t("translation.boxes.stopped")
          : t("translation.boxes.failed", {
              completed,
              total: plan.length,
              error: reason,
            }),
        !stopped,
      )
      return false
    } finally {
      operation.finish()
    }
  }

  async function translateExistingBoxes() {
    const page = selectedPage()
    if (projectBusy() || !page) return
    if (!page.boxes.length) return status(t("status.translate.emptyPage"), true)
    await translateChangedBoxes([page])
  }

  // Resume patches the boxes that drifted first, then reads the pages that still need a whole-page
  // pass — so a stale glossary or one edited line no longer costs an OCR pass over the chapter, and
  // the run still ends on the page count of the work that actually had to be re-read.
  async function resumeTranslation() {
    if (projectBusy()) return
    const work = resumeWork(state.pages, readTranslationSettings())
    if (!work.full.length && !work.delta.length) {
      status(t("status.translate.nothingToDo"))
      return
    }
    if (work.delta.length && !(await translateChangedBoxes(work.delta))) return
    if (work.full.length) await processPages(work.full, imageTranslator, t("translation.action.translate"))
  }

  const imageTranslator = (page, settings) => imageTranslatorForProvider(settings.provider)(page, settings)
  const scriptAligner = (page, settings, lines) => scriptAlignerForProvider(settings.provider)(page, settings, lines)

  // The field stays one editable textarea; the status line reads the terminology graph out of
  // it so aliases, variants and relations are visible while typing instead of only in the model.
  function refreshGlossaryStatus() {
    const field = byId("translation-glossary")
    const target = byId("glossary-status")
    if (!field || !target) return ""
    const text = glossaryStatusText(parseTerminologyGraph(field.value))
    target.textContent = text
    return text
  }

  // The bulk bar's translate runs the same whole-page job as "Dịch cả lượt", just over the
  // selected subset: per-page job states, the stop button, budget gate and resume all behave
  // exactly as they do for the full chapter.
  function translatePages(pages) {
    return processPages(pages ?? [], imageTranslator, t("translation.action.translate"))
  }

  byId("translate-boxes").onclick = translateExistingBoxes
  byId("use-approved-translation").onclick = useApprovedTranslation
  byId("translate").onclick = () =>
    processPages([selectedPage()].filter(Boolean), imageTranslator, t("translation.action.translate"))
  byId("translate-all").onclick = () =>
    processPages([...state.pages], imageTranslator, t("translation.action.translate"))
  byId("resume-translation").onclick = resumeTranslation
  byId("stop-translation").onclick = () => translationController?.abort()
  byId("align-script").onclick = () => {
    const page = selectedPage()
    if (!page) return
    const lines = groupDialogue(byId("script-text").value)
      .filter(({ reference }) => pageForScript(reference, page) === page)
      .flatMap(({ lines }) => lines)
    if (!lines.length) return status(t("status.script.needContent"), true)
    processPages(
      [page],
      (selected, settings) => scriptAligner(selected, settings, lines),
      t("translation.action.align"),
      "align",
    )
  }

  byId("translation-glossary")?.addEventListener("input", refreshGlossaryStatus)
  refreshGlossaryStatus()
  syncMemory()

  return { settings: readTranslationSettings, refreshGlossaryStatus, syncMemory, translateChangedBoxes, translatePages }
}
