import { writesAllowed } from "./tool-registry.js"
import { formatAgentMemory } from "./agent-memory.js"
import { deepFreezeSnapshot, executeToolBatch } from "./agent-pipeline.js"
import {
  SUMMARY_CLOSE_TAG,
  SUMMARY_OPEN_TAG,
  buildLayeredSystemPrompt,
  buildRuntimeContextReminder,
  compactChatHistory,
  computeContextBudget,
  pruneOldToolResults,
  retainHeadTailText,
} from "./agent-context.js"
import { loadLocale, translate } from "./i18n.js"
import { RepeatToolGuard } from "./agent-guards.js"
import { isContextOverflowError, retryableContentError, withLlmRetry } from "./llm-retry.js"
import { createSpillStore, recallOutputToolName, spillToolOutput } from "./tool-spill.js"
import { metadataForModel, providerRegistry } from "./provider-registry.js"
import { effectiveEffort } from "./reasoning-effort.js"
import { countCall, emptyTotals, estimatePromptChars, normalizeUsage, usageProvider } from "./token-accounting.js"

const toolOutputLimits = Object.freeze({ maxChars: 9000, headChars: 5400, tailChars: 2400 })
const overflowRetryLimit = 2
// The second attempt cuts harder than the first, because the first one is what proved insufficient.
const overflowPruneTiers = Object.freeze([
  Object.freeze({ keepRecentToolMessages: 2, thresholdChars: 1200, headChars: 450, tailChars: 250 }),
  Object.freeze({ keepRecentToolMessages: 0, thresholdChars: 400, headChars: 150, tailChars: 100 }),
])

// The wire encodings live with their provider now, and these stay exported here because this module
// was already the public name for them.
export { parseTextToolCalls, readSseEvents } from "./provider-registry.js"

export const buildSystemPrompt = buildLayeredSystemPrompt

const imageTools = new Set(["inspect_page_image", "inspect_canvas"])

// Snapshot the whole candidate list, including nested variants, before an async step or retry can
// race with changes in the composer. Only the public identity ever leaves the run.
function prepareRun(providers, input) {
  const settings = deepFreezeSnapshot(input)
  const provider = providers.resolve(settings)
  const models = provider.models.resolve(settings)
  if (!models.length) throw Object.assign(new Error(translate(loadLocale(), "model.invalidRequest")), { code: "model.invalidRequest" })
  const [requested] = models
  function describe(reply = {}) {
    const model = reply.model || requested
    const metadata = reply.modelMetadata ?? metadataForModel(settings, model, model === requested ? 0 : 1)
    return {
      identity: {
        provider: usageProvider(provider.id, metadata),
        model,
        effort: reply.effort ?? effectiveEffort(provider.id, model, metadata, settings.effort),
      },
      metadata,
      toolCalling: provider.capabilities.tools && metadata?.toolCalling !== false,
      vision: provider.capabilities.vision && metadata?.vision !== false,
      streaming: provider.capabilities.stream && metadata?.streaming !== false,
    }
  }
  return { settings, provider, describe, models }
}

export function stripReasoning(raw) {
  const text = String(raw || "")
  const thoughts = []
  const cleaned = text
    .replace(/<think>([\s\S]*?)<\/think>/gi, (_m, inner) => {
      if (inner.trim()) thoughts.push(inner.trim())
      return ""
    })
    .trim()
  return { thought: thoughts.join("\n\n"), answer: cleaned }
}

// The thread owns which shape carries the prompt, so it also owns the estimated size: Gemini keeps the
// system instruction outside `contents`, while OpenAI already carries it as the first message. The
// estimate never sees the image bytes.
function threadPromptChars(thread) {
  const request = thread.request()
  return estimatePromptChars(request.contents ?? request.messages ?? "") + (request.systemPrompt?.length ?? 0)
}

export async function summarizeHistoryWithLlm({
  history = [],
  settings: input,
  keepRecentMessages = 4,
  signal,
  providers = providerRegistry,
  accounting = null,
} = {}) {
  const list = Array.isArray(history) ? history.filter((m) => m && typeof m.text === "string" && m.text.trim()) : []
  if (list.length <= keepRecentMessages + 1) {
    return compactChatHistory(list, { keepRecentMessages, force: true })
  }
  // A summary is a paid provider call too: the same pre-flight gate that guards every agent step
  // must guard it, otherwise `/compact ai` can spend past a budget that already blocked new turns.
  const gate = accounting?.gate?.()
  if (gate?.blocked) {
    return {
      ...compactChatHistory(list, { keepRecentMessages, force: true }),
      usage: null,
      budgetBlocked: true,
      message: gate.message,
    }
  }
  const totalChars = list.reduce((sum, m) => sum + m.text.length, 0)
  const older = list.slice(0, list.length - keepRecentMessages)
  const recent = list.slice(list.length - keepRecentMessages)
  const transcript = older
    .map((m) => `${m.role === "user" ? "Người dùng" : "Trợ lý"}: ${m.text.slice(0, 1000)}`)
    .join("\n\n")
  const directive = [
    "Hãy tóm tắt ngắn gọn bằng tiếng Việt đoạn hội thoại biên tập truyện tranh trên thành một mốc ngữ cảnh (checkpoint) để tiếp tục công việc không mất thông tin quan trọng.",
    "Giữ các mục ngắn dạng gạch đầu dòng: Mục tiêu chính, Tên nhân vật / Xưng hô & Thuật ngữ đã chốt, Các thay đổi đã làm, Việc còn dang dở.",
    "Chỉ xuất nội dung tóm tắt, không gọi công cụ.",
  ].join("\n")

  const { settings, provider, describe } = prepareRun(providers, input)
  const thread = provider.conversation.createThread({
    settings,
    history: [],
    systemPrompt: "Bạn là bộ nén ngữ cảnh cho trình biên tập truyện tranh Nixio.",
    userText: `${transcript}\n\n---\n${directive}`,
  })
  const reply = await withLlmRetry(
    () => provider.callStep({ settings, thread, toolDefs: [], signal }),
    { maxRetries: 1, signal },
  )

  const summary = stripReasoning(reply.text).answer.trim()
  const { identity } = describe(reply)
  // The compaction call is a paid call like any step, so it enters the same ledger.
  const usage = accounting?.record?.({
    ...identity,
    kind: "summary",
    tokens: normalizeUsage({
      usage: reply.usage,
      promptChars: threadPromptChars(thread),
      completionChars: reply.text.length,
    }),
  }) ?? null
  if (!summary) return { ...compactChatHistory(list, { keepRecentMessages, force: true }), ...identity, usage }
  const checkpointMessage = {
    role: "assistant",
    compacted: true,
    text: `${SUMMARY_OPEN_TAG}\n${summary}\n${SUMMARY_CLOSE_TAG}`,
  }
  const nextHistory = [checkpointMessage, ...recent]
  const nextChars = nextHistory.reduce((sum, m) => sum + m.text.length, 0)
  return {
    ...identity,
    history: nextHistory,
    compacted: true,
    llmSummarized: true,
    foldedMessages: older.length,
    charsSaved: Math.max(0, totalChars - nextChars),
    usage,
  }
}

export async function runAgentTurn({
  history = [],
  userMessage,
  settings: input,
  tools,
  mode,
  allowEdits = true,
  allowWebSearch = true,
  planMode = false,
  confirmBulkEdits = true,
  skillPrompt = "",
  projectMemory = [],
  maxSteps = 10,
  maxRetries = 2,
  stream = false,
  signal,
  providers = providerRegistry,
  onEvent = () => {},
  // Injected by the editor: `record(call)` books a paid call in the project ledger and `gate()` reads
  // the soft budget. Absent in an offline run, where the turn still reports its own token totals.
  accounting = null,
  // A `createTurnRecorder()` from agent-replay. It receives the same events as the panel plus every
  // model decision and tool outcome, so the run can be exported and replayed without the provider.
  recorder = null,
}) {
  const promptText = String(userMessage || "").trim()
  if (!promptText) throw new Error("Hãy nhập câu hỏi hoặc yêu cầu cho Trợ lý AI.")

  const turnStart = performance.now()
  // Everything the UI sees also reaches the transcript, so a recorded turn and a live one never drift
  // apart in what they count as an event.
  const emit = recorder
    ? (event) => {
      recorder.event(event)
      onEvent(event)
    }
    : onEvent
  const { settings, provider, describe, models } = prepareRun(providers, input)
  let active = describe()
  planMode = planMode || mode === "plan"
  const effectiveAllowEdits = writesAllowed({ allowEdits, planMode, mode })
  const runtime = { snapshot: tools.getRuntimeSnapshot?.() ?? {}, now: Date.now(), providerLabel: provider.labels.agent(settings) }
  const memory = formatAgentMemory(projectMemory)
  const prompts = models.map(model => {
    const { toolCalling, vision, streaming, metadata, identity } = describe({ model })
    const flags = { ...(mode && { mode }), allowEdits: toolCalling && effectiveAllowEdits, allowWebSearch: toolCalling && allowWebSearch, planMode }
    const systemPrompt = buildSystemPrompt({
      toolCalling,
      vision,
      ...flags,
      sourceLanguage: settings.source,
      targetLanguage: settings.target,
      direction: settings.direction,
      skillPrompt,
    })
    const runtimeReminder = buildRuntimeContextReminder({ ...runtime, ...flags })
    const toolDefs = toolCalling
      ? tools.definitions(flags).filter(({ name }) => vision || !imageTools.has(name))
      : []
    const userText = [runtimeReminder, memory, promptText].filter(Boolean).join("\n\n")
    return { systemPrompt, runtimeReminder, userText, toolDefs, flags, identity, metadata, stream: stream && streaming }
  })
  // Share one history across tool steps, sized for the smallest candidate's remaining input budget.
  let compacted
  for (const { metadata, systemPrompt, userText, toolDefs } of prompts) {
    if (compacted && !metadata?.context) continue
    const candidate = compactChatHistory(history, {
      modelMetadata: metadata,
      fixedChars: metadata?.context ? systemPrompt.length + userText.length + JSON.stringify(toolDefs).length : 0,
    })
    if (!compacted || candidate.charsSaved > compacted.charsSaved) compacted = candidate
  }
  const workingHistory = compacted.history
  if (compacted.compacted) {
    emit({
      type: "compacted",
      foldedMessages: compacted.foldedMessages,
      charsSaved: compacted.charsSaved,
    })
  }
  const toolTrace = []
  const thoughts = []
  const repeatGuard = new RepeatToolGuard()
  let totalPrunedChars = compacted.charsSaved
  let editsMade = 0
  let retriesUsed = 0
  // Set once this turn has pulled untrusted web content into the model context. From then on
  // every write is gated behind an explicit human approval, whatever confirmBulkEdits says.
  let webContentSeen = false

  // The provider owns the message shape; the harness only knows clean chat history
  // ({ role: "user"|"assistant", text }) and the text of this turn.
  const thread = provider.conversation.createThread({
    settings,
    history: workingHistory,
    systemPrompt: prompts[0].systemPrompt,
    userText: prompts[0].userText,
  })

  let finalAnswer = ""
  let stepsUsed = 0
  let latestUsage = null
  let contextBudget = null
  let turnUsage = emptyTotals()
  let budgetStopped = false
  let stepLimitHit = false
  let stalledStop = false
  let overflowRetries = 0
  const spillStore = tools.spillStore ?? createSpillStore()

  // The transcript opens with what the model was actually asked: a hash of the whole prompt (so two
  // turns with the same prompt are recognisable) and the reminder text, which is the part that
  // changes with the project state and therefore the part worth replaying.
  let currentPrompt
  function selectPrompt(index) {
    const prompt = prompts[index]
    if (prompt !== currentPrompt) {
      if (currentPrompt) thread.setPrompt(prompt)
      currentPrompt = prompt
      recorder?.begin({
        ...prompt.identity,
        systemPrompt: prompt.systemPrompt,
        runtimeReminder: prompt.runtimeReminder,
        userMessage: promptText,
        flags: { ...prompt.flags, confirmBulkEdits, maxSteps },
      })
    }
    return prompt
  }
  selectPrompt(0)

  function notifyCapabilities() {
    emit({ type: "capabilities", ...active.identity, toolCalling: active.toolCalling, vision: active.vision })
  }
  if (!active.toolCalling || !active.vision) notifyCapabilities()

  function recordUsage(reply) {
    const previous = active
    active = describe(reply)
    if (active.toolCalling !== previous.toolCalling || active.vision !== previous.vision) notifyCapabilities()
    latestUsage = reply.usage ?? null
    contextBudget = computeContextBudget({
      promptTokens: latestUsage?.promptTokens || 0,
      fallbackChars: thread.fallbackChars(),
      provider: provider.id,
      model: active.identity.model,
      modelMetadata: active.metadata,
    })
    const call = accounting?.record?.({
      ...active.identity,
      kind: "chat",
      tokens: normalizeUsage({
        usage: reply.usage,
        promptChars: threadPromptChars(thread),
        completionChars: reply.text.length,
      }),
    }) ?? null
    if (call) turnUsage = countCall(turnUsage, call)
    emit({
      type: "usage",
      ...active.identity,
      usage: latestUsage,
      budget: contextBudget,
      accounting: call ? { call, turn: turnUsage } : null,
    })
  }

  function stopForBudget(gate) {
    budgetStopped = true
    finalAnswer = gate.message
    emit({ type: "budget", message: gate.message, ...gate.status })
    emit({ type: "assistant", text: finalAnswer, thought: thoughts.join("\n\n") })
  }

  for (let step = 1; step <= maxSteps; step++) {
    signal?.throwIfAborted()

    // The soft budget is a pre-flight gate, checked before every call: a turn that has already spent
    // the project limit stops cleanly instead of paying for one more step.
    const gate = accounting?.gate?.()
    if (gate?.blocked) {
      stopForBudget(gate)
      break
    }
    stepsUsed = step

    // Replay-safe old tool-result pruning between steps (inspired by DeepSeek Harness).
    if (step > 2) {
      const pruned = pruneOldToolResults(thread.messages, {
        provider: provider.conversation.pruneShape,
      })
      if (pruned.charsSaved > 0) {
        totalPrunedChars += pruned.charsSaved
        emit({ type: "pruned", prunedCount: pruned.prunedCount, charsSaved: pruned.charsSaved })
      }
    }

    emit({ type: "step", step, maxSteps })

    const onDelta = prompts.some(prompt => prompt.stream)
      ? (delta) => emit({ type: "delta", step, text: delta.text || "", thought: delta.thought || "" })
      : undefined
    let reply
    let emptyResponseGate
    while (!reply) {
      try {
        reply = await withLlmRetry(
          async () => {
            const { toolDefs, stream } = prompts[0]
            const result = await provider.callStep({ settings, thread, toolDefs, signal, stream, onDelta, selectPrompt })
            signal?.throwIfAborted()
            if (!result.emptyResponse) return result
            // Empty completions still cost prompt tokens. Record the attempt before retrying.
            recordUsage(result)
            emptyResponseGate = accounting?.gate?.()
            if (emptyResponseGate?.blocked) return result
            throw retryableContentError("LLM không trả nội dung.")
          },
          {
            maxRetries,
            signal,
            onRetry({ attempt, maxRetries: limit, delayMs }) {
              retriesUsed++
              emit({ type: "retry", attempt, maxRetries: limit, delayMs })
            },
          },
        )
        overflowRetries = 0
      } catch (error) {
        // An oversized prompt is recoverable without another model call: shrink old tool output and
        // ask again. Each attempt cuts harder, and a prompt that cannot shrink surfaces the error.
        if (!signal?.aborted && isContextOverflowError(error) && overflowRetries < overflowRetryLimit) {
          const tier = overflowPruneTiers[overflowRetries]
          const shrunk = pruneOldToolResults(thread.messages, {
            provider: provider.conversation.pruneShape,
            reprune: true,
            ...tier,
          })
          if (shrunk.prunedCount > 0) {
            overflowRetries++
            totalPrunedChars += shrunk.charsSaved
            emit({
              type: "compacted",
              reason: "overflow",
              foldedMessages: shrunk.prunedCount,
              charsSaved: shrunk.charsSaved,
              attempt: overflowRetries,
            })
            continue
          }
        }
        // A failed step is part of the transcript: the replay has to show where the turn gave up.
        recorder?.error(error?.message || String(error))
        throw error
      }
    }

    signal?.throwIfAborted()
    if (emptyResponseGate?.blocked) {
      stopForBudget(emptyResponseGate)
      break
    }
    recordUsage(reply)

    // A gateway can return native calls or text markers even when no schema was sent.
    const suppressed = reply.toolCalls.length && !active.toolCalling
    if (suppressed) reply = { ...reply, toolCalls: [] }
    if (!active.vision) {
      reply = {
        ...reply,
        toolCalls: reply.toolCalls.map(call => imageTools.has(call.name)
          ? { ...call, argsError: translate(loadLocale(), "model.noVision") }
          : call),
      }
    }
    const { thought, answer } = stripReasoning(reply.text)
    if (reply.thought) thoughts.push(reply.thought)
    if (thought) thoughts.push(thought)
    recorder?.step({
      step,
      text: answer,
      thought: reply.thought || thought,
      usage: latestUsage,
      toolCalls: reply.toolCalls,
    })

    if (!reply.toolCalls.length) {
      finalAnswer = answer || (active.toolCalling && !suppressed ? "Đã hoàn tất yêu cầu." : "")
      emit({ type: "assistant", ...active.identity, text: finalAnswer, thought: thoughts.join("\n\n") })
      break
    }

    thread.appendAssistant(reply)

    // A batch that itself reads the web must not be allowed to mutate in the same step.
    const batchReadsWeb = reply.toolCalls.some((call) => tools.categoryOf?.(call.name) === "web")
    const settled = await executeToolBatch(reply.toolCalls, {
      tools,
      mode,
      offeredTools: new Set(currentPrompt.toolDefs.map(tool => tool.name)),
      allowEdits: effectiveAllowEdits,
      allowWebSearch,
      planMode,
      confirmBulkEdits,
      forceWriteApproval: webContentSeen || batchReadsWeb,
      maxParallel: 4,
      signal,
      onEvent: emit,
    })

    const guardReminders = []
    const resolved = []
    for (const entry of settled) {
      toolTrace.push(entry)
      // The outcome, its approval decision and its row in the file are recorded before the model is
      // even told about it, so a transcript cannot show a call it never actually made.
      recorder?.tool({ step, entry })
      if (entry.ok && entry.category === "web") webContentSeen = true
      if (entry.ok && entry.category === "write") editsMade++
      const guardHit = repeatGuard.observe(entry.name, entry.args, entry.ok)
      if (guardHit) {
        if (guardHit.level === "stop") stalledStop = true
        else guardReminders.push(guardHit.reminder)
        emit({ type: "guard", toolName: guardHit.toolName, count: guardHit.count, level: guardHit.level })
      }

      const rawModelPayload = entry.ok
        ? (entry.modelText ?? JSON.stringify({ ok: true, summary: entry.summary, data: entry.data }))
        : JSON.stringify({ ok: false, error: entry.error, ...(entry.code && { code: entry.code }) })
      // A successful recall already has a bounded size. Its next offset assumes the model receives
      // every character in this page, including any that a generic head/tail cut would omit.
      if (entry.ok && entry.name === recallOutputToolName) {
        resolved.push({ ...entry, retained: { text: rawModelPayload, truncated: false, omittedChars: 0 } })
        continue
      }
      const spilled = spillToolOutput(rawModelPayload, { ...toolOutputLimits, store: spillStore })
      const retained = spilled?.spilled
        ? { text: spilled.text, truncated: true, omittedChars: 0 }
        : retainHeadTailText(rawModelPayload, {
          thresholdChars: toolOutputLimits.maxChars,
          headChars: toolOutputLimits.headChars,
          tailChars: toolOutputLimits.tailChars,
        })
      if (retained.truncated) totalPrunedChars += retained.omittedChars
      resolved.push({ ...entry, retained })
    }
    thread.appendToolResults({ entries: resolved, reminders: guardReminders })

    if (stalledStop) {
      finalAnswer = answer || "Lượt chạy đã dừng vì AI lặp lại cùng một chuỗi thao tác mà không có tiến triển. Hãy nhắn thêm chỉ dẫn cụ thể để thử hướng khác."
      emit({ type: "assistant", text: finalAnswer, thought: thoughts.join("\n\n") })
      break
    }

    if (step === maxSteps) {
      stepLimitHit = true
      finalAnswer = answer || `Đã thực hiện ${toolTrace.length} bước công cụ (đạt giới hạn ${maxSteps} bước). Bạn có thể nhắn tiếp để AI tiếp tục.`
      emit({ type: "assistant", text: finalAnswer, thought: thoughts.join("\n\n") })
    }
  }

  const updatedHistory = [
    ...workingHistory,
    { role: "user", text: promptText },
    { role: "assistant", text: finalAnswer },
  ].slice(-20)

  const elapsedMs = Math.round(performance.now() - turnStart)
  // A turn that ran out of steps is not the same as a finished one: the replay has to say which.
  const status = budgetStopped ? "budget" : (stalledStop ? "stalled" : (stepLimitHit ? "capped" : "completed"))
  recorder?.usage(turnUsage)
  recorder?.finish({ status, elapsedMs })

  return {
    ...active.identity,
    answer: finalAnswer,
    thought: thoughts.join("\n\n"),
    steps: stepsUsed,
    toolTrace,
    updatedHistory,
    editsMade,
    retriesUsed,
    prunedChars: totalPrunedChars,
    elapsedMs,
    usage: latestUsage,
    usageTotals: turnUsage,
    budgetBlocked: budgetStopped,
    stalled: stalledStop,
    status,
    contextBudget,
    todos: tools.getTodos?.() ?? [],
    plan: tools.getPlan?.() ?? null,
    turnRecord: recorder?.snapshot() ?? null,
  }
}
