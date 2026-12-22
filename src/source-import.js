// E03 + H-T04: Smart source import & validation tray.
// Natural numeric + Unicode sorting, SHA-256 content duplicate detection (never auto-deletes),
// format/size/limit validation, include/exclude/reorder plan, and opaque session store for Agent tools.

import { projectPageLimit } from "./project.js"

export const MAX_SOURCE_FILE_BYTES = 48 * 1024 * 1024
export const MAX_IMPORT_SESSION_AGE_MS = 30 * 60 * 1000
const SUPPORTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"])
const SUPPORTED_EXT = /\.(png|jpe?g|webp|gif|avif|psd)$/i

// Natural numeric + Unicode-aware sort: "page 2.png" precedes "page 10.png".
const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })

function splitName(name) {
  const clean = String(name ?? "").normalize("NFC")
  const dot = clean.lastIndexOf(".")
  return dot > 0 ? [clean.slice(0, dot), clean.slice(dot)] : [clean, ""]
}

export function compareNaturalFileNames(a, b) {
  const [stemA, extA] = splitName(a)
  const [stemB, extB] = splitName(b)
  return naturalCollator.compare(stemA, stemB) ||
    naturalCollator.compare(extA, extB) ||
    (a < b ? -1 : a > b ? 1 : 0)
}

export function detectImageSignature(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return { valid: false, format: "unknown" }
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return { valid: true, format: "png" }
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { valid: true, format: "jpeg" }
  }
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return { valid: true, format: "webp" }
  }
  if (bytes[0] === 0x38 && bytes[1] === 0x42 && bytes[2] === 0x50 && bytes[3] === 0x53) {
    return { valid: true, format: "psd" }
  }
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return { valid: true, format: "gif" }
  }
  return { valid: false, format: "unknown" }
}

async function sha256Hex(bytes) {
  if (globalThis.crypto?.subtle?.digest) {
    const hash = await globalThis.crypto.subtle.digest("SHA-256", bytes)
    return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("")
  }
  // Deterministic fallback when SubtleCrypto is unavailable in constrained test environments.
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < bytes.length; i++) {
    h1 = Math.imul(h1 ^ bytes[i], 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (bytes[i] + i), 0x85ebca6b) >>> 0
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")
}

/**
 * Inspects a batch of user-selected File/Blob objects into an editable import plan.
 * Never auto-deletes duplicates or mutates the existing chapter.
 */
export async function inspectSourceBatch(files, {
  existingPageCount = 0,
  existingNames = [],
  existingHashes = [],
  maxPages = projectPageLimit,
  maxFileBytes = MAX_SOURCE_FILE_BYTES,
  probeDimensions = null,
} = {}) {
  const inputList = Array.from(files ?? [])
  const sorted = inputList
    .map((file, originalIndex) => ({ file, originalIndex, name: String(file?.name ?? `file-${originalIndex + 1}`).normalize("NFC") }))
    .sort((a, b) => compareNaturalFileNames(a.name, b.name) || a.originalIndex - b.originalIndex)

  const seenNames = new Set((existingNames ?? []).map((n) => String(n).normalize("NFC").toLowerCase()))
  const seenHashes = new Map((existingHashes ?? []).map((h) => [String(h), "existing-chapter"]))
  const remainingSlots = Math.max(0, maxPages - Math.max(0, existingPageCount))

  const items = []
  let includedCount = 0

  for (let i = 0; i < sorted.length; i++) {
    const { file, name } = sorted[i]
    const id = `imp-${i + 1}-${crypto.randomUUID().slice(0, 8)}`
    const size = Number(file?.size) || 0
    const mime = String(file?.type ?? "").toLowerCase()
    const issues = []
    let hash = null
    let format = "unknown"
    let width = null
    let height = null
    let orientation = "unknown"

    if (size <= 0) {
      issues.push({ level: "error", code: "empty-file" })
    } else if (size > maxFileBytes) {
      issues.push({ level: "error", code: "oversize-file" })
    } else {
      try {
        const buffer = new Uint8Array(await file.arrayBuffer())
        const sig = detectImageSignature(buffer)
        format = sig.format
        if (!sig.valid && !SUPPORTED_IMAGE_MIMES.has(mime) && !SUPPORTED_EXT.test(name)) {
          issues.push({ level: "error", code: "unsupported-format" })
        } else if (!sig.valid) {
          issues.push({ level: "error", code: "corrupt-header" })
        }
        hash = await sha256Hex(buffer)
      } catch {
        issues.push({ level: "error", code: "unreadable-file" })
      }
    }

    if (probeDimensions && !issues.some((x) => x.level === "error")) {
      try {
        const dims = await probeDimensions(file)
        if (dims?.width > 0 && dims?.height > 0) {
          width = dims.width
          height = dims.height
          orientation = height > width * 1.15 ? "portrait" : width > height * 1.15 ? "landscape" : "square"
        }
      } catch {
        issues.push({ level: "warning", code: "dimension-unknown" })
      }
    }

    const nameKey = name.toLowerCase()
    const duplicateName = seenNames.has(nameKey)
    if (duplicateName) issues.push({ level: "warning", code: "duplicate-filename" })
    seenNames.add(nameKey)

    const duplicateOf = hash && seenHashes.has(hash) ? seenHashes.get(hash) : null
    if (duplicateOf) issues.push({ level: "warning", code: "duplicate-content", match: duplicateOf })
    if (hash && !seenHashes.has(hash)) seenHashes.set(hash, id)

    const valid = !issues.some((x) => x.level === "error")
    const overLimit = valid && includedCount >= remainingSlots
    if (overLimit) issues.push({ level: "warning", code: "exceeds-page-limit" })
    const included = valid && !overLimit
    if (included) includedCount++

    items.push({
      id,
      name,
      size,
      mime,
      format,
      hash,
      width,
      height,
      orientation,
      valid,
      included,
      duplicateName,
      duplicateContent: Boolean(duplicateOf),
      duplicateOf,
      issues,
      file,
    })
  }

  return {
    remainingSlots,
    maxPages,
    totalFiles: items.length,
    validCount: items.filter((it) => it.valid).length,
    includedCount: items.filter((it) => it.included).length,
    duplicateNameCount: items.filter((it) => it.duplicateName).length,
    duplicateContentCount: items.filter((it) => it.duplicateContent).length,
    invalidCount: items.filter((it) => !it.valid).length,
    items,
  }
}

export function reorderImportItems(items, fromIndex, toIndex) {
  if (!Array.isArray(items) || fromIndex < 0 || fromIndex >= items.length || toIndex < 0 || toIndex >= items.length) {
    return [...(items ?? [])]
  }
  const next = [...items]
  const [moved] = next.splice(fromIndex, 1)
  next.splice(toIndex, 0, moved)
  return next
}

export function toggleImportItem(items, id, included, remainingSlots = projectPageLimit) {
  const currentIncluded = items.filter((it) => it.included && it.id !== id).length
  return items.map((it) => {
    if (it.id !== id) return it
    if (!it.valid) return { ...it, included: false }
    if (included && currentIncluded >= remainingSlots) return it
    return { ...it, included: Boolean(included) }
  })
}

export function selectedImportFiles(items) {
  return (items ?? []).filter((it) => it.valid && it.included).map((it) => it.file)
}

/**
 * Opaque session registry for pending user-selected source import trays (H-T04).
 * Tools can only inspect a pending session by opaque ID within the matching project and before expiry;
 * no filesystem paths or raw File handles are ever returned.
 */
export function createImportSessionStore({ now = () => Date.now(), ttlMs = MAX_IMPORT_SESSION_AGE_MS } = {}) {
  const sessions = new Map()

  function prune() {
    const cutoff = now() - ttlMs
    for (const [id, entry] of sessions) {
      if (entry.createdAt < cutoff) sessions.delete(id)
    }
  }

  return {
    create(projectId, plan) {
      prune()
      const sessionId = `import-${crypto.randomUUID()}`
      sessions.set(sessionId, { sessionId, projectId: String(projectId || ""), createdAt: now(), plan })
      return sessionId
    },
    update(sessionId, plan) {
      const entry = sessions.get(sessionId)
      if (!entry) return false
      entry.plan = plan
      return true
    },
    inspect(sessionId, projectId) {
      prune()
      const entry = sessions.get(sessionId)
      if (!entry) return { ok: false, code: "NOT_AVAILABLE", error: "Import session not found or expired." }
      if (entry.projectId !== String(projectId || "")) {
        return { ok: false, code: "OUT_OF_SCOPE", error: "Import session belongs to another project." }
      }
      const p = entry.plan
      return {
        ok: true,
        sessionId: entry.sessionId,
        remainingSlots: p.remainingSlots,
        totalFiles: p.totalFiles,
        validCount: p.validCount,
        includedCount: p.includedCount,
        duplicateNameCount: p.duplicateNameCount,
        duplicateContentCount: p.duplicateContentCount,
        invalidCount: p.invalidCount,
        candidates: p.items.slice(0, 60).map((it) => ({
          id: it.id,
          name: it.name,
          size: it.size,
          format: it.format,
          width: it.width,
          height: it.height,
          orientation: it.orientation,
          valid: it.valid,
          included: it.included,
          duplicateName: it.duplicateName,
          duplicateContent: it.duplicateContent,
          issues: it.issues,
        })),
        truncated: p.items.length > 60,
      }
    },
    dispose(sessionId) {
      return sessions.delete(sessionId)
    },
  }
}
