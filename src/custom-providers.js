// User-defined model providers, in a subset of OpenCode's `opencode.json` provider format:
//
//   {
//     "provider": {
//       "openrouter": {
//         "npm": "@ai-sdk/openai-compatible",
//         "name": "OpenRouter",
//         "options": { "baseURL": "https://openrouter.ai/api/v1" },
//         "models": { "deepseek/deepseek-v4.1-flash": { "name": "DeepSeek V4.1 Flash" } }
//       }
//     },
//     "model": "openrouter/deepseek/deepseek-v4.1-flash"
//   }
//
// Every entry runs through the existing OpenAI-compatible transport, so a key stays bound to the
// entry's base URL in the OS vault. The config itself is not secret and lives in localStorage; any
// field that looks like a credential is refused instead of stored.

import { canonicalCredentialEndpoint } from "./credential-settings.js"

export const PROVIDER_CONFIG_STORAGE_KEY = "khung-thoai-provider-config"
export const customProviderLimit = 24
export const customModelLimit = 64
export const providerConfigMaxChars = 64 * 1024

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/
const MODEL_ID_MAX = 128
const NAME_MAX = 80
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/
// OpenCode's adapters that speak the OpenAI chat-completions wire format.
const SUPPORTED_NPM = new Set(["@ai-sdk/openai-compatible", "@ai-sdk/openai"])
const SECRET_KEYS = new Set(["apikey", "api_key", "key", "token", "secret", "password", "authorization", "headers"])

export const PROVIDER_CONFIG_CODES = Object.freeze({
  JSON: "json",
  TOO_LARGE: "too-large",
  SHAPE: "shape",
  PROVIDER_ID: "provider-id",
  TOO_MANY_PROVIDERS: "too-many-providers",
  NPM: "unsupported-npm",
  BASE_URL: "base-url",
  SECRET: "secret-in-config",
  NO_MODELS: "no-models",
  TOO_MANY_MODELS: "too-many-models",
  MODEL_ID: "model-id",
  DEFAULT_MODEL: "default-model",
})

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)

function cleanName(value, fallback) {
  if (typeof value !== "string") return fallback
  const trimmed = value.trim()
  if (!trimmed || CONTROL_CHARACTERS.test(trimmed)) return fallback
  return trimmed.slice(0, NAME_MAX)
}

function findSecretKey(value, path) {
  if (!isObject(value)) return null
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEYS.has(key.toLowerCase())) return path + "." + key
    const nested = findSecretKey(child, path + "." + key)
    if (nested) return nested
  }
  return null
}

// Returns either { ok: true, providers, models, defaultModel } or { ok: false, errors }. Errors carry
// a code and a JSON path, never a value, so a pasted key cannot be echoed back on screen.
export function parseProviderConfig(source) {
  let config = source
  if (typeof source === "string") {
    if (source.length > providerConfigMaxChars) return { ok: false, errors: [{ code: PROVIDER_CONFIG_CODES.TOO_LARGE, path: "$" }] }
    if (!source.trim()) return { ok: true, providers: [], models: [], defaultModel: null }
    try {
      config = JSON.parse(source)
    } catch {
      return { ok: false, errors: [{ code: PROVIDER_CONFIG_CODES.JSON, path: "$" }] }
    }
  }
  if (!isObject(config)) return { ok: false, errors: [{ code: PROVIDER_CONFIG_CODES.SHAPE, path: "$" }] }
  const errors = []
  const providers = []
  const models = []
  const section = config.provider ?? {}
  if (!isObject(section)) return { ok: false, errors: [{ code: PROVIDER_CONFIG_CODES.SHAPE, path: "$.provider" }] }
  const entries = Object.entries(section)
  if (entries.length > customProviderLimit) errors.push({ code: PROVIDER_CONFIG_CODES.TOO_MANY_PROVIDERS, path: "$.provider" })
  for (const [id, entry] of entries.slice(0, customProviderLimit)) {
    const path = "$.provider." + id
    if (!PROVIDER_ID_PATTERN.test(id)) {
      errors.push({ code: PROVIDER_CONFIG_CODES.PROVIDER_ID, path })
      continue
    }
    if (!isObject(entry)) {
      errors.push({ code: PROVIDER_CONFIG_CODES.SHAPE, path })
      continue
    }
    const secretPath = findSecretKey(entry, path)
    if (secretPath) {
      errors.push({ code: PROVIDER_CONFIG_CODES.SECRET, path: secretPath })
      continue
    }
    if (entry.npm !== undefined && !SUPPORTED_NPM.has(entry.npm)) {
      errors.push({ code: PROVIDER_CONFIG_CODES.NPM, path: path + ".npm" })
      continue
    }
    const baseUrl = canonicalCredentialEndpoint(entry.options?.baseURL ?? entry.options?.baseUrl ?? "")
    if (!baseUrl) {
      errors.push({ code: PROVIDER_CONFIG_CODES.BASE_URL, path: path + ".options.baseURL" })
      continue
    }
    const modelEntries = isObject(entry.models) ? Object.entries(entry.models) : []
    if (!modelEntries.length) {
      errors.push({ code: PROVIDER_CONFIG_CODES.NO_MODELS, path: path + ".models" })
      continue
    }
    if (modelEntries.length > customModelLimit) errors.push({ code: PROVIDER_CONFIG_CODES.TOO_MANY_MODELS, path: path + ".models" })
    const name = cleanName(entry.name, id)
    const providerModels = []
    for (const [modelId, model] of modelEntries.slice(0, customModelLimit)) {
      if (!modelId.trim() || modelId.length > MODEL_ID_MAX || CONTROL_CHARACTERS.test(modelId) || modelId !== modelId.trim()) {
        errors.push({ code: PROVIDER_CONFIG_CODES.MODEL_ID, path: path + ".models" })
        continue
      }
      const record = Object.freeze({
        ref: id + "/" + modelId,
        providerId: id,
        providerName: name,
        modelId,
        modelName: cleanName(isObject(model) ? model.name : undefined, modelId),
        baseUrl,
      })
      providerModels.push(record)
      models.push(record)
    }
    providers.push(Object.freeze({ id, name, baseUrl, models: Object.freeze(providerModels) }))
  }
  let defaultModel = null
  if (config.model !== undefined) {
    defaultModel = models.find((model) => model.ref === config.model) ?? null
    if (!defaultModel) errors.push({ code: PROVIDER_CONFIG_CODES.DEFAULT_MODEL, path: "$.model" })
  }
  if (errors.length) return { ok: false, errors }
  return { ok: true, providers: Object.freeze(providers), models: Object.freeze(models), defaultModel }
}

export function loadProviderConfigText(storage = globalThis.localStorage) {
  try {
    const text = storage?.getItem(PROVIDER_CONFIG_STORAGE_KEY)
    return typeof text === "string" ? text : ""
  } catch {
    return ""
  }
}

// Only a config that parses cleanly is persisted, so storage never holds a refused credential.
export function saveProviderConfigText(text, storage = globalThis.localStorage) {
  const parsed = parseProviderConfig(text)
  if (!parsed.ok) return parsed
  try {
    if (String(text).trim()) storage?.setItem(PROVIDER_CONFIG_STORAGE_KEY, String(text))
    else storage?.removeItem(PROVIDER_CONFIG_STORAGE_KEY)
  } catch {
    // Private browsing: the config still applies for this session.
  }
  return parsed
}
