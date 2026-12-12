const effortLevels = Object.freeze(["low", "medium", "high"])
const geminiThinkingBudgets = Object.freeze({ low: 512, medium: 2048, high: 8192 })
const geminiPro = /^gemini-3(?:\.\d+)?-pro(?:-|$)/
const gptPro = /^gpt-5-pro(?:-|$)/

export function normalizeEffort(value) {
  return effortLevels.includes(value) ? value : ""
}

function modelName(model) {
  return String(model ?? "").trim().toLowerCase().split("/").at(-1)
}

export function isDeepSeekThinkingModel(model) {
  return /^deepseek-(?:flash|v4-(?:flash|pro))$/.test(modelName(model))
}

function openAiReasoning(name) {
  return /^(?:gpt-[56](?:[.-]|$)|o[134](?:-|$))/.test(name) && !/-chat(?:-|$)/.test(name)
}

export function supportedEfforts(provider, model, metadata) {
  // An explicit empty list disables inference, even for a familiar upstream model ID.
  if (Array.isArray(metadata?.variants)) return effortLevels.filter(level => metadata.variants.includes(level))
  const name = modelName(model)
  if (provider === "gemini") {
    if (geminiPro.test(name)) return ["low", "high"]
    if (name === "auto" || /^gemini-(?:2\.5-|3(?:\.\d+)?-)/.test(name)) return effortLevels
  }
  if (provider === "anthropic" && /^claude-(?:(?:opus|sonnet)-(?:4-[67]|5-5)|fable-5-2)(?:-|$)/.test(name)) return effortLevels
  if (provider === "openai" && (isDeepSeekThinkingModel(name) || /^gpt-oss(?:[:-]|$)/.test(name))) return effortLevels
  if ((provider === "openai" || provider === "chatgpt") && openAiReasoning(name) && !/^o1-(?:mini|preview)(?:-|$)/.test(name)) {
    return gptPro.test(name) ? ["high"] : effortLevels
  }
  return []
}

export function effectiveEffort(provider, model, metadata, value) {
  const supported = supportedEfforts(provider, model, metadata)
  if (supported.includes(value)) return value
  // Preserve the legacy settings mapping; the picker only offers the native levels.
  if (!Array.isArray(metadata?.variants) && normalizeEffort(value) && supported.includes("high")) {
    if (provider === "gemini" && geminiPro.test(modelName(model))) return "high"
    if (gptPro.test(modelName(model))) return "high"
  }
  return supported.includes(metadata?.defaultVariant) ? metadata.defaultVariant : ""
}

export function geminiEffort(model, value, metadata) {
  const effort = effectiveEffort("gemini", model, metadata, value)
  const generationConfig = {}
  if (metadata?.output) generationConfig.maxOutputTokens = metadata.output
  if (effort) {
    generationConfig.thinkingConfig = modelName(model).startsWith("gemini-2.5-")
      ? { thinkingBudget: geminiThinkingBudgets[effort] }
      : { thinkingLevel: effort }
  }
  return Object.keys(generationConfig).length ? { generationConfig } : {}
}

export function openAiChatOptions(model, value, metadata, temperature = 0.3) {
  const name = modelName(model)
  const reasoning = openAiReasoning(name)
  const deepSeek = isDeepSeekThinkingModel(name)
  const effort = effectiveEffort("openai", model, metadata, value)
  return {
    ...(!reasoning && !metadata?.variants?.length && { temperature }),
    // Local Chat Completions servers often only understand the legacy field.
    ...(metadata?.output && { [reasoning ? "max_completion_tokens" : "max_tokens"]: metadata.output }),
    ...(effort && {
      reasoning_effort: deepSeek ? ({ low: "low", medium: "high", high: "max" })[effort] : effort,
    }),
  }
}

export function anthropicEffort(model, value, metadata) {
  const effort = effectiveEffort("anthropic", model, metadata, value)
  return effort ? { thinking: { type: "adaptive" }, output_config: { effort } } : {}
}

export function responsesEffort(model, value, metadata) {
  const effort = effectiveEffort("chatgpt", model, metadata, value)
  return effort ? { reasoning: { effort } } : {}
}
