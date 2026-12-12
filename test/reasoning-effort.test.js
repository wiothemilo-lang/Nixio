import assert from "node:assert/strict"
import test from "node:test"
import { completeProviderText, providerRegistry } from "../src/provider-registry.js"
import { effectiveEffort, geminiEffort, supportedEfforts } from "../src/reasoning-effort.js"

function respondWithCapture(t) {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const payloads = []
  globalThis.fetch = async (url, options) => {
    payloads.push(JSON.parse(options.body))
    if (String(url).includes("gemini-3.1-flash-lite")) return new Response("", { status: 503 })
    return Response.json({ choices: [{ message: { content: "OK" } }] })
  }
  return payloads
}

async function ask(settings, options = {}) {
  const provider = providerRegistry.resolve(settings)
  const thread = provider.conversation.createThread({ history: [], systemPrompt: "system", userText: "Question" })
  return provider.callStep({ settings, thread, toolDefs: [], ...options })
}

test("Gemini effort follows the active model including the automatic fallback", async (t) => {
  const bodies = respondWithCapture(t)
  await ask({ provider: "gemini", key: "test-key", model: "auto", effort: "medium" })
  assert.deepEqual(bodies[0].generationConfig, { thinkingConfig: { thinkingLevel: "medium" } })
  assert.deepEqual(bodies[1].generationConfig, { thinkingConfig: { thinkingBudget: 2048 } })
  await ask({ provider: "gemini", key: "test-key", model: "gemini-3.5-flash-lite", effort: "" })
  assert.equal("generationConfig" in bodies[2], false)
})

test("geminiEffort tolerates a missing model and normalises the model name", () => {
  assert.deepEqual(geminiEffort(undefined, "high"), {})
  assert.deepEqual(geminiEffort("", "high"), {})
  assert.deepEqual(geminiEffort("google/gemini-2.5-pro", "high"), {
    generationConfig: { thinkingConfig: { thinkingBudget: 8192 } },
  })
  assert.deepEqual(geminiEffort("GEMINI-2.5-FLASH", "low"), {
    generationConfig: { thinkingConfig: { thinkingBudget: 512 } },
  })
  assert.deepEqual(geminiEffort("gemini-3.1-flash-lite", ""), {})
})

test("chat sends effort to supported OpenAI-compatible models and omits it otherwise", async (t) => {
  const bodies = respondWithCapture(t)
  const base = { provider: "openai", baseUrl: "http://localhost:11434/v1" }
  await ask({ ...base, llmModel: "deepseek-v4-pro", effort: "high" })
  await ask({ ...base, llmModel: "gpt-5", effort: "medium" })
  await ask({ ...base, llmModel: "gpt-5", effort: "invalid" })
  await ask({ ...base, llmModel: "qwen2.5:7b", effort: "high" })
  await ask({ ...base, llmModel: "gpt-5.1-chat-latest", effort: "high" })
  await ask({ ...base, llmModel: "o1-mini", effort: "high" })
  assert.equal(bodies[0].reasoning_effort, "max")
  assert.equal(bodies[1].reasoning_effort, "medium")
  assert.equal("temperature" in bodies[1], false)
  assert.equal("reasoning_effort" in bodies[2], false)
  assert.equal("reasoning_effort" in bodies[3], false)
  assert.equal(bodies[3].temperature, 0.3)
  assert.equal("reasoning_effort" in bodies[4], false)
  assert.equal("reasoning_effort" in bodies[5], false)
})

test("the selected Gemini catalogue model receives its supported effort", async (t) => {
  const bodies = respondWithCapture(t)
  await ask({ provider: "gemini", key: "test-key", model: "gemini-3.1-pro-preview", effort: "medium" })
  assert.deepEqual(bodies[0].generationConfig, { thinkingConfig: { thinkingLevel: "high" } })
  assert.deepEqual(providerRegistry.resolve("gemini").models.resolve({ model: "gemini-3.1-pro-preview" }), ["gemini-3.1-pro-preview"])
  assert.deepEqual(geminiEffort("gemini-2.0-flash", "high"), {})
})

test("Anthropic uses adaptive effort only for supported models", async (t) => {
  const seen = []
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async (_url, options) => {
    seen.push(JSON.parse(options.body))
    return Response.json({ model: "claude-served", content: [{ type: "text", text: "OK" }], stop_reason: "end_turn" })
  }
  const base = { provider: "anthropic", anthropicKey: "test-key" }
  await ask({ ...base, anthropicModel: "claude-sonnet-5-5", effort: "high" })
  await ask({ ...base, anthropicModel: "claude-haiku-5-5", effort: "high" })
  assert.deepEqual(seen[0].thinking, { type: "adaptive" })
  assert.deepEqual(seen[0].output_config, { effort: "high" })
  assert.equal(seen[1].output_config, undefined)

  const settings = {
    ...base, anthropicModel: "alias",
    modelMetadata: { apiId: "claude-custom", variants: ["medium"], defaultVariant: "medium", output: 768, streaming: false },
  }
  const reply = await ask(settings, { stream: true })
  const completion = await completeProviderText({ settings, messages: [{ role: "user", content: "Text" }], maxTokens: 512 })
  assert.equal(reply.model, "claude-served")
  assert.equal(completion.model, "claude-served")
  assert.deepEqual(seen.slice(2).map(request => request.max_tokens), [768, 512])
  for (const request of seen.slice(2)) {
    assert.equal(request.model, "claude-custom")
    assert.equal(request.stream, undefined)
    assert.deepEqual(request.thinking, { type: "adaptive" })
    assert.deepEqual(request.output_config, { effort: "medium" })
  }
})

test("ChatGPT forwards reasoning effort in the Responses request submitted to desktop", async (t) => {
  const original = globalThis.khungThoaiDesktop
  t.after(() => { globalThis.khungThoaiDesktop = original })
  const requests = []
  let listener
  globalThis.khungThoaiDesktop = {
    providerRequest: async () => assert.fail("Responses must stream"),
    providerStream: async (envelope) => {
      requests.push(envelope)
      return { ok: true, ticket: "effort", status: 200, contentType: "sse" }
    },
    onProviderEvent: callback => { listener = callback; return () => {} },
    providerActivate: async () => {
      listener({ ticket: "effort", type: "chunk", text: 'data: {"type":"response.completed","response":{"model":"gpt-served"}}\n\n' })
      listener({ ticket: "effort", type: "end" })
      return { ok: true, active: true }
    },
    providerCancel: async () => ({ ok: true }),
  }
  await ask({ provider: "chatgpt", chatgptModel: "gpt-6.2-sol", effort: "medium" })
  await ask({ provider: "chatgpt", chatgptModel: "gpt-4o", effort: "high" })
  assert.deepEqual(requests[0].payload.reasoning, { effort: "medium" })
  assert.equal(requests[1].payload.reasoning, undefined)

  const settings = {
    provider: "chatgpt", chatgptModel: "custom",
    modelMetadata: { variants: ["low"], defaultVariant: "low", output: 2048, streaming: false },
  }
  const reply = await ask(settings)
  const completion = await completeProviderText({ settings, messages: [{ role: "user", content: "Text" }] })
  assert.equal(reply.model, "gpt-served")
  assert.equal(completion.model, "gpt-served")
  for (const { payload } of requests.slice(2)) {
    assert.equal(payload.stream, true)
    assert.equal(payload.store, false)
    assert.equal(payload.max_output_tokens, 2048)
    assert.deepEqual(payload.reasoning, { effort: "low" })
  }
})

test("the picker exposes native levels, explicit restrictions and no guesses for unknown models", () => {
  for (const [provider, model, levels] of [
    ["gemini", "auto", ["low", "medium", "high"]],
    ["gemini", "gemini-3.1-pro-preview", ["low", "high"]],
    ["gemini", "gemini-2.0-flash", []],
    ["openai", "vendor/gpt-oss:20b", ["low", "medium", "high"]],
    ["openai", "gpt-5.1-chat-latest", []],
    ["openai", "o1-mini", []],
    ["openai", "vendor/unknown", []],
    ["chatgpt", "gpt-5-pro", ["high"]],
    ["anthropic", "claude-haiku-5-5", []],
    ["anthropic", "claude-opus-4-6", ["low", "medium", "high"]],
  ]) {
    assert.deepEqual(supportedEfforts(provider, model), levels, model)
    assert.deepEqual(supportedEfforts(provider, model, { variants: [] }), [], model)
    assert.equal(effectiveEffort(provider, model, { variants: [] }, "high"), "", model)
  }
  const declared = { variants: ["low", "high"], defaultVariant: "high" }
  assert.deepEqual(supportedEfforts("openai", "vendor/custom", declared), declared.variants)
  assert.equal(effectiveEffort("openai", "vendor/custom", declared, "low"), "low")
  assert.equal(effectiveEffort("openai", "vendor/custom", declared, ""), "high")
  assert.equal(effectiveEffort("openai", "vendor/custom", declared, "medium"), "high")
  assert.equal(effectiveEffort("openai", "vendor/custom", { variants: ["low"] }, "high"), "")
})

test("a Gemini fallback rebuilds generation, streaming and tool options for the actual responder", async t => {
  const requests = []
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(init.body) })
    if (requests.length === 1) return new Response(null, { status: 429 })
    return Response.json({
      modelVersion: "gemini-2.5-flash-lite-001",
      candidates: [{ content: { parts: [{ text: "OK" }, { functionCall: { name: "edit" } }] } }],
    })
  }
  const fallback = { streaming: false, toolCalling: false, output: 1024, variants: ["low"], defaultVariant: "low" }
  const reply = await ask({
    provider: "gemini", model: "auto", key: "test-key", effort: "high",
    modelMetadataById: {
      "gemini-3.1-flash-lite": { output: 4096, variants: ["high"] },
      "gemini-2.5-flash-lite": fallback,
    },
  }, { stream: true, toolDefs: [{ name: "edit" }] })
  assert.match(requests[0].url, /:streamGenerateContent/)
  assert.match(requests[1].url, /:generateContent/)
  assert.deepEqual(requests[0].body.generationConfig, { maxOutputTokens: 4096, thinkingConfig: { thinkingLevel: "high" } })
  assert.deepEqual(requests[1].body.generationConfig, { maxOutputTokens: 1024, thinkingConfig: { thinkingBudget: 512 } })
  assert.equal(requests[0].body.tools[0].functionDeclarations[0].name, "edit")
  assert.equal(requests[1].body.tools, undefined)
  assert.equal(reply.model, "gemini-2.5-flash-lite-001")
  assert.equal(reply.effort, "low")
  assert.equal(reply.modelMetadata, fallback)
  assert.deepEqual(reply.toolCalls, [])
})

test("streaming Chat Completions sends the alias verbatim and ignores tool markers on text-only gateways", async t => {
  const requests = []
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    const delta = {
      content: 'Text <tool_call>{"name":"edit"}</tool_call>',
      tool_calls: [{ id: "1", index: 0, function: { name: "edit", arguments: "{}" } }],
    }
    const chunk = { model: "served/snapshot", choices: [{ delta }] }
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  }
  const settings = {
    provider: "openai", baseUrl: "https://gateway.example/v1", llmModel: "alias",
    modelMetadata: { apiId: "vendor/model-name", variants: ["high"], defaultVariant: "high", toolCalling: false, output: 4096 },
  }
  const options = { stream: true, toolDefs: [{ name: "edit" }] }
  const reply = await ask(settings, options)
  assert.equal(requests[0].model, "vendor/model-name")
  assert.equal(requests[0].reasoning_effort, "high")
  assert.equal(requests[0].max_tokens, 4096)
  assert.equal(requests[0].tools, undefined)
  assert.equal(reply.model, "served/snapshot")
  assert.deepEqual(reply.toolCalls, [])
  const enabled = await ask({ ...settings, modelMetadata: { apiId: "gpt-5", variants: [], output: 2048 } }, options)
  assert.equal(requests[1].max_completion_tokens, 2048)
  assert.equal(requests[1].reasoning_effort, undefined)
  assert.equal(requests[1].tools[0].function.name, "edit")
  assert.equal(enabled.toolCalls[0].name, "edit")
})
