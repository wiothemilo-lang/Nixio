import assert from "node:assert/strict"
import test from "node:test"
import { resolveProvider } from "../src/provider-registry.js"
import { translateBoxesForProvider } from "../src/translation.js"

function sse(events) {
  const text = events.map((event) => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join("")
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function withFetch(t, handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    return handler(calls.length - 1)
  }
  t.after(() => { globalThis.fetch = original })
  return calls
}

test("an Anthropic agent step streams tool use and replays it on the next request", async (t) => {
  const calls = withFetch(t, (index) => index === 0
    ? sse([
      { type: "message_start", message: { usage: { input_tokens: 9 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Đọc trang." } },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "list_pages", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } },
      { type: "message_stop" },
    ])
    : new Response(JSON.stringify({ content: [{ type: "text", text: "Xong." }], stop_reason: "end_turn", usage: { input_tokens: 20, output_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } }))
  const provider = resolveProvider("anthropic")
  const settings = { provider: "anthropic", anthropicModel: "claude-opus-5-5", anthropicKey: "sk-ant-test" }
  const thread = provider.conversation.createThread({ settings, history: [], systemPrompt: "Hệ thống", userText: "Liệt kê trang" })
  const toolDefs = [{ name: "list_pages", description: "List pages", parameters: { type: "object", properties: {} } }]
  const deltas = []
  const reply = await provider.callStep({ settings, thread, toolDefs, stream: true, onDelta: (delta) => deltas.push(delta) })

  assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages")
  assert.equal(calls[0].init.headers["x-api-key"], "sk-ant-test")
  assert.equal(calls[0].init.headers["anthropic-version"], "2023-06-01")
  assert.equal(calls[0].body.model, "claude-opus-5-5")
  assert.equal(calls[0].body.system, "Hệ thống")
  assert.equal(calls[0].body.stream, true)
  assert.deepEqual(calls[0].body.tools, [{ name: "list_pages", description: "List pages", input_schema: { type: "object", properties: {} } }])
  assert.equal(reply.text, "Đọc trang.")
  assert.deepEqual(reply.toolCalls, [{ id: "toolu_1", name: "list_pages", args: {} }])
  assert.equal(reply.emptyResponse, false)
  assert.deepEqual(deltas, [{ text: "Đọc trang.", thought: "" }])

  thread.appendAssistant(reply)
  thread.appendToolResults({ entries: [{ id: "toolu_1", name: "list_pages", ok: true, retained: { text: "3 trang" } }], reminders: [] })
  const next = await provider.callStep({ settings, thread, toolDefs, stream: false })
  assert.equal(next.text, "Xong.")
  const replay = calls[1].body.messages
  assert.deepEqual(replay.map((message) => message.role), ["user", "assistant", "user"])
  assert.deepEqual(replay[1].content[1], { type: "tool_use", id: "toolu_1", name: "list_pages", input: {} })
  assert.deepEqual(replay[2].content[0], { type: "tool_result", tool_use_id: "toolu_1", content: "3 trang" })
})

test("box translation through Anthropic reuses the shared prompts and books usage", async (t) => {
  const calls = withFetch(t, () => new Response(JSON.stringify({
    content: [{ type: "text", text: "{\"lines\":[{\"id\":\"B1\",\"text\":\"Xin chào\"}]}" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 30, output_tokens: 8 },
  }), { status: 200, headers: { "content-type": "application/json" } }))
  const usage = []
  const result = await translateBoxesForProvider("anthropic", null, [{ id: "b1", text: "Hello" }], {
    provider: "anthropic",
    anthropicKey: "sk-ant-test",
    source: "English",
    target: "Vietnamese",
    onUsage: (entry) => usage.push(entry),
    retryDelayMs: 1,
  })
  assert.equal(calls[0].body.model, "claude-sonnet-5-5")
  assert.equal(calls[0].body.messages[0].role, "user")
  assert.ok(calls[0].body.system)
  assert.equal(usage[0].provider, "anthropic")
  assert.equal(usage[0].tokens.promptTokens, 30)
  assert.deepEqual(result.map((line) => [line.boxId, line.text]), [["b1", "Xin chào"]])
})
