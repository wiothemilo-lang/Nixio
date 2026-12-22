// E16: Opt-in local diagnostics & reproducible redacted support bundle.
// Redacts nested secrets, API keys, Bearer tokens, URL query credentials, and personal OS paths.
// Excludes artwork, dialogue text, and provider payloads by default. Produces deterministic ZIP
// bytes (DOS epoch 1980-01-01) and never performs any network upload.

import { writeArchiveEntry } from "./export-presets.js"

export const SUPPORT_BUNDLE_MAX_EVENTS = 120
export const SUPPORT_BUNDLE_MAX_BYTES = 512 * 1024

const SECRET_KEY_RE = /(api[_-]?key|token|secret|password|passwd|authorization|cookie|credential|private[_-]?key)/i
const BEARER_OR_KEY_VALUE_RE = /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{16,})\b/g
const URL_CRED_RE = /(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi
const URL_QUERY_SECRET_RE = /([?&](?:api_?key|key|token|access_token|secret|password|sig|signature)=)[^&\s#]+/gi
const UNIX_HOME_PATH_RE = /\/(?:home|Users)\/[^/\s"'`]+(?:\/[^\s"'`]*)*/g
const WIN_USER_PATH_RE = /[A-Za-z]:\\Users\\[^\\\s"'`]+(?:\\[^\s"'`]*)*/g

export function redactSensitiveString(value) {
  return String(value ?? "")
    .replace(URL_CRED_RE, "$1[REDACTED]@")
    .replace(URL_QUERY_SECRET_RE, "$1[REDACTED]")
    .replace(BEARER_OR_KEY_VALUE_RE, "[REDACTED_SECRET]")
    .replace(UNIX_HOME_PATH_RE, "[REDACTED_PATH]")
    .replace(WIN_USER_PATH_RE, "[REDACTED_PATH]")
}

export function redactDiagnosticValue(value, depth = 0) {
  if (depth > 8) return "[TRUNCATED_DEPTH]"
  if (value === null || value === undefined) return value
  if (typeof value === "string") return redactSensitiveString(value).slice(0, 600)
  if (typeof value === "number" || typeof value === "boolean") return value
  if (Array.isArray(value)) {
    return value.slice(0, 60).map((item) => redactDiagnosticValue(item, depth + 1))
  }
  if (typeof value === "object") {
    const out = {}
    for (const [key, val] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(key)) {
        out[key] = "[REDACTED]"
      } else {
        out[key] = redactDiagnosticValue(val, depth + 1)
      }
    }
    return out
  }
  return String(value)
}

export function createDiagnosticLog({ maxEvents = SUPPORT_BUNDLE_MAX_EVENTS } = {}) {
  const events = []
  return {
    record(code, detail = null, level = "info") {
      events.push({
        seq: events.length + 1,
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
      locale: redactSensitiveString(locale),
      processingEngine: redactSensitiveString(processingEngine),
    },
    native: nativeCapabilities
      ? {
          available: true,
          protocolVersion: nativeCapabilities.protocolVersion ?? nativeCapabilities.protocol ?? null,
          operations: Array.isArray(nativeCapabilities.operations) ? [...nativeCapabilities.operations].sort() : [],
          ocrLanguages: Array.isArray(nativeCapabilities.languages) ? [...nativeCapabilities.languages].sort() : [],
        }
      : { available: false, protocolVersion: null, operations: [], ocrLanguages: [] },
    selfChecks: redactDiagnosticValue(selfChecks),
    resourceSummary: resourceSummary ? redactDiagnosticValue(resourceSummary) : null,
    events: redactDiagnosticValue((events ?? []).slice(-SUPPORT_BUNDLE_MAX_EVENTS)),
  }

  let json = JSON.stringify(payload, null, 2)
  if (json.length > SUPPORT_BUNDLE_MAX_BYTES) {
    payload.events = payload.events.slice(-20)
    payload.truncated = true
    json = JSON.stringify(payload, null, 2)
  }
  return { payload, json, byteLength: new TextEncoder().encode(json).byteLength }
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
