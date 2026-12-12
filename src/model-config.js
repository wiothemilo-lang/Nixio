// Nixio v1 keeps plain model IDs alongside optional per-model metadata. The
// catalogue stores only declarative fields; credentials are bound separately.
import {
  configSecurityError,
  customModelLimit,
  customProviderLimit,
  invalidModelField,
  isRecord,
  modelFields,
  parseProviderConfig,
  providerConfigMaxChars,
  validText,
  warnIgnored,
} from "./custom-providers.js"
import { canonicalCredentialEndpoint } from "./credential-settings.js"

export const modelConfigStorageKey = "khung-thoai-model-config"
export const modelConfigFileName = "model-config.json"
export const modelConfigVersion = 1
export const modelConfigProviderLimit = customProviderLimit
export const modelConfigModelLimit = customModelLimit
const ID_MAX_LENGTH = 40
const LABEL_MAX_LENGTH = 48
const PROVIDER_FIELDS = ["id", "label", "name", "type", "baseUrl", "models", "defaultModel"]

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
  if (typeof value !== "string") return ""
  return value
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

export function emptyModelConfig() {
  return Object.freeze({ version: modelConfigVersion, providers: Object.freeze([]) })
}

export function defaultModelConfig() {
  return Object.freeze({ version: modelConfigVersion, providers: DEFAULT_PROVIDERS })
}

function modelId(model) {
  return typeof model === "string" ? model : model.id
}

function readModel(entry, path, warnings) {
  if (typeof entry === "string") return validText(entry) ? { model: entry } : { path }
  if (!isRecord(entry)) return { path }
  // A v1 object may use name or model as its only identifier.
  const id = entry.id ?? entry.name ?? entry.model
  warnIgnored(warnings, entry, path, [...modelFields, "model"])
  const model = { id }
  for (const key of modelFields) {
    if (key === "name" && !("id" in entry)) continue
    if (Object.hasOwn(entry, key)) model[key] = entry[key]
  }
  const field = invalidModelField(model)
  if (field) return { path: path + "." + field }
  if (model.variants) model.variants = Object.freeze([...model.variants])
  return { model: Object.keys(model).length === 1 ? id : Object.freeze(model) }
}

function readProvider(entry, path, warnings, strict) {
  const invalid = field => ({ path: path + "." + field })
  if (!isRecord(entry)) return { path }
  warnIgnored(warnings, entry, path, PROVIDER_FIELDS)
  const type = entry.type === undefined ? "openai" : entry.type
  if (type !== "gemini" && type !== "openai") return invalid("type")
  const id = slug(entry.id || entry.label || entry.name)
  if (!id || (strict && entry.id !== undefined && (!validText(entry.id, ID_MAX_LENGTH) || id !== entry.id.toLowerCase()))) {
    return invalid("id")
  }
  const name = entry.label ?? entry.name ?? id
  const label = typeof name === "string" && validText(name.trim(), LABEL_MAX_LENGTH) ? name.trim() : strict ? "" : clean(name, LABEL_MAX_LENGTH)
  if (!validText(label, LABEL_MAX_LENGTH)) return invalid("label")
  const baseUrl = type === "gemini" ? "" : canonicalCredentialEndpoint(entry.baseUrl)
  if (baseUrl === null) return invalid("baseUrl")
  if (type === "gemini" && entry.baseUrl) warnings.push(path + ".baseUrl")
  if (entry.models !== undefined && !Array.isArray(entry.models)) return invalid("models")
  const raw = entry.models ?? []
  if (strict && raw.length > modelConfigModelLimit) return invalid("models")
  const models = []
  const ids = new Set()
  for (const [index, value] of raw.entries()) {
    const modelPath = path + ".models[" + index + "]"
    const parsed = readModel(value, modelPath, warnings)
    if (parsed.path || ids.has(modelId(parsed.model))) {
      if (strict) return { path: parsed.path ?? modelPath }
      continue
    }
    ids.add(modelId(parsed.model))
    models.push(parsed.model)
    if (models.length === modelConfigModelLimit) break
  }
  let defaultModel = entry.defaultModel
  if (!ids.has(defaultModel)) {
    if (strict && defaultModel !== undefined && defaultModel !== "") return invalid("defaultModel")
    defaultModel = models.length ? modelId(models[0]) : ""
  }
  return { provider: Object.freeze({ id, label, type, baseUrl, models: Object.freeze(models), defaultModel }) }
}

// Explicit imports are atomic: one invalid provider must not replace a good
// catalogue. The defensive v1 sanitizer can still recover individual entries.
function readCatalogue(raw, strict) {
  const warnings = []
  const providers = []
  const failed = path => ({ ok: false, error: "providers", path, warnings })
  warnIgnored(warnings, raw, "$", ["version", "providers", "preferredProvider", "$schema"])
  if (strict && (!raw.providers.length || raw.providers.length > modelConfigProviderLimit)) return failed("$.providers")
  for (const [index, value] of raw.providers.entries()) {
    const path = "$.providers[" + index + "]"
    const parsed = readProvider(value, path, warnings, strict)
    if (parsed.path || providers.some(provider => provider.id === parsed.provider.id)) {
      if (strict) return failed(parsed.path ?? path + ".id")
      continue
    }
    providers.push(parsed.provider)
    if (providers.length === modelConfigProviderLimit) break
  }
  const config = { version: modelConfigVersion, providers: Object.freeze(providers) }
  if (providers.some(provider => provider.id === raw.preferredProvider)) config.preferredProvider = raw.preferredProvider
  else if (strict && raw.preferredProvider !== undefined) return failed("$.preferredProvider")
  return { ok: true, config: Object.freeze(config), warnings, ...(config.preferredProvider && { preferredProvider: config.preferredProvider }) }
}

export function sanitizeModelConfig(raw) {
  if (!isRecord(raw) || !Array.isArray(raw.providers) || configSecurityError(raw)) return emptyModelConfig()
  return readCatalogue(raw, false).config
}

function importOpenCode(raw) {
  const imported = parseProviderConfig(raw)
  const { warnings } = imported
  if (!imported.ok) {
    const [detail] = imported.errors
    return { ok: false, error: "opencode", detail, path: detail.path, warnings }
  }
  if (!imported.providers.length) return { ok: false, error: "providers", path: raw.providers ? "$.providers" : "$.provider", warnings }
  const preferredProvider = imported.defaultModel?.providerId
  const providers = imported.providers.map(provider => ({
    id: provider.id,
    label: provider.name,
    baseUrl: provider.baseUrl,
    models: provider.models.map(record => {
      const model = { id: record.modelId }
      if (record.modelName !== record.modelId) model.name = record.modelName
      for (const key of modelFields) {
        if (key === "apiId" && record.apiId === record.modelId) continue
        if (key in record) model[key] = record[key]
      }
      return model
    }),
    defaultModel: preferredProvider === provider.id ? imported.defaultModel.modelId : undefined,
  }))
  const parsed = readCatalogue({ providers, preferredProvider }, true)
  return { ...parsed, warnings: [...warnings, ...parsed.warnings] }
}

export function parseModelConfig(text) {
  const source = String(text ?? "").trim()
  const fail = (error, path = "$") => ({ ok: false, error, path, warnings: [] })
  if (!source) return fail("empty")
  let raw
  try {
    raw = JSON.parse(source)
  } catch {
    return fail("syntax")
  }
  if (!isRecord(raw)) return fail("shape")
  if (isRecord(raw.providers) || ("provider" in raw && !("providers" in raw))) {
    if (source.length > providerConfigMaxChars) {
      return { ...fail("opencode"), detail: { code: "too-large", path: "$" } }
    }
    return importOpenCode(raw)
  }
  if (raw.version !== undefined && raw.version !== modelConfigVersion) return fail("version", "$.version")
  if (!Array.isArray(raw.providers)) return fail("shape", "$.providers")
  if ("provider" in raw) return fail("shape", "$.provider")
  const unsafe = configSecurityError(raw)
  if (unsafe) return { ...fail("opencode", unsafe.path), detail: unsafe }
  return readCatalogue(raw, true)
}

export function serializeModelConfig(config) {
  const clean = sanitizeModelConfig(config)
  const providers = clean.providers.map(({ type, baseUrl, defaultModel, id, label, models }) => ({
    id,
    label,
    type,
    ...(type === "openai" && { baseUrl }),
    models,
    ...(defaultModel && { defaultModel }),
  }))
  return JSON.stringify({ ...clean, providers }, null, 2) + "\n"
}

export function modelConfigProvider(config, id) {
  return (config?.providers ?? []).find(provider => provider.id === id) ?? null
}

// Internal identity is the pair (providerId, id). Neither component is
// reconstructed by splitting a display label or an upstream model ID.
export function modelEntries(config) {
  return (config?.providers ?? []).flatMap(provider => provider.models.map(model => {
    const id = modelId(model)
    return {
      providerId: provider.id,
      providerLabel: provider.label,
      type: provider.type,
      baseUrl: provider.baseUrl ?? "",
      id,
      name: id,
      apiId: id,
      ...(typeof model === "object" && model),
    }
  }))
}

export function modelsForEndpoint(config, baseUrl) {
  const url = canonicalCredentialEndpoint(baseUrl)
  return modelEntries(config).filter(model => model.type === "openai" && model.baseUrl === url).map(model => model.apiId)
}

export function allModelNames(config) {
  return [...new Set(modelEntries(config).map(model => model.apiId))]
}
