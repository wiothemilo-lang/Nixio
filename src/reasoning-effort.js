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
  if (!name) return {}
  const thinkingConfig = name.startsWith("gemini-2.5-")
    ? { thinkingBudget: geminiThinkingBudgets[effort] }
    : { thinkingLevel: effort }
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
