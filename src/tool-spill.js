// Oversized tool results are parked in a small per-session store instead of being cut off for good:
// the model sees a head/tail preview plus a notice, and can page the rest back with `recall_output`.
// Clean-room take on DeepSeek Harness `packages/spill`.

export const spillNoticeMarker = "[output spilled:"
export const spillStoreLimits = Object.freeze({ maxEntries: 20, maxChars: 2_000_000 })
export const recallOutputToolName = "recall_output"
export const recallDefaultLimit = 6000
export const recallMaxLimit = 12000

function splitsSurrogatePair(text, offset) {
  const high = text.charCodeAt(offset - 1)
  const low = text.charCodeAt(offset)
  return high >= 0xD800 && high <= 0xDBFF && low >= 0xDC00 && low <= 0xDFFF
}

function safeSlice(text, start, end) {
  const from = splitsSurrogatePair(text, start) ? start + 1 : start
  const to = splitsSurrogatePair(text, end) ? end - 1 : end
  return text.slice(from, Math.max(from, to))
}

// Map insertion order doubles as recency: a read re-inserts the entry, so the first key is always the
// least recently used one.
export function createSpillStore({
  maxEntries = spillStoreLimits.maxEntries,
  maxChars = spillStoreLimits.maxChars,
} = {}) {
  const entries = new Map()
  let totalChars = 0
  let counter = 0

  function evict() {
    while (entries.size > maxEntries || totalChars > maxChars) {
      const [oldestId, oldest] = entries.entries().next().value
      entries.delete(oldestId)
      totalChars -= oldest.length
    }
  }

  return {
    put(text) {
      const value = String(text ?? "")
      if (value.length > maxChars) throw new RangeError("Output is too large to spill.")
      const id = `out_${++counter}`
      entries.set(id, value)
      totalChars += value.length
      evict()
      return id
    },
    get(id) {
      const key = String(id ?? "")
      if (!entries.has(key)) return null
      const value = entries.get(key)
      entries.delete(key)
      entries.set(key, value)
      return value
    },
    has(id) {
      return entries.has(String(id ?? ""))
    },
    // Forgets everything at once, for the moment the store's owner changes (another project).
    clear() {
      entries.clear()
      totalChars = 0
    },
    get size() {
      return entries.size
    },
    get totalChars() {
      return totalChars
    },
  }
}

export function hasSpillNotice(text) {
  return typeof text === "string" && text.includes(spillNoticeMarker)
}

// Never throws: a store failure leaves `spilled: false` and the caller keeps its plain truncation.
export function spillToolOutput(
  text,
  { maxChars = 9000, headChars = 5400, tailChars = 2400, store } = {},
) {
  const source = String(text ?? "")
  if (source.length <= maxChars || !store || hasSpillNotice(source)) {
    return { text: source, spilled: false, id: null, totalChars: source.length }
  }
  try {
    const id = store.put(source)
    const head = safeSlice(source, 0, headChars)
    const tail = safeSlice(source, Math.max(headChars, source.length - tailChars), source.length)
    const omitted = source.length - head.length - tail.length
    const notice =
      `${spillNoticeMarker} id=${id} total=${source.length} chars, ${omitted} omitted from the middle. ` +
      `Call ${recallOutputToolName} with id=${id}, offset and limit to read them.]`
    return {
      text: `${head}\n…\n${tail}\n${notice}`,
      spilled: true,
      id,
      totalChars: source.length,
      omittedChars: omitted,
    }
  } catch {
    return { text: source, spilled: false, id: null, totalChars: source.length }
  }
}

export function recallSpilledOutput(store, { id, offset = 0, limit = recallDefaultLimit } = {}) {
  const value = store?.get(id)
  if (value === null || value === undefined) return null
  let start = Math.min(Math.max(0, Math.floor(Number(offset) || 0)), value.length)
  if (splitsSurrogatePair(value, start)) start--
  // An omitted or `null` limit means "the default page"; only an explicit number is clamped. `||`
  // would have turned an explicit 0 into the whole default page, and `null` into a single character.
  const requested = limit === null || limit === undefined ? recallDefaultLimit : Number(limit)
  const size = Math.min(recallMaxLimit, Math.max(1, Math.floor(Number.isFinite(requested) ? requested : recallDefaultLimit)))
  let end = Math.min(start + size, value.length)
  // A one-unit page can start on a surrogate pair. Return that whole code point so paging advances.
  if (splitsSurrogatePair(value, end)) end += end === start + 1 ? 1 : -1
  const text = value.slice(start, end)
  return { text, offset: start, nextOffset: end < value.length ? end : null, totalChars: value.length }
}
