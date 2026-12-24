// Staged tool execution pipeline & fail-closed parallel/exclusive batch scheduler,
// inspired by DeepSeek Harness (packages/core/tools/src/pipeline.ts & batch.ts).

import { validateToolArgs } from "./tool-registry.js"

export const TOOL_ABORTED_BEFORE_DISPATCH = "TOOL_ABORTED_BEFORE_DISPATCH"
// Approval outcomes are decisions of the turn, not failures of the tool: the codes let a transcript
// say "the human refused this write" without matching on the Vietnamese message.
export const TOOL_APPROVAL_REJECTED = "TOOL_APPROVAL_REJECTED"
export const TOOL_APPROVAL_UNAVAILABLE = "TOOL_APPROVAL_UNAVAILABLE"
export const TOOL_BAD_ARGS = "BAD_ARGS"
export const TOOL_TIMED_OUT = "TOOL_TIMED_OUT"
export const TOOL_SKIPPED_BUDGET = "TOOL_SKIPPED_BUDGET"
export const TOOL_DUPLICATE_CALL_ID = "TOOL_DUPLICATE_CALL_ID"

export function deepFreezeSnapshot(value) {
  let cloned
  try {
    cloned = JSON.parse(JSON.stringify(value ?? {}))
  } catch {
    throw new TypeError("Tham số công cụ phải tuần tự hóa JSON hợp lệ.")
  }
  const freeze = (node) => {
    if (node && typeof node === "object" && !Object.isFrozen(node)) {
      Object.freeze(node)
      for (const child of Object.values(node)) freeze(child)
    }
    return node
  }
  return freeze(cloned)
}

function fuseSignals(callerSignal, timeoutMs) {
  const signals = []
  if (callerSignal) signals.push(callerSignal)
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs))
  if (!signals.length) return undefined
  if (signals.length === 1) return signals[0]
  return AbortSignal.any(signals)
}

function abortedBeforeDispatchOutcome(call) {
  return {
    id: call.id,
    name: call.name,
    args: call.args ?? {},
    ok: false,
    code: TOOL_ABORTED_BEFORE_DISPATCH,
    summary: "Đã hủy trước khi thực thi.",
    error: "Đã hủy trước khi thực thi.",
    durationMs: 0,
  }
}

function skippedBudgetOutcome(call) {
  return {
    id: call.id,
    name: call.name,
    args: call.args ?? {},
    ok: false,
    code: TOOL_SKIPPED_BUDGET,
    summary: "Bỏ qua vì đã chạm giới hạn lượt gọi công cụ.",
    error: "Tool call skipped because the per-turn tool-call budget was exhausted.",
    durationMs: 0,
  }
}

async function runSingleCall(call, { tools, allowEdits, allowWebSearch, planMode = false, confirmBulkEdits = false, forceWriteApproval = false, disabledTools = null, signal, onEvent }) {
  if (signal?.aborted) return abortedBeforeDispatchOutcome(call)

  let frozenArgs
  try {
    frozenArgs = deepFreezeSnapshot(call.args ?? {})
  } catch (error) {
    const failed = {
      id: call.id,
      name: call.name,
      args: call.args ?? {},
      ok: false,
      summary: error.message,
      error: error.message,
      durationMs: 0,
    }
    onEvent?.({ type: "tool_start", id: call.id, name: call.name, args: call.args ?? {} })
    onEvent?.({ type: "tool_end", ...failed })
    return failed
  }

  // Arguments the provider could not parse, or that break the declared schema, go back to the model
  // as an explicit error: running with guessed or empty arguments would hide its mistake.
  const schema = tools.parametersOf?.(call.name)
  const verdict = schema ? validateToolArgs(schema, frozenArgs) : { ok: true }
  const argsProblem = call.argsError || (verdict.ok ? "" : verdict.message)
  if (argsProblem) {
    const failed = {
      id: call.id,
      name: call.name,
      args: frozenArgs,
      ok: false,
      category: tools.categoryOf?.(call.name),
      code: TOOL_BAD_ARGS,
      summary: argsProblem,
      error: `Invalid arguments for "${call.name}": ${argsProblem} Fix the arguments and call the tool again.`,
      durationMs: 0,
    }
    onEvent?.({ type: "tool_start", id: call.id, name: call.name, args: frozenArgs })
    onEvent?.({ type: "tool_end", ...failed })
    return failed
  }

  const start = performance.now()
  onEvent?.({ type: "tool_start", id: call.id, name: call.name, args: frozenArgs })

  const rawTimeout = tools.timeoutMs?.(call.name)
  const approvalRequired = tools.needsApproval
    ? tools.needsApproval(call.name, frozenArgs, { confirmBulkEdits, forceWriteApproval })
    : // Hosts without needsApproval still owe the same two gates: an untrusted-read turn makes every
      // write wait for a human, and the bulk switch waits on the tools the registry marks.
      Boolean(
        (forceWriteApproval && tools.categoryOf?.(call.name) === "write") ||
          (confirmBulkEdits && tools.requiresApproval?.(call.name, frozenArgs) === true),
      )
  const needsHumanWait = rawTimeout === 0 || approvalRequired
  const timeoutMs = needsHumanWait ? 0 : (rawTimeout ?? 15000)
  const execSignal = fuseSignals(signal, timeoutMs)

  let outcome
  try {
    outcome = await tools.execute(call.name, frozenArgs, {
      allowEdits,
      allowWebSearch,
      planMode,
      confirmBulkEdits,
      forceWriteApproval,
      disabledTools,
      callId: call.id,
      signal: execSignal,
    })
  } catch (error) {
    const isTimeout = error?.name === "TimeoutError"
    const message = isTimeout
      ? `Công cụ "${call.name}" vượt quá thời gian cho phép (${Math.round(timeoutMs / 1000)}s).`
      : (error?.message || String(error))
    outcome = { ok: false, ...(isTimeout && { code: TOOL_TIMED_OUT }), error: message }
  }

  const durationMs = Math.round(performance.now() - start)
  const settled = {
    id: call.id,
    name: call.name,
    args: frozenArgs,
    ok: Boolean(outcome?.ok),
    category: outcome?.category ?? tools.categoryOf?.(call.name),
    summary: outcome?.ok ? outcome.summary : (outcome?.error || "Lỗi không xác định"),
    data: outcome?.data,
    modelText: outcome?.modelText,
    attachment: outcome?.attachment,
    error: outcome?.error,
    code: outcome?.code,
    // Whether this call needed a human and what was decided. A replay reads the decision back from
    // here instead of asking the user a second time.
    approvalRequired,
    durationMs,
  }
  const { attachment: _omitted, ...publicEvent } = settled
  onEvent?.({ type: "tool_end", ...publicEvent, hasAttachment: Boolean(settled.attachment) })
  return settled
}

/**
 * Execute one assistant step's tool calls:
 * - Parallel-safe calls (`tools.isConcurrencySafe(name) === true`) run in bounded concurrent pools.
 * - Exclusive calls (mutations or unclassified tools, fail-closed) form strict ordering barriers.
 * - Settled results are ALWAYS returned in exact model call order.
 * - Abort skips unstarted calls with synthetic TOOL_ABORTED_BEFORE_DISPATCH results so history stays valid.
 */
function duplicateCallIdOutcome(call) {
  return {
    id: call.id,
    name: call.name,
    args: call.args ?? {},
    ok: false,
    code: TOOL_DUPLICATE_CALL_ID,
    summary: "Bỏ qua mã gọi công cụ bị trùng lặp.",
    error: `Duplicate tool call id "${call.id}" rejected for idempotence.`,
    durationMs: 0,
  }
}

export async function executeToolBatch(
  calls,
  { tools, allowEdits = true, allowWebSearch = true, planMode = false, confirmBulkEdits = false, forceWriteApproval = false, disabledTools = null, remainingToolCalls = Infinity, isStale = null, seenCallIds = null, maxParallel = 4, signal, onEvent } = {},
) {
  const limit = Math.max(1, Math.min(8, Math.floor(Number(maxParallel) || 4)))
  const budgetCap = Number.isFinite(remainingToolCalls) ? Math.max(0, Math.floor(remainingToolCalls)) : Infinity
  const seen = seenCallIds instanceof Set ? seenCallIds : new Set()
  const results = new Array(calls.length)
  let dispatched = 0
  let index = 0

  while (index < calls.length) {
    if (signal?.aborted || isStale?.()) {
      for (let i = index; i < calls.length; i++) {
        results[i] = abortedBeforeDispatchOutcome(calls[i])
      }
      break
    }
    const callId = typeof calls[index]?.id === "string" && calls[index].id ? calls[index].id : ""
    if (callId && seen.has(callId)) {
      const dup = duplicateCallIdOutcome(calls[index])
      onEvent?.({ type: "tool_start", id: calls[index].id, name: calls[index].name, args: calls[index].args ?? {} })
      onEvent?.({ type: "tool_end", ...dup })
      results[index] = dup
      index++
      continue
    }
    if (dispatched >= budgetCap) {
      for (let i = index; i < calls.length; i++) {
        const skipped = skippedBudgetOutcome(calls[i])
        onEvent?.({ type: "tool_start", id: calls[i].id, name: calls[i].name, args: calls[i].args ?? {} })
        onEvent?.({ type: "tool_end", ...skipped })
        results[i] = skipped
      }
      break
    }

    const safe = tools.isConcurrencySafe?.(calls[index].name) === true
    if (!safe) {
      if (callId) seen.add(callId)
      dispatched++
      results[index] = await runSingleCall(calls[index], {
        tools,
        allowEdits,
        allowWebSearch,
        planMode,
        confirmBulkEdits,
        forceWriteApproval,
        disabledTools,
        signal,
        onEvent,
      })
      index++
      continue
    }

    // Collect contiguous run of parallel-safe calls up to the next exclusive barrier or remaining tool budget.
    const groupIndices = []
    const batchIds = new Set()
    while (index < calls.length && dispatched < budgetCap && tools.isConcurrencySafe?.(calls[index].name) === true) {
      const gid = typeof calls[index]?.id === "string" && calls[index].id ? calls[index].id : ""
      if (gid && (seen.has(gid) || batchIds.has(gid))) break
      if (gid) batchIds.add(gid)
      groupIndices.push(index)
      dispatched++
      index++
    }

    // Execute the parallel group with a bounded rolling worker pool.
    let cursor = 0
    const workerCount = Math.min(limit, groupIndices.length)
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < groupIndices.length) {
        const slot = groupIndices[cursor++]
        if (signal?.aborted || isStale?.()) {
          results[slot] = abortedBeforeDispatchOutcome(calls[slot])
          continue
        }
        const gid = typeof calls[slot]?.id === "string" && calls[slot].id ? calls[slot].id : ""
        if (gid) seen.add(gid)
        results[slot] = await runSingleCall(calls[slot], {
          tools,
          allowEdits,
          allowWebSearch,
          planMode,
          confirmBulkEdits,
          forceWriteApproval,
          disabledTools,
          signal,
          onEvent,
        })
      }
    })
    await Promise.all(workers)
  }

  return results
}
