import { modelEntries } from "./model-config.js"
import { supportedEfforts } from "./reasoning-effort.js"
import { canonicalCredentialEndpoint } from "./credential-settings.js"

const fields = Object.freeze({ gemini: "model", openai: "llmModel", anthropic: "anthropicModel", chatgpt: "chatgptModel" })

export function sameModel(left, right) {
  return Boolean(left && right && left.providerId === right.providerId && left.id === right.id)
}

export function catalogueChoices(config, byId) {
  const entries = config ? [...modelEntries(config)] : []
  for (const [type, providerLabel] of [["gemini", "Gemini"], ["anthropic", "Anthropic"], ["chatgpt", "ChatGPT"]]) {
    for (const option of byId(type + "-model")?.options ?? []) {
      const id = option.value
      if (!id || entries.some(entry => entry.type === type && entry.apiId === id)) continue
      // A gateway named "anthropic" must not shadow a first-party choice.
      const providerId = type === "gemini" && !entries.some(entry => entry.providerId === type && entry.type !== type) ? type : "@" + type
      entries.push({ providerId, providerLabel, id, name: option.textContent || id, apiId: id, type })
    }
  }
  return entries.map(entry => ({
    ...entry,
    efforts: supportedEfforts(entry.type, entry.apiId, entry),
  }))
}

export function translationChoice(settings, choices, preferred) {
  const type = settings.provider
  const apiId = settings[fields[type]]
  const matches = choices.filter(entry => entry.type === type && entry.apiId === apiId &&
    (type !== "openai" || canonicalCredentialEndpoint(entry.baseUrl) === canonicalCredentialEndpoint(settings.baseUrl)))
  return matches.find(entry => sameModel(entry, preferred)) ?? matches[0]
}

// UI identity is always the pair (providerId, id). Only apiId belongs on the wire.
export function settingsForModel(base, choice, choices, effort = "") {
  const type = choice?.type ?? base.provider
  const settings = { ...base, provider: type, effort }
  delete settings.modelMetadata
  delete settings.modelMetadataById
  if (choice) {
    settings[fields[type]] = choice.apiId
    if (type === "openai") settings.baseUrl = choice.baseUrl
    settings.modelMetadata = choice
  }
  if (type === "gemini" && settings.model === "auto") {
    settings.modelMetadataById = Object.fromEntries(choices.filter(entry => entry.type === type)
      .map(entry => [entry.apiId, entry]))
  }
  return settings
}
