// Provider registry (Nixio #69).
//
// One descriptor per chat provider. The agent loop asks this table for everything provider-specific:
//
//   {
//     id, label,                          // identity and the name shown to the user
//     shape,                              // transport shape provider-bridge already speaks
//     endpoint: { kind, ... },            // fixed destination, or typed by the user and validated
//     credential: { required, message, vaultMessage, field },
//     models: { resolve(settings) },      // the model list, in fallback order
//     capabilities: { tools, stream, vision },
//     labels: { agent(settings), badge(settings) },
//     prepareCredential(settings, { vaultKeys, readField }),
//     callStep({ settings, thread, toolDefs, signal, stream, onDelta }),
//     conversation: { pruneShape, createThread({ settings, history, systemPrompt, userText }) },
//   }
//
// `callStep` owns the wire body and the answer decoding; `conversation` owns the message thread, so
// the harness never learns a provider's message shape. Registration validates every entry, so a
// descriptor that cannot work fails at startup with the provider named: a duplicate id, a missing
// handler, a capability the transport cannot carry, or an endpoint kind the shape cannot address.
//
// `resolve` keeps the fallback the harness always had — an absent or unknown provider id is Gemini —
// so a settings record written before a provider existed keeps working.

import { anthropicEffort, effectiveEffort, geminiEffort, isDeepSeekThinkingModel, openAiChatOptions, responsesEffort } from "./reasoning-effort.js"
import { callProvider, providerCredentialsInMain, validateEndpointUrl } from "./provider-bridge.js"
import { loadLocale, translate } from "./i18n.js"
import { parseRetryAfterMs } from "./llm-retry.js"
import { repairJson } from "./json-repair.js"
import {
  ANTHROPIC_DEFAULT_MODEL,
  MODEL_ID_PATTERN,
  anthropicTools,
  createAnthropicStreamDecoder,
  createResponsesStreamDecoder,
  decodeAnthropicMessage,
  responsesTools,
  toAnthropicRequest,
  toResponsesRequest,
} from "./provider-formats.js"

export const PROVIDER_SHAPES = Object.freeze({
  gemini: Object.freeze({ endpointKind: "fixed", pruneShape: "gemini" }),
  openai: Object.freeze({ endpointKind: "user", pruneShape: "openai" }),
  // Both keep their thread in the OpenAI chat shape and convert at send time, so they prune like it.
  anthropic: Object.freeze({ endpointKind: "fixed", pruneShape: "openai" }),
  responses: Object.freeze({ endpointKind: "fixed", pruneShape: "openai" }),
})

export const ENDPOINT_KINDS = Object.freeze(["fixed", "user"])

const CAPABILITY_KEYS = new Set(["tools", "stream", "vision"])
const PRUNE_SHAPES = Object.freeze(["gemini", "openai"])
const LABEL_VARIANTS = Object.freeze(["agent", "badge"])
// Gemini returns no call ids, so the client mints them. Position + clock alone repeats when two
// steps finish in the same millisecond, and review rows are keyed by call id.
let geminiCallSeq = 0

function registryError(message) {
  return new Error("Provider registry: " + message)
}

function normalizeEndpoint(id, entry, shape) {
  const endpoint = entry.endpoint ?? {}
  if (!ENDPOINT_KINDS.includes(endpoint.kind)) {
    throw registryError(`provider "${id}" declares unknown endpoint kind "${endpoint.kind}".`)
  }
  // The transport owns the destination: a fixed shape has one origin, a user shape validates the base
  // URL the user typed. A mismatch would send the request nowhere, so it is rejected here.
  if (endpoint.kind !== shape.endpointKind) {
    throw registryError(
      `provider "${id}" has a ${endpoint.kind} endpoint but the ${entry.shape} transport only speaks ${shape.endpointKind}.`,
    )
  }
  if (endpoint.kind === "fixed") {
    if (!String(endpoint.host ?? "").trim()) throw registryError(`provider "${id}" needs a fixed endpoint host.`)
    return Object.freeze({ kind: "fixed", host: String(endpoint.host).trim() })
  }
  if (!String(endpoint.field ?? "").trim()) {
    throw registryError(`provider "${id}" needs the settings field that holds its endpoint.`)
  }
  if (typeof endpoint.validate !== "function") throw registryError(`provider "${id}" needs an endpoint validator.`)
  return Object.freeze({ kind: "user", field: String(endpoint.field).trim(), validate: endpoint.validate })
}

function normalizeCredential(id, entry) {
  const credential = entry.credential ?? {}
  if (typeof credential.required !== "boolean") {
    throw registryError(`provider "${id}" must declare whether a credential is required.`)
  }
  if (credential.required && !String(credential.message ?? "").trim()) {
    throw registryError(`provider "${id}" needs a message for its missing credential.`)
  }
  if (!String(credential.vaultMessage ?? "").trim()) {
    throw registryError(`provider "${id}" needs the message shown when the vault holds no key.`)
  }
  if (!String(credential.field ?? "").trim()) {
    throw registryError(`provider "${id}" needs the settings field that holds its credential.`)
  }
  return Object.freeze({
    required: credential.required,
    message: String(credential.message ?? ""),
    vaultMessage: String(credential.vaultMessage),
    field: String(credential.field).trim(),
  })
}

function normalizeCapabilities(id, capabilities = {}) {
  for (const key of Object.keys(capabilities)) {
    if (!CAPABILITY_KEYS.has(key)) throw registryError(`provider "${id}" declares unknown capability "${key}".`)
  }
  // A capability the transport cannot carry is off unless the entry turns it on.
  return Object.freeze({
    tools: capabilities.tools === true,
    stream: capabilities.stream === true,
    vision: capabilities.vision === true,
  })
}

function normalizeConversation(id, conversation = {}) {
  if (!PRUNE_SHAPES.includes(conversation.pruneShape)) {
    throw registryError(`provider "${id}" declares unknown prune shape "${conversation.pruneShape}".`)
  }
  if (typeof conversation.createThread !== "function") {
    throw registryError(`provider "${id}" has no conversation factory.`)
  }
  return Object.freeze({ pruneShape: conversation.pruneShape, createThread: conversation.createThread })
}

function normalizeLabels(id, labels = {}) {
  const normalized = {}
  for (const variant of LABEL_VARIANTS) {
    if (typeof labels[variant] !== "function") throw registryError(`provider "${id}" needs a "${variant}" label.`)
    normalized[variant] = labels[variant]
  }
  return Object.freeze(normalized)
}

function normalizeProvider(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw registryError("every entry must be an object.")
  }
  const id = String(entry.id ?? "").trim()
  if (!id) throw registryError("every provider needs an id.")
  const label = String(entry.label ?? "").trim()
  if (!label) throw registryError(`provider "${id}" needs a label.`)
  const shape = PROVIDER_SHAPES[entry.shape]
  if (!shape) throw registryError(`provider "${id}" uses unknown transport shape "${entry.shape}".`)
  if (typeof entry.callStep !== "function") throw registryError(`provider "${id}" has no step handler.`)
  if (!entry.models || typeof entry.models.resolve !== "function") {
    throw registryError(`provider "${id}" needs a model list resolver.`)
  }
  if (typeof entry.prepareCredential !== "function") {
    throw registryError(`provider "${id}" has no credential handler.`)
  }
  return Object.freeze({
    id,
    label,
    shape: entry.shape,
    endpoint: normalizeEndpoint(id, entry, shape),
    credential: normalizeCredential(id, entry),
    models: entry.models,
    capabilities: normalizeCapabilities(id, entry.capabilities),
    labels: normalizeLabels(id, entry.labels),
    prepareCredential: entry.prepareCredential,
    callStep: entry.callStep,
    conversation: normalizeConversation(id, entry.conversation),
  })
}

export function createProviderRegistry(entries = [], { fallbackId } = {}) {
  const providers = (Array.isArray(entries) ? entries : []).map(normalizeProvider)
  if (!providers.length) throw registryError("at least one provider is required.")
  const byId = new Map()
  for (const provider of providers) {
    if (byId.has(provider.id)) throw registryError(`duplicate provider "${provider.id}".`)
    byId.set(provider.id, provider)
  }
  const fallback = fallbackId ?? providers[0].id
  if (!byId.has(fallback)) throw registryError(`fallback provider "${fallback}" is not registered.`)

  function get(id) {
    return byId.get(String(id ?? "")) ?? null
  }

  // Accepts either a settings record (`{ provider }`) or a bare provider id.
  function resolve(settingsOrId) {
    const id = typeof settingsOrId === "string" ? settingsOrId : settingsOrId?.provider
    return byId.get(String(id ?? "")) ?? byId.get(fallback)
  }

  return {
    size: providers.length,
    ids() {
      return providers.map((provider) => provider.id)
    },
    list() {
      return [...providers]
    },
    get,
    has(id) {
      return byId.has(String(id ?? ""))
    },
    resolve,
    models(id, settings) {
      return get(id)?.models.resolve(settings ?? {}) ?? []
    },
    label(settingsOrId, variant = "agent") {
      return resolve(settingsOrId).labels[variant](typeof settingsOrId === "string" ? {} : (settingsOrId ?? {}))
    },
  }
}

export async function readSseEvents(body, onData) {
  const reader = body.getReader()
  const decoder = new TextDecoder("utf-8")
  let buffer = ""
  let dataLines = []
  const flush = () => {
    if (!dataLines.length) return
    const payload = dataLines.join("\n").trim()
    dataLines = []
    if (payload && payload !== "[DONE]") onData(payload)
  }
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        if (!line.trim()) {
          flush()
          continue
        }
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart())
        }
      }
    }
    buffer += decoder.decode()
    if (buffer.startsWith("data:")) dataLines.push(buffer.slice(5).trimStart())
    flush()
  } finally {
    reader.releaseLock?.()
  }
}

// Text-form tool calls follow the OpenAI function-call convention, so `arguments` is often a
// JSON-encoded string emitted by local/quantized models, so it is decoded, and repaired when needed.
// Arguments that cannot be parsed or repaired are flagged instead of silently becoming {}: running
// a tool with empty arguments hides the model's mistake, while an explicit error lets it retry.
//
// `cutOff` is set when the provider stopped on its output-token limit. Repairing is then wrong: the
// only thing wrong with the JSON is that it ends half way, and closing the string would hand the
// tool a truncated sentence (half a replacement text, for example) as if the model wrote it on
// purpose. A call that is complete valid JSON is still fine, because the cut may have landed after
// it.
function readToolArgs(value, { cutOff = false } = {}) {
  if (value === undefined || value === null) return { args: {} }
  if (typeof value === "string") {
    if (cutOff) {
      try {
        const parsed = JSON.parse(value)
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { args: parsed }
      } catch {
        // Falls through to the cut-off error below.
      }
      return { args: {}, argsError: "Tool arguments were cut off by the output-token limit before the call was complete." }
    }
    const result = repairJson(value)
    if (result.ok) return { args: result.value }
    return { args: {}, argsError: "Tool arguments are not valid JSON and could not be repaired." }
  }
  if (typeof value === "object" && !Array.isArray(value)) return { args: value }
  return { args: {}, argsError: "Tool arguments must be a JSON object." }
}

export function parseTextToolCalls(text) {
  const calls = []
  const pattern = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi
  let match
  while ((match = pattern.exec(String(text || ""))) !== null) {
    try {
      const parsed = JSON.parse(match[1])
      if (parsed && typeof parsed.name === "string") {
        calls.push({
          id: "tc_" + (calls.length + 1),
          name: parsed.name,
          ...readToolArgs(parsed.arguments),
        })
      }
    } catch {
      // Ignore malformed inline tool_call blocks.
    }
  }
  return calls
}

const geminiModels = Object.freeze({
  auto: Object.freeze(["gemini-3.1-flash-lite", "gemini-2.5-flash-lite"]),
  "gemini-3.1-flash-lite": Object.freeze(["gemini-3.1-flash-lite"]),
  "gemini-3.5-flash-lite": Object.freeze(["gemini-3.5-flash-lite"]),
})

function resolveGeminiModels(settings) {
  const model = String(settings?.model === "auto" ? "auto" : settings?.modelMetadata?.apiId || settings?.model || "").trim()
  if (Object.hasOwn(geminiModels, model)) return geminiModels[model]
  // Never replace a caller's explicit catalogue ID with a different paid model.
  if (settings?.modelMetadata?.apiId) {
    if (model.length <= 64 && /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+){0,7}$/.test(model)) return [model]
    throw Object.assign(new Error(translate(loadLocale(), "model.invalidRequest")), { code: "model.invalidRequest" })
  }
  return model.length <= 64 && /^gemini(?:[.-][a-z0-9]+){1,7}$/.test(model) ? [model] : geminiModels.auto
}

const geminiEndpoint = Object.freeze({ kind: "fixed", host: "generativelanguage.googleapis.com" })

const geminiCredential = Object.freeze({
  required: true,
  message: "Hãy nhập khóa API Gemini ở mục Dịch ảnh & LLM.",
  vaultMessage: "Chưa có khóa API Gemini trong kho bảo mật. Hãy lưu khóa ở mục Dịch ảnh & LLM.",
  field: "gemini-key",
})

const geminiCapabilities = Object.freeze({ tools: true, stream: true, vision: true })

const geminiMarks = Object.freeze({
  agent: (settings) => `Gemini (${settings.model || "auto"})`,
  badge: (settings) => `Gemini (${settings.model})`,
})

const openAiModels = Object.freeze({
  resolve(settings = {}) {
    const model = String(settings.modelMetadata?.apiId || settings.llmModel || "").trim()
    if (!model) throw new Error("Hãy nhập tên Model LLM ở mục Dịch ảnh & LLM.")
    return [model]
  },
})

const openAiEndpoint = Object.freeze({ kind: "user", field: "baseUrl", validate: validateEndpointUrl })

const openAiCredential = Object.freeze({
  // A local server (Ollama, LM Studio) often needs no key, so only the vault message is required.
  required: false,
  message: "",
  vaultMessage: "Chưa có khóa API cho endpoint này trong kho bảo mật. Hãy lưu khóa ở mục Dịch ảnh & LLM.",
  field: "llm-key",
})

const openAiCapabilities = Object.freeze({ tools: true, stream: true, vision: true })

const openAiLabels = Object.freeze({
  agent: (settings) => settings.modelMetadata?.apiId || settings.llmModel || "OpenAI/Local",
  badge: (settings) => settings.modelMetadata?.apiId || settings.llmModel || "Local/OpenAI LLM",
})

// Never carry the first model's limits or feature flags over to an automatic fallback.
export function metadataForModel(settings, model, index) {
  return settings.modelMetadataById?.[model] ?? (index === 0 ? settings.modelMetadata : undefined)
}

export function requireVision(metadata) {
  if (metadata?.vision === false) throw Object.assign(new Error(translate(loadLocale(), "model.noVision")), { code: "model.noVision" })
}

export function responseModel(value, fallback) {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9.:_+@/-]{0,127}$/.test(value) ? value : fallback
}

function stepOptions(provider, model, { settings, toolDefs = [], stream }, index = 0) {
  const modelMetadata = metadataForModel(settings, model, index)
  const effort = effectiveEffort(provider, model, modelMetadata, settings.effort)
  if (modelMetadata?.vision === false) {
    toolDefs = toolDefs.filter(({ name }) => name !== "inspect_page_image" && name !== "inspect_canvas")
  }
  return {
    identity: { model, modelMetadata, effort },
    stream: Boolean(stream && modelMetadata?.streaming !== false),
    toolDefs: modelMetadata?.toolCalling === false ? [] : toolDefs,
  }
}

async function callGeminiStep(request) {
  const { settings, thread, signal, onDelta } = request
  const key = String(settings.key || "").trim()
  // On the desktop the key is read from the OS vault in main, so a missing settings value is not a
  // configuration error there: main answers with a credential error only when nothing is stored.
  if (!key && !providerCredentialsInMain()) throw new Error(geminiCredential.message)
  const models = resolveGeminiModels(settings)
  let response
  for (let i = 0; i < models.length; i++) {
    const model = models[i]
    const { toolDefs: definitions, stream: streaming } = request.selectPrompt?.(i) ?? request
    const { systemPrompt, contents } = thread.request()
    const { identity, stream, toolDefs } = stepOptions("gemini", model, { settings, toolDefs: definitions, stream: streaming }, i)
    const { modelMetadata } = identity
    const payload = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: modelMetadata?.vision === false
        ? contents.map(turn => ({ ...turn, parts: turn.parts.filter(part => !part.inlineData) }))
        : contents,
      ...(toolDefs.length && { tools: [{ functionDeclarations: toolDefs }] }),
      ...geminiEffort(model, identity.effort, modelMetadata),
    }
    response = await callProvider({
      provider: "gemini",
      model,
      payload,
      key,
      stream,
      signal,
      timeoutMs: 90000,
    })
    if (response.ok) {
      const contentType = String(response.headers?.get?.("content-type") || "").toLowerCase()
      const isSse = stream && contentType.includes("text/event-stream") && typeof response.body?.getReader === "function"
      const parts = []
      const textParts = []
      const thoughtParts = []
      const toolCalls = []
      let usage = null

      const ingestPayload = (payload) => {
        identity.model = responseModel(payload?.modelVersion, identity.model)
        const meta = payload?.usageMetadata
        if (meta && (meta.promptTokenCount || meta.totalTokenCount)) {
          usage = {
            promptTokens: Number(meta.promptTokenCount || 0),
            outputTokens: Number(meta.candidatesTokenCount || 0),
            cachedTokens: Number(meta.cachedContentTokenCount || 0),
            totalTokens: Number(meta.totalTokenCount || 0),
          }
        }
        const chunkParts = payload?.candidates?.[0]?.content?.parts ?? []
        for (const part of chunkParts) {
          parts.push(part)
          if (part.thought) {
            if (typeof part.text === "string" && part.text) {
              thoughtParts.push(part.text)
              if (stream) onDelta?.({ text: "", thought: part.text })
            }
            continue
          }
          if (typeof part.text === "string" && part.text) {
            textParts.push(part.text)
            if (stream) onDelta?.({ text: part.text, thought: "" })
          }
          if (toolDefs.length && part.functionCall?.name) {
            toolCalls.push({
              id: "gem_" + (toolCalls.length + 1) + "_" + Date.now() + "_" + (++geminiCallSeq),
              name: part.functionCall.name,
              args: part.functionCall.args ?? {},
            })
          }
        }
      }

      if (isSse) {
        await readSseEvents(response.body, (raw) => {
          try {
            ingestPayload(JSON.parse(raw))
          } catch {
            // Ignore partial or non-JSON SSE keepalive frames.
          }
        })
      } else {
        ingestPayload(await response.json())
      }

      return {
        ...identity,
        rawModelContent: { role: "model", parts },
        text: textParts.join(isSse ? "" : "\n").trim(),
        thought: thoughtParts.join("").trim(),
        toolCalls,
        usage,
      }
    }
    const canFallback = [404, 429, 500, 502, 503, 504].includes(response.status) && i + 1 < models.length
    if (!canFallback) break
  }
  const err = new Error(`Gemini trả lỗi ${response.status}. Kiểm tra khóa API và hạn mức.`)
  err.status = response.status
  err.retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after"))
  throw err
}

async function callOpenAiStep(request) {
  const { settings, thread, signal, onDelta } = request
  const endpoint = openAiEndpoint.validate(settings[openAiEndpoint.field])
  const [model] = openAiModels.resolve(settings)
  const { identity, stream, toolDefs } = stepOptions("openai", model, request)
  const { messages } = thread.request()

  const body = {
    model,
    ...openAiChatOptions(model, identity.effort, identity.modelMetadata),
    messages,
    ...(stream && { stream: true, stream_options: { include_usage: true } }),
    ...(toolDefs.length && {
      tools: toolDefs.map((def) => ({
        type: "function",
        function: { name: def.name, description: def.description, parameters: def.parameters },
      })),
      tool_choice: "auto",
    }),
  }

  const response = await callProvider({
    provider: "openai",
    endpoint,
    payload: body,
    key: settings.apiKey,
    stream,
    signal,
    timeoutMs: 120000,
  })
  if (!response.ok) {
    const err = new Error(`LLM trả lỗi ${response.status}. Kiểm tra Base URL, tên model và API key.`)
    err.status = response.status
    err.retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after"))
    throw err
  }

  const contentType = String(response.headers?.get?.("content-type") || "").toLowerCase()
  const isSse = stream && contentType.includes("text/event-stream") && typeof response.body?.getReader === "function"

  if (isSse) {
    let rawText = ""
    let rawReasoning = ""
    let usage = null
    let finishReason
    let refused = false
    const toolMap = new Map()
    // OpenAI-compatible servers may omit `index` on streamed tool_call fragments (valid per
    // spec) or send `id` only on the first fragment. Alias both hints to a single slot so later
    // argument fragments keep accumulating instead of opening orphan slots that drop them.
    const toolAliases = new Map()
    let pendingKey = null
    const aliasKey = (hint, key) => {
      if (hint) toolAliases.set(hint, key)
    }
    const resolveToolKey = (item) => {
      const byId = item.id ? "id:" + item.id : ""
      const byIndex = Number.isInteger(item.index) ? "i:" + item.index : ""
      const idKey = byId ? toolAliases.get(byId) : ""
      const indexKey = byIndex ? toolAliases.get(byIndex) : ""
      // A hint already bound to a slot is authoritative: parallel calls interleave by index.
      if (idKey) return idKey
      if (indexKey) return indexKey
      const pending = pendingKey ? toolMap.get(pendingKey) : null
      const startsCall = Boolean(item.function?.name)
      // Servers can split one call's identity across fragments: "id" on the first, "index" only on
      // the argument fragments. Attach an unknown hint to the open slot while that slot is still
      // missing the same identity, instead of opening an orphan slot that the final filter drops.
      // A fragment that starts a call by naming the function is always a new slot.
      if (pending && !startsCall) {
        if (byId && !pending.id) return pendingKey
        if (byIndex && pending.index === undefined) return pendingKey
      }
      return byId || byIndex || pendingKey || "tc:" + toolMap.size
    }
    await readSseEvents(response.body, (raw) => {
      let chunk
      try {
        chunk = JSON.parse(raw)
      } catch {
        return
      }
      identity.model = responseModel(chunk?.model, identity.model)
      if (chunk?.usage && (chunk.usage.prompt_tokens || chunk.usage.total_tokens)) {
        usage = {
          promptTokens: Number(chunk.usage.prompt_tokens || 0),
          outputTokens: Number(chunk.usage.completion_tokens || 0),
          cachedTokens: Number(chunk.usage.prompt_tokens_details?.cached_tokens || 0),
          totalTokens: Number(chunk.usage.total_tokens || 0),
        }
      }
      const choice = chunk?.choices?.[0]
      finishReason = choice?.finish_reason ?? finishReason
      const delta = choice?.delta
      if (!delta) return
      refused ||= Boolean(delta.refusal)
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
        rawReasoning += delta.reasoning_content
        onDelta?.({ text: "", thought: delta.reasoning_content })
      }
      if (typeof delta.content === "string" && delta.content) {
        rawText += delta.content
        onDelta?.({ text: delta.content, thought: "" })
      }
      if (toolDefs.length && Array.isArray(delta.tool_calls)) {
        const seen = new Set()
        for (const item of delta.tool_calls) {
          let key = resolveToolKey(item)
          // Two hint-less fragments inside one delta are separate calls, never one continuation.
          if (!item.id && !Number.isInteger(item.index) && seen.has(key)) key = "tc:" + toolMap.size
          seen.add(key)
          aliasKey(item.id ? "id:" + item.id : "", key)
          aliasKey(Number.isInteger(item.index) ? "i:" + item.index : "", key)
          const prev = toolMap.get(key) ?? { order: toolMap.size, id: "", index: undefined, name: "", argumentsText: "" }
          if (item.id) prev.id = item.id
          if (Number.isInteger(item.index)) prev.index = item.index
          if (item.function?.name) prev.name += item.function.name
          if (typeof item.function?.arguments === "string") prev.argumentsText += item.function.arguments
          toolMap.set(key, prev)
          pendingKey = key
        }
      }
    })
    const cutOff = finishReason === "length"
    let toolCalls = [...toolMap.values()]
      .sort((a, b) => a.order - b.order)
      .map((item, index) => {
        return { id: item.id || "call_" + (index + 1), name: item.name, ...readToolArgs(item.argumentsText, { cutOff }) }
      })
      .filter((tc) => tc.name)
    if (toolDefs.length && !toolCalls.length && rawText.includes("<tool_call>")) {
      toolCalls = parseTextToolCalls(rawText)
    }
    return {
      ...identity,
      rawMessage: { role: "assistant", content: rawText, ...(rawReasoning && { reasoning_content: rawReasoning }) },
      text: toolDefs.length ? rawText.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, "").trim() : rawText.trim(),
      thought: rawReasoning.trim(),
      toolCalls,
      usage,
      emptyResponse: isEmptyOpenAiResponse(finishReason, rawText, rawReasoning, toolMap.size, refused),
    }
  }

  const payload = await response.json()
  const usage = payload?.usage && (payload.usage.prompt_tokens || payload.usage.total_tokens)
    ? {
      promptTokens: Number(payload.usage.prompt_tokens || 0),
      outputTokens: Number(payload.usage.completion_tokens || 0),
      cachedTokens: Number(payload.usage.prompt_tokens_details?.cached_tokens || 0),
      totalTokens: Number(payload.usage.total_tokens || 0),
    }
    : null
  const choice = payload.choices?.[0]
  const message = choice?.message ?? {}
  const rawText = Array.isArray(message.content)
    ? message.content.filter((p) => p?.type === "text" && p.text).map((p) => p.text).join("\n")
    : String(message.content ?? "")
  const rawReasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : ""

  let toolCalls = []
  if (toolDefs.length && Array.isArray(message.tool_calls) && message.tool_calls.length) {
    toolCalls = message.tool_calls.map((tc, index) => {
      return {
        id: tc.id || "call_" + (index + 1),
        name: tc.function?.name || "",
        ...readToolArgs(tc.function?.arguments, { cutOff: choice?.finish_reason === "length" }),
      }
    }).filter((tc) => tc.name)
  } else if (toolDefs.length && rawText.includes("<tool_call>")) {
    toolCalls = parseTextToolCalls(rawText)
  }

  return {
    ...identity,
    model: responseModel(payload.model, model),
    rawMessage: message,
    text: toolDefs.length ? rawText.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, "").trim() : rawText.trim(),
    thought: rawReasoning.trim(),
    toolCalls,
    usage,
    emptyResponse: isEmptyOpenAiResponse(choice?.finish_reason, rawText, rawReasoning, message.tool_calls?.length, message.refusal),
  }
}

// DeepSeek Harness retries an empty completion only when nothing was generated or streamed.
function isEmptyOpenAiResponse(finishReason, text, reasoning, toolCount, refused) {
  return (finishReason == null || finishReason === "stop") && !text && !reasoning && !toolCount && !refused
}

function geminiToolResponse(entry) {
  if (!entry.ok) return { ok: false, error: entry.error, ...(entry.code && { code: entry.code }) }
  if (entry.modelText || entry.retained?.truncated) {
    return { ok: true, summary: entry.summary, content: entry.retained?.text ?? "" }
  }
  return { ok: true, summary: entry.summary, data: entry.data }
}

// Gemini keeps the system prompt outside `contents`, and answers tool calls with functionResponse
// parts plus inline image data inside one user turn.
function createGeminiThread({ history, systemPrompt, userText }) {
  const contents = history.map((msg) => ({
    role: msg.role === "assistant" ? "model" : "user",
    parts: [{ text: msg.text }],
  }))
  contents.push({ role: "user", parts: [{ text: userText }] })
  return {
    messages: contents,
    setPrompt(prompt) {
      systemPrompt = prompt.systemPrompt
      contents[history.length].parts[0].text = prompt.userText
    },
    request() {
      return { systemPrompt, contents }
    },
    fallbackChars() {
      // The system instruction travels outside contents, so it is counted separately.
      return JSON.stringify(contents).length + systemPrompt.length
    },
    appendAssistant(reply) {
      contents.push(reply.rawModelContent)
    },
    appendToolResults({ entries, reminders }) {
      const parts = []
      for (const entry of entries) {
        parts.push({ functionResponse: { name: entry.name, response: geminiToolResponse(entry) } })
        if (geminiCapabilities.vision && entry.ok && entry.attachment?.base64) {
          parts.push({
            inlineData: {
              mimeType: entry.attachment.mimeType || "image/jpeg",
              data: entry.attachment.base64,
            },
          })
        }
      }
      for (const reminder of reminders) parts.push({ text: reminder })
      contents.push({ role: "user", parts })
    },
  }
}

// OpenAI-compatible servers take the system prompt as messages[0] and answer each tool call with its
// own `tool` message; images arrive as a follow-up user turn.
function createOpenAiThread({ settings, history, systemPrompt, userText }) {
  const preserveReasoning = isDeepSeekThinkingModel(settings?.modelMetadata?.apiId || settings?.llmModel)
  const messages = [
    { role: "system", content: systemPrompt },
    ...history.map((msg) => ({ role: msg.role, content: msg.text })),
    { role: "user", content: userText },
  ]
  return {
    messages,
    request() {
      return { messages }
    },
    fallbackChars() {
      // The system prompt is already messages[0].
      return JSON.stringify(messages).length
    },
    appendAssistant(reply) {
      // DeepSeek requires the exact reasoning from a tool call in the next request of this turn.
      const reasoning = reply.rawMessage?.reasoning_content
      messages.push({
        role: "assistant",
        content: reply.text || null,
        ...(preserveReasoning && typeof reasoning === "string" && { reasoning_content: reasoning }),
        tool_calls: reply.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.args) },
        })),
      })
    },
    appendToolResults({ entries, reminders }) {
      const attachments = []
      for (const entry of entries) {
        messages.push({ role: "tool", tool_call_id: entry.id, content: entry.retained?.text ?? "" })
        if (settings?.modelMetadata?.vision !== false && entry.ok && entry.attachment?.base64) {
          attachments.push({
            summary: entry.summary,
            mimeType: entry.attachment.mimeType || "image/jpeg",
            base64: entry.attachment.base64,
          })
        }
      }
      for (const att of attachments) {
        messages.push({
          role: "user",
          content: [
            { type: "text", text: `[Ảnh đính kèm từ inspect_page_image: ${att.summary}]` },
            { type: "image_url", image_url: { url: `data:${att.mimeType};base64,${att.base64}` } },
          ],
        })
      }
      for (const reminder of reminders) {
        messages.push({ role: "user", content: reminder })
      }
    },
  }
}

function prepareGeminiCredential(settings, { vaultKeys, readField }) {
  if (vaultKeys) return settings
  const key = readField(geminiCredential.field)
  if (!key) throw new Error("Hãy nhập khóa API Gemini.")
  return { ...settings, key }
}

function prepareOpenAiCredential(settings, { vaultKeys, readField }) {
  openAiEndpoint.validate(settings[openAiEndpoint.field])
  if (!settings.modelMetadata?.apiId && !settings.llmModel) throw new Error("Hãy nhập tên Model LLM.")
  return vaultKeys ? settings : { ...settings, apiKey: readField(openAiCredential.field) }
}

const geminiProvider = {
  id: "gemini",
  label: "Gemini",
  shape: "gemini",
  endpoint: geminiEndpoint,
  credential: geminiCredential,
  models: {
    resolve(settings = {}) {
      return resolveGeminiModels(settings)
    },
  },
  capabilities: geminiCapabilities,
  labels: geminiMarks,
  prepareCredential: prepareGeminiCredential,
  callStep: callGeminiStep,
  conversation: { pruneShape: "gemini", createThread: createGeminiThread },
}

const openAiProvider = {
  id: "openai",
  label: "OpenAI/Local",
  shape: "openai",
  endpoint: openAiEndpoint,
  credential: openAiCredential,
  models: openAiModels,
  capabilities: openAiCapabilities,
  labels: openAiLabels,
  prepareCredential: prepareOpenAiCredential,
  callStep: callOpenAiStep,
  conversation: { pruneShape: "openai", createThread: createOpenAiThread },
}

// Anthropic Messages API with the user's own Console API key (API billing). Claude.ai / Claude Pro or
// Max sign-in is deliberately absent: Anthropic does not allow third-party apps to use it.
const anthropicCredential = Object.freeze({
  required: true,
  message: "Hãy nhập khóa API Anthropic ở mục Nhà cung cấp AI.",
  vaultMessage: "Chưa có khóa API Anthropic trong kho bảo mật. Hãy lưu khóa ở mục Nhà cung cấp AI.",
  field: "anthropic-key",
})
const anthropicCapabilities = Object.freeze({ tools: true, stream: true, vision: true })
const ANTHROPIC_MAX_TOKENS = 16000

export function anthropicModel(settings) {
  const model = String(settings?.modelMetadata?.apiId || settings?.anthropicModel || "").trim()
  return MODEL_ID_PATTERN.test(model) ? model : ANTHROPIC_DEFAULT_MODEL
}

export function chatGptModel(settings) {
  const model = String(settings?.modelMetadata?.apiId || settings?.chatgptModel || "").trim()
  return MODEL_ID_PATTERN.test(model) ? model : ""
}

function providerStatusError(label, response, hint) {
  const err = new Error(`${label} trả lỗi ${response.status}. ${hint}`)
  err.status = response.status
  err.retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after"))
  return err
}

async function readJsonEvents(body, decoder) {
  await readSseEvents(body, (raw) => {
    let event
    try { event = JSON.parse(raw) } catch { return }
    decoder.push(event)
  })
  return decoder.result()
}

async function callAnthropicStep(request) {
  const { settings, thread, signal, onDelta } = request
  const model = anthropicModel(settings)
  const { identity, stream, toolDefs } = stepOptions("anthropic", model, request)
  const { system, messages } = toAnthropicRequest(thread.request().messages)
  const body = {
    model,
    max_tokens: Math.min(ANTHROPIC_MAX_TOKENS, identity.modelMetadata?.output ?? Infinity),
    ...anthropicEffort(model, identity.effort, identity.modelMetadata),
    ...(system && { system }),
    messages,
    ...(toolDefs.length && { tools: anthropicTools(toolDefs) }),
    ...(stream && { stream: true }),
  }
  const response = await callProvider({ provider: "anthropic", payload: body, key: settings.anthropicKey, stream, signal, timeoutMs: 300000 })
  if (!response.ok) throw providerStatusError("Anthropic", response, "Kiểm tra khóa API, model và hạn mức tài khoản Anthropic.")
  const contentType = String(response.headers?.get?.("content-type") || "").toLowerCase()
  const decoded = stream && contentType.includes("text/event-stream") && typeof response.body?.getReader === "function"
    ? await readJsonEvents(response.body, createAnthropicStreamDecoder(onDelta))
    : decodeAnthropicMessage(await response.json())
  if (decoded.error) throw Object.assign(new Error("Anthropic báo lỗi khi đang trả lời (" + decoded.error.code + ")."), { status: 529 })
  return {
    ...identity,
    model: responseModel(decoded.model, model),
    rawMessage: { role: "assistant", content: decoded.text, anthropic_content: decoded.raw },
    text: decoded.text.trim(),
    thought: decoded.thought.trim(),
    toolCalls: toolDefs.length ? decoded.toolCalls : [],
    usage: decoded.usage,
    emptyResponse: !decoded.text && !decoded.thought && !decoded.toolCalls.length && decoded.stopReason !== "refusal",
  }
}

const chatGptCredential = Object.freeze({
  required: false,
  message: "",
  vaultMessage: "Chưa đăng nhập ChatGPT. Hãy bấm “Tiếp tục với ChatGPT” ở mục Nhà cung cấp AI.",
  field: "chatgpt-model",
})
const chatGptCapabilities = Object.freeze({ tools: true, stream: true, vision: true })

// Usage-limit and eligibility codes from the ChatGPT plan route; the UI links to ChatGPT usage settings.
export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage"

export function chatGptFailureError(failure) {
  const code = String(failure?.code || "response_failed")
  const err = new Error(code.startsWith("subscription_sharing_usage_limit")
    ? "Đã chạm giới hạn dùng gói ChatGPT. Xem và quản lý mức dùng tại " + CHATGPT_USAGE_URL
    : "ChatGPT không hoàn tất câu trả lời (" + code + ").")
  err.code = code
  // Temporary availability codes may be retried with backoff; everything else stops the turn.
  if (code === "subscription_sharing_usage_unavailable" || code === "subscription_sharing_user_unavailable") err.status = 503
  return err
}

function chatGptStatusError(response) {
  const reason = response.headers.get("x-nixio-provider-reason")
    ?? (response.status === 429 ? "subscription_sharing_usage_limit_exceeded" : null)
  return reason
    ? Object.assign(chatGptFailureError({ code: reason }), { status: response.status })
    : providerStatusError("ChatGPT", response, "Kiểm tra đăng nhập ChatGPT và model đã chọn.")
}

async function callChatGptStep(request) {
  const { settings, thread, signal, onDelta } = request
  const model = chatGptModel(settings)
  const { identity, toolDefs } = stepOptions("chatgpt", model, request)
  if (!model) throw new Error("Hãy chọn model ChatGPT ở mục Nhà cung cấp AI.")
  const { instructions, input } = toResponsesRequest(thread.request().messages)
  const body = {
    model,
    ...responsesEffort(model, identity.effort, identity.modelMetadata),
    ...(identity.modelMetadata?.output && { max_output_tokens: identity.modelMetadata.output }),
    ...(instructions && { instructions }),
    input,
    ...(toolDefs.length && { tools: responsesTools(toolDefs), tool_choice: "auto" }),
    store: false,
    stream: true,
  }
  // The plan route only streams, so a non-streaming harness call still consumes the stream here.
  const response = await callProvider({ provider: "chatgpt", payload: body, stream: true, signal, timeoutMs: 600000 })
  if (!response.ok) throw chatGptStatusError(response)
  const decoded = await readJsonEvents(response.body, createResponsesStreamDecoder(identity.modelMetadata?.streaming === false ? undefined : onDelta))
  if (decoded.failure) throw chatGptFailureError(decoded.failure)
  if (!decoded.completed) throw Object.assign(new Error("Luồng trả lời ChatGPT bị ngắt trước khi hoàn tất."), { status: 503 })
  return {
    ...identity,
    model: responseModel(decoded.model, model),
    rawMessage: { role: "assistant", content: decoded.text },
    text: decoded.text.trim(),
    thought: decoded.thought.trim(),
    toolCalls: toolDefs.length ? decoded.toolCalls : [],
    usage: decoded.usage,
    emptyResponse: !decoded.text && !decoded.toolCalls.length,
  }
}

// Anthropic and ChatGPT keep the OpenAI chat thread; the assistant turn additionally carries what
// each API needs to replay it (Anthropic thinking blocks, Responses tool namespaces).
function createConvertedThread({ settings, history, systemPrompt, userText }) {
  const thread = createOpenAiThread({ settings, history, systemPrompt, userText })
  const appendAssistant = thread.appendAssistant
  thread.appendAssistant = (reply) => {
    appendAssistant(reply)
    const message = thread.messages[thread.messages.length - 1]
    if (Array.isArray(reply.rawMessage?.anthropic_content)) message.anthropic_content = reply.rawMessage.anthropic_content
    message.tool_calls.forEach((call, index) => {
      const namespace = reply.toolCalls[index]?.namespace
      if (namespace) call.namespace = namespace
    })
  }
  return thread
}

function prepareAnthropicCredential(settings, { vaultKeys, readField }) {
  if (vaultKeys) return settings
  const key = readField(anthropicCredential.field)
  if (!key) throw new Error(anthropicCredential.message)
  return { ...settings, anthropicKey: key }
}

function prepareChatGptCredential(settings, { vaultKeys }) {
  if (!vaultKeys) throw new Error("Đăng nhập ChatGPT chỉ dùng được trong ứng dụng desktop.")
  if (!chatGptModel(settings)) throw new Error("Hãy chọn model ChatGPT ở mục Nhà cung cấp AI.")
  return settings
}

const anthropicProvider = {
  id: "anthropic",
  label: "Anthropic",
  shape: "anthropic",
  endpoint: { kind: "fixed", host: "api.anthropic.com" },
  credential: anthropicCredential,
  models: { resolve: (settings) => [anthropicModel(settings)] },
  capabilities: anthropicCapabilities,
  labels: {
    agent: (settings) => `Claude (${anthropicModel(settings)})`,
    badge: (settings) => `Anthropic (${anthropicModel(settings)})`,
  },
  prepareCredential: prepareAnthropicCredential,
  callStep: callAnthropicStep,
  conversation: { pruneShape: "openai", createThread: createConvertedThread },
}

const chatGptProvider = {
  id: "chatgpt",
  label: "ChatGPT",
  shape: "responses",
  endpoint: { kind: "fixed", host: "api.openai.com" },
  credential: chatGptCredential,
  models: { resolve: (settings) => [chatGptModel(settings)].filter(Boolean) },
  capabilities: chatGptCapabilities,
  labels: {
    agent: (settings) => `ChatGPT (${chatGptModel(settings) || "?"})`,
    badge: (settings) => `ChatGPT · ${chatGptModel(settings) || "?"}`,
  },
  prepareCredential: prepareChatGptCredential,
  callStep: callChatGptStep,
  conversation: { pruneShape: "openai", createThread: createConvertedThread },
}

// One-shot text completion for the translation adapters, so every provider translates with the
// same prompts. Returns the text, normalized usage and whether the answer was cut short.
export async function completeProviderText({ settings, messages, signal, maxTokens = 8192 }) {
  if (settings?.provider === "anthropic") {
    const { system, messages: turns } = toAnthropicRequest(messages)
    const model = anthropicModel(settings)
    const response = await callProvider({
      provider: "anthropic",
      payload: {
        model,
        max_tokens: Math.min(maxTokens, settings.modelMetadata?.output ?? Infinity),
        ...anthropicEffort(model, settings.effort, settings.modelMetadata),
        ...(system && { system }),
        messages: turns,
      },
      key: settings.anthropicKey,
      signal,
      timeoutMs: 300000,
    })
    if (!response.ok) throw providerStatusError("Anthropic", response, "Kiểm tra khóa API, model và hạn mức tài khoản Anthropic.")
    const decoded = decodeAnthropicMessage(await response.json())
    return { model: responseModel(decoded.model, model), text: decoded.text, usage: decoded.usage, truncated: decoded.stopReason === "max_tokens" }
  }
  if (settings?.provider === "chatgpt") {
    const model = chatGptModel(settings)
    if (!model) throw new Error("Hãy chọn model ChatGPT ở mục Nhà cung cấp AI.")
    const { instructions, input } = toResponsesRequest(messages)
    const response = await callProvider({
      provider: "chatgpt",
      payload: {
        model,
        max_output_tokens: Math.min(maxTokens, settings.modelMetadata?.output ?? Infinity),
        ...responsesEffort(model, settings.effort, settings.modelMetadata),
        ...(instructions && { instructions }),
        input,
        store: false,
        stream: true,
      },
      stream: true,
      signal,
      timeoutMs: 600000,
    })
    if (!response.ok) throw chatGptStatusError(response)
    const decoded = await readJsonEvents(response.body, createResponsesStreamDecoder())
    if (decoded.failure?.code === "incomplete:max_output_tokens") return { model: responseModel(decoded.model, model), text: decoded.text, usage: decoded.usage, truncated: true }
    if (decoded.failure) throw chatGptFailureError(decoded.failure)
    if (!decoded.completed) throw Object.assign(new Error("Luồng trả lời ChatGPT bị ngắt trước khi hoàn tất."), { status: 503 })
    return { model: responseModel(decoded.model, model), text: decoded.text, usage: decoded.usage, truncated: false }
  }
  throw new Error("completeProviderText only handles anthropic and chatgpt.")
}

export const providerRegistry = createProviderRegistry([geminiProvider, openAiProvider, anthropicProvider, chatGptProvider], { fallbackId: "gemini" })

export function resolveProvider(settingsOrId) {
  return providerRegistry.resolve(settingsOrId)
}

export function providerModels(providerId, settings) {
  return providerRegistry.models(providerId, settings)
}

export function providerLabel(settingsOrId, variant = "agent") {
  return providerRegistry.label(settingsOrId, variant)
}
