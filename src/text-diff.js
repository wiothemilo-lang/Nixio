// Word-level diff for the AI review panel. Latin, Vietnamese and Korean text diffs by word; Chinese
// and Japanese have no spaces between words, so each Han/kana character is its own token and a
// one-character correction does not mark the whole sentence as replaced.

// Past this many token pairs the LCS table costs more than the review is worth, so the diff falls
// back to "everything removed, everything inserted", which is still correct, only coarser.
export const diffCellLimit = 160_000

const tokenPattern = /\s+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}\p{M}]+|[^\s]/gu

export function tokenizeForDiff(text) {
  return String(text ?? "").match(tokenPattern) ?? []
}

function pushPart(parts, type, text) {
  if (!text) return
  const last = parts.at(-1)
  if (last && last.type === type) last.text += text
  else parts.push({ type, text })
}

/**
 * Splits the move from `before` to `after` into ordered parts. Each part is
 * `{ type: "equal" | "delete" | "insert", text }`; joining equal+delete gives `before`, joining
 * equal+insert gives `after`.
 */
export function diffWords(before, after, { cellLimit = diffCellLimit } = {}) {
  const a = tokenizeForDiff(before)
  const b = tokenizeForDiff(after)
  const parts = []
  // A shared head and tail are cheap to peel off and keep the table small for typical edits.
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  pushPart(parts, "equal", a.slice(0, start).join(""))
  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  const tail = a.slice(endA).join("")

  if (midA.length * midB.length > cellLimit) {
    pushPart(parts, "delete", midA.join(""))
    pushPart(parts, "insert", midB.join(""))
    pushPart(parts, "equal", tail)
    return parts
  }

  const rows = midA.length + 1
  const cols = midB.length + 1
  const table = new Uint32Array(rows * cols)
  for (let i = midA.length - 1; i >= 0; i--) {
    for (let j = midB.length - 1; j >= 0; j--) {
      table[i * cols + j] = midA[i] === midB[j]
        ? table[(i + 1) * cols + j + 1] + 1
        : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1])
    }
  }
  let i = 0
  let j = 0
  while (i < midA.length && j < midB.length) {
    if (midA[i] === midB[j]) {
      pushPart(parts, "equal", midA[i])
      i++
      j++
    } else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) {
      pushPart(parts, "delete", midA[i++])
    } else {
      pushPart(parts, "insert", midB[j++])
    }
  }
  while (i < midA.length) pushPart(parts, "delete", midA[i++])
  while (j < midB.length) pushPart(parts, "insert", midB[j++])
  pushPart(parts, "equal", tail)
  return parts
}

/** Counts of changed tokens, for a compact "+3 −1" hint next to a diff. */
export function diffStats(parts = []) {
  let inserted = 0
  let deleted = 0
  for (const part of parts) {
    const words = tokenizeForDiff(part.text).filter((token) => token.trim()).length
    if (part.type === "insert") inserted += words
    else if (part.type === "delete") deleted += words
  }
  return { inserted, deleted }
}
