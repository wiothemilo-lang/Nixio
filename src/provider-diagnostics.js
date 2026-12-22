// E14: Model/provider safety & usage examiner.
// Local-only diagnostics by default (zero network calls), explicit user-approved test hook,
// blocks unavailable custom/imported models across ALL execution routes (#225), and distinguishes
// actual vs estimated tokens/cost and reserved pending spend without ever exposing secrets.

import { resolveContextLimit } from "./agent-context.js"
import { selectedUnavailableModel } from "./model-config.js"
import { providerRegistry } from "./provider-registry.js"
import { supportsReasoningEffort } from "./reasoning-effort.js"

const MAX_OUTPUT_ESTIMATES = Object.freeze({
  gemini: 8192,
  anthropic: 8192,
  chatgpt: 16384,
  openai: 8192,
})

export function examineProviderSafety({
  settings = {},
  credentialStatus = null,
  usageTotals = null,
  budgetLimitUsd = 0,
  reservedUsd = 0,
  modelSelectElement = null,
  registry = providerRegistry,
} = {}) {
  const provider = registry.resolve(settings)
  const providerId = provider.id
  const models = provider.models.resolve(settings)
  const activeModel = models[0] || ""
  const unavailableModel = modelSelectElement
    ? selectedUnavailableModel(modelSelectElement)
    : (settings.modelUnavailable ? activeModel : null)

  const requiresKey = providerId === "gemini" || providerId === "anthropic"
  const isLocalOpenAi = providerId === "openai" && /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(String(settings.baseUrl ?? ""))
  const authState = providerId === "chatgpt"
    ? (credentialStatus?.signedIn ? "oauth-ready" : "oauth-required")
    : isLocalOpenAi
      ? "local-no-key-required"
      : credentialStatus?.stored
        ? "vault-key-stored"
        : settings.hasSessionKey
          ? "session-key-present"
          : requiresKey
            ? "missing-credentials"
            : "optional-key-absent"

  const contextLimit = resolveContextLimit(providerId, activeModel)
  const maxOutputTokens = MAX_OUTPUT_ESTIMATES[providerId] ?? 4096
  const reasoningSupported = supportsReasoningEffort(providerId, activeModel)
  const toolsSupported = Boolean(provider.capabilities?.tools)
  const visionSupported = providerId !== "openai" || /vision|gpt-4o|gpt-5|gemini|claude|qwen.*vl|llava/i.test(activeModel)

  const actualTokens = Number(usageTotals?.totalTokens ?? usageTotals?.tokens ?? 0) || 0
  const actualCostUsd = Number(usageTotals?.costUsd ?? 0) || 0
  const estimatedCostUsd = Number(usageTotals?.estimatedCostUsd ?? 0) || 0
  const pendingReservedUsd = Math.max(0, Number(reservedUsd) || 0)
  const limitUsd = Math.max(0, Number(budgetLimitUsd) || 0)
  const budgetBlocked = limitUsd > 0 && actualCostUsd + pendingReservedUsd >= limitUsd

  const blockingReasons = []
  if (unavailableModel) blockingReasons.push({ code: "MODEL_UNAVAILABLE", model: unavailableModel })
  if (authState === "missing-credentials" || authState === "oauth-required") {
    blockingReasons.push({ code: "AUTH_REQUIRED", provider: providerId })
  }
  if (budgetBlocked) blockingReasons.push({ code: "BUDGET_EXHAUSTED", limitUsd })

  return {
    provider: providerId,
    activeModel,
    fallbackModels: models.slice(1),
    unavailableModel,
    authState,
    capabilities: {
      tools: toolsSupported,
      vision: visionSupported,
      stream: Boolean(provider.capabilities?.stream),
      reasoningEffort: reasoningSupported,
      contextLimit,
      maxOutputTokens,
    },
    usage: {
      actualTokens,
      actualCostUsd,
      estimatedCostUsd,
      reservedUsd: pendingReservedUsd,
      budgetLimitUsd: limitUsd,
      budgetBlocked,
      hasUnpricedModels: Boolean(usageTotals?.unpricedCalls > 0),
    },
    // Every execution route (chat, translate, compact, ranking) consults the same guard.
    routesAllowed: {
      chat: blockingReasons.length === 0,
      translate: blockingReasons.length === 0,
      compactAi: blockingReasons.length === 0,
      ranking: blockingReasons.length === 0,
    },
    blockingReasons,
    networkRequestsSent: 0,
  }
}

/**
 * Explicit user-approved connection test runner.
 * Refuses to execute unless `userApproved === true` and safety guard allows execution.
 */
export async function runApprovedConnectionTest({
  diagnostics,
  userApproved = false,
  executeProbe,
  signal,
} = {}) {
  if (!userApproved) {
    return { ok: false, code: "APPROVAL_REQUIRED", error: "User approval is required before sending a provider test request." }
  }
  if (diagnostics?.unavailableModel) {
    return { ok: false, code: "MODEL_UNAVAILABLE", error: `Model "${diagnostics.unavailableModel}" is unavailable in the active catalogue.` }
  }
  if (diagnostics?.usage?.budgetBlocked) {
    return { ok: false, code: "BUDGET_EXHAUSTED", error: "AI cost budget limit has been reached." }
  }
  if (typeof executeProbe !== "function") {
    return { ok: false, code: "PROBE_UNAVAILABLE", error: "No connection probe transport configured." }
  }
  const start = performance.now()
  try {
    const res = await executeProbe({ signal })
    return {
      ok: Boolean(res?.ok !== false),
      code: res?.code ?? null,
      latencyMs: Math.round(performance.now() - start),
      usage: res?.usage ?? null,
      // Never echo credentials or raw headers back to renderer.
      status: Number.isInteger(res?.status) ? res.status : 200,
    }
  } catch (error) {
    const aborted = error?.name === "AbortError" || signal?.aborted
    return {
      ok: false,
      code: aborted ? "CANCELLED" : (error?.code || "CONNECTION_FAILED"),
      latencyMs: Math.round(performance.now() - start),
      usage: null,
      error: aborted ? "Connection test cancelled." : "Provider connection test failed.",
    }
  }
}
