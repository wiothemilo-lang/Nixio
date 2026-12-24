// Hand-editable model/provider configuration ("model-config.json").
//
// The document lists the providers and the models each one offers; the sidebar fields stay the live
// selection, so this file is a catalogue the settings screen and the composer read from. It never
// holds an API key — keys stay in the OS vault, bound to the endpoint — so the file is safe to copy,
// commit or share.
//
// Shape (version 1):
//
//   {
//     "version": 1,
//     "providers": [
//       { "id": "ollama", "label": "Ollama", "type": "openai",
//         "baseUrl": "http://localhost:11434/v1",
//         "models": ["qwen2.5:7b", { "id": "hy-mt2-manga" }],
//         "defaultModel": "qwen2.5:7b" },
//       { "id": "gemini", "label": "Gemini", "type": "gemini",
//         "models": ["gemini-3.1-flash-lite"] }
//     ]
//   }
//
// `type: "gemini"` uses the fixed Gemini endpoint and only contributes extra model names. Every other
// type is the OpenAI-compatible transport and needs a base URL. Validation happens here, once, so the
// file editor, the file channel and the renderer all agree on what a usable document is.
import { parseProviderConfig } from "./custom-providers.js"
import { validateEndpointUrl } from "./provider-bridge.js"

export const modelConfigStorageKey = "khung-thoai-model-config"
export const modelConfigFileName = "model-config.json"
export const modelConfigVersion = 1
// Bounded like the other catalogues, so a runaway file cannot freeze a select element.
export const modelConfigProviderLimit = 16
export const modelConfigModelLimit = 40
const ID_MAX_LENGTH = 40
const LABEL_MAX_LENGTH = 48
const MODEL_MAX_LENGTH = 128

const DEFAULT_PROVIDERS = Object.freeze([
  Object.freeze({
    id: "gemini",
    label: "Gemini",
    type: "gemini",
    models: Object.freeze(["gemini-3.1-flash-lite", "gemini-3.5-flash-lite"]),
    defaultModel: "gemini-3.1-flash-lite",
  }),
  Object.freeze({
    id: "ollama",
    label: "Ollama (localhost)",
    type: "openai",
    baseUrl: "http://localhost:11434/v1",
    models: Object.freeze(["qwen2.5:7b"]),
    defaultModel: "qwen2.5:7b",
  }),
  Object.freeze({
    id: "lmstudio",
    label: "LM Studio (localhost)",
    type: "openai",
    baseUrl: "http://localhost:1234/v1",
    models: Object.freeze([]),
    defaultModel: "",
  }),
  Object.freeze({
    id: "openrouter",
    label: "OpenRouter",
    type: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    models: Object.freeze(["google/gemini-2.5-flash"]),
    defaultModel: "google/gemini-2.5-flash",
  }),
  Object.freeze({
    id: "openai",
    label: "OpenAI",
    type: "openai",
    baseUrl: "https://api.openai.com/v1",
    models: Object.freeze(["gpt-4o-mini"]),
    defaultModel: "gpt-4o-mini",
  }),
])

function clean(value, maxLength) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, maxLength)
}

// Provider ids end up in a select value and in the file, so they are restricted to a slug instead of
// accepting whatever label the user typed.
function slug(value) {
  return clean(value, ID_MAX_LENGTH)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, ID_MAX_LENGTH)
}

// A model entry is a plain string, or an object carrying it in `id`/`name`/`model` so a file written
// in the style of another editor still loads.
function readModels(raw) {
  if (!Array.isArray(raw)) return []
  const models = []
  for (const entry of raw) {
    const value = typeof entry === "string"
      ? entry
      : entry && typeof entry === "object"
        ? entry.id ?? entry.name ?? entry.model
        : ""
    const model = clean(value, MODEL_MAX_LENGTH)
    if (model && !models.includes(model)) models.push(model)
    if (models.length === modelConfigModelLimit) break
  }
  return models
}

export function emptyModelConfig() {
  return Object.freeze({ version: modelConfigVersion, providers: Object.freeze([]) })
}

// The shipped presets double as the documented example: the file a fresh install writes.
export function defaultModelConfig() {
  return Object.freeze({ version: modelConfigVersion, providers: DEFAULT_PROVIDERS })
}

function sanitizeProvider(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null
  const type = entry.type === "gemini" ? "gemini" : "openai"
  const id = slug(entry.id || entry.label || entry.name)
  const label = clean(entry.label ?? entry.name ?? id, LABEL_MAX_LENGTH)
  // A provider without an identity cannot be selected, and one that cannot be reached is worse than
  // an empty entry: a bad base URL drops the provider instead of failing on every call.
  if (!id || !label) return null
  let baseUrl = ""
  if (type === "openai") {
    try {
      baseUrl = validateEndpointUrl(entry.baseUrl)
    } catch {
      return null
    }
  }
  const models = readModels(entry.models)
  const wanted = clean(entry.defaultModel, MODEL_MAX_LENGTH)
  return Object.freeze({
    id,
    label,
    type,
    baseUrl,
    models: Object.freeze(models),
    defaultModel: models.includes(wanted) ? wanted : models[0] ?? "",
  })
}

// Reads a document defensively: a corrupted entry is dropped rather than failing the whole file, so
// one hand-editing mistake never locks the user out of every other provider.
export function sanitizeModelConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyModelConfig()
  const seen = new Set()
  const providers = []
  for (const entry of Array.isArray(raw.providers) ? raw.providers : []) {
    const provider = sanitizeProvider(entry)
    if (!provider || seen.has(provider.id)) continue
    seen.add(provider.id)
    providers.push(provider)
    if (providers.length === modelConfigProviderLimit) break
  }
  return Object.freeze({ version: modelConfigVersion, providers: Object.freeze(providers) })
}

// Parses text the user or a file supplied. `error` is a stable code the caller turns into a message,
// never a parser string, and the parsed document is already sanitized.
export function parseModelConfig(text) {
  const source = String(text ?? "").trim()
  if (!source) return { ok: false, error: "empty" }
  let raw
  try {
    raw = JSON.parse(source)
  } catch {
    return { ok: false, error: "syntax" }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "shape" }
  if (Object.hasOwn(raw, "provider") && !Object.hasOwn(raw, "providers")) {
    const imported = parseProviderConfig(source)
    if (!imported.ok) return { ok: false, error: "opencode", detail: imported.errors[0] }
    const config = sanitizeModelConfig({ providers: imported.providers.map((provider) => ({
      id: provider.id,
      label: provider.name,
      baseUrl: provider.baseUrl,
      models: provider.models.map((model) => model.modelId),
      defaultModel: imported.defaultModel?.providerId === provider.id ? imported.defaultModel.modelId : undefined,
    })) })
    if (!config.providers.length) return { ok: false, error: "providers" }
    return { ok: true, config, preferredProvider: imported.defaultModel?.providerId }
  }
  if (raw.version !== undefined && raw.version !== modelConfigVersion) return { ok: false, error: "version" }
  if (!Array.isArray(raw.providers)) return { ok: false, error: "shape" }
  const config = sanitizeModelConfig(raw)
  if (!config.providers.length) return { ok: false, error: "providers" }
  return { ok: true, config }
}

// Stable, review-friendly output: the file is rewritten through this, so a saved file never carries
// the dropped fields a hand edit left behind.
export function serializeModelConfig(config) {
  const providers = (config?.providers ?? []).map((provider) => ({
    id: provider.id,
    label: provider.label,
    type: provider.type,
    ...(provider.type === "openai" && { baseUrl: provider.baseUrl }),
    models: [...provider.models],
    ...(provider.defaultModel && { defaultModel: provider.defaultModel }),
  }))
  return JSON.stringify({ version: modelConfigVersion, providers }, null, 2) + "\n"
}

export function modelConfigProvider(config, id) {
  return (config?.providers ?? []).find((provider) => provider.id === id) ?? null
}

// Models offered by the provider that owns this base URL, used by the composer picker.
export function modelsForEndpoint(config, baseUrl) {
  const provider = (config?.providers ?? []).find((entry) => entry.type === "openai" && entry.baseUrl === baseUrl)
  return provider ? [...provider.models] : []
}

// Every model name in the document, for datalists that must also match a hand-typed endpoint.
export function allModelNames(config) {
  const names = []
  for (const provider of config?.providers ?? []) {
    for (const model of provider.models) if (!names.includes(model)) names.push(model)
  }
  return names
}

// Dataset flag on a picker option whose model the local catalogue does not list. A project saved on
// another machine can still point at such a model: the option keeps the id as its value so a re-save
// writes the same string back, and request senders refuse it until the user picks a listed model.
// Pickers opt into keeping unlisted values with the data-keep-unlisted-value attribute.
export const unavailableModelFlag = "unavailableModel"

// The model id a picker would send right now when its selected option is marked unavailable, or
// null when the selection is a listed model (or no option matches the current value).
export function selectedUnavailableModel(select) {
  const selected = [...(select?.options ?? [])].find((option) => option.value === select?.value)
  return selected?.dataset?.[unavailableModelFlag] ? selected.value : null
}
