// E16: Opt-in local diagnostics & reproducible redacted support bundle.
// Redacts nested secrets, API keys, Bearer/Basic tokens, JWTs, PEM blocks, URL credentials,
// and personal OS paths (including space-containing segments & object keys).
// Excludes artwork, dialogue text, and provider payloads by default. Produces deterministic ZIP
// bytes (DOS epoch 1980-01-01) and never performs any network upload.

import { writeArchiveEntry } from "./export-presets.js"

export const SUPPORT_BUNDLE_MAX_EVENTS = 120
export const SUPPORT_BUNDLE_MAX_BYTES = 512 * 1024

const SECRET_KEY_RE = /(api[_-]?key|token|secret|password|passwd|pwd|authorization|auth|bearer|cookie|set-cookie|credential|private[_-]?key|passphrase|x-api-key|x-goog-api-key)/i
const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{0,8192}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g
const SECRET_VALUE_RE = /(?:(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}|(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|tvly-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|gsk_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/gi
const INLINE_SECRET_RE = /(["']?\b(?:api[_-]?key|authorization|x-api-key|x-goog-api-key|password|passwd|client_secret|access_token|refresh_token)\b["']?\s*[:=]\s*)(?:["'][^"'\r\n]{1,256}["']|[^\s,;'"`]{4,256})/gi
const URL_CRED_RE = /([a-z][a-z0-9+.-]{0,24}:\/\/)[^\s/?#@]{1,256}@/gi
const URL_QUERY_SECRET_RE = /([?&](?:api[-_]?key|apiKey|key|token|access_token|refresh_token|id_token|client_secret|auth|secret|password|sig|signature|x-api-key)=)[^&\s"'<>#]{0,512}/gi
const FILE_URL_RE = /file:\/\/[^\s"'`<>]{1,512}/gi
const UNIX_PATH_RE = /(?:^|(?<=[\s"'`(=:,]))\/(?:home|Users|root|tmp|var|private\/var|etc|mnt)\/[^\r\n"'`<>|;]{1,320}/g
const WIN_PATH_RE = /(?:[A-Za-z]:[\\/][^\r\n"'`<>|;]{1,320}|\\\\[A-Za-z0-9._-]+\\[^\r\n"'`<>|;]{1,320})/g

const encoder = new TextEncoder()

export function redactSensitiveString(value) {
  return String(value ?? "")
    .replace(PEM_BLOCK_RE, "[REDACTED_KEY]")
    .replace(URL_CRED_RE, "$1[REDACTED]@")
    .replace(URL_QUERY_SECRET_RE, "$1[REDACTED]")
    .replace(FILE_URL_RE, "[REDACTED_PATH]")
    .replace(SECRET_VALUE_RE, "[REDACTED_SECRET]")
    .replace(INLINE_SECRET_RE, "$1[REDACTED]")
    .replace(UNIX_PATH_RE, "[REDACTED_PATH]")
    .replace(WIN_PATH_RE, "[REDACTED_PATH]")
}

export function redactDiagnosticValue(value, depth = 0, seen = new Set()) {
  if (depth > 8) return "[TRUNCATED_DEPTH]"
  if (value === null || value === undefined) return value
  if (typeof value === "string") return redactSensitiveString(value).slice(0, 600)
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value === "boolean") return value
  if (typeof value === "bigint") return String(value)
  if (value instanceof Error) {
    return {
      name: redactSensitiveString(value.name || "Error").slice(0, 80),
      message: redactSensitiveString(value.message || "").slice(0, 320),
    }
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[CIRCULAR]"
    seen.add(value)
    try {
      if (Array.isArray(value)) {
        return value.slice(0, 60).map((item) => redactDiagnosticValue(item, depth + 1, seen))
      }
      const out = Object.create(null)
      let count = 0
      for (const [rawKey, val] of Object.entries(value)) {
        if (rawKey === "__proto__" || rawKey === "constructor" || rawKey === "prototype") continue
        if (count >= 100) break
        const safeKey = redactSensitiveString(rawKey).slice(0, 120)
        out[safeKey] = SECRET_KEY_RE.test(rawKey)
          ? "[REDACTED]"
          : redactDiagnosticValue(val, depth + 1, seen)
        count++
      }
      return { ...out }
    } finally {
      seen.delete(value)
    }
  }
  return redactSensitiveString(String(value)).slice(0, 320)
}

export function createDiagnosticLog({ maxEvents = SUPPORT_BUNDLE_MAX_EVENTS } = {}) {
  const events = []
  let nextSeq = 0
  return {
    record(code, detail = null, level = "info") {
      events.push({
        seq: ++nextSeq,
        level: ["info", "warning", "error"].includes(level) ? level : "info",
        code: redactSensitiveString(String(code || "EVENT")).slice(0, 80),
        detail: detail === null || detail === undefined ? null : redactDiagnosticValue(detail),
      })
      if (events.length > maxEvents) events.shift()
    },
    entries() {
      return events.map((e) => ({ ...e }))
    },
    clear() {
      const count = events.length
      events.length = 0
      return count
    },
  }
}

/**
 * Builds a previewable, strictly redacted support payload.
 * Never includes source artwork, dialogue text, API keys, file paths, or provider payloads.
 */
export function buildSupportPayload({
  appVersion = "unknown",
  platform = "web",
  arch = "unknown",
  locale = "vi",
  processingEngine = "auto",
  nativeCapabilities = null,
  events = [],
  selfChecks = [],
  resourceSummary = null,
} = {}) {
  const payload = {
    schema: "nixio.support-bundle",
    version: 1,
    privacyMode: "anonymous-redacted-local-only",
    excludedByDefault: ["artwork", "dialogue-text", "provider-payloads", "credentials", "filesystem-paths"],
    environment: {
      appVersion: redactSensitiveString(appVersion),
      platform: redactSensitiveString(platform),
      arch: redactSensitiveString(arch),
      locale: redactSensitiveString(typeof locale === "function" ? locale() : locale),
      processingEngine: redactSensitiveString(processingEngine),
    },
    native: nativeCapabilities
      ? {
          available: true,
          protocolVersion: redactDiagnosticValue(nativeCapabilities.protocolVersion ?? nativeCapabilities.protocol ?? null),
          operations: Array.isArray(nativeCapabilities.operations)
            ? [...nativeCapabilities.operations].map((o) => redactSensitiveString(o)).sort()
            : [],
          ocrLanguages: Array.isArray(nativeCapabilities.languages)
            ? [...nativeCapabilities.languages].map((l) => redactSensitiveString(l)).sort()
            : [],
        }
      : { available: false, protocolVersion: null, operations: [], ocrLanguages: [] },
    selfChecks: redactDiagnosticValue(selfChecks),
    resourceSummary: resourceSummary ? redactDiagnosticValue(resourceSummary) : null,
    events: redactDiagnosticValue((Array.isArray(events) ? events : []).slice(-SUPPORT_BUNDLE_MAX_EVENTS)),
  }

  let json = JSON.stringify(payload, null, 2)
  let byteLength = encoder.encode(json).byteLength
  if (byteLength > SUPPORT_BUNDLE_MAX_BYTES) {
    payload.events = payload.events.slice(-20)
    payload.truncated = true
    json = JSON.stringify(payload, null, 2)
    byteLength = encoder.encode(json).byteLength
  }
  if (byteLength > SUPPORT_BUNDLE_MAX_BYTES) {
    payload.events = []
    payload.selfChecks = Array.isArray(payload.selfChecks) ? payload.selfChecks.slice(0, 10) : []
    payload.resourceSummary = null
    payload.truncated = true
    json = JSON.stringify(payload, null, 2)
    byteLength = encoder.encode(json).byteLength
  }
  return { payload, json, byteLength }
}

/**
 * Packages the previewed support payload into a deterministic local ZIP archive (1980-01-01).
 */
export async function buildSupportBundleZip(supportInput) {
  const built = supportInput?.json ? supportInput : buildSupportPayload(supportInput)
  const { default: JSZip } = await import("jszip")
  const zip = new JSZip()
  writeArchiveEntry(zip, "diagnostics.json", built.json)
  writeArchiveEntry(
    zip,
    "README.txt",
    [
      "Nixio Local Support Diagnostics Bundle",
      "Generated locally on user opt-in. Contains no artwork, dialogue text, API keys, or local paths.",
      "Review diagnostics.json before sharing in an issue report.",
    ].join("\n") + "\n",
  )
  const bytes = await zip.generateAsync({ type: "uint8array", compression: "STORE", platform: "DOS" })
  return {
    fileName: "nixio-support-bundle.zip",
    bytes,
    blob: new Blob([bytes], { type: "application/zip" }),
    payload: built.payload,
  }
}
