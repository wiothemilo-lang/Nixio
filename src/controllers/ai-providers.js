// Settings wiring for the AI providers that are not a plain key + Base URL pair: Sign in with ChatGPT
// (desktop only, tokens stay in main) and the user's own OpenCode-style provider config.

import {
  PROVIDER_CONFIG_CODES,
  loadProviderConfigText,
  parseProviderConfig,
  saveProviderConfigText,
} from "../custom-providers.js"
import { CHATGPT_USAGE_URL } from "../provider-registry.js"

export const CUSTOM_PRESET_PREFIX = "custom:"

export const PROVIDER_CONFIG_EXAMPLE = JSON.stringify({
  provider: {
    openrouter: {
      npm: "@ai-sdk/openai-compatible",
      name: "OpenRouter",
      options: { baseURL: "https://openrouter.ai/api/v1" },
      models: {
        "deepseek/deepseek-v4.1-flash": { name: "DeepSeek V4.1 Flash" },
        "moonshotai/kimi-k3": { name: "Kimi K3" },
      },
    },
    ollama: {
      npm: "@ai-sdk/openai-compatible",
      name: "Ollama",
      options: { baseURL: "http://localhost:11434/v1" },
      models: { "qwen2.5:7b": { name: "Qwen 2.5 7B" } },
    },
  },
  model: "openrouter/deepseek/deepseek-v4.1-flash",
}, null, 2)

const knownChatGptCodes = new Set([
  "CHATGPT_NOT_SIGNED_IN",
  "CHATGPT_PLAN_DISABLED",
  "CHATGPT_REAUTH",
  "CHATGPT_BUSY",
  "CHATGPT_CANCELLED",
  "CHATGPT_DENIED",
  "CHATGPT_TIMEOUT",
  "CHATGPT_PORT",
  "CHATGPT_REGISTRATION",
  "CHATGPT_ID_TOKEN",
  "CHATGPT_ACCOUNT_MISMATCH",
  "CHATGPT_STORAGE",
  "CHATGPT_NETWORK",
])

function chatGptApi(desktop) {
  return desktop && typeof desktop.chatgptStatus === "function" && typeof desktop.chatgptSignIn === "function"
    ? desktop
    : null
}

export function setupAiProviders({ byId, t, onChange, desktop = globalThis.khungThoaiDesktop, storage = globalThis.localStorage }) {
  const api = chatGptApi(desktop)
  let customModels = []

  // --- Sign in with ChatGPT ----------------------------------------------------------------------

  function chatGptError(error) {
    const code = String(error?.message || "")
    return t(knownChatGptCodes.has(code) ? "providers.chatgpt.error." + code : "providers.chatgpt.error.CHATGPT_FAILED")
  }

  function renderChatGpt(status, message = "") {
    const signedIn = status?.signedIn === true
    const line = byId("chatgpt-account")
    if (!api) line.textContent = t("providers.chatgpt.desktopOnly")
    else if (message) line.textContent = message
    else if (status?.pending) line.textContent = t("providers.chatgpt.waiting")
    else if (signedIn && !status.planUsage) line.textContent = t("providers.chatgpt.planOff", { email: status.email || "ChatGPT" })
    else if (signedIn) line.textContent = t("providers.chatgpt.signedIn", { email: status.email || "ChatGPT" })
    else if (status?.needsSignIn) line.textContent = t("providers.chatgpt.error.CHATGPT_REAUTH")
    else line.textContent = t("providers.chatgpt.signedOut")
    byId("chatgpt-sign-in").hidden = !api || (signedIn && status.planUsage)
    byId("chatgpt-sign-in").disabled = Boolean(status?.pending)
    byId("chatgpt-cancel").hidden = !status?.pending
    byId("chatgpt-sign-out").hidden = !signedIn
    byId("chatgpt-usage").hidden = !(signedIn && status.planUsage)
  }

  function renderChatGptModels(models) {
    const select = byId("chatgpt-model")
    const current = select.value || select.dataset.saved || ""
    select.replaceChildren()
    const list = [...models]
    // A saved choice stays visible until the account's own list says otherwise.
    if (current && !list.some((model) => model.slug === current)) list.unshift({ slug: current, name: current })
    for (const model of list) {
      const option = document.createElement("option")
      option.value = model.slug
      option.textContent = model.name
      select.append(option)
    }
    if (current) select.value = current
  }

  async function refreshChatGptModels() {
    if (!api) return
    try {
      renderChatGptModels(await api.chatgptModels())
    } catch (error) {
      renderChatGpt(await safeStatus(), chatGptError(error))
    }
  }

  async function safeStatus() {
    try { return await api.chatgptStatus() } catch { return null }
  }

  async function refreshChatGpt() {
    if (!api) {
      renderChatGpt(null)
      return null
    }
    const status = await safeStatus()
    renderChatGpt(status)
    if (status?.signedIn && status.planUsage) await refreshChatGptModels()
    return status
  }

  async function signIn() {
    if (!api) return
    renderChatGpt({ pending: true })
    try {
      const status = await api.chatgptSignIn()
      // The one-time confirmation the SIWC UX guidelines ask for after the first plan sign-in.
      renderChatGpt(status, status.firstPlanUse ? t("providers.chatgpt.welcome") : "")
      if (status.planUsage) await refreshChatGptModels()
      onChange?.()
    } catch (error) {
      renderChatGpt(await safeStatus(), chatGptError(error))
    }
  }

  async function signOut() {
    if (!api) return
    try {
      const result = await api.chatgptSignOut()
      renderChatGpt(result, result.revoked ? t("providers.chatgpt.signedOutDone") : t("providers.chatgpt.revokeUnconfirmed"))
      onChange?.()
    } catch (error) {
      renderChatGpt(await safeStatus(), chatGptError(error))
    }
  }

  byId("chatgpt-sign-in").onclick = () => signIn()
  byId("chatgpt-cancel").onclick = () => { if (api) void api.chatgptCancel().catch(() => {}) }
  byId("chatgpt-sign-out").onclick = () => signOut()
  byId("chatgpt-manage-usage").onclick = () => {
    if (typeof desktop?.openExternal === "function") void desktop.openExternal(CHATGPT_USAGE_URL).catch(() => {})
    else globalThis.open?.(CHATGPT_USAGE_URL, "_blank", "noopener")
  }

  // --- OpenCode-style provider config --------------------------------------------------------------

  function configErrorText(errors) {
    const first = errors[0]
    const known = Object.values(PROVIDER_CONFIG_CODES).includes(first?.code)
    return t(known ? "providers.config.error." + first.code : "providers.config.error.shape", { path: first?.path ?? "$" })
  }

  function renderCustomPresets() {
    const select = byId("llm-preset")
    select.querySelector("optgroup[data-custom]")?.remove()
    if (!customModels.length) return
    const group = document.createElement("optgroup")
    group.dataset.custom = "true"
    group.label = t("providers.config.group")
    for (const model of customModels) {
      const option = document.createElement("option")
      option.value = CUSTOM_PRESET_PREFIX + model.ref
      option.textContent = model.providerName + " · " + model.modelName
      group.append(option)
    }
    select.append(group)
  }

  function applyConfig(text, { persist }) {
    const parsed = persist ? saveProviderConfigText(text, storage) : parseProviderConfig(text)
    const status = byId("provider-config-status")
    if (!parsed.ok) {
      status.textContent = configErrorText(parsed.errors)
      status.dataset.error = "true"
      return null
    }
    customModels = [...parsed.models]
    renderCustomPresets()
    status.textContent = t("providers.config.applied", { providers: parsed.providers.length, models: parsed.models.length })
    status.dataset.error = "false"
    return parsed
  }

  byId("provider-config").value = loadProviderConfigText(storage)
  applyConfig(byId("provider-config").value, { persist: false })
  if (!byId("provider-config").value) byId("provider-config-status").textContent = ""

  byId("provider-config-example").onclick = () => {
    byId("provider-config").value = PROVIDER_CONFIG_EXAMPLE
  }

  return {
    refreshChatGpt,
    // Called by the settings controller when the user applies the JSON; returns the default model.
    applyProviderConfig() {
      return applyConfig(byId("provider-config").value, { persist: true })?.defaultModel ?? null
    },
    customModel(presetValue) {
      if (typeof presetValue !== "string" || !presetValue.startsWith(CUSTOM_PRESET_PREFIX)) return null
      const ref = presetValue.slice(CUSTOM_PRESET_PREFIX.length)
      return customModels.find((model) => model.ref === ref) ?? null
    },
  }
}
