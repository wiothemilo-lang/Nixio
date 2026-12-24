// Execution timeline of one AI Agent turn, reduced purely from the events the harness really
// emits (step, tool_start, tool_end, retry, guard, compacted, pruned, usage, budget) plus the todo
// list the todo_write tool reports. Nothing here invents progress: a row exists only because a
// matching event arrived, and a row still running when the turn ends is marked as interrupted.

import {
  TOOL_ABORTED_BEFORE_DISPATCH,
  TOOL_APPROVAL_REJECTED,
  TOOL_APPROVAL_UNAVAILABLE,
  TOOL_SKIPPED_BUDGET,
  TOOL_TIMED_OUT,
} from "./agent-pipeline.js"
import { redactSensitiveString } from "./support-bundle.js"

export const timelineStatuses = Object.freeze(["running", "completed", "stalled", "capped", "budget", "cancelled", "failed"])
export const toolRowStatuses = Object.freeze(["pending", "running", "ok", "error", "denied", "cancelled", "timed_out", "skipped", "interrupted"])

function toolStatusFromEndEvent(event) {
  if (event?.ok) return "ok"
  switch (event?.code) {
    case TOOL_APPROVAL_REJECTED:
    case TOOL_APPROVAL_UNAVAILABLE:
      return "denied"
    case TOOL_ABORTED_BEFORE_DISPATCH:
      return "cancelled"
    case TOOL_TIMED_OUT:
      return "timed_out"
    case TOOL_SKIPPED_BUDGET:
      return "skipped"
    default:
      return "error"
  }
}

/** Extracts a navigable page/box target from a tool row's arguments or structured result. */
export function extractToolTarget(tool) {
  const args = tool?.args && typeof tool.args === "object" ? tool.args : {}
  const data = tool?.data && typeof tool.data === "object" ? tool.data : {}
  const pageIndex = Number.isInteger(data.pageIndex) && data.pageIndex > 0
    ? data.pageIndex
    : (Number.isInteger(args.pageIndex) && args.pageIndex > 0 ? args.pageIndex : null)
  const pageId = typeof data.pageId === "string" && data.pageId
    ? data.pageId
    : (typeof args.pageId === "string" && args.pageId ? args.pageId : null)
  const boxId = typeof data.boxId === "string" && data.boxId
    ? data.boxId
    : (typeof args.boxId === "string" && args.boxId
      ? args.boxId
      : (typeof args.primaryBoxId === "string" && args.primaryBoxId ? args.primaryBoxId : null))
  if (!pageIndex && !pageId && !boxId) return null
  return { pageIndex, pageId, boxId }
}

/**
 * Groups consecutive completed read-only tool calls (3+) into a collapsible activity cluster while
 * keeping errors, denied/timed-out/skipped rows, running rows, approvals, and write calls visible.
 */
export function groupTimelineTools(tools = []) {
  const items = []
  let run = []
  const flush = () => {
    if (run.length >= 3) {
      items.push({ kind: "group", tools: run })
    } else {
      for (const tool of run) items.push({ kind: "tool", tool })
    }
    run = []
  }
  for (const tool of tools) {
    const groupable = tool.status === "ok"
      && tool.category === "read"
      && !(tool.warnings?.length)
      && !tool.approvalRequired
    if (groupable) {
      run.push(tool)
    } else {
      flush()
      items.push({ kind: "tool", tool })
    }
  }
  flush()
  return items
}

const todoStatuses = new Set(["pending", "in_progress", "completed"])

export function createTimeline({ mode = "agent", startedAt = 0 } = {}) {
  return {
    mode,
    status: "running",
    step: 0,
    maxSteps: 0,
    todos: [],
    tools: [],
    notices: [],
    usage: null,
    startedAt,
    elapsedMs: 0,
  }
}

export function normalizeTodos(todos) {
  return (Array.isArray(todos) ? todos : [])
    .filter((item) => item && typeof item.content === "string" && todoStatuses.has(item.status))
    .map((item) => ({ content: item.content, status: item.status }))
}

/** How many project objects a finished call touched or returned, when its payload says so. */
export function affectedCount(event) {
  const data = event?.data
  if (!data || typeof data !== "object") return null
  if (Array.isArray(data.changes)) return data.changes.length
  for (const key of ["replacedItems", "updated", "changed", "fitted", "created", "deleted"]) {
    if (Number.isFinite(data[key])) return data[key]
  }
  for (const key of ["boxes", "results", "matches", "issues", "findings", "terms"]) {
    if (Array.isArray(data[key])) return data[key].length
  }
  return null
}

/** Non-fatal facts worth flagging on a row: a human approval, refused repeats, a declined call. */
export function toolWarnings(event) {
  const warnings = []
  if (event?.approvalRequired) warnings.push({ code: "approval" })
  const blocked = Number(event?.data?.blocked)
  if (Number.isFinite(blocked) && blocked > 0) warnings.push({ code: "blocked", count: blocked })
  if (event?.data?.staged && Array.isArray(event.data.changes) && !event.data.changes.length) {
    warnings.push({ code: "noChange" })
  }
  return warnings
}

function updateTool(tools, id, patch) {
  let targetIndex = -1
  for (let i = tools.length - 1; i >= 0; i--) {
    if (tools[i].id === id && tools[i].status === "running") {
      targetIndex = i
      break
    }
  }
  if (targetIndex < 0) {
    for (let i = tools.length - 1; i >= 0; i--) {
      if (tools[i].id === id) {
        targetIndex = i
        break
      }
    }
  }
  if (targetIndex < 0) return { tools, found: false }
  const next = tools.map((tool, index) => (index === targetIndex ? { ...tool, ...patch } : tool))
  return { tools: next, found: true }
}

/** Folds one harness event into the timeline. Unknown events leave it unchanged. */
export function reduceTimeline(timeline, event, now = 0) {
  if (!timeline || !event) return timeline
  switch (event.type) {
    case "step":
      return { ...timeline, step: event.step ?? timeline.step, maxSteps: event.maxSteps ?? timeline.maxSteps }
    case "todos":
      return { ...timeline, todos: normalizeTodos(event.todos) }
    case "tool_start":
      // A failed pre-dispatch check emits start and end back to back with the same id.
      if (timeline.tools.some((tool) => tool.id === event.id && tool.status === "running")) return timeline
      return {
        ...timeline,
        tools: [...timeline.tools, {
          id: event.id,
          name: String(event.name ?? ""),
          category: String(event.category ?? ""),
          status: "running",
          args: event.args ?? {},
          startedAt: now,
          durationMs: null,
          summary: "",
          error: "",
          code: "",
          data: null,
          affected: null,
          approvalRequired: false,
          target: extractToolTarget({ args: event.args ?? {} }),
          warnings: [],
        }],
      }
    case "tool_end": {
      const nextStatus = toolStatusFromEndEvent(event)
      const patch = {
        status: nextStatus,
        ...(event.category ? { category: String(event.category) } : {}),
        durationMs: Number.isFinite(event.durationMs) ? event.durationMs : null,
        summary: String(event.summary ?? ""),
        error: event.ok ? "" : String(event.error || event.summary || ""),
        code: String(event.code ?? ""),
        data: event.data ?? null,
        affected: event.ok ? affectedCount(event) : null,
        approvalRequired: Boolean(event.approvalRequired),
        target: extractToolTarget({ args: event.args ?? {}, data: event.data ?? null }),
        warnings: toolWarnings(event),
      }
      const { tools, found } = updateTool(timeline.tools, event.id, patch)
      if (found) return { ...timeline, tools }
      return {
        ...timeline,
        tools: [...timeline.tools, { id: event.id, name: String(event.name ?? ""), category: String(event.category ?? ""), args: event.args ?? {}, startedAt: now, ...patch }],
      }
    }
    case "retry":
      return { ...timeline, notices: [...timeline.notices, { kind: "retry", attempt: event.attempt, maxRetries: event.maxRetries, delayMs: event.delayMs }] }
    case "guard":
      return { ...timeline, notices: [...timeline.notices, { kind: "guard", toolName: event.toolName, count: event.count, level: event.level }] }
    case "compacted":
      return { ...timeline, notices: [...timeline.notices, { kind: "compacted", reason: event.reason ?? "", foldedMessages: event.foldedMessages ?? 0 }] }
    case "pruned":
      return { ...timeline, notices: [...timeline.notices, { kind: "pruned", charsSaved: event.charsSaved ?? 0 }] }
    case "budget":
      return { ...timeline, status: "budget", notices: [...timeline.notices, { kind: "budget", message: String(event.message ?? "") }] }
    case "usage":
      return { ...timeline, usage: event.budget ?? timeline.usage }
    default:
      return timeline
  }
}

/** Settles the turn. Calls still running when it stops were interrupted, not finished. */
export function finishTimeline(timeline, { status = "completed", elapsedMs = 0 } = {}) {
  if (!timeline) return timeline
  const final = timelineStatuses.includes(status) && status !== "running" ? status : "completed"
  return {
    ...timeline,
    status: final,
    elapsedMs: Number.isFinite(elapsedMs) ? elapsedMs : timeline.elapsedMs,
    tools: timeline.tools.map((tool) => (tool.status === "running" ? { ...tool, status: "interrupted" } : tool)),
  }
}

/** Maps a harness result (or a thrown turn) onto a timeline status. */
export function resultStatus(result, { cancelled = false, failed = false } = {}) {
  if (cancelled) return "cancelled"
  if (failed) return "failed"
  if (result?.budgetBlocked) return "budget"
  if (result?.stalled) return "stalled"
  if (timelineStatuses.includes(result?.status)) return result.status
  return "completed"
}

export function summarizeTimeline(timeline) {
  const tools = timeline?.tools ?? []
  const todos = timeline?.todos ?? []
  return {
    tools: tools.length,
    ok: tools.filter((tool) => tool.status === "ok").length,
    errors: tools.filter((tool) => tool.status === "error" || tool.status === "denied" || tool.status === "timed_out").length,
    running: tools.filter((tool) => tool.status === "running").length,
    warnings: tools.reduce((sum, tool) => sum + (tool.warnings?.length ?? 0), 0)
      + (timeline?.notices ?? []).filter((notice) => notice.kind === "guard" || notice.kind === "budget").length,
    todosDone: todos.filter((todo) => todo.status === "completed").length,
    todosTotal: todos.length,
  }
}

/** Catalogue key of a tool's human label; the caller falls back to the raw name when missing. */
export function toolLabelKey(name) {
  return `agent.tool.${name}`
}

function formatWarningText(warning) {
  if (typeof warning === "string") return redactSensitiveString(warning)
  if (warning && typeof warning === "object") {
    const code = typeof warning.code === "string" && warning.code ? warning.code : "warning"
    const suffix = Number.isFinite(warning.count) ? `(${warning.count})` : ""
    return redactSensitiveString(`${code}${suffix}`)
  }
  return redactSensitiveString(String(warning ?? ""))
}

/**
 * H08: Builds a copyable, credential/path-redacted explainability report separating read evidence
 * from staged/executed actions without exposing private chain-of-thought.
 */
export function buildRedactedTurnReport(timeline, { mode = "agent", promptHash = "", actualCostUsd = null, estimatedCostUsd = null } = {}) {
  const summary = summarizeTimeline(timeline)
  const reads = []
  const writes = []
  for (const tool of timeline?.tools ?? []) {
    const entry = {
      id: String(tool.id ?? ""),
      name: String(tool.name ?? ""),
      status: tool.status,
      durationMs: tool.durationMs,
      summary: redactSensitiveString(tool.summary || tool.error || ""),
      warnings: (tool.warnings ?? []).map(formatWarningText),
    }
    if (tool.category === "write") writes.push(entry)
    else reads.push(entry)
  }
  const actualLabel = Number.isFinite(actualCostUsd) ? `$${actualCostUsd.toFixed(6)}` : "n/a"
  const estimatedLabel = Number.isFinite(estimatedCostUsd) ? `$${estimatedCostUsd.toFixed(6)}` : "n/a"
  const lines = [
    `Nixio Agent Turn Report (${mode}${promptHash ? ` · ${promptHash}` : ""})`,
    `Status: ${timeline?.status ?? "unknown"} · Tools: ${summary.ok}/${summary.tools} ok · Warnings: ${summary.warnings}`,
    `Cost: actual=${actualLabel}, estimated=${estimatedLabel}`,
    `Read evidence (${reads.length}):`,
    ...reads.map((r) => `  - [${r.status}] ${r.name}: ${r.summary}`),
    `Staged/executed writes (${writes.length}):`,
    ...writes.map((w) => `  - [${w.status}] ${w.name}: ${w.summary}`),
  ]
  return {
    mode,
    promptHash,
    status: timeline?.status ?? "unknown",
    summary,
    reads,
    writes,
    text: lines.join("\n"),
  }
}
