// The catalogue is shared, but applying an entry changes only Translation and chats following it.
import {
  defaultModelConfig,
  modelConfigProvider,
  modelConfigStorageKey,
  modelEntries,
  modelsForEndpoint,
  parseModelConfig,
  serializeModelConfig,
} from "../model-config.js"
import { canonicalCredentialEndpoint } from "../credential-settings.js"
import { translationChoice } from "../model-catalogue.js"
import { setupModelForm } from "./settings-model-form.js"

const ERROR_KEYS = Object.freeze({
  empty: "settings.model.error.empty",
  syntax: "settings.model.error.syntax",
  shape: "settings.model.error.shape",
  version: "settings.model.error.version",
  providers: "settings.model.error.providers",
  tooLarge: "settings.model.error.tooLarge",
  storage: "settings.model.error.storage",
})

export function setupSettingsModels({
  byId,
  t,
  status = () => {},
  doc = globalThis.document,
  storage = globalThis.localStorage,
  desktop = globalThis.khungThoaiDesktop,
  onApply = () => {},
  onChange = () => onApply(),
  readPreferredModel = () => null,
  saveModelKey = async () => ({ ok: false }),
} = {}) {
  let config = defaultModelConfig()
  let source = "defaults"
  let entries = modelEntries(config)
  const readConfig = () => config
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

  function notice(key, warnings = []) {
    const ignored = warnings.length ? " " + t("modelForm.ignored", { paths: warnings.join(", ") }) : ""
    setStatus(t(key) + ignored)
  }

  function failParse({ error, detail, path }) {
    if (path?.endsWith(".baseUrl")) return setStatus(t("providers.config.error.base-url", { path }), true)
    if (error === "providers" && path && path !== "$.providers") {
      return setStatus(t("modelForm.invalid", { path }), true)
    }
    if (error === "opencode" && detail) {
      return setStatus(t("providers.config.error." + detail.code, { path: detail.path }), true)
    }
    const key = ERROR_KEYS[error]
    if (key) return setStatus((path && path !== "$" ? path + ": " : "") + t(key), true)
    setStatus(t("modelForm.invalid", { path: path || "$" }), true)
  }

  function provider() {
    return modelConfigProvider(config, providerSelect.value)
  }

  const models = id => entries.filter(entry => entry.providerId === id)
  const geminiModels = () => entries.filter(entry => entry.type === "gemini").map(entry => entry.apiId)

  function syncGeminiOptions() {
    const select = byId("gemini-model")
    if (!select) return
    const ids = geminiModels()
    for (const entry of [...select.options]) {
      if (entry.dataset.configModel && !ids.includes(entry.dataset.configModel)) entry.remove()
    }
    for (const model of entries.filter(entry => entry.type === "gemini")) {
      const existing = [...select.options].find(entry => entry.value === model.apiId)
      if (existing) {
        if (existing.dataset.configModel) existing.textContent = model.name
        continue
      }
      const created = option(model.apiId, model.name)
      created.dataset.configModel = model.apiId
      select.append(created)
    }
  }

  function select(providerId, id) {
    providerSelect.value = providerId
    modelList.replaceChildren(...models(providerId).map(model => option(model.id, model.name)))
    modelInput.value = id ?? provider()?.defaultModel ?? ""
  }

  function refresh() {
    if (doc.activeElement === modelInput) return
    const openAi = byId("translation-provider")?.value === "openai"
    const liveUrl = canonicalCredentialEndpoint(byId("llm-base-url")?.value)
    const liveModel = openAi ? byId("llm-model")?.value.trim() : byId("gemini-model")?.value
    const known = translationChoice({
      provider: openAi ? "openai" : "gemini", baseUrl: liveUrl, model: liveModel, llmModel: liveModel,
    }, entries, readPreferredModel())
    if (known) return select(known.providerId, known.id)
    const current = config.providers.find(entry => openAi
      ? entry.type === "openai" && canonicalCredentialEndpoint(entry.baseUrl) === liveUrl
      : entry.type === "gemini")
    select(current?.id ?? config.providers[0]?.id ?? "", current && liveModel || undefined)
  }

  function render() {
    providerSelect.replaceChildren(...config.providers.map(entry => option(entry.id, entry.label)))
    byId("model-config-source").textContent = t("settings.model.source." + source)
    syncGeminiOptions()
    const names = new Set(entries.map(model => model.apiId))
    byId("llm-model-list")?.replaceChildren(...Array.from(names, id => option(id, id)))
    form?.render()
    refresh()
  }

  // Invalid input and locale changes never replace either the catalogue or an in-progress JSON edit.
  function replaceConfig(next) {
    config = next
    entries = modelEntries(config)
    jsonArea.value = serializeModelConfig(config)
    render()
  }

  function commit(id, value) {
    const element = byId(id)
    if (!element || element.value === value) return
    element.value = value
    if (id === "gemini-model") {
      // The project-setting checkpoint starts on focus.
      element.dispatchEvent(new Event("focus"))
      element.dispatchEvent(new Event("input", { bubbles: true }))
    }
    element.dispatchEvent(new Event("change", { bubbles: true }))
  }

  function apply() {
    const entry = provider()
    const id = modelInput.value.trim()
    if (!entry) return setStatus(t("settings.model.notice.noProvider"), true)
    const choice = models(entry.id).find(model => model.id === id)
    commit("translation-provider", entry.type)
    if (entry.type === "openai") commit("llm-base-url", entry.baseUrl)
    if (id) commit(entry.type === "openai" ? "llm-model" : "gemini-model", choice?.apiId ?? id)
    select(entry.id, id)
    setStatus(t("modelForm.applied", { provider: entry.label, model: choice?.name || id || entry.label }))
    onApply(choice)
  }

  async function save(sourceText = jsonArea.value) {
    const parsed = parseModelConfig(sourceText)
    if (!parsed.ok) return failParse(parsed)
    const text = serializeModelConfig(parsed.config)
    try {
      if (desktop?.configWrite) {
        const answer = await desktop.configWrite(text)
        if (answer?.saved === false) return failParse(answer)
        source = "file"
      } else {
        storage.setItem(modelConfigStorageKey, text)
        source = "browser"
      }
    } catch (error) {
      return failParse({ error: error?.message?.includes("MODEL_CONFIG_TOO_LARGE") ? "tooLarge" : "storage" })
    }
    if (source === "file") {
      // A local mirror is optional when the file was saved successfully.
      try { storage?.setItem(modelConfigStorageKey, text) } catch {}
    }
    replaceConfig(parsed.config)
    if (parsed.preferredProvider) select(parsed.preferredProvider)
    notice("settings.model.notice.saved", parsed.warnings)
    status(t("settings.model.notice.saved"))
    onChange(config)
    return config
  }

  async function load(reloading = false) {
    let text
    let answer
    try {
      if (desktop?.configRead) {
        answer = await desktop.configRead()
        source = "file"
        text = answer?.text
      } else {
        text = storage?.getItem(modelConfigStorageKey)
        source = "browser"
      }
    } catch {
      return failParse({ error: "storage" })
    }
    if (answer?.tooLarge) return failParse({ error: "tooLarge" })
    if (answer?.error) return failParse(answer)
    const parsed = text == null ? { ok: true, config: defaultModelConfig() } : parseModelConfig(text)
    if (!parsed.ok) return failParse(parsed)
    replaceConfig(parsed.config)
    if (parsed.preferredProvider) select(parsed.preferredProvider)
    const warnings = answer?.warnings ?? parsed.warnings
    if (reloading || warnings?.length) notice("settings.model.notice.reloaded", warnings)
    if (reloading || desktop?.configRead) onChange(config)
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
      setTimeout(() => URL.revokeObjectURL(url), 0)
      notice("settings.model.notice.exported", parsed.warnings)
    } catch {
      failParse({ error: "storage" })
    }
  }

  async function importFile(file) {
    if (!file) return
    try {
      await save(await file.text())
    } catch {
      failParse({ error: "storage" })
    }
  }

  function reset() {
    replaceConfig(defaultModelConfig())
    setStatus(t("settings.model.notice.reset"))
    onChange(config)
  }

  const form = byId("model-form") && setupModelForm({ byId, t, option, readConfig, save, saveModelKey, select, setStatus })

  function openModelForm(edit = false) {
    byId("model-catalogue").open = true
    if (jsonArea.value !== serializeModelConfig(config)) {
      byId("model-config-advanced").open = true
      setStatus(t("modelForm.dirty"), true)
      jsonArea.focus()
      return
    }
    if (edit) form.open(provider(), modelInput.value.trim())
    else form.open()
  }

  providerSelect.onchange = () => select(providerSelect.value)
  if (form) {
    byId("model-config-add").onclick = () => openModelForm()
    byId("model-config-edit").onclick = () => openModelForm(true)
  }
  byId("model-config-apply").onclick = apply
  byId("model-config-save").onclick = () => save()
  byId("model-config-export").onclick = exportFile
  byId("model-config-reset").onclick = reset
  byId("model-config-import").onclick = () => byId("model-config-file").click()
  byId("model-config-reload").onclick = () => load(true)
  byId("model-config-file").onchange = (event) => {
    const file = event.target.files?.[0]
    event.target.value = ""
    return importFile(file)
  }

  void load().then(() => {
    if (!jsonArea.value) replaceConfig(config)
  })

  return {
    refresh,
    render,
    save,
    reload: () => load(true),
    openModelForm,
    choicesForEndpoint: baseUrl => modelsForEndpoint(config, baseUrl),
    geminiModels,
    config: readConfig,
    readConfig,
  }
}
