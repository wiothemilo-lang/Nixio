import assert from "node:assert/strict"
import test from "node:test"
import {
  ANTHROPIC_DEFAULT_MODEL,
  RESPONSES_TOOL_NAMESPACE,
  anthropicTools,
  createAnthropicStreamDecoder,
  createResponsesStreamDecoder,
  decodeAnthropicMessage,
  responsesTools,
  toAnthropicRequest,
  toResponsesRequest,
} from "../src/provider-formats.js"

const thread = [
  { role: "system", content: "Bạn là trợ lý." },
  { role: "user", content: "Dịch trang 1" },
  {
    role: "assistant",
    content: "Đang đọc trang.",
    tool_calls: [{ id: "call_1", type: "function", function: { name: "inspect_page_image", arguments: "{\"page\":1}" } }],
  },
  { role: "tool", tool_call_id: "call_1", content: "{\"ok\":true}" },
  {
    role: "user",
    content: [
      { type: "text", text: "[Ảnh đính kèm]" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ],
  },
]

test("the OpenAI chat thread becomes an alternating Anthropic request with tool results first", () => {
  const { system, messages } = toAnthropicRequest(thread)
  assert.equal(system, "Bạn là trợ lý.")
  assert.deepEqual(messages.map((message) => message.role), ["user", "assistant", "user"])
  assert.deepEqual(messages[1].content, [
    { type: "text", text: "Đang đọc trang." },
    { type: "tool_use", id: "call_1", name: "inspect_page_image", input: { page: 1 } },
  ])
  assert.deepEqual(messages[2].content[0], { type: "tool_result", tool_use_id: "call_1", content: "{\"ok\":true}" })
  assert.deepEqual(messages[2].content[2], { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } })
})

test("an Anthropic assistant turn replays its raw blocks, thinking signatures included", () => {
  const raw = [{ type: "thinking", thinking: "…", signature: "sig" }, { type: "tool_use", id: "t1", name: "x", input: {} }]
  const { messages } = toAnthropicRequest([{ role: "assistant", content: "", anthropic_content: raw }])
  assert.equal(messages[0].role, "user", "a thread never starts with the assistant")
  assert.deepEqual(messages[1].content, raw)
})

test("the thread becomes Responses input with instructions instead of a system item", () => {
  const { instructions, input } = toResponsesRequest(thread)
  assert.equal(instructions, "Bạn là trợ lý.")
  assert.equal(input.some((item) => item.role === "system"), false)
  assert.deepEqual(input[0], { role: "user", content: [{ type: "input_text", text: "Dịch trang 1" }] })
  assert.deepEqual(input[1], { role: "assistant", content: "Đang đọc trang." })
  assert.deepEqual(input[2], { type: "function_call", call_id: "call_1", name: "inspect_page_image", arguments: "{\"page\":1}" })
  assert.deepEqual(input[3], { type: "function_call_output", call_id: "call_1", output: "{\"ok\":true}" })
  assert.deepEqual(input[4].content[1], { type: "input_image", image_url: "data:image/png;base64,AAAA" })
})

test("tools are grouped in one non-strict namespace for the ChatGPT plan route", () => {
  const defs = [{ name: "a", description: "A", parameters: { type: "object", properties: {} } }]
  const [group] = responsesTools(defs)
  assert.equal(group.type, "namespace")
  assert.equal(group.name, RESPONSES_TOOL_NAMESPACE)
  assert.deepEqual(group.tools[0], { type: "function", name: "a", description: "A", parameters: defs[0].parameters, strict: false })
  assert.deepEqual(responsesTools([]), [])
  assert.deepEqual(anthropicTools(defs), [{ name: "a", description: "A", input_schema: defs[0].parameters }])
})

test("the Anthropic stream decoder assembles text, thinking and tool input", () => {
  const deltas = []
  const decoder = createAnthropicStreamDecoder((delta) => deltas.push(delta))
  for (const event of [
    { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 5 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "nghĩ" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Xin chào" } },
    { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "t1", name: "edit", input: {} } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"box\":" } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "2}" } },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
  ]) decoder.push(event)
  const result = decoder.result()
  assert.equal(result.text, "Xin chào")
  assert.equal(result.thought, "nghĩ")
  assert.deepEqual(result.toolCalls, [{ id: "t1", name: "edit", args: { box: 2 } }])
  assert.deepEqual(result.raw[0], { type: "thinking", thinking: "nghĩ", signature: "sig" })
  assert.deepEqual(result.usage, { promptTokens: 15, outputTokens: 7, cachedTokens: 5, totalTokens: 22 })
  assert.deepEqual(deltas, [{ text: "", thought: "nghĩ" }, { text: "Xin chào", thought: "" }])
  assert.equal(result.stopReason, "tool_use")
})

test("a non-streamed Anthropic answer decodes the same way, and broken tool JSON is flagged", () => {
  const decoded = decodeAnthropicMessage({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 2 } })
  assert.equal(decoded.text, "ok")
  assert.equal(decoded.usage.totalTokens, 3)
  // Untrusted counters are reported as unmeasured, never as NaN or a free measured zero: an invalid
  // output count leaves the field out so the ledger estimates it from the response text.
  const broken = decodeAnthropicMessage({ content: [], usage: { input_tokens: 100, output_tokens: "oops" } })
  assert.deepEqual(broken.usage, { promptTokens: 100, cachedTokens: 0 })
  // A genuine measured zero is still a measurement.
  assert.deepEqual(
    decodeAnthropicMessage({ content: [], usage: { input_tokens: 100, output_tokens: 0 } }).usage,
    { promptTokens: 100, outputTokens: 0, cachedTokens: 0, totalTokens: 100 },
  )
  // A missing output counter is unmeasured too, and an invalid input does not let the cache count
  // pass as a complete prompt total.
  assert.deepEqual(
    decodeAnthropicMessage({ content: [], usage: { input_tokens: 100 } }).usage,
    { promptTokens: 100, cachedTokens: 0 },
  )
  assert.deepEqual(
    decodeAnthropicMessage({ content: [], usage: { input_tokens: "x", cache_read_input_tokens: 5, output_tokens: 2 } }).usage,
    { outputTokens: 2, cachedTokens: 5 },
  )
  const decoder = createAnthropicStreamDecoder()
  decoder.push({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "x" } })
  decoder.push({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{oops" } })
  assert.ok(decoder.result().toolCalls[0].argsError)
  assert.equal(ANTHROPIC_DEFAULT_MODEL, "claude-sonnet-5-5")
})

test("the Responses decoder only succeeds on response.completed and keeps failure codes", () => {
  const decoder = createResponsesStreamDecoder()
  decoder.push({ type: "response.output_text.delta", delta: "Chào" })
  decoder.push({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", call_id: "c1", name: "edit", arguments: "", namespace: "nixio" } })
  decoder.push({ type: "response.function_call_arguments.delta", output_index: 1, delta: "{\"a\":" })
  decoder.push({ type: "response.function_call_arguments.delta", output_index: 1, delta: "1}" })
  decoder.push({ type: "response.completed", response: { usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7, input_tokens_details: { cached_tokens: 1 } } } })
  const ok = decoder.result()
  assert.equal(ok.completed, true)
  assert.equal(ok.text, "Chào")
  assert.deepEqual(ok.toolCalls, [{ id: "c1", name: "edit", args: { a: 1 }, namespace: "nixio" }])
  assert.deepEqual(ok.usage, { promptTokens: 3, outputTokens: 4, cachedTokens: 1, totalTokens: 7 })

  const cut = createResponsesStreamDecoder()
  cut.push({ type: "response.output_text.delta", delta: "nửa" })
  assert.equal(cut.result().completed, false, "an interrupted stream is not a success")

  const limited = createResponsesStreamDecoder()
  limited.push({ type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded" } } })
  assert.deepEqual(limited.result().failure, { code: "subscription_sharing_usage_limit_exceeded" })
})
