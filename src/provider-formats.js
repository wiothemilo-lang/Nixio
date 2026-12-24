// Wire formats for the Anthropic Messages API and the OpenAI Responses API (Sign in with ChatGPT).
//
// The agent keeps every thread in the OpenAI chat shape (system/user/assistant/tool messages), so the
// existing pruner and overflow recovery work unchanged; these helpers translate that thread into each
// provider's request at send time and decode each provider's answer back into one step result.

export const ANTHROPIC_MODELS = Object.freeze([
  Object.freeze({ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" }),
  Object.freeze({ id: "claude-opus-5-5", label: "Claude Opus 5.5" }),
  Object.freeze({ id: "claude-fable-5-2", label: "Claude Fable 5.2" }),
  Object.freeze({ id: "claude-haiku-5-5", label: "Claude Haiku 5.5" }),
])
export const ANTHROPIC_DEFAULT_MODEL = ANTHROPIC_MODELS[0].id
export const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
// Tools for the ChatGPT plan route must be grouped in a namespace (preview limitation).
export const RESPONSES_TOOL_NAMESPACE = "nixio"

const DATA_URL_PATTERN = /^data:([a-z]+\/[a-z0-9.+-]+);base64,(.+)$/i
let responsesCallSeq = 0

function parseArguments(text) {
  if (typeof text !== "string" || !text.trim()) return {}
  try {
    const value = JSON.parse(text)
    return value && typeof value === "object" && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

function textOf(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.filter((part) => part?.type === "text" && part.text).map((part) => part.text).join("\n")
}

function anthropicImage(url) {
  const match = DATA_URL_PATTERN.exec(String(url || ""))
  if (match) return { type: "image", source: { type: "base64", media_type: match[1].toLowerCase(), data: match[2] } }
  return { type: "image", source: { type: "url", url: String(url) } }
}

function anthropicUserBlocks(content) {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : []
  if (!Array.isArray(content)) return []
  const blocks = []
  for (const part of content) {
    if (part?.type === "text" && part.text) blocks.push({ type: "text", text: part.text })
    else if (part?.type === "image_url" && part.image_url?.url) blocks.push(anthropicImage(part.image_url.url))
  }
  return blocks
}

function anthropicAssistantBlocks(message) {
  // Thinking blocks (with their signatures) must be replayed verbatim inside a tool-use turn.
  if (Array.isArray(message.anthropic_content) && message.anthropic_content.length) return message.anthropic_content
  const blocks = []
  const text = textOf(message.content)
  if (text) blocks.push({ type: "text", text })
  for (const call of message.tool_calls ?? []) {
    blocks.push({ type: "tool_use", id: call.id, name: call.function?.name, input: parseArguments(call.function?.arguments) })
  }
  return blocks
}

// Anthropic takes the system prompt as a top-level field, needs strictly alternating roles starting
// with `user`, and answers tool calls with `tool_result` blocks inside the next user turn.
export function toAnthropicRequest(messages) {
  const system = []
  const turns = []
  const push = (role, blocks) => {
    if (!blocks.length) return
    const last = turns[turns.length - 1]
    if (last?.role === role) last.content.push(...blocks)
    else turns.push({ role, content: [...blocks] })
  }
  for (const message of messages ?? []) {
    if (message?.role === "system") {
      const text = textOf(message.content)
      if (text) system.push(text)
    } else if (message?.role === "user") {
      push("user", anthropicUserBlocks(message.content))
    } else if (message?.role === "assistant") {
      push("assistant", anthropicAssistantBlocks(message))
    } else if (message?.role === "tool") {
      push("user", [{ type: "tool_result", tool_use_id: message.tool_call_id, content: textOf(message.content) || "(empty)" }])
    }
  }
  if (turns[0]?.role !== "user") turns.unshift({ role: "user", content: [{ type: "text", text: "(continue)" }] })
  return { system: system.join("\n\n"), messages: turns }
}

export function anthropicTools(toolDefs) {
  return (toolDefs ?? []).map((def) => ({
    name: def.name,
    description: def.description,
    input_schema: def.parameters ?? { type: "object", properties: {} },
  }))
}

function responsesUserContent(content) {
  if (typeof content === "string") return content ? [{ type: "input_text", text: content }] : []
  if (!Array.isArray(content)) return []
  const parts = []
  for (const part of content) {
    if (part?.type === "text" && part.text) parts.push({ type: "input_text", text: part.text })
    else if (part?.type === "image_url" && part.image_url?.url) parts.push({ type: "input_image", image_url: part.image_url.url })
  }
  return parts
}

// The ChatGPT plan route rejects `system` message items and `previous_response_id`, so the system
// prompt becomes `instructions` and the whole history is resent as input items.
export function toResponsesRequest(messages) {
  const instructions = []
  const input = []
  for (const message of messages ?? []) {
    if (message?.role === "system") {
      const text = textOf(message.content)
      if (text) instructions.push(text)
    } else if (message?.role === "user") {
      const content = responsesUserContent(message.content)
      if (content.length) input.push({ role: "user", content })
    } else if (message?.role === "assistant") {
      const text = textOf(message.content)
      if (text) input.push({ role: "assistant", content: text })
      for (const call of message.tool_calls ?? []) {
        input.push({
          type: "function_call",
          call_id: call.id,
          name: call.function?.name,
          arguments: call.function?.arguments ?? "{}",
          ...(call.namespace && { namespace: call.namespace }),
        })
      }
    } else if (message?.role === "tool") {
      input.push({ type: "function_call_output", call_id: message.tool_call_id, output: textOf(message.content) })
    }
  }
  return { instructions: instructions.join("\n\n"), input }
}

export function responsesTools(toolDefs) {
  if (!toolDefs?.length) return []
  return [{
    type: "namespace",
    name: RESPONSES_TOOL_NAMESPACE,
    description: "Nixio manga editor tools.",
    tools: toolDefs.map((def) => ({
      type: "function",
      name: def.name,
      description: def.description,
      parameters: def.parameters ?? { type: "object", properties: {} },
      // Responses defaults to strict schemas, which the editor's optional arguments do not satisfy.
      strict: false,
    })),
  }]
}

// Provider usage is untrusted arithmetic input. A field that is not a non-negative finite number is
// *unmeasured* rather than zero: `normalizeUsage` then estimates it from the text, where a clamped
// zero would have booked a billable call as free and marked it measured.
const usageCount = (value) => {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0
}
// A required counter (input/output) must be present and valid; an optional one (cache) may be absent,
// which means zero cache rather than an unknown total.
const usageValid = (value) => {
  const number = Number(value)
  return value !== null && value !== undefined && value !== "" && Number.isFinite(number) && number >= 0
}
const usageOptional = (value) => value === null || value === undefined || usageValid(value)

function anthropicUsage(usage) {
  if (!usage) return null
  const promptValid =
    usageValid(usage.input_tokens) &&
    usageOptional(usage.cache_read_input_tokens) &&
    usageOptional(usage.cache_creation_input_tokens)
  const outputValid = usageValid(usage.output_tokens)
  const measured = {}
  if (promptValid) {
    const prompt = usageCount(usage.input_tokens) + usageCount(usage.cache_read_input_tokens) + usageCount(usage.cache_creation_input_tokens)
    measured.promptTokens = prompt
  }
  if (outputValid) measured.outputTokens = usageCount(usage.output_tokens)
  if (usageOptional(usage.cache_read_input_tokens)) measured.cachedTokens = usageCount(usage.cache_read_input_tokens)
  // A total built from a partly invalid aggregate would look measured, so only a complete one ships.
  if (promptValid && outputValid) measured.totalTokens = measured.promptTokens + measured.outputTokens
  return measured
}

function finishAnthropicBlocks(blocks) {
  const raw = []
  let text = ""
  let thought = ""
  const toolCalls = []
  for (const block of blocks) {
    if (!block) continue
    if (block.type === "text") {
      text += block.text ?? ""
      raw.push({ type: "text", text: block.text ?? "" })
    } else if (block.type === "thinking") {
      thought += block.thinking ?? ""
      raw.push({ type: "thinking", thinking: block.thinking ?? "", signature: block.signature ?? "" })
    } else if (block.type === "redacted_thinking") {
      raw.push({ type: "redacted_thinking", data: block.data })
    } else if (block.type === "tool_use") {
      let input = block.input
      let argsError = false
      if (typeof block.partialJson === "string") {
        try { input = block.partialJson.trim() ? JSON.parse(block.partialJson) : {} } catch { input = {}; argsError = true }
      }
      if (!input || typeof input !== "object" || Array.isArray(input)) input = {}
      raw.push({ type: "tool_use", id: block.id, name: block.name, input })
      toolCalls.push({ id: block.id, name: block.name, args: input, ...(argsError && { argsError: "Invalid JSON tool arguments." }) })
    }
  }
  // Empty text blocks are rejected on replay.
  return { raw: raw.filter((block) => block.type !== "text" || block.text), text, thought, toolCalls }
}

export function decodeAnthropicMessage(payload) {
  const { raw, text, thought, toolCalls } = finishAnthropicBlocks(Array.isArray(payload?.content) ? payload.content : [])
  return { raw, text, thought, toolCalls, usage: anthropicUsage(payload?.usage), stopReason: payload?.stop_reason ?? null, error: null }
}

export function createAnthropicStreamDecoder(onDelta) {
  const blocks = []
  let usage = null
  let stopReason = null
  let error = null
  return {
    push(event) {
      if (!event || typeof event !== "object") return
      if (event.type === "message_start") usage = { ...(event.message?.usage ?? {}) }
      else if (event.type === "content_block_start" && Number.isInteger(event.index)) {
        const block = { ...(event.content_block ?? {}) }
        if (block.type === "tool_use") block.partialJson = ""
        blocks[event.index] = block
      } else if (event.type === "content_block_delta" && blocks[event.index]) {
        const block = blocks[event.index]
        const delta = event.delta ?? {}
        if (delta.type === "text_delta" && delta.text) {
          block.text = (block.text ?? "") + delta.text
          onDelta?.({ text: delta.text, thought: "" })
        } else if (delta.type === "thinking_delta" && delta.thinking) {
          block.thinking = (block.thinking ?? "") + delta.thinking
          onDelta?.({ text: "", thought: delta.thinking })
        } else if (delta.type === "signature_delta") {
          block.signature = (block.signature ?? "") + (delta.signature ?? "")
        } else if (delta.type === "input_json_delta") {
          block.partialJson += delta.partial_json ?? ""
        }
      } else if (event.type === "message_delta") {
        stopReason = event.delta?.stop_reason ?? stopReason
        if (event.usage) usage = { ...(usage ?? {}), ...event.usage }
      } else if (event.type === "error") {
        error = { code: event.error?.type || "error" }
      }
    },
    result() {
      const { raw, text, thought, toolCalls } = finishAnthropicBlocks(blocks)
      return { raw, text, thought, toolCalls, usage: anthropicUsage(usage), stopReason, error }
    },
  }
}

function responsesUsage(usage) {
  if (!usage) return null
  return {
    promptTokens: Number(usage.input_tokens || 0),
    outputTokens: Number(usage.output_tokens || 0),
    cachedTokens: Number(usage.input_tokens_details?.cached_tokens || 0),
    totalTokens: Number(usage.total_tokens || 0),
  }
}

// Success only after `response.completed`; failures that arrive mid-stream (usage limits, for one)
// keep their machine-readable code so the UI can offer the right recovery.
export function createResponsesStreamDecoder(onDelta) {
  let text = ""
  let thought = ""
  const calls = new Map()
  let usage = null
  let completed = false
  let failure = null
  const remember = (index, item) => {
    if (item?.type !== "function_call") return
    const previous = calls.get(index) ?? {}
    calls.set(index, { ...previous, ...item, arguments: typeof item.arguments === "string" && item.arguments ? item.arguments : previous.arguments ?? "" })
  }
  return {
    push(event) {
      if (!event || typeof event !== "object") return
      switch (event.type) {
        case "response.output_text.delta":
          if (event.delta) {
            text += event.delta
            onDelta?.({ text: event.delta, thought: "" })
          }
          break
        case "response.reasoning_summary_text.delta":
          if (event.delta) {
            thought += event.delta
            onDelta?.({ text: "", thought: event.delta })
          }
          break
        case "response.output_item.added":
        case "response.output_item.done":
          remember(event.output_index, event.item)
          break
        case "response.function_call_arguments.delta": {
          const entry = calls.get(event.output_index)
          if (entry) entry.arguments = (entry.arguments ?? "") + (event.delta ?? "")
          break
        }
        case "response.function_call_arguments.done": {
          const entry = calls.get(event.output_index)
          if (entry && typeof event.arguments === "string") entry.arguments = event.arguments
          break
        }
        case "response.completed":
          completed = true
          usage = responsesUsage(event.response?.usage)
          break
        case "response.failed":
          failure = { code: event.response?.error?.code || "response_failed" }
          break
        case "response.incomplete":
          failure = { code: "incomplete:" + (event.response?.incomplete_details?.reason || "unknown") }
          usage = responsesUsage(event.response?.usage)
          break
        case "error":
          failure = { code: event.code || event.error?.code || "error" }
          break
      }
    },
    result() {
      const toolCalls = [...calls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, item]) => {
          let args = {}
          let argsError = false
          try {
            const parsed = item.arguments?.trim() ? JSON.parse(item.arguments) : {}
            args = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
          } catch {
            argsError = true
          }
          return {
            id: item.call_id || "call_" + (++responsesCallSeq),
            name: item.name || "",
            args,
            ...(item.namespace && { namespace: item.namespace }),
            ...(argsError && { argsError: "Invalid JSON tool arguments." }),
          }
        })
        .filter((call) => call.name)
      return { text, thought, toolCalls, usage, completed: completed && !failure, failure }
    },
  }
}
