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
    // Untouched Nixio pages hold the original image directly in `page.image` + `page.file`.
    // `originalImage` is only created once raw-cleanup/tone replaces `page.image` in-session.
    const status = !hasImage
      ? "missing-image"
      : !hasFile
        ? "preview-only"
        : !hasToneOrClean || hasOriginalInSession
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
      originalInSession: hasOriginalInSession || (!hasToneOrClean && hasImage && hasFile),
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

  function matchesCurrent(snapshot) {
    if (!snapshot || !current.projectId) return false
    return snapshot.projectId === current.projectId &&
      snapshot.generation === current.generation &&
      snapshot.revision === current.revision
  }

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
      if (!matchesCurrent(snapshot)) return false
      lastVerified = { ...snapshot, verifiedAt: Date.now(), target }
      state = backupKept ? "backup-kept" : "saved"
      lastErrorCode = null
      retryTarget = null
      return true
    },
    markFailed(errorCode = "SAVE_FAILED", target = "autosave", snapshot = null) {
      if (snapshot && !matchesCurrent(snapshot)) return false
      state = "failed"
      lastErrorCode = String(errorCode || "SAVE_FAILED")
      retryTarget = target
      return true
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
  const list = Array.isArray(snapshots) ? snapshots.filter(Boolean) : []
  return list.map((snap, index) => {
    const sameProject = Boolean(current?.projectId && snap.projectId === current.projectId)
    const sameGeneration = sameProject && Number.isInteger(snap.generation) && snap.generation === current.generation
    const newerRevision = sameGeneration && Number.isInteger(snap.revision) && Number.isInteger(current.revision) &&
      snap.revision > current.revision
    const olderRevision = sameGeneration && Number.isInteger(snap.revision) && Number.isInteger(current.revision) &&
      snap.revision < current.revision
    const differentGeneration = sameProject && Number.isInteger(snap.generation) && Number.isInteger(current.generation) &&
      snap.generation !== current.generation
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
        : differentGeneration
          ? "different-generation"
          : newerRevision
            ? "newer-than-current"
            : olderRevision
              ? "older-than-current"
              : "same-or-unknown-revision",
      recommendedAction: "open-as-copy",
    }
  })
}

async function readManifestFromBlob(blob) {
  const headBytes = new Uint8Array(await blob.slice(0, PROJECT_MAGIC.length + 4).arrayBuffer())
  const header = new TextDecoder().decode(headBytes.subarray(0, PROJECT_MAGIC.length))
  if (header !== PROJECT_MAGIC) return { error: "invalid-magic" }
  const view = new DataView(headBytes.buffer, headBytes.byteOffset, headBytes.byteLength)
  const manifestLength = view.getUint32(PROJECT_MAGIC.length, true)
  const payloadStart = PROJECT_MAGIC.length + 4 + manifestLength
  if (manifestLength < 2 || manifestLength > MAX_MANIFEST_BYTES || payloadStart > blob.size) {
    return { error: "invalid-manifest-length" }
  }
  const manifestBytes = new Uint8Array(await blob.slice(PROJECT_MAGIC.length + 4, payloadStart).arrayBuffer())
  const manifestText = new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes)
  const manifest = JSON.parse(manifestText)
  return { manifest, payloadStart }
}

/**
 * Inspects a `.khungthoai` Blob/File for header, manifest schema, version compatibility (v1-v6),
 * and asset byte presence without reading full image payloads into RAM.
 * Report-only diagnostics — never mutates the input file.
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
  if (!blob || typeof blob.slice !== "function" || blob.size < PROJECT_MAGIC.length + 4) {
    diagnostics.issues.push({ level: "error", code: "truncated-file" })
    return diagnostics
  }
  try {
    const headerRes = await readManifestFromBlob(blob)
    if (headerRes.error) {
      diagnostics.issues.push({ level: "error", code: headerRes.error })
      return diagnostics
    }
    const { manifest, payloadStart } = headerRes
    diagnostics.version = Number.isInteger(manifest?.version) ? manifest.version : null
    if (!Number.isInteger(diagnostics.version) || diagnostics.version < 1 || diagnostics.version > 6) {
      diagnostics.issues.push({ level: "error", code: "unsupported-version" })
      return diagnostics
    }
    const manifestPages = Array.isArray(manifest?.pages) ? manifest.pages : []
    diagnostics.pageCount = manifestPages.length

    // Walk page byte ranges directly so truncated/missing assets are diagnosed without OOMing.
    let offset = payloadStart
    for (const page of manifestPages) {
      const size = Number(page?.size)
      let panelBytes = 0
      let panelsValid = true
      if (Array.isArray(page?.comicLayout?.panels)) {
        for (const panel of page.comicLayout.panels) {
          if (!panel?.artwork) continue
          const pSize = Number(panel.artwork.size)
          if (!Number.isInteger(pSize) || pSize <= 0) {
            panelsValid = false
            break
          }
          panelBytes += pSize
        }
      }
      const okMain = Number.isInteger(size) && size > 0 && offset + size <= blob.size
      const okPanels = panelsValid && offset + (okMain ? size : 0) + panelBytes <= blob.size
      if (okMain && okPanels) {
        diagnostics.repairablePages++
        offset += size + panelBytes
      } else {
        diagnostics.missingAssets++
        if (Number.isInteger(size) && size > 0 && panelsValid) offset += size + panelBytes
      }
    }
    if (diagnostics.missingAssets > 0) {
      diagnostics.issues.push({ level: "warning", code: "missing-page-assets", count: diagnostics.missingAssets })
    }
    if (offset !== blob.size && diagnostics.missingAssets === 0) {
      diagnostics.issues.push({ level: "warning", code: "payload-size-mismatch" })
    }
    // If all page byte ranges look intact, run full readProject schema validation.
    if (diagnostics.missingAssets === 0) {
      await readProject(blob)
    }
    diagnostics.valid = diagnostics.issues.every((i) => i.level !== "error") && diagnostics.missingAssets === 0
    return diagnostics
  } catch {
    diagnostics.issues.push({ level: "error", code: "manifest-or-payload-corrupt" })
    return diagnostics
  }
}

/**
 * Produces a safe duplicate repaired copy only from pages whose byte ranges & metadata are valid.
 * Never overwrites the original file and refuses if zero valid pages exist.
 */
export async function buildSafeRepairedCopy(blob) {
  let parsed = null
  try {
    parsed = await readProject(blob)
  } catch {
    // Salvage intact pages from a partially truncated .khungthoai archive when header/manifest is readable.
    const headerRes = await readManifestFromBlob(blob).catch(() => null)
    if (!headerRes?.manifest || !Array.isArray(headerRes.manifest.pages)) {
      return { ok: false, code: "UNREADABLE_ARCHIVE", file: null, keptPages: 0, droppedPages: 0 }
    }
    const { manifest, payloadStart } = headerRes
    let offset = payloadStart
    const salvaged = []
    for (const page of manifest.pages) {
      const size = Number(page?.size)
      if (!Number.isInteger(size) || size <= 0 || offset + size > blob.size) break
      const pageStart = offset
      const file = new File([blob.slice(offset, offset + size)], String(page.name || "page.png"), { type: page.type || "image/png" })
      offset += size
      let comicLayout = page.comicLayout
      let panelsOk = true
      if (comicLayout && Array.isArray(comicLayout.panels)) {
        const panels = []
        for (const panel of comicLayout.panels) {
          if (!panel?.artwork) {
            panels.push(panel)
            continue
          }
          const pSize = Number(panel.artwork.size)
          if (!Number.isInteger(pSize) || pSize <= 0 || offset + pSize > blob.size) {
            panelsOk = false
            break
          }
          const artwork = new File(
            [blob.slice(offset, offset + pSize)],
            String(panel.artwork.name || "panel.png"),
            { type: panel.artwork.type || "image/png" },
          )
          offset += pSize
          panels.push({ ...panel, artwork })
        }
        if (!panelsOk) {
          offset = pageStart
          break
        }
        comicLayout = { ...comicLayout, panels }
      }
      salvaged.push({ ...page, file, ...(comicLayout && { comicLayout }) })
    }
    if (!salvaged.length) {
      return { ok: false, code: "NO_VALID_PAGES", file: null, keptPages: 0, droppedPages: manifest.pages.length }
    }
    let repairedBlob
    try {
      repairedBlob = writeProject({
        projectId: crypto.randomUUID(),
        settings: manifest.settings ?? {},
        pages: salvaged,
        presets: manifest.presets ?? [],
        queue: manifest.queue ?? [],
        fit: typeof manifest.fit === "boolean" ? manifest.fit : true,
        currentPage: Math.min(Math.max(0, manifest.currentPage ?? 0), salvaged.length - 1),
        ...(manifest.templateId !== undefined && { templateId: manifest.templateId }),
        ...(manifest.defaultFont !== undefined && { defaultFont: manifest.defaultFont }),
        ...(manifest.translationMemory !== undefined && { translationMemory: manifest.translationMemory }),
        ...(manifest.styleGuide !== undefined && { styleGuide: manifest.styleGuide }),
        ...(manifest.qaReview !== undefined && { qaReview: manifest.qaReview }),
      })
    } catch {
      return { ok: false, code: "UNREADABLE_ARCHIVE", file: null, keptPages: 0, droppedPages: manifest.pages.length }
    }
    return {
      ok: true,
      code: null,
      file: new File([repairedBlob], "repaired-copy.khungthoai"),
      keptPages: salvaged.length,
      droppedPages: manifest.pages.length - salvaged.length,
    }
  }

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
