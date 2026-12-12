import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { setupSettingsModels } from "../src/controllers/settings-models.js"
import { modelConfigStorageKey, serializeModelConfig } from "../src/model-config.js"

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    snapshot: () => Object.fromEntries(map),
  }
}

function element(tag = "div") {
  const events = []
  const node = {
    tagName: tag.toUpperCase(),
    value: "",
    textContent: "",
    hidden: false,
    dataset: {},
    options: [],
    files: [],
    events,
    append(...nodes) { node.options.push(...nodes) },
    replaceChildren(...nodes) { node.options = [...nodes] },
    remove() { node.removed = true },
    dispatchEvent(event) { events.push(event.type); return true },
    click() { },
    focus() { events.push("focused") },
  }
  return node
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function setup({ saveModelKey, onChange, storage = memoryStorage(), desktop = null, t = (key, params) => (params ? key + " " + JSON.stringify(params) : key) } = {}) {
  const ids = new Map()
  for (const id of [
    "model-config-provider", "model-config-model", "model-config-model-list", "model-config-json",
    "model-config-status", "model-config-source", "translation-provider", "llm-base-url", "llm-model",
    "llm-model-list", "gemini-model", "model-config-apply", "model-config-save", "model-config-export",
    "model-config-import", "model-config-reload", "model-config-reset", "model-config-file",
  ]) ids.set(id, element())
  const markup = readFileSync(new URL("../index.html", import.meta.url), "utf8")
  for (const [, id] of markup.matchAll(/id="(model-(?:form|config|catalogue)[^"]*)"/g)) {
    if (!ids.has(id)) ids.set(id, element())
  }
  ids.get("model-form").hidden = true
  const byId = (id) => ids.get(id) ?? null
  byId("gemini-model").options = [
    Object.assign(element("option"), { value: "auto", textContent: "Tự động" }),
    Object.assign(element("option"), { value: "gemini-3.1-flash-lite", textContent: "3.1 Flash-Lite" }),
  ]
  byId("translation-provider").value = "gemini"
  byId("llm-base-url").value = "http://localhost:11434/v1"
  const doc = { createElement: (tag) => element(tag), activeElement: null }
  const applied = []
  const choices = []
  const controller = setupSettingsModels({
    byId, t, doc, storage, desktop, saveModelKey, onChange,
    onApply: choice => { applied.push(true); choices.push(choice) },
  })
  const submit = () => byId("model-form").onsubmit({ preventDefault() {} })
  return { byId, controller, storage, applied, doc, choices, submit }
}

const configText = (extra = []) => JSON.stringify({
  version: 1,
  providers: [
    { id: "gemini", label: "Gemini", type: "gemini", models: ["gemini-3.1-flash-lite", "gemini-9-preview"] },
    { id: "ollama", label: "Ollama", type: "openai", baseUrl: "http://localhost:11434/v1", models: ["qwen2.5:7b", "llama3"], defaultModel: "llama3" },
    ...extra,
  ],
})

test("the catalogue is read from the desktop file and rendered with its source", async () => {
  const desktop = { configRead: async () => ({ text: configText() }), configWrite: async () => ({ saved: true }) }
  const { byId } = setup({ desktop })
  await settle()
  assert.deepEqual(byId("model-config-provider").options.map((option) => option.value), ["gemini", "ollama"])
  assert.equal(byId("model-config-json").value.startsWith("{\n  \"version\": 1"), true)
  assert.equal(byId("model-config-source").textContent, "settings.model.source.file")
  assert.deepEqual(byId("gemini-model").options.map((option) => option.value), [
    "auto", "gemini-3.1-flash-lite", "gemini-9-preview",
  ])
})

test("a corrupt file keeps the built-in catalogue and explains the failure", async () => {
  const desktop = { configRead: async () => ({ text: "{ providers: [] }" }), configWrite: async () => ({ saved: true }) }
  const { byId } = setup({ desktop })
  await settle()
  assert.equal(byId("model-config-status").textContent, "settings.model.error.syntax")
  assert.equal(byId("model-config-status").dataset.error, "true")
  assert.ok(byId("model-config-provider").options.length > 1, "the defaults stay usable")
})

test("applying a provider writes the sidebar fields the translation controller and agent read", async () => {
  const { byId, applied } = setup()
  await settle()
  byId("model-config-provider").value = "ollama"
  byId("model-config-provider").onchange()
  byId("model-config-model").value = "llama3"
  byId("model-config-apply").onclick()

  assert.equal(byId("translation-provider").value, "openai")
  assert.equal(byId("llm-base-url").value, "http://localhost:11434/v1")
  assert.equal(byId("llm-model").value, "llama3")
  assert.equal(byId("model-config-status").textContent, "modelForm.applied {\"provider\":\"Ollama (localhost)\",\"model\":\"llama3\"}")
  assert.deepEqual(applied, [true])
})

test("applying a gemini model records the project-setting change exactly like the sidebar would", async () => {
  const { byId } = setup()
  await settle()
  byId("translation-provider").value = "openai"
  byId("model-config-provider").value = "gemini"
  byId("model-config-provider").onchange()
  byId("model-config-model").value = "gemini-3.5-flash-lite"
  byId("model-config-apply").onclick()

  assert.equal(byId("translation-provider").value, "gemini")
  assert.deepEqual(byId("gemini-model").events, ["focus", "input", "change"])
  assert.equal(byId("gemini-model").value, "gemini-3.5-flash-lite")
})

test("an invalid document is refused before anything is written", async () => {
  const writes = []
  const desktop = { configRead: async () => ({ text: configText() }), configWrite: async (text) => { writes.push(text); return { saved: true } } }
  const { byId, storage } = setup({ desktop })
  await settle()
  byId("model-config-json").value = "{ nope }"
  await byId("model-config-save").onclick()

  assert.equal(writes.length, 0)
  assert.equal(storage.getItem(modelConfigStorageKey), null)
  assert.equal(byId("model-config-status").textContent, "settings.model.error.syntax")
})

test("saving writes the canonical document to the file and mirrors it for the browser", async () => {
  const writes = []
  const desktop = { configRead: async () => ({ text: configText() }), configWrite: async (text) => { writes.push(text); return { saved: true } } }
  const { byId, storage } = setup({ desktop })
  await settle()
  byId("model-config-json").value = configText([{ id: "Extra", label: " extra ", baseUrl: "http://localhost:9/v1", models: ["m"] }])
  await byId("model-config-save").onclick()

  assert.equal(writes.length, 1)
  assert.equal(JSON.parse(writes[0]).providers.at(-1).id, "extra")
  assert.equal(storage.getItem(modelConfigStorageKey), writes[0])
  assert.equal(byId("model-config-status").textContent, "settings.model.notice.saved")
  assert.equal(byId("model-config-json").value, writes[0])
})

test("a refused file write reports the size error and keeps the old file", async () => {
  const desktop = {
    configRead: async () => ({ text: configText() }),
    configWrite: async () => { throw new Error("MODEL_CONFIG_TOO_LARGE") },
  }
  const { byId, storage } = setup({ desktop })
  await settle()
  await byId("model-config-save").onclick()
  assert.equal(byId("model-config-status").textContent, "settings.model.error.tooLarge")
  assert.equal(storage.getItem(modelConfigStorageKey), null)
})

test("importing a file fills the editor and saves it", async () => {
  const writes = []
  const desktop = { configRead: async () => ({ text: configText() }), configWrite: async (text) => { writes.push(text); return { saved: true } } }
  const { byId } = setup({ desktop })
  await settle()
  const file = new Blob([configText()])
  file.text = () => Promise.resolve(configText())
  await byId("model-config-file").onchange({ target: { files: [file] } })
  await settle()
  assert.equal(writes.length, 1)
  assert.equal(byId("model-config-status").textContent, "settings.model.notice.saved")
})

test("restoring defaults reloads the shipped presets without writing until saved", async () => {
  const writes = []
  const desktop = { configRead: async () => ({ text: configText() }), configWrite: async (text) => { writes.push(text); return { saved: true } } }
  const { byId } = setup({ desktop })
  await settle()
  byId("model-config-reset").onclick()
  assert.equal(writes.length, 0)
  assert.equal(byId("model-config-status").textContent, "settings.model.notice.reset")
  assert.ok(byId("model-config-provider").options.some((option) => option.value === "openrouter"))
})

test("the picker mirrors the live endpoint and never overwrites a field being typed in", async () => {
  const { byId, doc } = setup()
  await settle()
  byId("translation-provider").value = "openai"
  byId("llm-model").value = "llama3"
  byId("model-config-model").value = "stale"
  doc.activeElement = null
  const { refresh } = setupMirror({ byId, doc })
  refresh()
  assert.equal(byId("model-config-provider").value, "ollama")
  assert.equal(byId("model-config-model").value, "llama3")

  byId("model-config-model").value = "typed"
  doc.activeElement = byId("model-config-model")
  refresh()
  assert.equal(byId("model-config-model").value, "typed")
})

// The mirror test needs the real controller; the helper above only proves the field rule.
function setupMirror({ byId, doc }) {
  const controller = setupSettingsModels({ byId, t: (key) => key, doc, storage: memoryStorage() })
  return controller
}

test("reloading picks up a hand edit made outside the app", async () => {
  let text = configText()
  const desktop = { configRead: async () => ({ text }), configWrite: async () => ({ saved: true }) }
  const { byId } = setup({ desktop })
  await settle()
  text = configText([{ id: "handmade", label: "Handmade", baseUrl: "http://localhost:7/v1", models: ["m"] }])
  await byId("model-config-reload").onclick()
  assert.ok(byId("model-config-provider").options.some((option) => option.value === "handmade"))
  assert.equal(byId("model-config-status").textContent, "settings.model.notice.reloaded")
})

test("endpoint models are offered to the composer picker", async () => {
  const storage = memoryStorage({ [modelConfigStorageKey]: configText() })
  const { controller } = setup({ storage })
  await settle()
  assert.deepEqual(controller.choicesForEndpoint("http://localhost:11434/v1"), ["qwen2.5:7b", "llama3"])
  assert.deepEqual(controller.choicesForEndpoint("http://localhost:1/v1"), [])
  assert.deepEqual(controller.geminiModels(), ["gemini-3.1-flash-lite", "gemini-9-preview"])
  assert.equal(serializeModelConfig(controller.config()).includes("version"), true)
})

test("OpenCode import selects the requested model and never saves rejected credentials", async () => {
  const { byId, storage } = setup()
  await settle()
  const json = byId("model-config-json")
  const document = {
    provider: { sample: { options: { baseURL: "https://models.example/v1" }, models: { a: {}, b: {} } } },
    model: "sample/b",
  }
  json.value = JSON.stringify(document)
  await byId("model-config-save").onclick()
  assert.equal(byId("model-config-provider").value, "sample")
  assert.equal(byId("model-config-model").value, "b")
  byId("model-config-apply").onclick()
  assert.equal(byId("llm-base-url").value, "https://models.example/v1")
  assert.equal(byId("llm-model").value, "b")
  const saved = storage.getItem(modelConfigStorageKey)
  document.provider.sample.options.apiKey = "not-a-real-key"
  const file = { text: async () => JSON.stringify(document) }
  await byId("model-config-file").onchange({ target: { files: [file] } })
  assert.equal(storage.getItem(modelConfigStorageKey), saved)
  assert.equal(json.value, saved)
  assert.match(byId("model-config-status").textContent, /^providers\.config\.error\.secret-in-config.*options\.apiKey/)
})

test("the form adds an alias, persists metadata without a key and applies only its API ID to Translation", async () => {
  const keys = []
  const { controller, byId, storage, submit, choices } = setup({
    saveModelKey: async (provider, key) => {
      assert.equal(byId("model-form-key").value, "")
      keys.push([provider.type, provider.baseUrl, key])
      return { ok: true }
    },
    onChange: () => {},
  })
  controller.openModelForm()
  assert.equal(byId("model-catalogue").open, true)
  assert.equal(byId("model-form").hidden, false)
  assert.deepEqual(byId("model-form-url").events, ["focused"])
  byId("model-form-url").value = "https://gateway.example/v1"
  byId("model-form-url").onchange()
  byId("model-form-provider-id").value = "gateway"
  byId("model-form-label").value = "My Gateway"
  byId("model-form-id").value = "local/name"
  byId("model-form-apiId").value = "vendor/model-name"
  byId("model-form-name").value = "My alias"
  byId("model-form-toolCalling").value = "false"
  byId("model-form-vision").value = "false"
  byId("model-form-streaming").value = "true"
  byId("model-form-context").value = "8000"
  byId("model-form-output").value = "1500"
  byId("model-form-key").value = "fixture-only"
  byId("model-form-custom").checked = true
  byId("model-form-low").checked = true
  byId("model-form-high").checked = true
  byId("model-form-high").onchange()
  assert.deepEqual(byId("model-form-defaultVariant").options.map(item => item.value), ["", "low", "high"])
  byId("model-form-defaultVariant").value = "low"
  await submit()

  assert.deepEqual(keys, [["openai", "https://gateway.example/v1", "fixture-only"]])
  assert.equal(byId("model-form").hidden, true)
  assert.equal(byId("translation-provider").value, "gemini")
  const saved = storage.getItem(modelConfigStorageKey)
  assert.doesNotMatch(saved, /fixture-only/)
  assert.equal(byId("model-config-json").value, saved)
  const entry = setup({ storage }).controller.readConfig().providers.at(-1)
  assert.equal(entry.defaultModel, "local/name")
  assert.deepEqual(entry.models, [{
    id: "local/name", apiId: "vendor/model-name", name: "My alias",
    toolCalling: false, vision: false, streaming: true, context: 8000, output: 1500,
    variants: ["low", "high"], defaultVariant: "low",
  }])
  byId("model-config-apply").onclick()
  assert.equal(byId("llm-model").value, "vendor/model-name")
  assert.equal(choices.at(-1).providerId, "gateway")
  controller.refresh()
  assert.equal(byId("model-config-model").value, "local/name")
  byId("model-config-edit").onclick()
  assert.equal(byId("model-form-name").value, "My alias")
  assert.equal(byId("model-form-defaultVariant").value, "low")
  byId("model-form-label").value = "Renamed"
  byId("model-form-id").value = "new/alias"
  byId("model-form-low").checked = false
  byId("model-form-high").checked = false
  byId("model-form-low").onchange()
  assert.equal(byId("model-form-defaultVariant").value, "")
  await submit()
  const edited = controller.readConfig().providers.at(-1)
  assert.equal(edited.label, "Renamed")
  assert.equal(edited.defaultModel, "new/alias")
  assert.deepEqual(edited.models[0].variants, [])
  assert.equal(edited.models[0].apiId, "vendor/model-name")
  assert.equal(keys.length, 1)
})

test("adding to an existing provider preserves its other models and clears a draft key on endpoint changes", async () => {
  const { controller, byId, submit } = setup()
  byId("model-config-add").onclick()
  byId("model-form-key").value = "fixture-only"
  byId("model-form-provider").value = "ollama"
  byId("model-form-provider").onchange()
  assert.equal(byId("model-form-key").value, "")
  byId("model-form-key").value = "fixture-only"
  byId("model-form-url").oninput()
  assert.equal(byId("model-form-key").value, "")
  byId("model-form-id").value = "qwen2.5:7b"
  await submit()
  assert.equal(byId("model-config-status").textContent, "modelForm.duplicateModel")
  byId("model-form-id").value = "vendor/second"
  await submit()
  const provider = controller.readConfig().providers.find(entry => entry.id === "ollama")
  assert.equal(provider.defaultModel, "qwen2.5:7b")
  assert.deepEqual(controller.choicesForEndpoint(provider.baseUrl), ["qwen2.5:7b", "vendor/second"])
})

test("a rejected form write never saves the key and a rejected reload keeps the last good catalogue", async () => {
  let text = configText()
  const keys = []
  const desktop = { configRead: async () => ({ text }), configWrite: async () => { throw new Error("disk") } }
  const { controller, byId, submit } = setup({ desktop, saveModelKey: async (...args) => keys.push(args) })
  await settle()
  const before = controller.readConfig()
  controller.openModelForm()
  byId("model-form-id").value = "alias"
  byId("model-form-provider-id").value = "other"
  byId("model-form-url").value = "https://example.com/v1"
  byId("model-form-key").value = "fixture-only"
  await submit()
  assert.equal(byId("model-config-status").textContent, "settings.model.error.storage")
  assert.deepEqual(keys, [])
  assert.equal(byId("model-form-key").value, "")
  byId("model-form-cancel").onclick()
  text = "{ broken"
  await controller.reload()
  assert.equal(byId("model-config-status").textContent, "settings.model.error.syntax")
  assert.equal(controller.readConfig(), before)
})

test("invalid JSON stays editable across locale changes and cannot be silently overwritten by the form", async () => {
  const { controller, byId } = setup()
  const json = byId("model-config-json")
  json.value = "{ draft"
  controller.render()
  controller.openModelForm()
  assert.equal(json.value, "{ draft")
  assert.equal(byId("model-config-status").textContent, "modelForm.dirty")
  assert.equal(byId("model-form").hidden, true)
  assert.equal(byId("model-config-advanced").open, true)
})
