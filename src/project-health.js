// E04 + E13 + H-T03: Per-page source integrity, autosave state transparency, recovery snapshot
// comparison, and `.khungthoai` project health diagnostics. Never exposes native paths or handles,
// never bypasses `.bak` recovery, and clearly distinguishes project persistence from chat history.

import { readProject, writeProject } from "./project.js"

export const SAVE_STATES = Object.freeze([
  "idle",
  "pending",
  "running",
  "saved",
  "failed",
  "backup-kept",
])

const PROJECT_MAGIC = "KHUNGTHOAI\n"
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024

export function inspectPageSourceIntegrity(pages = []) {
  const list = Array.isArray(pages) ? pages : []
  const items = list.map((page, index) => {
    const hasImage = Boolean(page?.image?.naturalWidth && page?.image?.naturalHeight)
    const hasFile = Boolean(page?.file && (page.file.size ?? 0) > 0)
    const hasOriginalInSession = Boolean(page?.originalImage?.naturalWidth && page?.originalImage?.naturalHeight)
    const hasToneOrClean = Boolean(page?.originalFile && page.originalFile !== page.file)
    const hasComicLayout = Boolean(page?.comicLayout?.panels?.length)
    const retouchCount = Array.isArray(page?.retouchStrokes) ? page.retouchStrokes.length : 0
    const cleanupBoxCount = (page?.boxes ?? []).filter((b) => b.cleanup).length
    const status = !hasImage
      ? "missing-image"
      : !hasFile
        ? "preview-only"
        : hasOriginalInSession
          ? "source-intact"
          : "working-copy-only"

    return {
      pageId: page?.id ?? null,
      pageIndex: index + 1,
      pageName: String(page?.name ?? ""),
      status,
      width: page?.image?.naturalWidth ?? 0,
      height: page?.image?.naturalHeight ?? 0,
      fileBytes: page?.file?.size ?? 0,
      originalInSession: hasOriginalInSession,
      hasToneOrClean,
      hasComicLayout,
      retouchCount,
      cleanupBoxCount,
    }
  })

  return {
    pageCount: items.length,
    missingImageCount: items.filter((p) => p.status === "missing-image").length,
    previewOnlyCount: items.filter((p) => p.status === "preview-only").length,
    originalAvailableCount: items.filter((p) => p.originalInSession).length,
    pages: items,
  }
}

export function createSaveHealthTracker() {
  let state = "idle"
  let current = { projectId: null, generation: 0, revision: 0 }
  let lastVerified = null
  let lastErrorCode = null
  let retryTarget = null

  return {
    syncSession({ projectId, generation, revision }) {
      current = { projectId: projectId ?? null, generation: Number(generation) || 0, revision: Number(revision) || 0 }
      if (lastVerified && (lastVerified.projectId !== current.projectId || lastVerified.generation !== current.generation)) {
        lastVerified = null
        state = "idle"
      } else if (lastVerified && lastVerified.revision !== current.revision && state === "saved") {
        state = "pending"
      }
    },
    markPending(target = "autosave") {
      state = "pending"
      retryTarget = target
    },
    markRunning(target = "autosave") {
      state = "running"
      retryTarget = target
      lastErrorCode = null
    },
    markVerified(snapshot, { backupKept = false, target = "autosave" } = {}) {
      // A late write for an older project/generation/revision must never mark the live session saved.
      if (!snapshot || snapshot.projectId !== current.projectId ||
          snapshot.generation !== current.generation || snapshot.revision !== current.revision) {
        return false
      }
      lastVerified = { ...snapshot, verifiedAt: Date.now(), target }
      state = backupKept ? "backup-kept" : "saved"
      lastErrorCode = null
      retryTarget = null
      return true
    },
    markFailed(errorCode = "SAVE_FAILED", target = "autosave") {
      state = "failed"
      lastErrorCode = String(errorCode || "SAVE_FAILED")
      retryTarget = target
    },
    status() {
      return {
        state,
        current: { ...current },
        lastVerified: lastVerified ? { ...lastVerified } : null,
        dirty: !lastVerified || lastVerified.projectId !== current.projectId ||
          lastVerified.generation !== current.generation || lastVerified.revision !== current.revision,
        lastErrorCode,
        retryTarget,
        chatPersistenceSeparate: true,
      }
    },
  }
}

export function compareRecoverySnapshots(snapshots = [], current = {}) {
  const list = Array.isArray(snapshots) ? snapshots : []
  return list.map((snap, index) => {
    const sameProject = Boolean(current.projectId && snap.projectId === current.projectId)
    const sameGeneration = sameProject && Number.isInteger(snap.generation) && snap.generation === current.generation
    const newerRevision = sameGeneration && Number.isInteger(snap.revision) && Number.isInteger(current.revision) &&
      snap.revision > current.revision
    const olderRevision = sameGeneration && Number.isInteger(snap.revision) && Number.isInteger(current.revision) &&
      snap.revision < current.revision
    return {
      index,
      id: String(snap.id ?? `snap-${index}`),
      kind: String(snap.kind ?? "autosave"),
      projectId: snap.projectId ?? null,
      generation: Number.isInteger(snap.generation) ? snap.generation : null,
      revision: Number.isInteger(snap.revision) ? snap.revision : null,
      savedAt: snap.savedAt ?? null,
      pageCount: Number.isInteger(snap.pageCount) ? snap.pageCount : null,
      sameProject,
      sameGeneration,
      relation: !sameProject
        ? "different-project"
        : newerRevision
          ? "newer-than-current"
          : olderRevision
            ? "older-than-current"
            : "same-or-unknown-revision",
      recommendedAction: "open-as-copy",
    }
  })
}

/**
 * Inspects a `.khungthoai` Blob/File for header, manifest schema, version compatibility (v1-v6),
 * and asset presence. Report-only diagnostics — never mutates the input file.
 */
export async function diagnoseProjectBlob(blob) {
  const diagnostics = {
    valid: false,
    version: null,
    byteLength: blob?.size ?? 0,
    pageCount: 0,
    missingAssets: 0,
    issues: [],
    repairablePages: 0,
  }
  if (!blob || typeof blob.arrayBuffer !== "function" || blob.size < PROJECT_MAGIC.length + 4) {
    diagnostics.issues.push({ level: "error", code: "truncated-file" })
    return diagnostics
  }
  try {
    const bytes = new Uint8Array(await blob.arrayBuffer())
    const header = new TextDecoder().decode(bytes.subarray(0, PROJECT_MAGIC.length))
    if (header !== PROJECT_MAGIC) {
      diagnostics.issues.push({ level: "error", code: "invalid-magic" })
      return diagnostics
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const manifestLength = view.getUint32(PROJECT_MAGIC.length, true)
    if (manifestLength < 2 || manifestLength > MAX_MANIFEST_BYTES || PROJECT_MAGIC.length + 4 + manifestLength > bytes.length) {
      diagnostics.issues.push({ level: "error", code: "invalid-manifest-length" })
      return diagnostics
    }
    const manifestText = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(PROJECT_MAGIC.length + 4, PROJECT_MAGIC.length + 4 + manifestLength),
    )
    const manifest = JSON.parse(manifestText)
    diagnostics.version = Number.isInteger(manifest?.version) ? manifest.version : null
    if (!Number.isInteger(diagnostics.version) || diagnostics.version < 1 || diagnostics.version > 6) {
      diagnostics.issues.push({ level: "error", code: "unsupported-version" })
      return diagnostics
    }
    const parsed = await readProject(blob)
    diagnostics.pageCount = parsed.pages.length
    for (const page of parsed.pages) {
      if (!page.file || page.file.size === 0) diagnostics.missingAssets++
      else diagnostics.repairablePages++
    }
    if (diagnostics.missingAssets > 0) {
      diagnostics.issues.push({ level: "warning", code: "missing-page-assets", count: diagnostics.missingAssets })
    }
    diagnostics.valid = diagnostics.issues.every((i) => i.level !== "error")
    return diagnostics
  } catch {
    diagnostics.issues.push({ level: "error", code: "manifest-or-payload-corrupt" })
    return diagnostics
  }
}

/**
 * Produces a safe duplicate repaired copy only from pages whose data are verified valid.
 * Never overwrites the original file and refuses if zero valid pages exist.
 */
export async function buildSafeRepairedCopy(blob) {
  const parsed = await readProject(blob)
  const validPages = parsed.pages.filter((page) => page.file && page.file.size > 0)
  if (!validPages.length) {
    return { ok: false, code: "NO_VALID_PAGES", file: null, keptPages: 0, droppedPages: parsed.pages.length }
  }
  const repairedBlob = writeProject({
    ...parsed,
    projectId: crypto.randomUUID(),
    pages: validPages,
    currentPage: Math.min(parsed.currentPage ?? 0, validPages.length - 1),
  })
  return {
    ok: true,
    code: null,
    file: new File([repairedBlob], "repaired-copy.khungthoai"),
    keptPages: validPages.length,
    droppedPages: parsed.pages.length - validPages.length,
  }
}
