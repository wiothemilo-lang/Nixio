const effortLevels = Object.freeze(["", "low", "medium", "high"])
const geminiThinkingBudgets = Object.freeze({ low: 512, medium: 2048, high: 8192 })

export function normalizeEffort(value) {
  return effortLevels.includes(value) ? value : ""
}

export function geminiEffort(model, value) {
  const effort = normalizeEffort(value)
  if (!effort) return {}
  // Same normalisation as the OpenAI helpers, so a prefixed or differently cased model still lands
  // on the right field instead of throwing on `undefined.startsWith`.
  const name = modelName(model)
  // An unknown model gets no reasoning config at all: a guess the endpoint rejects would fail the
  // whole call.
  if (!/^gemini-(?:2\.5-|3(?:\.\d+)?-)/.test(name)) return {}
  const thinkingConfig = name.startsWith("gemini-2.5-")
    ? { thinkingBudget: geminiThinkingBudgets[effort] }
    : { thinkingLevel: /^gemini-3(?:\.\d+)?-pro(?:-|$)/.test(name) && effort === "medium" ? "high" : effort }
  return { generationConfig: { thinkingConfig } }
}

function modelName(model) {
  return String(model ?? "").trim().toLowerCase().split("/").at(-1)
}

export function isDeepSeekThinkingModel(model) {
  return /^deepseek-(?:flash|v4-(?:flash|pro))$/.test(modelName(model))
}

export function openAiChatOptions(model, value) {
  const name = modelName(model)
  const openAiReasoning = /^(gpt-5(?:[.-]|$)|o[134](?:-|$))/.test(name) && !name.includes("-chat-latest")
  const deepSeek = isDeepSeekThinkingModel(model)
  const legacyO1 = /^o1-(?:mini|preview)(?:-|$)/.test(name)
  const supportsEffort = (openAiReasoning && !legacyO1) || deepSeek || /^gpt-oss(?:[:-]|$)/.test(name)
  const effort = normalizeEffort(value)
  return {
    ...(!openAiReasoning && { temperature: 0.3 }),
    ...(supportsEffort && effort && {
      reasoning_effort: deepSeek ? ({ low: "low", medium: "high", high: "max" })[effort] : effort,
    }),
  }
}


export function anthropicEffort(model, value) {
  const effort = normalizeEffort(value)
  const name = modelName(model)
  if (!effort || !/^claude-(?:(?:opus|sonnet)-(?:4-[67]|5-5)|fable-5-2)(?:-|$)/.test(name)) return {}
  return { thinking: { type: "adaptive" }, output_config: { effort } }
}

export function responsesEffort(model, value) {
  const effort = normalizeEffort(value)
  const name = modelName(model)
  if (!effort || !/^(?:gpt-[56](?:[.-]|$)|o[134](?:-|$))/.test(name) ||
      /-chat(?:-|$)|^o1-(?:mini|preview)(?:-|$)/.test(name)) return {}
  return { reasoning: { effort: /^gpt-5-pro(?:-|$)/.test(name) ? "high" : effort } }
}

/**
 * Returns true only when the selected provider and model genuinely accept a reasoning effort
 * setting, so the composer never advertises a dead control.
 */
export function supportsReasoningEffort(provider, model) {
  const id = String(provider ?? "").trim().toLowerCase()
  const name = modelName(model)
  if (!name) return false
  if (id === "gemini") return /^gemini-(?:2\.5-|3(?:\.\d+)?-)/.test(name)
  if (id === "anthropic") return /^claude-(?:(?:opus|sonnet)-(?:4-[67]|5-5)|fable-5-2)(?:-|$)/.test(name)
  if (id === "openai-responses") {
    return /^(?:gpt-[56](?:[.-]|$)|o[134](?:-|$))/.test(name) && !/-chat(?:-|$)|^o1-(?:mini|preview)(?:-|$)/.test(name)
  }
  const openAiReasoning = /^(gpt-5(?:[.-]|$)|o[134](?:-|$))/.test(name) && !name.includes("-chat-latest")
  const legacyO1 = /^o1-(?:mini|preview)(?:-|$)/.test(name)
  return (openAiReasoning && !legacyO1) || isDeepSeekThinkingModel(name) || /^gpt-oss(?:[:-]|$)/.test(name)
}
