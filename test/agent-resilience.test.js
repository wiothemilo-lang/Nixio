import assert from "node:assert/strict"
import test from "node:test"
import { RepeatToolGuard } from "../src/agent-guards.js"
import { runAgentTurn } from "../src/agent-harness.js"
import { executeToolBatch, TOOL_BAD_ARGS } from "../src/agent-pipeline.js"
import { createAgentTools } from "../src/agent-tools.js"
import { isContextOverflowError } from "../src/llm-retry.js"
import { parseTextToolCalls, providerRegistry } from "../src/provider-registry.js"

const settings = { provider: "openai", llmModel: "fake", source: "Japanese", target: "Vietnamese", direction: "rtl" }

function makeTools(extraTools = []) {
  return createAgentTools({
    state: { pages: [], queue: [], presets: [] },
    byId: () => null,
    selectedPage: () => null,
    selectedIndex: () => -1,
    checkpoint: () => {},
    render: () => {},
    extraTools,
  })
}

// Real OpenAI conversation shape with a scripted model: each step is a reply or an Error to throw.
function scriptedProviders(steps, seen = []) {
  const real = providerRegistry.resolve(settings)
  const queue = [...steps]
  return {
    ...real,
    resolve: () => ({
      ...real,
      async callStep({ thread }) {
        seen.push(JSON.stringify(thread.messages).length)
        const next = queue.shift()
        if (next instanceof Error) throw next
        return { text: "", thought: "", toolCalls: [], usage: null, ...next }
      },
    }),
  }
}

function bigTool(name, size) {
  return {
    name,
    category: "read",
    description: "Returns a lot of text.",
    parameters: { type: "object", properties: {} },
    isConcurrencySafe: true,
    async run() {
      return { summary: "big", data: {}, modelText: `${"A".repeat(size - 1000)}${"B".repeat(1000)}` }
    },
  }
}

function overflowError(message = "This model's maximum context length is 8192 tokens") {
  return Object.assign(new Error(message), { status: 400 })
}

test("isContextOverflowError matches provider overflow wording on 400/413 and ignores aborts and other statuses", () => {
  for (const message of [
    "maximum context length is 8192 tokens",
    "context_length_exceeded",
    "prompt is too long: 250000 tokens",
    "input token count exceeds the maximum",
    "too many tokens in request",
  ]) {
    assert.equal(isContextOverflowError(Object.assign(new Error(message), { status: 400 })), true, message)
  }
  assert.equal(isContextOverflowError(Object.assign(new Error("context length"), { status: 413 })), true)
  assert.equal(isContextOverflowError(Object.assign(new Error("context length"), { status: 500 })), false)
  assert.equal(isContextOverflowError(Object.assign(new Error("context length"), { name: "AbortError" })), false)
  assert.equal(isContextOverflowError(Object.assign(new Error("bad api key"), { status: 400 })), false)
  assert.equal(isContextOverflowError(null), false)
})

test("runAgentTurn prunes old tool output and retries the same step after a context overflow", async () => {
  const events = []
  const seen = []
  const call = (id) => ({ toolCalls: [{ id, name: "big_read", args: {} }] })
  const providers = scriptedProviders([call("c1"), call("c2"), call("c3"), overflowError(), { text: "done" }], seen)
  const result = await runAgentTurn({
    userMessage: "go",
    settings,
    tools: makeTools([bigTool("big_read", 8000)]),
    providers,
    onEvent: (event) => events.push(event),
    maxRetries: 0,
  })
  const overflow = events.filter((event) => event.type === "compacted" && event.reason === "overflow")
  assert.equal(overflow.length, 1)
  assert.equal(overflow[0].attempt, 1)
  assert.ok(overflow[0].charsSaved > 0)
  assert.equal(result.answer, "done")
  assert.ok(seen[4] < seen[3], "the retried request is smaller than the one that overflowed")
})

test("runAgentTurn surfaces the original overflow error after two failed recoveries", async () => {
  const call = (id) => ({ toolCalls: [{ id, name: "big_read", args: {} }] })
  const failure = overflowError()
  const providers = scriptedProviders([
    call("c1"), call("c2"), call("c3"), call("c4"), call("c5"), failure, failure, failure,
  ])
  await assert.rejects(
    () => runAgentTurn({
      userMessage: "go",
      settings,
      tools: makeTools([bigTool("big_read", 8000)]),
      providers,
      maxRetries: 0,
      maxSteps: 12,
    }),
    (error) => error === failure,
  )
})

test("runAgentTurn does not retry an overflow when there is nothing to prune", async () => {
  const failure = overflowError()
  await assert.rejects(
    () => runAgentTurn({ userMessage: "go", settings, tools: makeTools(), providers: scriptedProviders([failure]), maxRetries: 0 }),
    (error) => error === failure,
  )
})

test("runAgentTurn spills oversized tool output and recall_output returns the omitted middle", async () => {
  const tools = makeTools([bigTool("big_read", 20000)])
  const seenThreads = []
  const real = providerRegistry.resolve(settings)
  let step = 0
  const providers = {
    resolve: () => ({
      ...real,
      async callStep({ thread }) {
        step++
        seenThreads.push(thread.messages.filter((message) => message.role === "tool").map((message) => message.content))
        if (step === 1) return { text: "", thought: "", usage: null, toolCalls: [{ id: "c1", name: "big_read", args: {} }] }
        if (step === 2) {
          return { text: "", thought: "", usage: null, toolCalls: [{ id: "c2", name: "recall_output", args: { id: "out_1", offset: 5500, limit: 12000 } }] }
        }
        return { text: "ok", thought: "", usage: null, toolCalls: [] }
      },
    }),
  }
  const result = await runAgentTurn({ userMessage: "go", settings, tools, providers, maxRetries: 0 })
  const toolMessages = seenThreads.at(-1)
  assert.match(toolMessages[0], /\[output spilled: id=out_1 /)
  assert.ok(toolMessages[0].length < 9500)
  assert.equal(result.toolTrace[1].ok, true)
  assert.match(result.toolTrace[1].modelText, /^A{12000}\n\[more available/)
  assert.equal(result.toolTrace[1].data.nextOffset, 17500)
  assert.equal(toolMessages[1], result.toolTrace[1].modelText)
  assert.equal(tools.spillStore.size, 1, "the recall result was not spilled again")
})

test("a spill store belongs to one tools object, so sessions never share spilled output", async () => {
  const a = makeTools()
  const b = makeTools()
  const id = a.spillStore.put("secret")
  assert.equal((await b.execute("recall_output", { id })).ok, false)
  assert.equal((await a.execute("recall_output", { id })).ok, true)
})

test("spilled output is forgotten when another project is opened", async () => {
  const state = { projectId: "project-a", pages: [], queue: [], presets: [] }
  const tools = createAgentTools({
    state, byId: () => null, selectedPage: () => null, selectedIndex: () => -1, checkpoint: () => {}, render: () => {},
  })
  const id = tools.spillStore.put("private dialogue of project a")
  assert.equal((await tools.execute("recall_output", { id })).ok, true)

  // The same tools object serves the window for its whole life; the project underneath changes.
  state.projectId = "project-b"
  assert.equal((await tools.execute("recall_output", { id })).ok, false, "project b cannot recall project a's output")
  assert.equal(tools.spillStore.size, 0)
})

test("RepeatToolGuard detects period-2 and period-3 cycles after two full repeats", () => {
  const two = new RepeatToolGuard()
  const hits = ["a", "b", "a", "b"].map((name) => two.observe(name, {}, true))
  assert.equal(hits.slice(0, 3).every((hit) => hit === null), true)
  assert.equal(hits[3].level, "stall")
  assert.equal(hits[3].kind, "cycle")

  const three = new RepeatToolGuard()
  const rotation = ["a", "b", "c", "a", "b", "c"].map((name) => three.observe(name, {}, true))
  assert.equal(rotation.slice(0, 5).every((hit) => hit === null), true)
  assert.equal(rotation[5].kind, "cycle")
})

test("RepeatToolGuard flags three consecutive failures of the same tool but not mixed outcomes", () => {
  const guard = new RepeatToolGuard()
  assert.equal(guard.observe("t", { n: 1 }, false), null)
  assert.equal(guard.observe("t", { n: 2 }, false), null)
  assert.equal(guard.observe("t", { n: 3 }, false).kind, "failures")

  const mixed = new RepeatToolGuard()
  assert.equal(mixed.observe("t", { n: 1 }, false), null)
  assert.equal(mixed.observe("t", { n: 2 }, true), null)
  assert.equal(mixed.observe("t", { n: 3 }, false), null)
})

test("RepeatToolGuard escalates reminder, then final warning, then stop", () => {
  const guard = new RepeatToolGuard()
  const stages = []
  for (let round = 0; round < 3; round++) {
    let hit = null
    for (let n = 0; n < 3 && !hit; n++) hit = guard.observe("t", { round, n }, false)
    stages.push(hit)
  }
  assert.deepEqual(stages.map((hit) => hit.level), ["stall", "stall", "stop"])
  assert.match(stages[1].reminder, /ask_user/)
})

test("runAgentTurn ends a stalled turn with status stalled after the escalation", async () => {
  const failing = {
    name: "flaky",
    category: "read",
    description: "Always fails.",
    parameters: { type: "object", properties: {} },
    async run() {
      throw new Error("nope")
    },
  }
  let n = 0
  const real = providerRegistry.resolve(settings)
  const providers = {
    resolve: () => ({
      ...real,
      async callStep() {
        n++
        return { text: "", thought: "", usage: null, toolCalls: [{ id: `c${n}`, name: "flaky", args: { n } }] }
      },
    }),
  }
  const events = []
  const result = await runAgentTurn({
    userMessage: "go",
    settings,
    tools: makeTools([failing]),
    providers,
    maxRetries: 0,
    maxSteps: 30,
    onEvent: (event) => events.push(event),
  })
  assert.equal(result.stalled, true)
  assert.equal(result.status, "stalled")
  assert.equal(result.steps, 9)
  assert.deepEqual(events.filter((event) => event.type === "guard").map((event) => event.level), ["stall", "stall", "stop"])
})

test("the pipeline rejects bad arguments with BAD_ARGS before the tool runs", async () => {
  let ran = 0
  const tool = {
    name: "strict_tool",
    category: "read",
    description: "Needs arguments.",
    parameters: {
      type: "object",
      properties: { id: { type: "string" }, mode: { type: "string", enum: ["a", "b"] } },
      required: ["id"],
      additionalProperties: false,
    },
    async run() {
      ran++
      return { summary: "ran", data: {} }
    },
  }
  const tools = makeTools([tool])
  const settled = await executeToolBatch(
    [
      { id: "1", name: "strict_tool", args: {} },
      { id: "2", name: "strict_tool", args: { id: 5 } },
      { id: "3", name: "strict_tool", args: { id: "x", mode: "z" } },
      { id: "4", name: "strict_tool", args: { id: "x", extra: true } },
      { id: "5", name: "strict_tool", args: {}, argsError: "Tool arguments are not valid JSON and could not be repaired." },
      { id: "6", name: "strict_tool", args: { id: "x", mode: "a" } },
    ],
    { tools },
  )
  assert.deepEqual(settled.map((entry) => entry.code), [TOOL_BAD_ARGS, TOOL_BAD_ARGS, TOOL_BAD_ARGS, TOOL_BAD_ARGS, TOOL_BAD_ARGS, undefined])
  assert.match(settled[0].error, /"id"/)
  assert.match(settled[1].error, /"id".*string/)
  assert.match(settled[2].error, /"mode"/)
  assert.match(settled[3].error, /"extra"/)
  assert.match(settled[4].error, /not valid JSON/)
  assert.equal(settled[5].ok, true)
  assert.equal(ran, 1)
})

test("text tool calls repair fixable arguments and flag unrepairable ones", () => {
  const calls = parseTextToolCalls([
    '<tool_call>{"name":"a","arguments":"{\\"q\\": \\"x\\",}"}</tool_call>',
    '<tool_call>{"name":"b","arguments":"garbage"}</tool_call>',
  ].join("\n"))
  assert.deepEqual(calls[0].args, { q: "x" })
  assert.equal(calls[0].argsError, undefined)
  assert.deepEqual(calls[1].args, {})
  assert.match(calls[1].argsError, /not valid JSON/)
})
