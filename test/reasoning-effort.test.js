import assert from "node:assert/strict"
import test from "node:test"
import { providerRegistry } from "../src/provider-registry.js"
import { geminiEffort } from "../src/reasoning-effort.js"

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

async function ask(settings) {
  const provider = providerRegistry.resolve(settings)
  const thread = provider.conversation.createThread({ history: [], systemPrompt: "system", userText: "Question" })
  return provider.callStep({ settings, thread, toolDefs: [] })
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
    return Response.json({ content: [{ type: "text", text: "OK" }], stop_reason: "end_turn" })
  }
  const base = { provider: "anthropic", anthropicKey: "test-key" }
  await ask({ ...base, anthropicModel: "claude-sonnet-5-5", effort: "high" })
  await ask({ ...base, anthropicModel: "claude-haiku-5-5", effort: "high" })
  assert.deepEqual(seen[0].thinking, { type: "adaptive" })
  assert.deepEqual(seen[0].output_config, { effort: "high" })
  assert.equal(seen[1].output_config, undefined)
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
      listener({ ticket: "effort", type: "chunk", text: 'data: {"type":"response.completed","response":{}}\n\n' })
      listener({ ticket: "effort", type: "end" })
      return { ok: true, active: true }
    },
    providerCancel: async () => ({ ok: true }),
  }
  await ask({ provider: "chatgpt", chatgptModel: "gpt-6.2-sol", effort: "medium" })
  await ask({ provider: "chatgpt", chatgptModel: "gpt-4o", effort: "high" })
  assert.deepEqual(requests[0].payload.reasoning, { effort: "medium" })
  assert.equal(requests[1].payload.reasoning, undefined)
})
