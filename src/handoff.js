import { inspectPrivate, fields, digest, string, requireData } from "./production-data.js"
import { writeArchiveEntry } from "./export-presets.js"
import { readProject, writeProject } from "./project.js"
import { profile } from "./series.js"
import { validateScript } from "./script-sync.js"

export const packageLimit = 128 * 1024 * 1024
export const handoffProfiles = {
  translator: ["script", "series"],
  redrawer: ["qa"],
  letterer: ["script", "fonts"],
  reviewer: ["qa", "script"],
  backup: ["script", "qa", "series", "fonts"],
}
const projectName = "chapter.khungthoai"
const manifestName = "manifest.json"
const entries = [projectName, "script.json", "series.json", "qa.json", "fonts.json"]
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true })
const allowed = name => entries.includes(name) ||
  /^(?:baloo-2-(?:600|800)|be-vietnam-pro-(?:400|700)|mali-(?:400|600)|patrick-hand-400)-(?:latin|latin-ext|vietnamese)\.woff2$/.test(name) ||
  /^(?:baloo2|bevietnampro|patrickhand|mali)-OFL\.txt$/.test(name)

async function inspectArtwork(project) {
  for (const page of project.pages) {
    for (const file of [page.file, ...(page.comicLayout?.panels ?? []).map(panel => panel.artwork).filter(Boolean)]) {
      const head = new Uint8Array(await file.slice(0, 12).arrayBuffer())
      const prefix = String.fromCharCode(...head)
      requireData((file.type === "image/png" && prefix.startsWith("\x89PNG\r\n\x1a\n")) ||
        (file.type === "image/jpeg" && prefix.startsWith("\xff\xd8\xff")) ||
        (file.type === "image/webp" && prefix.startsWith("RIFF") && prefix.slice(8) === "WEBP"))
    }
  }
}

function requireLicenses(files) {
  for (const name of files.keys()) {
    if (!name.endsWith(".woff2")) continue
    const family = name.split(/-\d{3}-/)[0].replaceAll("-", "")
    requireData(files.has(family + "-OFL.txt"))
  }
}

export async function portableProject(blob) {
  requireData(blob.size <= packageLimit)
  const data = await readProject(blob)
  for (const page of data.pages) {
    // Provider signatures may include local endpoints, system prompts or error messages.
    delete page.translationJob
    delete page.translationContext
  }
  inspectPrivate(data)
  await inspectArtwork(data)
  return writeProject(data)
}

function checkExtra(name, value, project) {
  if (name === "script.json") requireData(validateScript(value).project === project.projectId)
  else if (name === "series.json") {
    const item = profile(value)
    requireData(item.source === project.settings["source-language"] && item.target === project.settings["target-language"])
  } else if (name === "qa.json") {
    fields(value, ["open", "total"])
    requireData([value.open, value.total].every(n => Number.isSafeInteger(n) && n >= 0) && value.open <= value.total)
  } else if (name === "fonts.json") {
    requireData(Array.isArray(value) && value.length <= 500)
    for (const item of value) {
      fields(item, ["family", "state", "source"])
      requireData(string(item.family, 80) && ["system", "custom", "bundled"].includes(item.source) &&
        ["loaded","missing","failed","loading","system-unverified"].includes(item.state))
    }
  } else requireData(false)
  inspectPrivate(value)
}

// Only allow uncompressed, contiguous files. Validate both directories before JSZip
// can normalize names, collapse duplicates or allocate an untrusted expanded size.
export function validateDirectory(bytes) {
  requireData(bytes.length >= 22 && bytes.length <= packageLimit)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u16 = p => view.getUint16(p, true)
  const u32 = p => view.getUint32(p, true)
  const end = bytes.length - 22
  requireData(u32(end) === 0x06054b50 && !u32(end+4) && !u16(end+20))
  const count = u16(end+10)
  requireData(count >= 2 && count <= 32 && count === u16(end+8))
  const start = u32(end+16)
  requireData(start + u32(end+12) === end)
  const result = new Map()
  let pos = start
  let local = 0
  for (let i = 0; i < count; i++) {
    requireData(pos + 46 <= end && u32(pos) === 0x02014b50 && u32(pos+42) === local && !u32(pos+8))
    const size = u32(pos+20)
    const length = u16(pos+28)
    requireData(!u32(pos+30) && !u16(pos+34) && length <= 80 && size === u32(pos+24))
    const name = decoder.decode(bytes.subarray(pos+46,pos+46+length))
    requireData(length === name.length && (name === manifestName || allowed(name)) && !result.has(name))
    const data = local + 30 + length
    requireData(data + size <= start && u32(local) === 0x04034b50 && !u32(local+6) && !u16(local+28) &&
      u16(local+26) === length && u32(local+14) === u32(pos+16) && u32(local+18) === size && u32(local+22) === size &&
      decoder.decode(bytes.subarray(local+30, data)) === name)
    const limit = name === projectName ? packageLimit : name === manifestName ? 16384 : 4194304
    requireData(size > 0 && size <= limit)
    result.set(name, bytes.subarray(data, data + size))
    pos += 46 + length
    local = data + size
  }
  requireData(pos === end && local === start && result.has(manifestName) && result.has(projectName))
  return result
}

export async function buildHandoff(kind, projectBlob, extras = {}, assets = {}) {
  requireData(Object.hasOwn(handoffProfiles, kind) && projectBlob.size <= packageLimit)
  const portable = await portableProject(projectBlob)
  const project = await readProject(portable)
  const files = new Map([[projectName, new Uint8Array(await portable.arrayBuffer())]])
  for (const [key, data] of Object.entries(extras)) {
    const name = key + ".json"
    checkExtra(name, data, project)
    files.set(name, encoder.encode(JSON.stringify(data)))
  }
  for (const [key, bytes] of Object.entries(assets)) {
    requireData(allowed(key) && !entries.includes(key) && bytes instanceof Uint8Array && bytes.length <= 1048576)
    files.set(key, bytes)
  }
  requireLicenses(files)
  requireData([...files.values()].reduce((n, b) => n + b.length, 0) + 24000 <= packageLimit)
  const { default: JSZip } = await import("jszip")
  const zip = new JSZip()
  const records = []
  for (const name of [...files.keys()].sort()) {
    const bytes = files.get(name)
    records.push({ name, size: bytes.length, sha256: await digest(bytes) })
    writeArchiveEntry(zip, name, bytes)
  }
  writeArchiveEntry(zip, manifestName, JSON.stringify({ version: 1, kind, records }))
  const bytes = await zip.generateAsync({ type: "uint8array", compression: "STORE", platform: "DOS" })
  validateDirectory(bytes)
  return new Blob([bytes], { type: "application/zip" })
}

export async function readHandoff(file, assets = {}) {
  requireData(file.size <= packageLimit)
  const bytes = new Uint8Array(await file.arrayBuffer())
  const files = validateDirectory(bytes)
  requireLicenses(files)
  const manifest = fields(JSON.parse(decoder.decode(files.get(manifestName))), ["version", "kind", "records"])
  const { version, kind, records } = manifest
  requireData(version === 1 && typeof kind === "string" && Object.hasOwn(handoffProfiles, kind) &&
    Array.isArray(records) && records.length === files.size - 1)
  const seen = new Set()
  for (const record of records) {
    const { name, size, sha256 } = fields(record, ["name", "size", "sha256"])
    const data = files.get(name)
    requireData(allowed(name) && data && !seen.has(name) && data.length === size && await digest(data) === sha256)
    seen.add(name)
    if (!entries.includes(name)) requireData(Object.hasOwn(assets, name) && await digest(assets[name]) === sha256)
  }
  const { default: JSZip } = await import("jszip")
  await JSZip.loadAsync(bytes, { checkCRC32: true })
  const project = await readProject(new Blob([files.get(projectName)]))
  requireData(project.pages.every(page => !page.translationJob && !page.translationContext))
  inspectPrivate(project)
  await inspectArtwork(project)
  const extras = {}
  for (const name of seen) {
    if (!name.endsWith(".json")) continue
    const value = JSON.parse(decoder.decode(files.get(name)))
    checkExtra(name, value, project)
    extras[name.slice(0,-5)] = value
  }
  return { project, extras, kind }
}

export function handoffCopy(project) {
  const copy = writeProject({ ...project, projectId: crypto.randomUUID() })
  const file = new File([copy], "Nixio-copy.khungthoai")
  file.recovery = true
  return file
}
