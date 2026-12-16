// Transcript replay panel for the chat sidebar (Nixio #66).
//
// A turn is recorded as a bounded, redacted transcript while it runs. This panel lists those
// transcripts and replays one: every decision is read back from the record, the provider is never
// called and no tool runs, so approving a write once cannot write twice just because someone pressed
// "replay".

import { exportTurnRecord, replayTurnRecord } from "../agent-replay.js"
import {
  clearProjectTurnRecords,
  findProjectTurnRecord,
  loadProjectTurnRecords,
  saveProjectTurnRecord,
} from "../chat-storage.js"
import { saveFile } from "../io.js"
import { translate } from "../i18n.js"
import { formatTokens, formatUsd } from "../token-accounting.js"

// A missing catalogue key renders as the key itself, so an unknown status or approval state shows
// its raw value instead of a broken label.
function labelFor(t, prefix, value) {
  const key = `${prefix}.${value}`
  const label = t(key)
  return label === key ? value : label
}

function clip(text, limit) {
  const value = String(text ?? "")
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

function formatElapsed(ms) {
  const value = Number(ms) || 0
  if (value < 1000) return `${value} ms`
  return `${(value / 1000).toFixed(1)}s`
}

function describeValue(value) {
  if (value === null || value === undefined) return "—"
  if (typeof value === "string") return clip(value, 80)
  try {
    return clip(JSON.stringify(value), 120)
  } catch {
    return "—"
  }
}

export function setupReplay({
  byId,
  projectId = () => "",
  notify = () => {},
  writeFile = saveFile,
  t = (key, params) => translate("vi", key, params),
} = {}) {
  const panelEl = byId?.("chat-replay")
  const listEl = byId?.("chat-replay-list")
  const emptyEl = byId?.("chat-replay-empty")
  const traceEl = byId?.("chat-replay-trace")
  const exportBtn = byId?.("chat-replay-export")
  const clearBtn = byId?.("chat-replay-clear")

  let selectedRecord = null

  const statusLabel = (status) => labelFor(t, "replay.status", status)
  const approvalLabel = (approval) => labelFor(t, "replay.approval", approval)
  const differenceLabel = (kind) => labelFor(t, "replay.difference", kind)

  function renderItem(record) {
    const item = document.createElement("li")
    item.className = "chat-replay-item"
    item.dataset.state = record.status
    const label = document.createElement("span")
    label.className = "chat-replay-label"
    const model = record.model.name || record.model.provider || t("replay.model.unknown")
    label.textContent = t("replay.item.label", {
      id: record.id,
      model,
      steps: record.steps.length,
      tools: record.tools.length,
      elapsed: formatElapsed(record.timing.elapsedMs),
      status: statusLabel(record.status),
    })
    const play = document.createElement("button")
    play.type = "button"
    play.className = "button"
    play.textContent = t("replay.action.play")
    // A click that cannot replay anything has to say why, or the button looks broken.
    play.onclick = async () => {
      const result = await open(record.id)
      if (!result?.ok) {
        notify?.({
          kind: "error",
          title: t("replay.notify.failedTitle"),
          message: result?.message || t("replay.notify.unreadable"),
        })
      }
    }
    item.append(label, play)
    return item
  }

  function refresh() {
    if (!listEl) return []
    const records = loadProjectTurnRecords(projectId())
    listEl.replaceChildren(...records.map(renderItem))
    if (emptyEl) emptyEl.hidden = records.length > 0
    if (exportBtn) exportBtn.disabled = !selectedRecord
    if (clearBtn) clearBtn.disabled = records.length === 0
    return records
  }

  function renderToolEntry(entry) {
    const row = document.createElement("div")
    row.className = "chat-replay-tool"
    row.dataset.kind = "tool"
    row.dataset.state = entry.state
    row.dataset.category = entry.category
    const title = document.createElement("strong")
    title.textContent = entry.name
    const args = document.createElement("code")
    args.textContent = clip(JSON.stringify(entry.args ?? {}), 200)
    const badge = document.createElement("span")
    badge.className = "chat-replay-badge"
    badge.textContent = approvalLabel(entry.approval)
    const outcome = document.createElement("p")
    outcome.className = "chat-replay-outcome"
    outcome.textContent = t("replay.tool.outcome", {
      state: entry.ok ? t("replay.tool.ok") : t("replay.tool.error"),
      outcome: clip(entry.outcome || t("replay.tool.noOutcome"), 300),
    })
    row.append(title, args, badge, outcome)
    return row
  }

  function renderUsage(usage) {
    const parts = []
    if (Number.isFinite(usage.promptTokens)) parts.push(t("replay.usage.prompt", { tokens: formatTokens(usage.promptTokens) }))
    if (Number.isFinite(usage.outputTokens)) parts.push(t("replay.usage.output", { tokens: formatTokens(usage.outputTokens) }))
    if (Number.isFinite(usage.cachedTokens) && usage.cachedTokens > 0) {
      parts.push(t("replay.usage.cached", { tokens: formatTokens(usage.cachedTokens) }))
    }
    if (!parts.length && Number.isFinite(usage.totalTokens)) parts.push(t("replay.usage.total", { tokens: formatTokens(usage.totalTokens) }))
    if (Number.isFinite(usage.costUsd)) parts.push(formatUsd(usage.costUsd))
    if (!parts.length) return null
    const line = document.createElement("p")
    line.className = "chat-replay-usage"
    line.textContent = t("replay.usage.label", { parts: parts.join(" · ") })
    return line
  }

  function renderStepEntry(entry) {
    const row = document.createElement("div")
    row.className = "chat-replay-step"
    row.dataset.kind = "step"
    const title = document.createElement("strong")
    title.textContent = t("replay.step.title", { step: entry.step, tools: entry.toolCallCount })
    const body = document.createElement("p")
    body.textContent = clip(entry.text, 400) || t("replay.step.noText")
    row.append(title, body)
    // Providers report per-step counts, but the turn total alone cannot say which step spent them.
    const usage = entry.usage ? renderUsage(entry.usage) : null
    if (usage) row.append(usage)
    if (entry.thought) {
      const details = document.createElement("details")
      details.className = "chat-thought"
      const summary = document.createElement("summary")
      summary.textContent = t("replay.step.thought")
      const pre = document.createElement("pre")
      pre.textContent = clip(entry.thought, 1200)
      details.append(summary, pre)
      row.append(details)
    }
    return row
  }

  function renderEntry(entry) {
    if (entry.kind === "step") return renderStepEntry(entry)
    if (entry.kind === "tool") return renderToolEntry(entry)
    if (entry.kind === "end") {
      const row = document.createElement("p")
      row.className = "chat-replay-end"
      row.dataset.kind = "end"
      row.dataset.state = entry.status
      const parts = [
        t("replay.end.status", { status: statusLabel(entry.status) }),
        t("replay.end.prevented", { mutations: entry.mutationsPrevented, network: entry.networkPrevented }),
      ]
      if (entry.reason) parts.push(clip(entry.reason, 240))
      row.textContent = parts.join(" · ")
      return row
    }
    const head = document.createElement("div")
    head.className = "chat-replay-turn"
    head.dataset.kind = "turn"
    head.textContent = t("replay.turn.label", {
      provider: entry.provider || "?",
      model: entry.model || "?",
      hash: entry.promptHash || "—",
    })
    return head
  }

  function renderTrace(record, replay) {
    if (!traceEl) return
    const nodes = []
    const head = document.createElement("p")
    head.className = "chat-replay-head"
    head.textContent = t("replay.trace.head", {
      id: record.id,
      status: statusLabel(replay.status),
      tools: record.tools.length,
      digest: replay.digest,
    })
    nodes.push(head)
    const note = document.createElement("p")
    note.className = "muted"
    note.textContent = t("replay.trace.note")
    nodes.push(note)
    for (const entry of replay.entries) nodes.push(renderEntry(entry))
    if (replay.differences.length) {
      const differences = document.createElement("ul")
      differences.className = "chat-replay-diff"
      differences.dataset.count = String(replay.differences.length)
      for (const difference of replay.differences) {
        const item = document.createElement("li")
        item.dataset.state = "diff"
        item.textContent = t("replay.difference.item", {
          kind: differenceLabel(difference.kind),
          path: difference.path,
          expected: describeValue(difference.expected),
          actual: describeValue(difference.actual),
        })
        differences.append(item)
      }
      nodes.push(differences)
    }
    if (replay.warnings?.length) {
      const warnings = document.createElement("p")
      warnings.className = "muted chat-replay-warning"
      warnings.textContent = replay.warnings.join(" ")
      nodes.push(warnings)
    }
    traceEl.replaceChildren(...nodes)
    traceEl.hidden = false
  }

  function summaryOf(record, replay) {
    if (!replay.ok) return t("replay.summary.failed", { id: record.id, error: replay.error })
    if (replay.identical) {
      return t("replay.summary.identical", {
        id: record.id,
        tools: replay.toolChain.length,
        digest: replay.digest,
      })
    }
    return t("replay.summary.differences", { id: record.id, count: replay.differences.length })
  }

  async function open(id = "latest") {
    const projectKey = projectId()
    if (!projectKey) return { ok: false, message: t("replay.error.noProject") }
    const record = findProjectTurnRecord(projectKey, id)
    if (!record) {
      return {
        ok: false,
        message: id === "latest"
          ? t("replay.error.noRecords")
          : t("replay.error.notFound", { id }),
      }
    }
    const replay = await replayTurnRecord(record)
    selectedRecord = record
    renderTrace(record, replay)
    if (panelEl) panelEl.open = true
    if (exportBtn) exportBtn.disabled = false
    if (clearBtn) clearBtn.disabled = false
    return { ok: replay.ok, replay, message: summaryOf(record, replay) }
  }

  function save(record, projectKey = projectId()) {
    if (!projectKey || !record) return false
    const saved = saveProjectTurnRecord(projectKey, record)
    if (saved) refresh()
    return saved
  }

  function exportSelected() {
    if (!selectedRecord) return false
    try {
      const { filename, json } = exportTurnRecord(selectedRecord)
      writeFile(new Blob([json], { type: "application/json;charset=utf-8" }), filename)
      notify?.({ kind: "success", title: t("replay.notify.exported"), message: filename })
      return true
    } catch (error) {
      notify?.({ kind: "error", title: t("replay.notify.exportFailed"), message: error?.message || String(error) })
      return false
    }
  }

  function clearAll() {
    const projectKey = projectId()
    if (!projectKey) return false
    clearProjectTurnRecords(projectKey)
    selectedRecord = null
    if (traceEl) {
      traceEl.replaceChildren()
      traceEl.hidden = true
    }
    if (exportBtn) exportBtn.disabled = true
    refresh()
    return true
  }

  if (exportBtn) exportBtn.onclick = () => exportSelected()
  if (clearBtn) clearBtn.onclick = () => clearAll()

  return {
    refresh,
    save,
    open,
    exportSelected,
    clearAll,
    selectedRecord: () => selectedRecord,
  }
}
