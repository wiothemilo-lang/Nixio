// The "Model & nhà cung cấp tùy chỉnh" settings section.
//
// It is a front end for `src/model-config.js`: the catalogue is offered as a picker, the raw JSON is
// editable in place, and applying a choice writes the same sidebar fields the translation controller
// and the agent already read. Nothing here invents a second selection: the sidebar stays authoritative,
// so Dịch and Trợ lý AI can never point at different endpoints.
import {
  allModelNames,
  defaultModelConfig,
  modelConfigProvider,
  modelConfigStorageKey,
  modelsForEndpoint,
  parseModelConfig,
  serializeModelConfig,
  unavailableModelFlag,
} from "../model-config.js"

const ERROR_KEYS = Object.freeze({
  empty: "settings.model.error.empty",
  syntax: "settings.model.error.syntax",
  shape: "settings.model.error.shape",
  version: "settings.model.error.version",
  providers: "settings.model.error.providers",
  tooLarge: "settings.model.error.tooLarge",
  storage: "settings.model.error.storage",
})

const GEMINI_ID = "gemini"

export function setupSettingsModels({
  byId,
  t,
  status = () => {},
  doc = globalThis.document,
  storage = globalThis.localStorage,
  desktop = globalThis.khungThoaiDesktop,
  onApply = () => {},
} = {}) {
  let config = defaultModelConfig()
  let source = "defaults"

  const providerSelect = byId("model-config-provider")
  const modelInput = byId("model-config-model")
  const modelList = byId("model-config-model-list")
  const jsonArea = byId("model-config-json")
  const statusEl = byId("model-config-status")

  function option(value, label) {
    const element = doc.createElement("option")
    element.value = value
    element.textContent = label
    return element
  }

  function setStatus(message, isError = false) {
    statusEl.textContent = message
    statusEl.dataset.error = String(isError)
  }

  function fail(code) {
    setStatus(t(ERROR_KEYS[code] ?? ERROR_KEYS.storage), true)
  }

  function failParse({ error, detail }) {
    if (error === "opencode") {
      return setStatus(t("providers.config.error." + detail.code, { path: detail.path }), true)
    }
    fail(error)
  }

  function provider() {
    return modelConfigProvider(config, providerSelect.value)
  }

  // Gemini's model field is a project setting with a fixed list, so catalogue models are appended to
  // its options instead of replacing them; a project that already points at a model keeps working.
  function syncGeminiOptions() {
    const select = byId("gemini-model")
    if (!select) return
    const models = modelConfigProvider(config, GEMINI_ID)?.models ?? []
    for (const entry of [...select.options]) {
      if (entry.dataset[unavailableModelFlag]) {
        // A project model this catalogue does not list stays selectable so a re-save keeps the id.
        entry.textContent = t("settings.model.unavailableOption", { model: entry.value })
        continue
      }
      if (!entry.dataset.configModel || models.includes(entry.dataset.configModel)) continue
      if (entry.value === select.value) {
        // The catalogue dropped the model the project currently uses: keep the id as an
        // unavailable choice instead of silently clearing the field.
        delete entry.dataset.configModel
        entry.dataset[unavailableModelFlag] = "true"
        entry.textContent = t("settings.model.unavailableOption", { model: entry.value })
        continue
      }
      entry.remove()
    }
    for (const model of models) {
      const existing = [...select.options].find((entry) => entry.value === model)
      if (existing) {
        // A preserved project model the catalogue now lists becomes a normal choice again.
        if (existing.dataset[unavailableModelFlag]) {
          delete existing.dataset[unavailableModelFlag]
          existing.dataset.configModel = model
          existing.textContent = model
        }
        continue
      }
      const created = option(model, model)
      created.dataset.configModel = model
      select.append(created)
    }
  }

  // The picker mirrors the sidebar: the provider whose endpoint is live is selected, and the live
  // model fills the field unless the user is typing in it.
  function refresh() {
    const providerField = byId("translation-provider")
    const openAi = providerField?.value === "openai"
    const liveUrl = byId("llm-base-url")?.value.trim() ?? ""
    const liveModel = openAi ? byId("llm-model")?.value.trim() ?? "" : byId("gemini-model")?.value ?? ""
    const current = openAi
      ? config.providers.find((entry) => entry.type === "openai" && entry.baseUrl === liveUrl) ?? null
      : modelConfigProvider(config, GEMINI_ID)
    providerSelect.value = current?.id ?? config.providers[0]?.id ?? ""
    fillModels()
    if (doc.activeElement !== modelInput) modelInput.value = liveModel
  }

  function fillModels() {
    const models = provider()?.models ?? []
    modelList.replaceChildren(...models.map((model) => option(model, model)))
    if (!modelInput.value && models.length) modelInput.value = modelConfigProvider(config, providerSelect.value)?.defaultModel ?? ""
  }

  function render() {
    providerSelect.replaceChildren(...config.providers.map((entry) => option(entry.id, entry.label)))
    if (!providerSelect.value) providerSelect.value = config.providers[0]?.id ?? ""
    // A locale switch re-renders the section; an edit the user is typing must survive it.
    if (doc.activeElement !== jsonArea) jsonArea.value = serializeModelConfig(config)
    byId("model-config-source").textContent = t("settings.model.source." + source)
    syncGeminiOptions()
    const names = allModelNames(config)
    modelList.replaceChildren(...names.map((model) => option(model, model)))
    byId("llm-model-list")?.replaceChildren(...names.map((model) => option(model, model)))
    fillModels()
    refresh()
  }

  // --- Selection ----------------------------------------------------------------------------------
  // The sidebar fields are the API: dispatching the same events a user would fire keeps credentials
  // scoped to the right endpoint and records the project-setting checkpoint for the Gemini model.
  function commit(id, value) {
    const element = byId(id)
    if (!element || element.value === value) return
    // The Gemini model is a project setting: main.js snapshots the settings on focus and checkpoints
    // that snapshot on change when the value moved, so focus must fire before the assignment — a
    // snapshot taken after it already holds the new model and nothing would be recorded. The order
    // matches a real pick in the sidebar: focus, then input, then change.
    if (id === "gemini-model") element.dispatchEvent(new Event("focus"))
    element.value = value
    if (id === "gemini-model") element.dispatchEvent(new Event("input", { bubbles: true }))
    element.dispatchEvent(new Event("change", { bubbles: true }))
  }

  function apply() {
    const entry = provider()
    const model = modelInput.value.trim()
    if (!entry) return setStatus(t("settings.model.notice.noProvider"), true)
    if (entry.type === "gemini") {
      commit("translation-provider", "gemini")
      if (model) commit("gemini-model", model)
    } else {
      commit("translation-provider", "openai")
      commit("llm-base-url", entry.baseUrl)
      if (model) commit("llm-model", model)
    }
    setStatus(t("settings.model.notice.applied", { provider: entry.label, model: model || entry.label }))
    onApply()
  }

  // --- Persistence --------------------------------------------------------------------------------
  // The optional browser cache copy of the catalogue. On desktop the file is authoritative, so a
  // cache write that fails (quota, storage disabled) must not fail the save.
  function mirror() {
    try {
      storage?.setItem(modelConfigStorageKey, jsonArea.value)
    } catch {
      // A browser with storage disabled still keeps the catalogue until the page reloads.
    }
  }

  // Writes to the authoritative store of the environment — the desktop file when the channel
  // exists, browser localStorage otherwise — and reports whether the write truly persisted.
  async function store(text) {
    if (desktop?.configWrite) {
      try {
        await desktop.configWrite(text)
        source = "file"
        return true
      } catch (error) {
        // The channel answers with a stable code: only the size refusal may claim the document was
        // too large; every other failure (disk full, denied access) is a storage error.
        fail(error?.message === "MODEL_CONFIG_TOO_LARGE" ? "tooLarge" : "storage")
        return false
      }
    }
    // On the web localStorage is the authoritative store, not a cache: a write that throws means
    // the catalogue was not saved, and the status line must say so instead of reporting success.
    if (!storage) {
      fail("storage")
      return false
    }
    try {
      storage.setItem(modelConfigStorageKey, text)
    } catch {
      fail("storage")
      return false
    }
    source = "browser"
    return true
  }

  async function save(sourceText = jsonArea.value) {
    const parsed = parseModelConfig(sourceText)
    if (!parsed.ok) return failParse(parsed)
    const text = serializeModelConfig(parsed.config)
    // A failed write returns here before anything changes, so the typed text and the previous
    // catalogue stay in place and the user can fix the cause and retry.
    if (!(await store(text))) return
    jsonArea.value = text
    config = parsed.config
    // On the web store() already wrote the authoritative copy; on desktop this only refreshes the
    // optional cache, whose failure must not turn a successful file save into a failure.
    if (desktop?.configWrite) mirror()
    render()
    if (parsed.preferredProvider) {
      providerSelect.value = parsed.preferredProvider
      modelInput.value = provider()?.defaultModel ?? ""
      fillModels()
    }
    setStatus(t("settings.model.notice.saved"))
    status(t("settings.model.notice.saved"))
  }

  // Reads the authoritative store of the environment. The previous valid catalogue stays rendered
  // whatever the read returned; the return value tells the caller whether the read and the parse
  // fully succeeded, so a reload only reports success when the catalogue really changed over.
  async function load() {
    let text = null
    let ok = true
    if (desktop?.configRead) {
      try {
        const answer = await desktop.configRead()
        if (answer?.tooLarge) {
          fail("tooLarge")
          ok = false
        } else {
          text = answer?.text ?? null
          source = "file"
        }
      } catch {
        fail("storage")
        ok = false
      }
    } else {
      try {
        text = storage?.getItem(modelConfigStorageKey) ?? null
        source = "browser"
      } catch {
        fail("storage")
        ok = false
      }
    }
    if (text) {
      const parsed = parseModelConfig(text)
      if (parsed.ok) config = parsed.config
      else {
        failParse(parsed)
        ok = false
      }
    }
    render()
    return ok
  }

  function exportFile() {
    try {
      const parsed = parseModelConfig(jsonArea.value)
      if (!parsed.ok) return failParse(parsed)
      const blob = new Blob([serializeModelConfig(parsed.config)], { type: "application/json" })
      const url = URL.createObjectURL(blob)
      const anchor = doc.createElement("a")
      anchor.href = url
      anchor.download = "model-config.json"
      anchor.click()
      // The click has already started the download; the URL is released on the next task.
      setTimeout(() => URL.revokeObjectURL(url), 0)
      setStatus(t("settings.model.notice.exported"))
    } catch {
      fail("storage")
    }
  }

  async function importFile(file) {
    if (!file) return
    try {
      await save(await file.text())
    } catch {
      fail("storage")
    }
  }

  function reset() {
    config = defaultModelConfig()
    render()
    setStatus(t("settings.model.notice.reset"))
  }

  // A hand edit made outside the app is picked up without restarting it. The success line only
  // appears when the read truly succeeded — a failure keeps its own error message readable.
  async function reload() {
    if (await load()) setStatus(t("settings.model.notice.reloaded"))
  }

  // Models of the live endpoint, for the composer picker: the same catalogue the settings screen shows.
  function choicesForEndpoint(baseUrl) {
    return modelsForEndpoint(config, baseUrl)
  }

  providerSelect.onchange = () => {
    const entry = provider()
    modelInput.value = entry?.defaultModel ?? ""
    fillModels()
  }
  byId("model-config-apply").onclick = apply
  // The async handlers return their promise so a caller (and the tests) can await the write.
  byId("model-config-save").onclick = () => save()
  byId("model-config-export").onclick = exportFile
  byId("model-config-reset").onclick = reset
  byId("model-config-import").onclick = () => byId("model-config-file").click()
  byId("model-config-reload").onclick = () => reload()
  byId("model-config-file").onchange = (event) => {
    const file = event.target.files?.[0]
    event.target.value = ""
    return importFile(file)
  }

  void load()

  return {
    refresh,
    render,
    save,
    reload,
    choicesForEndpoint,
    geminiModels: () => [...(modelConfigProvider(config, GEMINI_ID)?.models ?? [])],
    config: () => config,
  }
}
