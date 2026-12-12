// Import the declarative subset of OpenCode. Never load an adapter, interpolate a
// secret, or forward settings, headers or request bodies from a configuration.
import { canonicalCredentialEndpoint } from "./credential-settings.js"

export const customProviderLimit = 16
export const customModelLimit = 40
export const providerConfigMaxChars = 64 * 1024

const PROVIDER_ID_PATTERN = /^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9_])?$/
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/
const SUPPORTED_NPM = new Set(["@ai-sdk/openai-compatible", "@ai-sdk/openai"])
const SECRET_KEYS = new Set([
  "apikey", "key", "token", "accesstoken", "refreshtoken", "secret", "clientsecret", "password",
  "authorization", "header", "headers", "credentials", "xapikey", "apitoken", "bearertoken", "privatekey",
])
const SECRET_REFERENCE = /\{\s*(?:env|file)\s*:|\$\{[A-Za-z_][A-Za-z0-9_]*\}/i
const EFFORTS = ["low", "medium", "high"]
const FLAGS = ["toolCalling", "vision", "streaming"]
const LIMITS = ["context", "output"]
export const modelFields = Object.freeze(["id", "name", "apiId", ...FLAGS, ...LIMITS, "variants", "defaultVariant"])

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

const codes = PROVIDER_CONFIG_CODES
export const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)

export function validText(value, max = 128) {
  return typeof value === "string" && value.length > 0 && value.length <= max &&
    value === value.trim() && !CONTROL_CHARACTERS.test(value) && !SECRET_REFERENCE.test(value)
}

// Check even fields the importer would otherwise discard, including nested arrays.
export function configSecurityError(value, path = "$", depth = 0) {
  if (depth > 48) return { code: codes.SHAPE, path }
  if (typeof value === "string" && SECRET_REFERENCE.test(value)) return { code: codes.SECRET, path }
  if (!value || typeof value !== "object") return null
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_REFERENCE.test(key)) return { code: codes.SECRET, path }
    const next = path + (Array.isArray(value) ? "[" + key + "]" : "." + key)
    if (SECRET_KEYS.has(key.toLowerCase().replace(/[_-]/g, ""))) return { code: codes.SECRET, path: next }
    const error = configSecurityError(child, next, depth + 1)
    if (error) return error
  }
  return null
}

export function warnIgnored(warnings, entry, path, allowed) {
  for (const key of Object.keys(entry)) if (!allowed.includes(key)) warnings.push(path + "." + key)
}

export function invalidModelField(model) {
  if (!validText(model.id)) return "id"
  for (const key of ["name", "apiId"]) if (key in model && !validText(model[key])) return key
  for (const key of FLAGS) if (key in model && typeof model[key] !== "boolean") return key
  for (const key of LIMITS) if (key in model && (!Number.isSafeInteger(model[key]) || model[key] < 1)) return key
  if (model.output > model.context) return "output"
  if ("variants" in model) {
    if (!Array.isArray(model.variants)) return "variants"
    const index = model.variants.findIndex((v, i, all) => !EFFORTS.includes(v) || all.indexOf(v) !== i)
    if (index !== -1) return "variants[" + index + "]"
  }
  if ("defaultVariant" in model && !model.variants?.includes(model.defaultVariant)) return "defaultVariant"
  return null
}

function readVariants(model, reasoning, path, warnings) {
  const variants = []
  function add(level, field) {
    if (!EFFORTS.includes(level)) warnings.push(field)
    else if (!variants.includes(level)) variants.push(level)
  }
  if (reasoning === false || reasoning?.supported === false) {
    if (model.variants !== undefined) warnings.push(path + ".variants")
    return variants
  }
  if (Array.isArray(reasoning?.effort)) {
    reasoning.effort.forEach((level, i) => add(level, path + ".capabilities.reasoning.effort[" + i + "]"))
  }
  // Older OpenCode uses a map; current versions use [{ id, settings }].
  for (const [key, variant] of Object.entries(model.variants ?? {})) {
    const list = Array.isArray(model.variants)
    const field = path + ".variants" + (list ? "[" + key + "]" : "." + key)
    if (typeof variant === "string" && list) {
      add(variant, field)
      continue
    }
    if (!isRecord(variant) || variant.disabled === true) {
      warnings.push(field)
      continue
    }
    warnIgnored(warnings, variant, field, ["id", "settings", "reasoningEffort", "disabled"])
    if (isRecord(variant.settings)) warnIgnored(warnings, variant.settings, field + ".settings", ["reasoningEffort"])
    add(variant.settings?.reasoningEffort ?? variant.reasoningEffort ?? (list ? variant.id : key), field)
  }
  return model.variants !== undefined || reasoning?.effort !== undefined ? variants : undefined
}

function importModel(id, raw, path, warnings) {
  const invalid = (field, code = codes.SHAPE) => ({ error: { code, path: field ? path + "." + field : path } })
  if (!validText(id)) return invalid("", codes.MODEL_ID)
  if (!isRecord(raw)) return invalid("")
  warnIgnored(warnings, raw, path, [
    "id", "modelID", "name", "tool_call", "streaming", "modalities", "capabilities", "limit", "variants",
    "settings", "options", "defaultVariant",
  ])
  for (const [section, fields] of Object.entries({
    capabilities: ["tools", "input", "reasoning", "streaming"],
    modalities: ["input"],
    limit: LIMITS,
    settings: ["reasoningEffort"],
    options: ["reasoningEffort"],
  })) {
    if (raw[section] === undefined) continue
    if (!isRecord(raw[section])) return invalid(section)
    warnIgnored(warnings, raw[section], path + "." + section, fields)
  }
  const caps = raw.capabilities
  const reasoning = caps?.reasoning
  if (isRecord(reasoning)) {
    warnIgnored(warnings, reasoning, path + ".capabilities.reasoning", ["supported", "effort"])
    if ("supported" in reasoning && typeof reasoning.supported !== "boolean") return invalid("capabilities.reasoning.supported")
    if ("effort" in reasoning && !Array.isArray(reasoning.effort)) return invalid("capabilities.reasoning.effort")
  } else if (reasoning !== undefined && typeof reasoning !== "boolean") return invalid("capabilities.reasoning")
  if (raw.variants !== undefined && !isRecord(raw.variants) && !Array.isArray(raw.variants)) return invalid("variants")
  const model = { id }
  const paths = {}
  function map(key, field, value) {
    if (value === undefined) return
    paths[key] = field
    model[key] = value
  }
  map("name", "name", raw.name)
  if ("modelID" in raw) map("apiId", "modelID", raw.modelID)
  else map("apiId", "id", raw.id)
  if (caps?.tools !== undefined) map("toolCalling", "capabilities.tools", caps.tools)
  else map("toolCalling", "tool_call", raw.tool_call)
  if (caps?.streaming !== undefined) map("streaming", "capabilities.streaming", caps.streaming)
  else map("streaming", "streaming", raw.streaming)
  const inputField = caps?.input !== undefined ? "capabilities" : "modalities"
  const input = raw[inputField]?.input
  if (input !== undefined) {
    if (!Array.isArray(input) || input.some(item => typeof item !== "string")) return invalid(inputField + ".input")
    model.vision = input.includes("image")
  }
  for (const key of LIMITS) map(key, "limit." + key, raw.limit?.[key])
  const variants = readVariants(raw, reasoning, path, warnings)
  if (variants) model.variants = Object.freeze(variants)
  const settings = raw.settings ?? raw.options
  if (raw.defaultVariant !== undefined) map("defaultVariant", "defaultVariant", raw.defaultVariant)
  else if (settings?.reasoningEffort !== undefined) {
    const field = (raw.settings ? "settings" : "options") + ".reasoningEffort"
    const level = settings.reasoningEffort
    if (EFFORTS.includes(level) && (!variants || variants.includes(level))) {
      model.variants ??= Object.freeze([level])
      model.defaultVariant = level
    } else warnings.push(path + "." + field)
  }
  const field = invalidModelField(model)
  if (field) return invalid(paths[field] ?? field, field === "apiId" ? codes.MODEL_ID : codes.SHAPE)
  return { model }
}

export function parseProviderConfig(source) {
  const warnings = []
  const fail = (code, path = "$") => ({ ok: false, errors: [{ code, path }], warnings })
  let config = source
  if (typeof source === "string") {
    if (source.length > providerConfigMaxChars) return fail(codes.TOO_LARGE)
    try {
      config = JSON.parse(source.trim() || "{}")
    } catch {
      return fail(codes.JSON)
    }
  }
  if (!isRecord(config)) return fail(codes.SHAPE)
  const unsafe = configSecurityError(config)
  if (unsafe) return fail(unsafe.code, unsafe.path)
  const current = Object.hasOwn(config, "providers")
  const root = current ? "providers" : "provider"
  const section = current ? "settings" : "options"
  const path = "$." + root
  if (current && "provider" in config) return fail(codes.SHAPE, "$.provider")
  if (root in config && !isRecord(config[root])) return fail(codes.SHAPE, path)
  warnIgnored(warnings, config, "$", ["$schema", root, "model"])
  const entries = Object.entries(config[root] ?? {})
  if (entries.length > customProviderLimit) return fail(codes.TOO_MANY_PROVIDERS, path)
  const providers = []
  const models = []
  for (const [id, entry] of entries) {
    const fullPath = path + "." + id
    if (!PROVIDER_ID_PATTERN.test(id)) return fail(codes.PROVIDER_ID, fullPath)
    if (!isRecord(entry)) return fail(codes.SHAPE, fullPath)
    warnIgnored(warnings, entry, fullPath, ["name", "npm", "package", section, "models"])
    if ("npm" in entry && !SUPPORTED_NPM.has(entry.npm)) return fail(codes.NPM, fullPath + ".npm")
    if ("package" in entry && entry.package !== "@opencode/ai/providers/openai-compatible" && !SUPPORTED_NPM.has(entry.package)) {
      return fail(codes.NPM, fullPath + ".package")
    }
    const options = entry[section]
    if (options !== undefined && !isRecord(options)) return fail(codes.SHAPE, fullPath + "." + section)
    const field = options && "baseUrl" in options && !("baseURL" in options) ? "baseUrl" : "baseURL"
    const baseUrl = canonicalCredentialEndpoint(options?.[field])
    if (!baseUrl) return fail(codes.BASE_URL, fullPath + "." + section + "." + field)
    warnIgnored(warnings, options, fullPath + "." + section, [field])
    const modelEntries = isRecord(entry.models) ? Object.entries(entry.models) : []
    if (!modelEntries.length) return fail(codes.NO_MODELS, fullPath + ".models")
    if (modelEntries.length > customModelLimit) return fail(codes.TOO_MANY_MODELS, fullPath + ".models")
    const name = entry.name === undefined ? id : entry.name
    if (!validText(name, 48)) return fail(codes.SHAPE, fullPath + ".name")
    const providerModels = []
    for (const [modelId, raw] of modelEntries) {
      const result = importModel(modelId, raw, fullPath + ".models." + modelId, warnings)
      if (result.error) return fail(result.error.code, result.error.path)
      const { name: modelName = modelId, apiId = modelId, id: alias, ...metadata } = result.model
      const record = Object.freeze({
        ref: id + "/" + alias, providerId: id, providerName: name, modelId: alias,
        modelName, apiId, baseUrl, ...metadata,
      })
      providerModels.push(record)
      models.push(record)
    }
    providers.push(Object.freeze({ id, name, baseUrl, models: Object.freeze(providerModels) }))
  }
  const defaultModel = models.find(model => model.ref === config.model) ?? null
  if (config.model !== undefined && !defaultModel) return fail(codes.DEFAULT_MODEL, "$.model")
  return { ok: true, providers: Object.freeze(providers), models: Object.freeze(models), defaultModel, warnings }
}
