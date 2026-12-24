import { formatAgentMemory } from "./agent-memory.js"
import {
  TOOL_APPROVAL_REJECTED,
  TOOL_APPROVAL_UNAVAILABLE,
  TOOL_DUPLICATE_CALL_ID,
  TOOL_SKIPPED_BUDGET,
  executeToolBatch,
} from "./agent-pipeline.js"
import {
  SUMMARY_CLOSE_TAG,
  SUMMARY_OPEN_TAG,
  buildLayeredSystemPrompt,
  buildRuntimeContextReminder,
  buildStructuredSystemPrompt,
  compactChatHistory,
  computeContextBudget,
  escapeSystemReminderBody,
  pruneOldToolResults,
  retainHeadTailText,
} from "./agent-context.js"
import { RepeatToolGuard } from "./agent-guards.js"
import { isContextOverflowError, retryableContentError, withLlmRetry } from "./llm-retry.js"
import { createSpillStore, recallOutputToolName, spillToolOutput } from "./tool-spill.js"
import { providerRegistry } from "./provider-registry.js"
import { countCall, emptyTotals, estimatePromptChars, normalizeUsage } from "./token-accounting.js"

const toolOutputLimits = Object.freeze({ maxChars: 9000, headChars: 5400, tailChars: 2400 })
const overflowRetryLimit = 2
export const HARD_MAX_STEPS = 24
export const HARD_MAX_TOOL_CALLS = 100
export const EXECUTION_BUDGET_PRESETS = Object.freeze({
  compact: Object.freeze({ id: "compact", maxSteps: 6, maxToolCalls: 20 }),
  balanced: Object.freeze({ id: "balanced", maxSteps: 10, maxToolCalls: 40 }),
  thorough: Object.freeze({ id: "thorough", maxSteps: 18, maxToolCalls: 80 }),
})

/**
 * Resolves a bounded execution budget from a preset and optional caller overrides.
 * Hard upper caps prevent runaway autonomous loops regardless of user or caller input.
 */
export function resolveExecutionBudget({ preset = "balanced", maxSteps, maxToolCalls } = {}) {
  const base = EXECUTION_BUDGET_PRESETS[preset] ?? EXECUTION_BUDGET_PRESETS.balanced
  const rawSteps = Number.isFinite(Number(maxSteps)) ? Number(maxSteps) : base.maxSteps
  const rawCalls = Number.isFinite(Number(maxToolCalls)) ? Number(maxToolCalls) : base.maxToolCalls
  return {
    preset: base.id,
    maxSteps: Math.max(1, Math.min(HARD_MAX_STEPS, Math.floor(rawSteps))),
    maxToolCalls: Math.max(1, Math.min(HARD_MAX_TOOL_CALLS, Math.floor(rawCalls))),
  }
}

function formatContinuationReminder(continuation) {
  if (!continuation || typeof continuation !== "object") return ""
  const bodyLines = ["Tiếp tục tác vụ từ lượt chạy trước đã chạm giới hạn bước/công cụ:"]
  if (Array.isArray(continuation.completedMutations) && continuation.completedMutations.length) {
    bodyLines.push("- Các chỉnh sửa ĐÃ dàn dựng/thực hiện ở lượt trước (KHÔNG lặp lại các thao tác này):")
    for (const item of continuation.completedMutations.slice(0, 20)) bodyLines.push(`  • ${item}`)
  }
  if (Array.isArray(continuation.deniedCalls) && continuation.deniedCalls.length) {
    bodyLines.push("- Các hành động đã bị người dùng TỪ CHỐI ở lượt trước (KHÔNG tự động thử lại):")
    for (const item of continuation.deniedCalls.slice(0, 12)) bodyLines.push(`  • ${item}`)
  }
  bodyLines.push("Chỉ xử lý phần công việc còn dang dở, giữ nguyên dự án và phiên duyệt hiện tại.")
  return `<system-reminder>\n${escapeSystemReminderBody(bodyLines.join("\n"))}\n</system-reminder>`
}

function staleRunError() {
  const error = new Error("Lượt chạy đã bị hủy vì ngữ cảnh dự án hoặc phiên chat đã thay đổi.")
  error.name = "AbortError"
  error.code = "STALE_RUN"
  return error
}
// The second attempt cuts harder than the first, because the first one is what proved insufficient.
const overflowPruneTiers = Object.freeze([
  Object.freeze({ keepRecentToolMessages: 2, thresholdChars: 1200, headChars: 450, tailChars: 250 }),
  Object.freeze({ keepRecentToolMessages: 0, thresholdChars: 400, headChars: 150, tailChars: 100 }),
])

// The wire encodings live with their provider now, and these stay exported here because this module
// was already the public name for them.
export { parseTextToolCalls, readSseEvents } from "./provider-registry.js"

export function buildSystemPrompt({
  allowEdits = true,
  allowWebSearch = true,
  planMode = false,
  mode = null,
  sourceLanguage = "Japanese",
  targetLanguage = "Vietnamese",
  direction = "rtl",
  skillPrompt = "",
  customUserSkillText = "",
} = {}) {
  return buildLayeredSystemPrompt({
    allowEdits,
    allowWebSearch,
    planMode,
    mode,
    sourceLanguage,
    targetLanguage,
    direction,
    skillPrompt,
    customUserSkillText,
  })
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
  settings,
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

  const provider = providers.resolve(settings)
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
  // The compaction call is a paid call like any step, so it enters the same ledger.
  const usage = accounting?.record?.({
    provider: provider.id,
    model: provider.models.resolve(settings)[0],
    kind: "summary",
    tokens: normalizeUsage({
      usage: reply.usage,
      promptChars: threadPromptChars(thread),
      completionChars: reply.text.length,
    }),
  }) ?? null
  if (!summary) return { ...compactChatHistory(list, { keepRecentMessages, force: true }), usage }
  const checkpointMessage = {
    role: "assistant",
    compacted: true,
    text: `${SUMMARY_OPEN_TAG}\n${summary}\n${SUMMARY_CLOSE_TAG}`,
  }
  const nextHistory = [checkpointMessage, ...recent]
  const nextChars = nextHistory.reduce((sum, m) => sum + m.text.length, 0)
  return {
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
  settings,
  tools,
  allowEdits = true,
  allowWebSearch = true,
  planMode = false,
  mode = null,
  confirmBulkEdits = true,
  skillPrompt = "",
  customUserSkillText = "",
  projectMemory = [],
  budgetPreset = "balanced",
  maxSteps,
  maxToolCalls,
  disabledTools = null,
  runIdentity = null,
  isStale = null,
  continuation = null,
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
  const budget = resolveExecutionBudget({ preset: budgetPreset, maxSteps, maxToolCalls })
  const effectiveMaxSteps = budget.maxSteps
  const effectiveMaxToolCalls = budget.maxToolCalls
  const checkActive = () => {
    signal?.throwIfAborted()
    if (isStale?.()) throw staleRunError()
  }
  checkActive()

  const turnStart = performance.now()
  // Everything the UI sees also reaches the transcript, so a recorded turn and a live one never drift
  // apart in what they count as an event.
  const emit = recorder
    ? (event) => {
      recorder.event(event)
      onEvent(event)
    }
    : onEvent
  const effectiveAllowEdits = Boolean(allowEdits) && !planMode
  const compacted = compactChatHistory(history)
  const workingHistory = compacted.history
  if (compacted.compacted) {
    emit({
      type: "compacted",
      foldedMessages: compacted.foldedMessages,
      charsSaved: compacted.charsSaved,
    })
  }

  const structuredPrompt = buildStructuredSystemPrompt({
    allowEdits: effectiveAllowEdits,
    allowWebSearch,
    planMode,
    mode,
    sourceLanguage: settings.source,
    targetLanguage: settings.target,
    direction: settings.direction,
    skillPrompt,
    customUserSkillText,
  })
  const systemPrompt = structuredPrompt.text
  const provider = providers.resolve(settings)
  const providerLabel = provider.labels.agent(settings)
  const runtimeReminder = buildRuntimeContextReminder({
    snapshot: tools.getRuntimeSnapshot?.() ?? {},
    allowEdits: effectiveAllowEdits,
    allowWebSearch,
    planMode,
    providerLabel,
  })
  const toolDefs = provider.capabilities.tools
    ? tools.definitions({ allowEdits: effectiveAllowEdits, allowWebSearch, planMode, disabledTools })
    : []
  const streaming = stream && provider.capabilities.stream
  const toolTrace = []
  const thoughts = []
  const repeatGuard = new RepeatToolGuard()
  const seenCallIds = new Set()
  const toolSchemaChars = toolDefs.length ? JSON.stringify(toolDefs).length : 0
  const coreChars = structuredPrompt.layers.filter((l) => l.layer === "A" || l.layer === "B").reduce((s, l) => s + l.chars, 0)
  const skillChars = structuredPrompt.layers.filter((l) => l.layer === "C").reduce((s, l) => s + l.chars, 0)
  let toolResultChars = 0
  let totalPrunedChars = compacted.charsSaved
  let editsMade = 0
  let retriesUsed = 0
  let toolCallsUsed = 0
  // Set once this turn (or a resumed continuation) has pulled untrusted web content into the model
  // context. From then on every write is gated behind an explicit human approval, whatever confirmBulkEdits says.
  let webContentSeen = Boolean(continuation?.webContentSeen)

  // The provider owns the message shape; the harness only knows clean chat history
  // ({ role: "user"|"assistant", text }) and the text of this turn.
  const thread = provider.conversation.createThread({
    settings,
    history: workingHistory,
    systemPrompt,
    userText: [runtimeReminder, formatAgentMemory(projectMemory), formatContinuationReminder(continuation), promptText]
      .filter(Boolean)
      .join("\n\n"),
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
  recorder?.begin({
    provider: provider.id,
    model: provider.models.resolve(settings)[0],
    systemPrompt,
    runtimeReminder,
    userMessage: promptText,
    flags: {
      allowEdits: effectiveAllowEdits,
      allowWebSearch,
      planMode,
      confirmBulkEdits,
      maxSteps: effectiveMaxSteps,
      maxToolCalls: effectiveMaxToolCalls,
      budgetPreset: budget.preset,
    },
  })

  function recordUsage(reply) {
    if (reply.usage) latestUsage = reply.usage
    const fallbackChars = thread.fallbackChars()
    contextBudget = computeContextBudget({
      promptTokens: latestUsage?.promptTokens || 0,
      fallbackChars,
      provider: provider.id,
      model: provider.models.resolve(settings)[0],
      sections: {
        coreChars,
        skillChars,
        turnChars: Math.max(0, fallbackChars - coreChars - skillChars - toolResultChars),
        toolSchemaChars,
        toolResultChars,
      },
    })
    const call = accounting?.record?.({
      provider: provider.id,
      model: provider.models.resolve(settings)[0],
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

  for (let step = 1; step <= effectiveMaxSteps; step++) {
    checkActive()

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
        toolResultChars = Math.max(0, toolResultChars - pruned.charsSaved)
        emit({ type: "pruned", prunedCount: pruned.prunedCount, charsSaved: pruned.charsSaved })
      }
    }

    emit({ type: "step", step, maxSteps: effectiveMaxSteps })

    const onDelta = streaming
      ? (delta) => emit({ type: "delta", step, text: delta.text || "", thought: delta.thought || "" })
      : undefined
    let reply
    let emptyResponseGate
    while (!reply) {
      try {
        reply = await withLlmRetry(
          async () => {
            const result = await provider.callStep({ settings, thread, toolDefs, signal, stream: streaming, onDelta })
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
            toolResultChars = Math.max(0, toolResultChars - shrunk.charsSaved)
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

    checkActive()
    if (emptyResponseGate?.blocked) {
      stopForBudget(emptyResponseGate)
      break
    }
    recordUsage(reply)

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
      finalAnswer = answer || "Đã hoàn tất yêu cầu."
      emit({ type: "assistant", text: finalAnswer, thought: thoughts.join("\n\n") })
      break
    }

    thread.appendAssistant(reply)

    // A batch that itself reads the web must not be allowed to mutate in the same step.
    const batchReadsWeb = reply.toolCalls.some((call) => tools.categoryOf?.(call.name) === "web")
    const remainingToolCalls = Math.max(0, effectiveMaxToolCalls - toolCallsUsed)
    const settled = await executeToolBatch(reply.toolCalls, {
      tools,
      allowEdits: effectiveAllowEdits,
      allowWebSearch,
      planMode,
      confirmBulkEdits,
      forceWriteApproval: webContentSeen || batchReadsWeb,
      disabledTools,
      remainingToolCalls,
      isStale,
      seenCallIds,
      maxParallel: 4,
      signal,
      onEvent: emit,
    })
    checkActive()

    const guardReminders = []
    const resolved = []
    let toolBudgetExhausted = false
    for (const entry of settled) {
      toolTrace.push(entry)
      if (entry.code === TOOL_SKIPPED_BUDGET) toolBudgetExhausted = true
      else if (entry.code !== TOOL_DUPLICATE_CALL_ID) toolCallsUsed++
      // The outcome, its approval decision and its row in the file are recorded before the model is
      // even told about it, so a transcript cannot show a call it never actually made.
      recorder?.tool({ step, entry })
      if (entry.ok && entry.category === "web") webContentSeen = true
      if (entry.ok && entry.category === "write") editsMade++
      const skipRepeat = entry.code === TOOL_SKIPPED_BUDGET || entry.code === TOOL_DUPLICATE_CALL_ID
      const guardHit = skipRepeat ? null : repeatGuard.observe(entry.name, entry.args, entry.ok)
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
        toolResultChars += rawModelPayload.length
        resolved.push({ ...entry, retained: { text: rawModelPayload, truncated: false, omittedChars: 0 } })
        continue
      }
      const perToolMax = tools.outputBudgetOf?.(entry.name) ?? toolOutputLimits.maxChars
      const maxChars = Math.min(toolOutputLimits.maxChars, Math.max(1200, perToolMax))
      const headChars = Math.min(toolOutputLimits.headChars, Math.round(maxChars * 0.6))
      const tailChars = Math.min(toolOutputLimits.tailChars, Math.round(maxChars * 0.25))
      const spilled = spillToolOutput(rawModelPayload, { maxChars, headChars, tailChars, store: spillStore })
      const retained = spilled?.spilled
        ? { text: spilled.text, truncated: true, omittedChars: 0 }
        : retainHeadTailText(rawModelPayload, {
          thresholdChars: maxChars,
          headChars,
          tailChars,
        })
      if (retained.truncated) totalPrunedChars += retained.omittedChars
      toolResultChars += retained.text.length
      resolved.push({ ...entry, retained })
    }
    thread.appendToolResults({ entries: resolved, reminders: guardReminders })

    if (stalledStop) {
      finalAnswer = answer || "Lượt chạy đã dừng vì AI lặp lại cùng một chuỗi thao tác mà không có tiến triển. Hãy nhắn thêm chỉ dẫn cụ thể để thử hướng khác."
      emit({ type: "assistant", text: finalAnswer, thought: thoughts.join("\n\n") })
      break
    }

    if (toolBudgetExhausted || toolCallsUsed >= effectiveMaxToolCalls) {
      stepLimitHit = true
      finalAnswer = answer || `Đã thực hiện ${toolCallsUsed}/${effectiveMaxToolCalls} lượt gọi công cụ (chạm giới hạn lượt gọi). Bạn có thể bấm Tiếp tục để hoàn thành phần còn lại mà không lặp lại thay đổi đã tạo.`
      emit({ type: "assistant", text: finalAnswer, thought: thoughts.join("\n\n") })
      break
    }

    if (step === effectiveMaxSteps) {
      stepLimitHit = true
      finalAnswer = answer || `Đã thực hiện ${toolTrace.length} bước công cụ (đạt giới hạn ${effectiveMaxSteps} bước). Bạn có thể bấm Tiếp tục để AI xử lý phần còn lại.`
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

  const continuationState = stepLimitHit
    ? {
      runId: runIdentity?.runId ?? null,
      projectId: runIdentity?.projectId ?? null,
      conversationId: runIdentity?.conversationId ?? null,
      reviewSessionId: runIdentity?.reviewSessionId ?? null,
      priorSteps: (continuation?.priorSteps ?? 0) + stepsUsed,
      priorToolCalls: (continuation?.priorToolCalls ?? 0) + toolCallsUsed,
      webContentSeen,
      completedMutations: [
        ...(continuation?.completedMutations ?? []),
        ...toolTrace
          .filter((entry) => entry.ok && entry.category === "write")
          .map((entry) => `${entry.name}: ${entry.summary}`),
      ].slice(-20),
      deniedCalls: [
        ...(continuation?.deniedCalls ?? []),
        ...toolTrace
          .filter((entry) => !entry.ok && (entry.code === TOOL_APPROVAL_REJECTED || entry.code === TOOL_APPROVAL_UNAVAILABLE))
          .map((entry) => `${entry.name}: ${entry.summary}`),
      ].slice(-12),
    }
    : null

  return {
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
    budget: { ...budget, toolCallsUsed },
    runIdentity: runIdentity ? { ...runIdentity } : null,
    continuation: continuationState,
    contextBudget,
    promptVersion: structuredPrompt.version,
    promptHash: structuredPrompt.hash,
    todos: tools.getTodos?.() ?? [],
    plan: tools.getPlan?.() ?? null,
    turnRecord: recorder?.snapshot() ?? null,
  }
}
