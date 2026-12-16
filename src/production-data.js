export function requireData(ok, code = "invalid") {
  if (!ok) throw new Error(code)
}

export function fields(item, keys) {
  requireData(item && Object.getPrototypeOf(item) === Object.prototype &&
    Object.keys(item).length === keys.length && keys.every(key => Object.hasOwn(item, key)))
  return item
}

export function string(value, limit = 4000) {
  requireData(typeof value === "string" && value.length <= limit && !value.includes("\0"))
  return value
}

export function uuid(value) {
  requireData(typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value))
  return value
}

export async function digest(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input
  const hash = await crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, "0")).join("")
}

const hashes = new WeakMap()
async function fileHash(file) {
  if (hashes.has(file)) return hashes.get(file)
  const parts = []
  const chunk = 4 * 1024 * 1024
  for (let i = 0; i < file.size; i += chunk) parts.push(await digest(await file.slice(i, i + chunk).arrayBuffer()))
  const hash = await digest(parts.join(""))
  hashes.set(file, hash)
  return hash
}

// Hash the validated on-disk representation, excluding navigation. Bound each image read.
export async function projectFingerprint(blob, pages, context) {
  const length = new DataView(await blob.slice(11, 15).arrayBuffer()).getUint32(0, true)
  requireData(length > 0 && length <= 16777216)
  const { currentPage, fit, ...manifest } = JSON.parse(await blob.slice(15, 15 + length).text())
  const files = []
  for (const page of pages) {
    files.push(await fileHash(page.file))
    for (const panel of page.comicLayout?.panels ?? []) if (panel.artwork) files.push(await fileHash(panel.artwork))
  }
  return digest(JSON.stringify([manifest, files, context]))
}

export function isCurrent(state, projects, page) {
  const project = state.projectId
  const { revision, generation } = projects
  const image = page?.image
  return () => project === state.projectId && generation === projects.generation && revision === projects.revision &&
    (!page || (state.pages.includes(page) && page.image === image))
}

// Reject recognizable credentials and local paths in portable user-entered fields.
export function inspectPrivate(value) {
  if (typeof value === "string") {
    requireData(!/(?:\b[a-z]:[\\/]|\\\\[^\\]+\\|\/(?:home|Users|private|var|root|mnt|etc|tmp)\/|file:\/\/|(?:bearer|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|client[_ -]?secret|authorization)[\s:=]+\S+|gh[pousr]_[\w-]{20,}|github_pat_[\w-]{20,}|-----BEGIN [^\n]{0,40}PRIVATE KEY-----|eyJ[\w-]{8,}\.[\w-]+\.[\w-]+|sk-[\w-]{12,}|AIza[\w-]{20,})/i.test(value), "private")
  } else if (value && typeof value === "object" && !(value instanceof Blob)) {
    for (const item of Object.values(value)) inspectPrivate(item)
  }
}
