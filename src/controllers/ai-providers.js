// Sign in with ChatGPT is desktop only; tokens stay in main.
import { CHATGPT_USAGE_URL } from "../provider-registry.js"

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

export function setupAiProviders({ byId, t, onChange, desktop = globalThis.khungThoaiDesktop }) {
  const api = chatGptApi(desktop)
  let revision = 0
  let refreshRevision = 0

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
    delete select.dataset.saved
    for (const model of models) {
      const option = document.createElement("option")
      option.value = model.slug
      option.textContent = model.name
      select.append(option)
    }
    select.value = models.some((model) => model.slug === current) ? current : models[0]?.slug ?? ""
  }

  async function refreshChatGptModels(request, current = () => request === revision) {
    try {
      const models = await api.chatgptModels()
      if (!current()) return
      renderChatGptModels(models)
      onChange?.()
    } catch (error) {
      const status = await safeStatus()
      if (!current()) return
      renderChatGptModels([])
      renderChatGpt(status, chatGptError(error))
      onChange?.()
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
    const request = revision
    const refresh = ++refreshRevision
    const current = () => request === revision && refresh === refreshRevision
    const status = await safeStatus()
    if (!current()) return null
    renderChatGpt(status)
    if (status?.signedIn && status.planUsage) await refreshChatGptModels(request, current)
    else if (!status?.pending && byId("chatgpt-model").value) {
      renderChatGptModels([])
      onChange?.()
    }
    return status
  }

  async function signIn() {
    if (!api) return
    const request = ++revision
    renderChatGpt({ pending: true })
    try {
      const status = await api.chatgptSignIn()
      if (request !== revision) return
      const completed = ++revision
      // The one-time confirmation the SIWC UX guidelines ask for after the first plan sign-in.
      renderChatGpt(status, status.firstPlanUse ? t("providers.chatgpt.welcome") : "")
      if (status.planUsage) await refreshChatGptModels(completed)
      else {
        renderChatGptModels([])
        onChange?.()
      }
    } catch (error) {
      const status = await safeStatus()
      if (request === revision) {
        revision++
        renderChatGpt(status, chatGptError(error))
      }
    }
  }

  async function signOut() {
    if (!api) return
    const request = ++revision
    try {
      const result = await api.chatgptSignOut()
      if (request !== revision) return
      revision++
      renderChatGptModels([])
      renderChatGpt(result, result.revoked ? t("providers.chatgpt.signedOutDone") : t("providers.chatgpt.revokeUnconfirmed"))
      onChange?.()
    } catch (error) {
      const status = await safeStatus()
      if (request === revision) {
        revision++
        renderChatGpt(status, chatGptError(error))
      }
    }
  }

  byId("chatgpt-sign-in").onclick = () => signIn()
  byId("chatgpt-cancel").onclick = () => { if (api) void api.chatgptCancel().catch(() => {}) }
  byId("chatgpt-sign-out").onclick = () => signOut()
  byId("chatgpt-manage-usage").onclick = () => {
    if (typeof desktop?.openExternal === "function") void desktop.openExternal(CHATGPT_USAGE_URL).catch(() => {})
    else globalThis.open?.(CHATGPT_USAGE_URL, "_blank", "noopener")
  }

  return { refreshChatGpt }
}
