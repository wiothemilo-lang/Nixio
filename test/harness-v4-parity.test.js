import assert from "node:assert/strict"
import test from "node:test"
import {
  RESPONSES_TOOL_NAMESPACE,
  anthropicTools,
  createAnthropicStreamDecoder,
  createResponsesStreamDecoder,
  decodeAnthropicMessage,
  responsesTools,
  toAnthropicRequest,
  toResponsesRequest,
} from "../src/provider-formats.js"
import {
  anthropicEffort,
  geminiEffort,
  isDeepSeekThinkingModel,
  normalizeEffort,
  openAiChatOptions,
  responsesEffort,
  supportsReasoningEffort,
} from "../src/reasoning-effort.js"
import {
  budgetGate,
  budgetStatus,
  createLedger,
  hydrateLedger,
  normalizePrice,
  priceKey,
  priceTokens,
  recordCall,
} from "../src/token-accounting.js"
import {
  createToolRegistry,
  validateToolArgs,
} from "../src/tool-registry.js"
import {
  createTranslationMemoryStore,
  foldSourceText,
  glossaryVersion,
  lookupTranslation,
  normalizeSourceText,
  planBoxTranslations,
  pruneTranslationMemory,
  translationMemoryEntryLimit,
  translationMemoryScope,
} from "../src/translation-memory.js"

// --- reasoning-effort parity (5 tests) ---

test("normalizeEffort accepts canonical lowercase levels and rejects invalid strings", () => {
  assert.equal(normalizeEffort("low"), "low")
  assert.equal(normalizeEffort("medium"), "medium")
  assert.equal(normalizeEffort("high"), "high")
  assert.equal(normalizeEffort("LOW"), "")
  assert.equal(normalizeEffort("extreme"), "")
  assert.equal(normalizeEffort(null), "")
})

test("geminiEffort maps Gemini 3.x to thinkingLevel and Gemini 2.5 to thinkingBudget", () => {
  assert.deepEqual(geminiEffort("gemini-3.1-flash-lite", "low"), {
    generationConfig: { thinkingConfig: { thinkingLevel: "low" } },
  })
  const g25 = geminiEffort("gemini-2.5-flash", "medium")
  assert.equal(g25.generationConfig?.thinkingConfig?.thinkingBudget, 2048)
  assert.deepEqual(geminiEffort("gemini-1.5-pro", "high"), {})
})

test("isDeepSeekThinkingModel and openAiChatOptions gate reasoning_effort strictly", () => {
  assert.equal(isDeepSeekThinkingModel("deepseek-v4-pro"), true)
  assert.equal(isDeepSeekThinkingModel("deepseek-flash"), true)
  assert.equal(isDeepSeekThinkingModel("llama3.2"), false)
  assert.deepEqual(openAiChatOptions("o3-mini", "high"), { reasoning_effort: "high" })
  assert.deepEqual(openAiChatOptions("llama3.2", "high"), { temperature: 0.3 })
})

test("anthropicEffort and responsesEffort return empty object for unsupported models or empty effort", () => {
  assert.deepEqual(anthropicEffort("claude-sonnet-4-6", "medium"), {
    thinking: { type: "adaptive" },
    output_config: { effort: "medium" },
  })
  assert.deepEqual(anthropicEffort("claude-3-haiku", "medium"), {})
  assert.deepEqual(anthropicEffort("claude-sonnet-4-6", ""), {})

  assert.deepEqual(responsesEffort("gpt-5", "high"), { reasoning: { effort: "high" } })
  assert.deepEqual(responsesEffort("gpt-5", ""), {})
})

test("supportsReasoningEffort returns false for non-thinking models across providers", () => {
  assert.equal(supportsReasoningEffort("gemini", "gemini-3.1-flash-lite"), true)
  assert.equal(supportsReasoningEffort("gemini", "gemini-1.5-flash"), false)
  assert.equal(supportsReasoningEffort("openai", "gpt-4o-mini"), false)
  assert.equal(supportsReasoningEffort("openai", "o4-mini"), true)
  assert.equal(supportsReasoningEffort("anthropic", "claude-sonnet-4-6"), true)
  assert.equal(supportsReasoningEffort("anthropic", "claude-3-haiku"), false)
})

// --- provider-formats parity (6 tests) ---

test("toAnthropicRequest merges consecutive same-role messages and extracts system text", () => {
  const req = toAnthropicRequest([
    { role: "system", content: "Sys 1" },
    { role: "system", content: "Sys 2" },
    { role: "user", content: "Part A" },
    { role: "user", content: "Part B" },
  ])
  assert.equal(req.system, "Sys 1\n\nSys 2")
  assert.equal(req.messages.length, 1)
  assert.equal(req.messages[0].role, "user")
  assert.equal(req.messages[0].content.length, 2)
})

test("anthropicTools preserves name, description and input_schema for every definition", () => {
  const defs = [
    { name: "update_box", description: "Edit box", parameters: { type: "object", required: ["boxId"], properties: { boxId: { type: "string" } } } },
  ]
  const out = anthropicTools(defs)
  assert.equal(out.length, 1)
  assert.equal(out[0].name, "update_box")
  assert.deepEqual(out[0].input_schema, defs[0].parameters)
})

test("decodeAnthropicMessage extracts tool_use blocks, thinking text and total token usage", () => {
  const decoded = decodeAnthropicMessage({
    stop_reason: "tool_use",
    usage: { input_tokens: 40, output_tokens: 15 },
    content: [
      { type: "thinking", thinking: "Step 1" },
      { type: "text", text: "Updating box." },
      { type: "tool_use", id: "tu_1", name: "update_box", input: { boxId: "b1", text: "Xin chào" } },
    ],
  })
  assert.equal(decoded.thought, "Step 1")
  assert.equal(decoded.text, "Updating box.")
  assert.deepEqual(decoded.toolCalls, [{ id: "tu_1", name: "update_box", args: { boxId: "b1", text: "Xin chào" } }])
  assert.equal(decoded.usage.totalTokens, 55)
})

test("createAnthropicStreamDecoder marks invalid streamed tool JSON with argsError instead of crashing", () => {
  const decoder = createAnthropicStreamDecoder()
  decoder.push({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_bad", name: "update_box", input: {} } })
  decoder.push({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"boxId\":" } })
  decoder.push({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } })
  const res = decoder.result()
  assert.equal(res.toolCalls.length, 1)
  assert.equal(res.toolCalls[0].id, "tu_bad")
  assert.ok(res.toolCalls[0].argsError)
})

test("toResponsesRequest and responsesTools emit non-strict namespace tools and function_call items", () => {
  const req = toResponsesRequest([
    { role: "system", content: "Rules" },
    { role: "user", content: "Hi" },
    { role: "assistant", content: "", tool_calls: [{ id: "fc_1", type: "function", function: { name: "list_boxes", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "fc_1", content: "[]" },
  ])
  assert.equal(req.instructions, "Rules")
  assert.equal(req.input.some((it) => it.type === "function_call" && it.call_id === "fc_1"), true)
  assert.equal(req.input.some((it) => it.type === "function_call_output" && it.call_id === "fc_1"), true)

  const [ns] = responsesTools([{ name: "list_boxes", description: "List", parameters: { type: "object", properties: {} } }])
  assert.equal(ns.name, RESPONSES_TOOL_NAMESPACE)
  assert.equal(ns.tools[0].strict, false)
})

test("createResponsesStreamDecoder assembles text deltas and function_call arguments", () => {
  const deltas = []
  const dec = createResponsesStreamDecoder((d) => deltas.push(d))
  dec.push({ type: "response.output_text.delta", delta: "Chào " })
  dec.push({ type: "response.output_text.delta", delta: "bạn!" })
  dec.push({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "item_1", call_id: "call_9", name: "list_boxes", arguments: "" } })
  dec.push({ type: "response.function_call_arguments.delta", output_index: 1, item_id: "item_1", delta: "{\"page\":1}" })
  dec.push({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 } } })
  const res = dec.result()
  assert.equal(res.text, "Chào bạn!")
  assert.equal(res.toolCalls.length, 1)
  assert.equal(res.toolCalls[0].name, "list_boxes")
  assert.deepEqual(res.toolCalls[0].args, { page: 1 })
  assert.equal(res.usage.totalTokens, 20)
  assert.equal(deltas.length, 2)
})

// --- tool-registry edge cases (5 tests) ---

test("validateToolArgs enforces required fields, types, numeric bounds and enums", () => {
  const schema = {
    type: "object",
    required: ["boxId", "size"],
    properties: {
      boxId: { type: "string" },
      size: { type: "number", minimum: 6, maximum: 120 },
      align: { type: "string", enum: ["left", "center", "right"] },
    },
  }
  assert.equal(validateToolArgs(schema, { boxId: "b1", size: 20, align: "center" }).ok, true)
  assert.equal(validateToolArgs(schema, { size: 20 }).ok, false)
  assert.equal(validateToolArgs(schema, { boxId: "b1", size: 2 }).ok, false)
  assert.equal(validateToolArgs(schema, { boxId: "b1", size: 20, align: "justify" }).ok, false)
  assert.equal(validateToolArgs(schema, { boxId: "b1", size: Number.NaN }).ok, false)
})

test("validateToolArgs rejects array and primitive root arguments cleanly", () => {
  const schema = { type: "object", properties: { q: { type: "string" } } }
  assert.equal(validateToolArgs(schema, ["not", "object"]).ok, false)
  assert.equal(validateToolArgs(schema, "string").ok, false)
  assert.equal(validateToolArgs(schema, 123).ok, false)
  // Empty/null object is normalized to {} and fails when required fields exist.
  assert.equal(validateToolArgs({ type: "object", required: ["q"], properties: { q: { type: "string" } } }, null).ok, false)
})

test("createToolRegistry hides host-gated tools when their host hook is absent", () => {
  const entry = {
    name: "host_ocr",
    category: "read",
    description: "Needs OCR hook",
    parameters: { type: "object", properties: {} },
    sandbox: { host: ["ocr"] },
    run: async () => ({ summary: "ok", data: {} }),
  }
  const withoutHook = createToolRegistry([entry], { host: { ocr: false } })
  assert.equal(withoutHook.definitions().length, 0)

  const withHook = createToolRegistry([entry], { host: { ocr: true } })
  assert.equal(withHook.definitions().length, 1)
})

test("createToolRegistry returns structured failure when dispatching an unknown tool", async () => {
  const reg = createToolRegistry([])
  const res = await reg.dispatch("does_not_exist", {})
  assert.equal(res.ok, false)
  assert.ok(res.error)
})

test("createToolRegistry propagates handler exceptions and preserves custom timeoutMs metadata", async () => {
  const reg = createToolRegistry([
    {
      name: "failing_tool",
      category: "read",
      description: "Throws structured error",
      timeoutMs: 2500,
      parameters: { type: "object", properties: {} },
      run: async () => {
        const err = new Error("upstream aborted")
        err.code = "TIMEOUT"
        throw err
      },
    },
  ])
  assert.equal(reg.timeoutMs("failing_tool"), 2500)
  const res = await reg.dispatch("failing_tool", {})
  assert.equal(res.ok, false)
  assert.equal(res.code, "TIMEOUT")
  assert.match(res.error, /upstream aborted/)
})

// --- token-accounting edge cases (5 tests) ---

test("normalizePrice rejects negative, NaN and Infinity rates", () => {
  assert.equal(normalizePrice({ inputPerMTok: -1, outputPerMTok: 2 }), null)
  assert.equal(normalizePrice({ inputPerMTok: Number.NaN, outputPerMTok: 2 }), null)
  assert.equal(normalizePrice({ inputPerMTok: Number.POSITIVE_INFINITY, outputPerMTok: 2 }), null)
  assert.deepEqual(normalizePrice({ inputPerMTok: 0.5, outputPerMTok: 1.5, cachedPerMTok: 0.1 }), {
    inputPerMTok: 0.5,
    outputPerMTok: 1.5,
    cachedPerMTok: 0.1,
  })
})

test("priceTokens bills cached input tokens at cachedPerMTok without exceeding promptTokens", () => {
  const priced = priceTokens(
    { inputPerMTok: 10, outputPerMTok: 20, cachedPerMTok: 1 },
    { promptTokens: 1_000_000, completionTokens: 500_000, cachedTokens: 600_000 },
  )
  // 400k uncached * $10/M ($4) + 600k cached * $1/M ($0.6) + 500k output * $20/M ($10) = $14.6
  assert.equal(priced.priced, true)
  assert.ok(Math.abs(priced.costUsd - 14.6) < 1e-6)
})

test("recordCall aggregates totals immutably across multiple providers", () => {
  let ledger = createLedger()
  ;({ ledger } = recordCall(ledger, {
    provider: "gemini",
    model: "gemini-3.1-flash-lite",
    tokens: { promptTokens: 100, completionTokens: 50 },
  }))
  ;({ ledger } = recordCall(ledger, {
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    tokens: { promptTokens: 200, completionTokens: 80 },
  }))
  assert.equal(ledger.totals.calls, 2)
  assert.equal(ledger.totals.promptTokens, 300)
  assert.equal(ledger.totals.completionTokens, 130)
})

test("budgetStatus and budgetGate trip accurately when USD spend reaches limitUsd", () => {
  let ledger = createLedger()
  ledger.budget.limitUsd = 0.01
  ledger.prices[priceKey("openai", "gpt-5")] = { inputPerMTok: 10, outputPerMTok: 20, cachedPerMTok: 1 }
  ;({ ledger } = recordCall(ledger, {
    provider: "openai",
    model: "gpt-5",
    tokens: { promptTokens: 1000, completionTokens: 500 },
  }))
  const st = budgetStatus(ledger)
  assert.equal(st.level, "over")
  const gate = budgetGate(ledger)
  assert.equal(gate.blocked, true)
  assert.ok(gate.message.length > 0)
})

test("hydrateLedger safely recovers from corrupt or null persisted payloads", () => {
  const empty1 = hydrateLedger(null)
  assert.equal(empty1.totals.calls, 0)
  const empty2 = hydrateLedger({ totals: "corrupt", budget: { limitUsd: -99 } })
  assert.equal(empty2.totals.calls, 0)
  assert.equal(empty2.budget.limitUsd, 0)
})

// --- translation-memory edge cases (4 tests) ---

test("normalizeSourceText collapses whitespace while preserving Vietnamese diacritics", () => {
  assert.equal(normalizeSourceText("  Đừng   lo\nnhé! "), "Đừng lo nhé!")
  assert.equal(foldSourceText("Đừng lo nhé!"), "dunglonhe")
})

test("lookupTranslation ranks exact approved pairs above near fuzzy matches", () => {
  const scope = translationMemoryScope({ source: "Japanese", target: "Vietnamese", glossary: "" })
  const store = createTranslationMemoryStore()
  store.record({ source: "ありがとう", target: "Cảm ơn nhiều" }, { scope }, { now: 1, reviewed: true })
  store.record({ source: "ありがとうございます", target: "Xin chân thành cảm ơn" }, { scope }, { now: 2, reviewed: false })

  const exact = lookupTranslation(store.memory(), { text: "ありがとう", scope })
  assert.equal(exact.kind, "exact")
  assert.equal(exact.autoApplicable, true)
  assert.equal(exact.entry.target, "Cảm ơn nhiều")
})

test("pruneTranslationMemory caps entries in place and retains reviewed entries first", () => {
  const scope = translationMemoryScope({ source: "Japanese", target: "Vietnamese", glossary: "" })
  const memory = { version: 1, entries: [] }
  memory.entries.push({
    id: "reviewed-keep",
    source: "大切な言葉",
    target: "Lời quan trọng",
    sourceLanguage: scope.sourceLanguage,
    targetLanguage: scope.targetLanguage,
    glossaryKey: scope.glossaryKey,
    page: "",
    style: "",
    reviewed: true,
    confidence: 1,
    hits: 10,
    createdAt: 1,
    updatedAt: 1,
  })
  for (let i = 0; i < 10; i++) {
    memory.entries.push({
      id: `machine-${i}`,
      source: `セリフ${i}`,
      target: `Thoại ${i}`,
      sourceLanguage: scope.sourceLanguage,
      targetLanguage: scope.targetLanguage,
      glossaryKey: scope.glossaryKey,
      page: "",
      style: "",
      reviewed: false,
      confidence: 0.5,
      hits: 0,
      createdAt: i + 2,
      updatedAt: i + 2,
    })
  }
  const evicted = pruneTranslationMemory(memory, 5)
  assert.equal(evicted, 6)
  assert.equal(memory.entries.length, 5)
  assert.ok(memory.entries.some((e) => e.id === "reviewed-keep"))
  assert.equal(translationMemoryEntryLimit, 4000)
})

test("planBoxTranslations invalidates cached auto-apply hits when glossary version changes", () => {
  const scopeV1 = translationMemoryScope({ source: "Japanese", target: "Vietnamese", glossary: "先生 = thầy" })
  const scopeV2 = translationMemoryScope({ source: "Japanese", target: "Vietnamese", glossary: "先生 = sư phụ" })
  assert.notEqual(glossaryVersion("先生 = thầy"), glossaryVersion("先生 = sư phụ"))

  const store = createTranslationMemoryStore()
  store.record({ source: "先生！", target: "Thầy ơi!" }, { scope: scopeV1 }, { now: 1, reviewed: true })

  const boxes = [{ id: "b1", text: "先生！", script: { source: "先生！" } }]
  const plan1 = planBoxTranslations(store.memory(), boxes, { scope: scopeV1 })
  assert.equal(plan1.hits.length, 1)

  const plan2 = planBoxTranslations(store.memory(), boxes, { scope: scopeV2 })
  assert.equal(plan2.hits.length, 0)
})
