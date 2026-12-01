import { imageTypes, normalizedSearch } from "./io.js"
import { isSafePublicHttpsUrl, truncateSafe } from "./web-search.js"

const manifestLimit = 512 * 1024
const imageLimit = 12 * 1024 * 1024
const chapterLimit = 128 * 1024 * 1024
const sourceTimeout = 25000

export function comicSourceUrl(value, base) {
  if (typeof value !== "string" || !value.trim()) throw new Error("invalidSource")
  let url
  try { url = new URL(value, base) } catch { throw new Error("invalidSource") }
  if (!isSafePublicHttpsUrl(url.href) || url.username || url.password) throw new Error("invalidSource")
  url.hash = ""
  return url
}

function boundedText(value, limit = 200) {
  return typeof value === "string" ? truncateSafe(value.trim(), limit) : ""
}

async function fetchBytes(url, limit, signal, fetchFn) {
  const timeout = AbortSignal.timeout(sourceTimeout)
  const response = await fetchFn(url, {
    credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok || !response.body) throw new Error("sourceUnavailable")
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body.cancel()
    throw new Error("tooLarge")
  }
  const reader = response.body.getReader()
  const chunks = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > limit) {
        await reader.cancel()
        throw new Error("tooLarge")
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return new Blob(chunks, { type: response.headers.get("content-type") ?? "" })
}

export async function loadComicSource(rawUrl, { signal, fetchFn = fetch } = {}) {
  const source = comicSourceUrl(rawUrl)
  const body = await fetchBytes(source.href, manifestLimit, signal, fetchFn)
  let input
  try {
    input = JSON.parse(await body.text())
  } catch {
    throw new Error("invalidCatalog")
  }
  if (!Array.isArray(input?.series) || input.series.length > 200) throw new Error("invalidCatalog")
  const origins = new Set([source.origin])
  if (input.imageOrigins !== undefined) {
    if (!Array.isArray(input.imageOrigins) || input.imageOrigins.length > 8) throw new Error("invalidCatalog")
    for (const value of input.imageOrigins) {
      if (typeof value !== "string") throw new Error("invalidCatalog")
      origins.add(comicSourceUrl(value).origin)
    }
  }
  const parsePage = (value) => {
    if (typeof value !== "string" || !value.trim()) throw new Error("invalidCatalog")
    const url = comicSourceUrl(value, source)
    if (!origins.has(url.origin)) throw new Error("unapprovedImageOrigin")
    return url.href
  }
  const series = input.series.map((entry, index) => {
    const title = boundedText(entry?.title)
    if (!title || !Array.isArray(entry.chapters) || entry.chapters.length > 200) throw new Error("invalidCatalog")
    let url = null
    if (typeof entry.url === "string" && entry.url.trim()) {
      const candidate = comicSourceUrl(entry.url, source)
      if (candidate.origin !== source.origin) throw new Error("invalidCatalog")
      url = candidate.href
    }
    const chapters = entry.chapters.map((chapter) => {
      const title = boundedText(chapter?.title)
      if (!title || !Array.isArray(chapter.pages) || !chapter.pages.length || chapter.pages.length > 50) throw new Error("invalidCatalog")
      return { title, pages: chapter.pages.map(parsePage), source: source.href }
    })
    return {
      id: index + 1, title, url, chapters, source: source.href,
      aliases: Array.isArray(entry.aliases) ? entry.aliases.slice(0, 12).map((v) => boundedText(v)).filter(Boolean) : [],
      tags: Array.isArray(entry.tags) ? entry.tags.slice(0, 12).map((v) => boundedText(v, 50)).filter(Boolean) : [],
      description: boundedText(entry.description, 400),
      language: boundedText(entry.language, 80),
      license: boundedText(entry.license ?? input.license),
    }
  }).filter((entry) => entry.chapters.length)
  return { source, series }
}

export function findComicCandidates(series, query, results, origin) {
  const needle = normalizedSearch(query)
  const tokens = needle.split(/\s+/u).filter(Boolean)
  const indexed = new Map()
  for (const result of results) {
    try {
      const url = comicSourceUrl(result.url)
      if (url.origin === origin) indexed.set(url.href, normalizedSearch(boundedText(result.title)))
    } catch {
      // Only links from the approved source can influence the shortlist.
    }
  }
  const ranked = series.map((entry) => {
    const names = [entry.title, ...entry.aliases].map(normalizedSearch)
    const metadata = normalizedSearch([entry.description, entry.language, ...entry.tags].join(" "))
    const exact = names.includes(needle)
    const matches = names.some((name) => name.includes(needle))
    const web = indexed.has(entry.url) || names.some((name) => name.length >= 3 &&
      [...indexed.values()].some((title) => title.includes(name)))
    const score = (exact ? 100 : matches ? 40 : 0) + (web ? 20 : 0) +
      tokens.filter((token) => names.some((name) => name.includes(token)) || metadata.includes(token)).length
    return { entry, score }
  }).sort((a, b) => b.score - a.score).slice(0, 12)
  return { candidates: ranked.map(({ entry }) => entry), matches: ranked.filter(({ score }) => score > 0).map(({ entry }) => entry) }
}

export function rankComicCandidates(answer, candidates) {
  let ids
  try {
    ids = JSON.parse(String(answer).trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, ""))
  } catch {
    return null
  }
  if (!Array.isArray(ids)) return null
  const byId = new Map(candidates.map((item) => [item.id, item]))
  const ranked = [...new Set(ids)].map((id) => byId.get(id)).filter(Boolean).slice(0, 5)
  return ids.length && !ranked.length ? null : ranked
}

export async function fetchRawChapter(chapter, { signal, fetchFn = fetch } = {}) {
  const files = []
  let remaining = chapterLimit
  for (const [index, url] of chapter.pages.entries()) {
    const bytes = await fetchBytes(url, Math.min(imageLimit, remaining), signal, fetchFn)
    const mime = bytes.type.split(";", 1)[0].trim()
    if (!imageTypes.has(mime)) throw new Error("invalidImage")
    const bytesHead = new Uint8Array(await bytes.slice(0, 12).arrayBuffer())
    const png = bytesHead.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => bytesHead[i] === byte)
    const jpeg = bytesHead[0] === 255 && bytesHead[1] === 216 && bytesHead[2] === 255
    const webp = bytesHead.length === 12 && String.fromCharCode(...bytesHead).match(/^RIFF.{4}WEBP$/s)
    if (!(mime === "image/png" ? png : mime === "image/jpeg" ? jpeg : webp)) throw new Error("invalidImage")
    const extension = mime === "image/jpeg" ? "jpg" : mime.split("/")[1]
    files.push(new File([bytes], `trang-${String(index + 1).padStart(2, "0")}.${extension}`, { type: mime }))
    remaining -= bytes.size
  }
  return files
}
