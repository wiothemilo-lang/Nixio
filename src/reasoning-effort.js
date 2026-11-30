const effortLevels = Object.freeze(["", "low", "medium", "high"])
const geminiThinkingBudgets = Object.freeze({ low: 512, medium: 2048, high: 8192 })

export function normalizeEffort(value) {
  return effortLevels.includes(value) ? value : ""
}

export function geminiEffort(model, value) {
  const effort = normalizeEffort(value)
  if (!effort) return {}
  const thinkingConfig = model.startsWith("gemini-2.5-")
    ? { thinkingBudget: geminiThinkingBudgets[effort] }
    : { thinkingLevel: effort }
  return { generationConfig: { thinkingConfig } }
}

export function openAiChatOptions(model, value) {
  const name = model.toLowerCase().split("/").at(-1)
  const openAiReasoning = /^(gpt-5(?:[.-]|$)|o[134](?:-|$))/.test(name) && !name.includes("-chat-latest")
  const deepSeek = /^deepseek-(?:flash|v4-(?:flash|pro))$/.test(name)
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
