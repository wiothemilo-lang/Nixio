// E15 + H-T19: Handoff quality inspection, confidentiality review, sender/receiver reconciliation,
// and opaque handoff inspection session store (no arbitrary paths, no auto-open, protects #224
// individual Keep/manual decisions and stale notes).

import { handoffProfiles, readHandoff } from "./handoff.js"
import { compareScript, scriptData } from "./script-sync.js"

export const MAX_HANDOFF_SESSION_AGE_MS = 30 * 60 * 1000

const ROLE_ATTACHMENT_NOTES = Object.freeze({
  translator: { included: ["chapter.khungthoai", "script.json", "series.json"], optionalOmitted: ["qa.json", "fonts.json"] },
  redrawer: { included: ["chapter.khungthoai", "qa.json"], optionalOmitted: ["script.json", "series.json", "fonts.json"] },
  letterer: { included: ["chapter.khungthoai", "script.json", "fonts.json"], optionalOmitted: ["qa.json", "series.json"] },
  reviewer: { included: ["chapter.khungthoai", "qa.json", "script.json"], optionalOmitted: ["series.json", "fonts.json"] },
  backup: { included: ["chapter.khungthoai", "script.json", "qa.json", "series.json", "fonts.json"], optionalOmitted: [] },
})

export function describeHandoffRole(kind) {
  if (!Object.hasOwn(handoffProfiles, kind)) return null
  const note = ROLE_ATTACHMENT_NOTES[kind]
  return {
    kind,
    includesFullProject: true,
    fullProjectWarning: "Gói bàn giao luôn bao gồm toàn bộ tệp dự án chapter.khungthoai (ảnh trang, ghi chú, bộ nhớ dịch, thuật ngữ).",
    includedFiles: [...note.included],
    omittedOptionalFiles: [...note.optionalOmitted],
    confidentialityChecklist: [
      "no-api-keys-or-vault-tokens",
      "verify-artwork-sharing-rights",
      "verify-translation-notes-privacy",
      "bundled-ofl-fonts-only",
    ],
  }
}

/**
 * Inspects a user-selected handoff ZIP offline (font-free archives supported without downloading)
 * and compares sender metadata & dialogue against the currently open project without mutating it.
 */
export async function inspectHandoffArchive(file, {
  currentState = null,
  bundledFontAssets = {},
  preservedDecisions = {},
} = {}) {
  const parsed = await readHandoff(file, bundledFontAssets)
  const senderProject = parsed.project
  const roleInfo = describeHandoffRole(parsed.kind)
  const warnings = []

  const sameProject = Boolean(currentState?.projectId && currentState.projectId === senderProject.projectId)
  if (currentState?.projectId && !sameProject) {
    warnings.push({ code: "different-project-id", senderId: senderProject.projectId, receiverId: currentState.projectId })
  }
  if (parsed.extras?.fonts?.some((f) => f.source === "custom")) {
    warnings.push({ code: "custom-fonts-not-embedded" })
  }

  let reconciliation = null
  if (sameProject && currentState?.pages?.length && parsed.extras?.script) {
    const diff = compareScript(currentState, parsed.extras.script)
    const rows = diff.map((item) => {
      const id = item.row.id
      const kept = preservedDecisions[id] === "keep" || preservedDecisions[id] === "manual"
      return {
        id,
        kind: item.kind,
        preservedManual: kept,
        recommendedResolution: kept ? "keep" : item.kind === "incoming" ? "accept-incoming" : "manual-review",
      }
    })
    reconciliation = {
      totalRows: rows.length,
      incomingCleanCount: rows.filter((r) => r.kind === "incoming" && !r.preservedManual).length,
      conflictCount: rows.filter((r) => r.kind === "concurrent").length,
      ambiguousCount: rows.filter((r) => r.kind === "ambiguous" || r.kind === "missing").length,
      preservedManualCount: rows.filter((r) => r.preservedManual).length,
      rows: rows.slice(0, 120),
    }
  } else if (sameProject && currentState?.pages?.length) {
    const localRows = scriptData(currentState).rows
    const senderBoxCount = senderProject.pages.reduce((sum, p) => sum + (p.boxes?.length ?? 0), 0)
    reconciliation = {
      totalRows: localRows.length,
      incomingCleanCount: 0,
      conflictCount: 0,
      ambiguousCount: 0,
      preservedManualCount: Object.keys(preservedDecisions).length,
      senderBoxCount,
      rows: [],
    }
  }

  return {
    ok: true,
    kind: parsed.kind,
    roleInfo,
    sender: {
      projectId: senderProject.projectId,
      pageCount: senderProject.pages.length,
      hasScriptExtra: Boolean(parsed.extras?.script),
      hasSeriesExtra: Boolean(parsed.extras?.series),
      hasQaExtra: Boolean(parsed.extras?.qa),
      hasFontsExtra: Boolean(parsed.extras?.fonts),
      qaSummary: parsed.extras?.qa ?? null,
      fontCount: parsed.extras?.fonts?.length ?? 0,
    },
    sameProject,
    warnings,
    reconciliation,
    safeAction: "open-as-copy",
    project: senderProject,
    extras: parsed.extras,
  }
}

/**
 * Opaque session store for user-selected handoff inspection archives (H-T19).
 * Tools can only inspect a session opened by the user; raw archive bytes/paths are never exposed.
 */
export function createHandoffSessionStore({ now = () => Date.now(), ttlMs = MAX_HANDOFF_SESSION_AGE_MS } = {}) {
  const sessions = new Map()

  function prune() {
    const cutoff = now() - ttlMs
    for (const [id, entry] of sessions) {
      if (entry.createdAt < cutoff) sessions.delete(id)
    }
  }

  return {
    register(projectId, inspection) {
      prune()
      const sessionId = `handoff-${crypto.randomUUID()}`
      sessions.set(sessionId, { sessionId, projectId: String(projectId || ""), createdAt: now(), inspection })
      return sessionId
    },
    inspect(sessionId, projectId) {
      prune()
      const entry = sessions.get(sessionId)
      if (!entry) return { ok: false, code: "NOT_AVAILABLE", error: "Handoff inspection session not found or expired." }
      if (entry.projectId && projectId && entry.projectId !== String(projectId)) {
        return { ok: false, code: "OUT_OF_SCOPE", error: "Handoff session belongs to another project." }
      }
      const { project: _omittedProject, extras: _omittedExtras, ...safeSummary } = entry.inspection
      return { ok: true, sessionId: entry.sessionId, ...safeSummary }
    },
    dispose(sessionId) {
      return sessions.delete(sessionId)
    },
  }
}
