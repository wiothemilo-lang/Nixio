// Execution timeline of one AI Agent turn, reduced purely from the events the harness really
// emits (step, tool_start, tool_end, retry, guard, compacted, pruned, usage, budget) plus the todo
// list the todo_write tool reports. Nothing here invents progress: a row exists only because a
// matching event arrived, and a row still running when the turn ends is marked as interrupted.

export const timelineStatuses = Object.freeze(["running", "completed", "stalled", "capped", "budget", "cancelled", "failed"])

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
  let found = false
  const next = tools.map((tool) => {
    if (tool.id !== id || found) return tool
    found = true
    return { ...tool, ...patch }
  })
  return { tools: next, found }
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
          status: "running",
          args: event.args ?? {},
          startedAt: now,
          durationMs: null,
          summary: "",
          error: "",
          code: "",
          data: null,
          affected: null,
          warnings: [],
        }],
      }
    case "tool_end": {
      const patch = {
        status: event.ok ? "ok" : "error",
        durationMs: Number.isFinite(event.durationMs) ? event.durationMs : null,
        summary: String(event.summary ?? ""),
        error: event.ok ? "" : String(event.error || event.summary || ""),
        code: String(event.code ?? ""),
        data: event.data ?? null,
        affected: event.ok ? affectedCount(event) : null,
        warnings: toolWarnings(event),
      }
      const { tools, found } = updateTool(timeline.tools, event.id, patch)
      if (found) return { ...timeline, tools }
      return {
        ...timeline,
        tools: [...timeline.tools, { id: event.id, name: String(event.name ?? ""), args: event.args ?? {}, startedAt: now, ...patch }],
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
    errors: tools.filter((tool) => tool.status === "error").length,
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
