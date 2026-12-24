import assert from "node:assert/strict"
import test from "node:test"
import { setupSettingsModels } from "../src/controllers/settings-models.js"
import { EditHistory } from "../src/history.js"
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
  const listeners = new Map()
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
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(handler)
    },
    dispatchEvent(event) {
      events.push(event.type)
      for (const handler of listeners.get(event.type) ?? []) handler(event)
      return true
    },
    click() { },
  }
  return node
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function setup({ storage = memoryStorage(), desktop = null, t = (key, params) => (params ? key + " " + JSON.stringify(params) : key) } = {}) {
  const ids = new Map()
  for (const id of [
    "model-config-provider", "model-config-model", "model-config-model-list", "model-config-json",
    "model-config-status", "model-config-source", "translation-provider", "llm-base-url", "llm-model",
    "llm-model-list", "gemini-model", "direction", "model-config-apply", "model-config-save", "model-config-export",
    "model-config-import", "model-config-reload", "model-config-reset", "model-config-file",
  ]) ids.set(id, element())
  const byId = (id) => ids.get(id) ?? null
  byId("gemini-model").options = [
    Object.assign(element("option"), { value: "auto", textContent: "Tự động" }),
    Object.assign(element("option"), { value: "gemini-3.1-flash-lite", textContent: "3.1 Flash-Lite" }),
  ]
  byId("translation-provider").value = "gemini"
  byId("llm-base-url").value = "http://localhost:11434/v1"
  const doc = { createElement: (tag) => element(tag), activeElement: null }
  const applied = []
  const controller = setupSettingsModels({ byId, t, doc, storage, desktop, onApply: () => applied.push(true) })
  return { byId, controller, storage, applied, doc }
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
  assert.equal(byId("model-config-status").textContent, "settings.model.notice.applied {\"provider\":\"Ollama (localhost)\",\"model\":\"llama3\"}")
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

test("applying a catalog gemini model checkpoints the old value so undo and redo move only the model", async () => {
  const { byId } = setup()
  await settle()
  // Wire the project settings exactly like src/main.js does: focus snapshots the live values,
  // input marks the project dirty, and change checkpoints the snapshot when the value moved.
  const history = new EditHistory()
  const dirty = []
  const ids = ["direction", "gemini-model"]
  const live = () => ({ pages: [], settings: Object.fromEntries(ids.map((id) => [id, byId(id).value])) })
  for (const id of ids) {
    const field = byId(id)
    let before
    field.addEventListener("focus", () => { before = live() })
    field.addEventListener("input", () => { dirty.push(id) })
    field.addEventListener("change", () => {
      if (before && before.settings[id] !== field.value) {
        history.record(before, { label: `Đổi cài đặt ${id}`, kind: "settings" })
      }
      before = live()
    })
  }
  const restore = (snapshot) => { for (const id of ids) byId(id).value = snapshot.settings[id] }

  byId("direction").value = "ltr"
  byId("gemini-model").value = "auto"

  // An unrelated edit first, through the same events a user would fire on the sidebar.
  const direction = byId("direction")
  direction.dispatchEvent(new Event("focus"))
  direction.value = "rtl"
  direction.dispatchEvent(new Event("input", { bubbles: true }))
  direction.dispatchEvent(new Event("change", { bubbles: true }))
  assert.equal(history.past.length, 1)

  // Apply a catalog model.
  byId("model-config-provider").value = "gemini"
  byId("model-config-provider").onchange()
  byId("model-config-model").value = "gemini-3.5-flash-lite"
  byId("model-config-apply").onclick()

  assert.equal(byId("gemini-model").value, "gemini-3.5-flash-lite")
  assert.deepEqual(dirty, ["direction", "gemini-model"])
  assert.equal(history.past.length, 2, "the model change must record its own checkpoint")

  // Undo reverts only the model; the unrelated edit survives.
  restore(history.undo(live()))
  assert.equal(byId("gemini-model").value, "auto")
  assert.equal(byId("direction").value, "rtl")

  // Redo restores the applied model.
  restore(history.redo(live()))
  assert.equal(byId("gemini-model").value, "gemini-3.5-flash-lite")
  assert.equal(byId("direction").value, "rtl")
  assert.equal(history.past.length, 2)

  // Re-applying the value the field already holds records nothing.
  byId("model-config-model").value = "gemini-3.5-flash-lite"
  byId("model-config-apply").onclick()
  assert.equal(history.past.length, 2)

  // Focusing the field and leaving the value untouched records nothing either.
  byId("gemini-model").dispatchEvent(new Event("focus"))
  byId("gemini-model").dispatchEvent(new Event("change", { bubbles: true }))
  assert.equal(history.past.length, 2)
})

test("a web save reports failure when localStorage refuses the write and keeps the typed text", async () => {
  let stored = null
  let refuse = true
  const storage = {
    getItem: () => stored,
    setItem: (key, value) => {
      if (refuse) throw new Error("QuotaExceededError")
      stored = String(value)
    },
  }
  const { byId, controller } = setup({ storage })
  await settle()
  const typed = configText([{ id: "Extra", label: " extra ", baseUrl: "http://localhost:9/v1", models: ["m"] }])
  byId("model-config-json").value = typed
  await byId("model-config-save").onclick()

  assert.equal(byId("model-config-status").textContent, "settings.model.error.storage")
  assert.equal(byId("model-config-status").dataset.error, "true")
  assert.equal(stored, null, "nothing was persisted")
  assert.equal(byId("model-config-json").value, typed, "the typed text stays for a retry")
  assert.equal(controller.config().providers.some((entry) => entry.id === "extra"), false, "the previous catalogue stays active")

  // Once storage accepts writes again, the same text saves without retyping.
  refuse = false
  await byId("model-config-save").onclick()
  assert.equal(byId("model-config-status").textContent, "settings.model.notice.saved")
  assert.equal(byId("model-config-status").dataset.error, "false")
  assert.equal(JSON.parse(stored).providers.at(-1).id, "extra")
})

test("a desktop reload whose file read is denied keeps the error readable and the previous catalogue", async () => {
  let text = configText()
  let denied = false
  const desktop = {
    configRead: async () => {
      if (denied) throw new Error("MODEL_CONFIG_WRITE_FAILED")
      return { text }
    },
    configWrite: async () => ({ saved: true }),
  }
  const { byId, controller } = setup({ desktop })
  await settle()
  assert.deepEqual(byId("model-config-provider").options.map((option) => option.value), ["gemini", "ollama"])

  denied = true
  await byId("model-config-reload").onclick()
  assert.equal(byId("model-config-status").textContent, "settings.model.error.storage")
  assert.equal(byId("model-config-status").dataset.error, "true")
  // The previous valid catalogue stays active and rendered, so the section never blanks.
  assert.deepEqual(controller.config().providers.map((entry) => entry.id), ["gemini", "ollama"])
  assert.deepEqual(byId("model-config-provider").options.map((option) => option.value), ["gemini", "ollama"])

  // The cause is fixed: the next reload succeeds and says so.
  denied = false
  text = configText([{ id: "handmade", label: "Handmade", baseUrl: "http://localhost:7/v1", models: ["m"] }])
  await byId("model-config-reload").onclick()
  assert.equal(byId("model-config-status").textContent, "settings.model.notice.reloaded")
  assert.ok(byId("model-config-provider").options.some((option) => option.value === "handmade"))
})

test("a desktop reload of an invalid file keeps the parse error instead of reporting a reload", async () => {
  let text = configText()
  const desktop = { configRead: async () => ({ text }), configWrite: async () => ({ saved: true }) }
  const { byId, controller } = setup({ desktop })
  await settle()

  text = "{ providers: [] }"
  await byId("model-config-reload").onclick()
  assert.equal(byId("model-config-status").textContent, "settings.model.error.syntax")
  assert.equal(byId("model-config-status").dataset.error, "true")
  assert.deepEqual(controller.config().providers.map((entry) => entry.id), ["gemini", "ollama"])
  assert.deepEqual(byId("model-config-provider").options.map((option) => option.value), ["gemini", "ollama"])

  text = configText([{ id: "fixed", label: "Fixed", baseUrl: "http://localhost:5/v1", models: ["m"] }])
  await byId("model-config-reload").onclick()
  assert.equal(byId("model-config-status").textContent, "settings.model.notice.reloaded")
  assert.ok(byId("model-config-provider").options.some((option) => option.value === "fixed"))
})

test("a desktop save still succeeds when the optional browser cache copy fails", async () => {
  const writes = []
  const desktop = {
    configRead: async () => ({ text: configText() }),
    configWrite: async (text) => { writes.push(text); return { saved: true } },
  }
  const storage = memoryStorage()
  storage.setItem = () => { throw new Error("QuotaExceededError") }
  const { byId, controller } = setup({ desktop, storage })
  await settle()
  byId("model-config-json").value = configText([{ id: "Extra", label: " extra ", baseUrl: "http://localhost:9/v1", models: ["m"] }])
  await byId("model-config-save").onclick()

  assert.equal(writes.length, 1, "the authoritative file write happened")
  assert.equal(byId("model-config-status").textContent, "settings.model.notice.saved")
  assert.equal(byId("model-config-status").dataset.error, "false")
  assert.equal(controller.config().providers.at(-1).id, "extra")
})

test("a desktop write refused for a reason other than size reports the storage error", async () => {
  const desktop = {
    configRead: async () => ({ text: configText() }),
    configWrite: async () => { throw new Error("MODEL_CONFIG_WRITE_FAILED") },
  }
  const { byId, controller } = setup({ desktop })
  await settle()
  const typed = configText([{ id: "Extra", label: " extra ", baseUrl: "http://localhost:9/v1", models: ["m"] }])
  byId("model-config-json").value = typed
  await byId("model-config-save").onclick()

  assert.equal(byId("model-config-status").textContent, "settings.model.error.storage")
  assert.equal(byId("model-config-status").dataset.error, "true")
  assert.equal(byId("model-config-json").value, typed, "the typed text stays for a retry")
  assert.equal(controller.config().providers.some((entry) => entry.id === "extra"), false)
})
