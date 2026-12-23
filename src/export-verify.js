// E10 + H-T08: Export dry-run planner & bounded post-build artifact verifier.
// Computes exact global slice padding (99/100/101+), duplicate-name warnings, estimated storage
// (explicitly labeled as estimate), and verifies actual ZIP/PNG/JPEG/manifest bytes before publish.

import { exportManifestFileName, planExportSlices, resolveExportProfile } from "./export-presets.js"
import { filenameStem } from "./io.js"

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const MAX_VERIFY_ZIP_BYTES = 512 * 1024 * 1024
const MAX_VERIFY_ENTRY_BYTES = 128 * 1024 * 1024

export function parseImageDimensionsFromBytes(bytes, extension = "") {
  if (!(bytes instanceof Uint8Array) || bytes.length < 16) return null
  if (bytes.length >= 24 && PNG_SIG.every((v, i) => bytes[i] === v)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return { format: "png", mime: "image/png", width: view.getUint32(16, false), height: view.getUint32(20, false) }
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    // Parse JPEG SOF markers while skipping legal 0xFF fill bytes and standalone markers (TEM/RST).
    let offset = 2
    while (offset + 1 < bytes.length) {
      if (bytes[offset] !== 0xff) break
      while (offset < bytes.length && bytes[offset] === 0xff) offset++
      if (offset >= bytes.length) break
      const marker = bytes[offset++]
      if (marker === 0xd9 || marker === 0xda) break
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
      if (offset + 2 > bytes.length) break
      const segLen = (bytes[offset] << 8) | bytes[offset + 1]
      if (segLen < 2 || offset + segLen > bytes.length) break
      const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc9 && marker <= 0xcb)
      if (isSof && segLen >= 7) {
        const height = (bytes[offset + 3] << 8) | bytes[offset + 4]
        const width = (bytes[offset + 5] << 8) | bytes[offset + 6]
        return { format: "jpeg", mime: "image/jpeg", width, height }
      }
      offset += segLen
    }
    return { format: "jpeg", mime: "image/jpeg", width: null, height: null }
  }
  if (extension === "psd" && bytes[0] === 0x38 && bytes[1] === 0x42 && bytes[2] === 0x50 && bytes[3] === 0x53 && bytes.length >= 26) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return { format: "psd", mime: "image/vnd.adobe.photoshop", height: view.getUint32(14, false), width: view.getUint32(18, false) }
  }
  return null
}

/**
 * Plans a profile ZIP export without rendering or writing any bytes.
 * Computes exact batch-wide padding (identical to export.js), collision warnings, and
 * clearly labeled storage estimates.
 */
export function buildExportDryRun(pages = [], {
  profileId = "goc",
  customZipName = "",
  pageIndices = null,
} = {}) {
  let profile
  try {
    profile = resolveExportProfile(profileId)
  } catch (error) {
    return {
      ok: false,
      code: "INVALID_PROFILE",
      error: error?.message || "Invalid export profile.",
      profile: { id: String(profileId ?? ""), name: String(profileId ?? "") },
      zipName: "",
      totalPages: 0,
      totalSlices: 0,
      padWidth: 2,
      estimatedBytes: 0,
      estimatedNote: "estimate-only",
      warnings: [{ code: "invalid-profile" }],
      entries: [],
    }
  }
  const list = Array.isArray(pages) ? pages : []
  let selected = list
  if (Array.isArray(pageIndices) && pageIndices.length) {
    const seenIndices = new Set()
    selected = []
    for (const idx of pageIndices) {
      if (!Number.isInteger(idx) || idx < 1 || idx > list.length) {
        return {
          ok: false,
          code: "INVALID_PAGE_INDEX",
          error: `Page index ${idx} is out of range (1..${list.length}).`,
          profile: { id: profile.id, name: profile.name },
          zipName: "",
          totalPages: 0,
          totalSlices: 0,
          padWidth: 2,
          estimatedBytes: 0,
          estimatedNote: "estimate-only",
          warnings: [{ code: "invalid-page-index", pageIndex: idx }],
          entries: [],
        }
      }
      if (seenIndices.has(idx)) continue
      seenIndices.add(idx)
      selected.push(list[idx - 1])
    }
  }

  if (!selected.length) {
    return {
      ok: false,
      code: "EMPTY_SCOPE",
      error: "No pages selected for export dry run.",
      profile: { id: profile.id, name: profile.name },
      zipName: "",
      totalPages: 0,
      totalSlices: 0,
      padWidth: 2,
      estimatedBytes: 0,
      estimatedNote: "estimate-only",
      warnings: [{ code: "empty-page-scope" }],
      entries: [],
    }
  }

  const measured = []
  let order = 1
  for (const page of selected) {
    const width = Number.isInteger(page?.image?.naturalWidth) && page.image.naturalWidth > 0 ? page.image.naturalWidth : 0
    const height = Number.isInteger(page?.image?.naturalHeight) && page.image.naturalHeight > 0 ? page.image.naturalHeight : 0
    if (!width || !height) {
      return {
        ok: false,
        code: "MISSING_DIMENSIONS",
        error: `Page "${page?.name ?? ""}" is missing image dimensions.`,
        profile: { id: profile.id, name: profile.name },
        zipName: "",
        totalPages: selected.length,
        totalSlices: 0,
        padWidth: 2,
        estimatedBytes: 0,
        estimatedNote: "estimate-only",
        warnings: [{ code: "missing-image-dimensions", pageName: page?.name ?? "" }],
        entries: [],
      }
    }
    const probe = planExportSlices(profile, { width, height, order, pageName: page.name })
    measured.push({ page, width, height, order })
    order += probe.slices.length
  }

  const totalSlices = order - 1
  const padWidth = Math.max(2, String(totalSlices).length)
  const entries = []
  const seenNames = new Set()
  const warnings = []
  let estimatedBytes = 4096 // manifest + ZIP overhead estimate

  for (const item of measured) {
    const plan = planExportSlices(profile, {
      width: item.width,
      height: item.height,
      order: item.order,
      pad: padWidth,
      pageName: item.page.name,
    })
    for (const slice of plan.slices) {
      if (seenNames.has(slice.fileName)) {
        warnings.push({ code: "duplicate-entry-name", fileName: slice.fileName })
      }
      seenNames.add(slice.fileName)
      const sliceW = slice.canvasWidth ?? slice.width ?? item.width
      const sliceH = slice.canvasHeight ?? slice.height ?? item.height
      const bytesPerPixel = profile.format === "jpeg" ? 0.35 : 1.15
      const est = Math.max(2048, Math.round(sliceW * sliceH * bytesPerPixel))
      estimatedBytes += est
      entries.push({
        order: slice.order,
        fileName: slice.fileName,
        pageName: item.page.name,
        width: sliceW,
        height: sliceH,
        format: profile.format,
        estimatedBytes: est,
      })
    }
  }

  const cleanZipStem = String(customZipName ?? "").trim()
  const zipName = cleanZipStem ? `${filenameStem(cleanZipStem)}.zip` : `nixio-${profile.id}.zip`
  const sortedNames = entries.map((e) => e.fileName).sort()
  const planOrderNames = entries.map((e) => e.fileName)
  const lexicalOrderMatchesPlan = sortedNames.every((name, idx) => name === planOrderNames[idx])
  if (!lexicalOrderMatchesPlan) {
    warnings.push({ code: "lexical-order-mismatch" })
  }

  return {
    ok: warnings.every((w) => w.code !== "duplicate-entry-name"),
    code: warnings.some((w) => w.code === "duplicate-entry-name") ? "DUPLICATE_NAMES" : null,
    error: warnings.some((w) => w.code === "duplicate-entry-name") ? "Duplicate export slice filename detected." : null,
    profile: {
      id: profile.id,
      name: profile.name,
      format: profile.format,
      targetWidth: profile.width ?? null,
      sliceHeight: profile.maxSliceHeight ?? null,
    },
    zipName,
    totalPages: selected.length,
    totalSlices,
    padWidth,
    lexicalOrderMatchesPlan,
    estimatedBytes,
    estimatedNote: "estimate-only",
    manifestFile: exportManifestFileName,
    warnings,
    entries,
  }
}

/**
 * Verifies a built profile ZIP archive byte-by-byte: decodes entries, checks manifest order,
 * exact MIME signatures, image dimensions, and duplicate/unexpected entries.
 * Never claims Photoshop compatibility; PSD checks are explicitly marked `ag-psd-readback-only`.
 */
export async function verifyBuiltProfileZip(zipBytesOrBlob, expectedDryRun = null) {
  const { default: JSZip } = await import("jszip")
  const raw = zipBytesOrBlob instanceof Uint8Array
    ? zipBytesOrBlob
    : new Uint8Array(await zipBytesOrBlob.arrayBuffer())
  if (raw.byteLength > MAX_VERIFY_ZIP_BYTES) {
    return { ok: false, byteLength: raw.byteLength, entryCount: 0, verifiedSlices: 0, issues: [{ level: "error", code: "archive-too-large" }], reportText: "FAILED: archive exceeds size cap" }
  }
  const zip = await JSZip.loadAsync(raw, { checkCRC32: true })
  const names = Object.keys(zip.files)
  const issues = []

  if (!zip.files[exportManifestFileName]) {
    issues.push({ level: "error", code: "missing-manifest" })
    return { ok: false, byteLength: raw.byteLength, entryCount: names.length, verifiedSlices: 0, issues, reportText: "FAILED: missing manifest.json" }
  }

  let manifest
  try {
    manifest = JSON.parse(await zip.files[exportManifestFileName].async("string"))
  } catch {
    issues.push({ level: "error", code: "invalid-manifest-json" })
    return { ok: false, byteLength: raw.byteLength, entryCount: names.length, verifiedSlices: 0, issues, reportText: "FAILED: invalid manifest.json" }
  }

  const slices = Array.isArray(manifest?.slices) ? manifest.slices : []
  const expectedSet = new Set()
  const actualSliceNames = names.filter((n) => n !== exportManifestFileName)
  const actualSet = new Set(actualSliceNames)

  const verifiedEntries = []
  for (let i = 0; i < slices.length; i++) {
    const slice = slices[i]
    const fileName = typeof slice?.file === "string" ? slice.file : ""
    if (!fileName) {
      issues.push({ level: "error", code: "invalid-slice-filename", index: i })
      continue
    }
    if (expectedSet.has(fileName)) {
      issues.push({ level: "error", code: "duplicate-manifest-slice", file: fileName })
      continue
    }
    expectedSet.add(fileName)
    if (slice.order !== i + 1) {
      issues.push({ level: "error", code: "slice-order-mismatch", file: fileName, expected: i + 1, actual: slice.order })
    }
    const entry = zip.files[fileName]
    if (!entry) {
      issues.push({ level: "error", code: "missing-slice-entry", file: fileName })
      continue
    }
    const bytes = await entry.async("uint8array")
    if (bytes.byteLength > MAX_VERIFY_ENTRY_BYTES) {
      issues.push({ level: "error", code: "entry-too-large", file: fileName })
      continue
    }
    const lower = fileName.toLowerCase()
    const ext = lower.endsWith(".png") ? "png" : (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) ? "jpeg" : ""
    const parsed = parseImageDimensionsFromBytes(bytes, ext)
    if (!parsed || (ext && parsed.format !== ext) || !Number.isInteger(parsed.width) || !Number.isInteger(parsed.height) || parsed.width <= 0 || parsed.height <= 0) {
      issues.push({ level: "error", code: "invalid-image-signature", file: fileName })
    } else if (!Number.isInteger(slice.width) || !Number.isInteger(slice.height) || slice.width <= 0 || slice.height <= 0) {
      issues.push({ level: "error", code: "invalid-manifest-dimensions", file: fileName })
    } else if (parsed.width !== slice.width || parsed.height !== slice.height) {
      issues.push({
        level: "error",
        code: "dimension-mismatch",
        file: fileName,
        expected: `${slice.width}x${slice.height}`,
        actual: `${parsed.width}x${parsed.height}`,
      })
    }
    verifiedEntries.push({
      order: slice.order,
      file: fileName,
      bytes: bytes.byteLength,
      mime: parsed?.mime ?? "unknown",
      width: parsed?.width ?? null,
      height: parsed?.height ?? null,
    })
  }

  for (const actualName of actualSet) {
    if (!expectedSet.has(actualName)) {
      issues.push({ level: "error", code: "unexpected-zip-entry", file: actualName })
    }
  }
  if (actualSliceNames.length !== slices.length) {
    issues.push({ level: "error", code: "slice-count-mismatch", expected: slices.length, actual: actualSliceNames.length })
  }

  if (expectedDryRun) {
    if (expectedDryRun.totalSlices !== slices.length) {
      issues.push({ level: "error", code: "dry-run-count-mismatch", expected: expectedDryRun.totalSlices, actual: slices.length })
    } else if (Array.isArray(expectedDryRun.entries)) {
      for (let i = 0; i < expectedDryRun.entries.length; i++) {
        const exp = expectedDryRun.entries[i]
        const act = verifiedEntries[i]
        if (!act || act.file !== exp.fileName || act.width !== exp.width || act.height !== exp.height) {
          issues.push({ level: "error", code: "dry-run-entry-mismatch", file: exp.fileName })
          break
        }
      }
    }
  }

  const ok = issues.every((i) => i.level !== "error")
  const reportText = [
    `Nixio Export Verification: ${ok ? "PASS" : "FAIL"}`,
    `Archive: ${raw.byteLength} bytes · ${verifiedEntries.length} slices + manifest.json`,
    `Profile: ${manifest?.profile?.id ?? "unknown"} · Check: CRC32 + header MIME/dimensions + manifest order`,
    ...(issues.length ? issues.map((i) => `- [${i.level}] ${i.code}${i.file ? ` (${i.file})` : ""}`) : ["- No structural or header discrepancies detected."]),
  ].join("\n")

  return {
    ok,
    byteLength: raw.byteLength,
    entryCount: names.length,
    verifiedSlices: verifiedEntries.length,
    entries: verifiedEntries,
    issues,
    psdCompatibilityClaim: "ag-psd-readback-only",
    reportText,
  }
}
