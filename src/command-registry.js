// Pure command model behind the command palette: descriptors, fuzzy ranking and the recent-commands
// list. Nothing here touches the DOM, so the palette controller stays a thin view over these rules.

export const RECENT_COMMANDS_KEY = "nixio.commands.recent"
export const recentCommandLimit = 8

const WORD_START_BONUS = 8
const CAMEL_BONUS = 6
const CONSECUTIVE_BONUS = 5
// Gaps cost more to open than to extend, so "comp" prefers "Compare" over the four word starts in
// "Cleanup of mask points".
const GAP_START_PENALTY = 3
const GAP_EXTEND_PENALTY = 1
// Keywords and the English id are fallbacks for people who think of a command by another name, so
// a hit there must not outrank an equally good hit in the title the user actually sees.
const KEYWORD_WEIGHT = 0.8
const ID_WEIGHT = 0.7
const RECENT_BONUS = 2
const SEPARATORS = /[\s\-_./:@()[\]&+,]/

export function defineCommand({
  id,
  titleKey,
  titleParams = null,
  category = "general",
  keywords = [],
  shortcut = "",
  when = () => true,
  run,
}) {
  if (typeof id !== "string" || !id) throw new TypeError("command id must be a non-empty string")
  if (typeof titleKey !== "string" || !titleKey) throw new TypeError(`command ${id} needs a titleKey`)
  if (typeof run !== "function") throw new TypeError(`command ${id} needs a run function`)
  return Object.freeze({
    id,
    titleKey,
    titleParams: titleParams ? Object.freeze({ ...titleParams }) : null,
    category,
    keywords: Object.freeze([...keywords]),
    shortcut,
    when,
    run,
  })
}

// Folds case and diacritics character by character so match indices still point into the original
// string: "Dịch trang" folds to "dich trang" with a one-to-one index map for highlighting.
export function foldText(value) {
  const source = String(value ?? "")
  let text = ""
  const map = []
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    const folded = char === "đ" || char === "Đ"
      ? "d"
      : char.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    for (const part of folded) {
      text += part
      map.push(index)
    }
  }
  return { text, map }
}

function charBonus(original, folded, foldedIndex, originalIndex) {
  if (foldedIndex === 0 || SEPARATORS.test(folded[foldedIndex - 1])) return WORD_START_BONUS
  const previous = original[originalIndex - 1]
  const current = original[originalIndex]
  if (previous && current && current !== current.toLowerCase() && previous === previous.toLowerCase()) {
    return CAMEL_BONUS
  }
  return 0
}

// Subsequence match scored by dynamic programming, so "dt" prefers the word starts in
// "Dịch trang" over the first "d" and "t" it happens to meet. Whitespace in the query is ignored.
export function fuzzyMatch(query, text) {
  const needle = foldText(query).text.replace(/\s+/g, "")
  if (!needle) return { score: 0, indices: [] }
  const original = String(text ?? "")
  const { text: haystack, map } = foldText(original)
  const n = haystack.length
  const m = needle.length
  if (!n || m > n) return null

  const bonus = Array.from({ length: n }, (_, j) => charBonus(original, haystack, j, map[j]))
  const back = []
  let previous = null
  for (let i = 0; i < m; i += 1) {
    const current = new Array(n).fill(-Infinity)
    const from = new Array(n).fill(-1)
    let bestBefore = -Infinity
    let bestBeforeIndex = -1
    for (let j = 0; j < n; j += 1) {
      // Running best over every earlier match k <= j - 2, normalised so the gap length can be
      // charged once j is known: score(k) + EXT * k - EXT * (j - 2) - START.
      if (previous && j > 1 && previous[j - 2] + GAP_EXTEND_PENALTY * (j - 2) > bestBefore) {
        bestBefore = previous[j - 2] + GAP_EXTEND_PENALTY * (j - 2)
        bestBeforeIndex = j - 2
      }
      if (haystack[j] !== needle[i]) continue
      const base = 1 + bonus[j]
      if (!previous) {
        current[j] = base - j * 0.05
        continue
      }
      const chained = j > 0 ? previous[j - 1] + base + CONSECUTIVE_BONUS : -Infinity
      const gapped = bestBefore - GAP_EXTEND_PENALTY * (j - 2) - GAP_START_PENALTY + base
      if (chained >= gapped && chained > -Infinity) {
        current[j] = chained
        from[j] = j - 1
      } else if (gapped > -Infinity) {
        current[j] = gapped
        from[j] = bestBeforeIndex
      }
    }
    back.push(from)
    previous = current
  }

  let end = -1
  let best = -Infinity
  for (let j = 0; j < n; j += 1) {
    if (previous[j] > best) {
      best = previous[j]
      end = j
    }
  }
  // Letters scattered across long gaps average under one point each; dropping them keeps "lang"
  // from listing "Clean raw image" next to the language commands.
  if (end < 0 || best < m) return null
  const folded = []
  for (let i = m - 1, j = end; i >= 0; i -= 1) {
    folded.push(j)
    j = back[i][j]
  }
  const indices = [...new Set(folded.reverse().map((j) => map[j]))]
  // Shorter labels win ties: "Undo" should outrank "Undo cleanup" for the query "undo".
  return { score: best - n * 0.01, indices }
}

export function isCommandAvailable(command, context) {
  try {
    return Boolean(command.when(context))
  } catch {
    return false
  }
}

export function commandTitle(command, t) {
  return t(command.titleKey, command.titleParams ?? undefined)
}

function matchCommand(command, query, title) {
  const titleMatch = fuzzyMatch(query, title)
  let best = titleMatch ? { score: titleMatch.score, indices: titleMatch.indices } : null
  for (const keyword of command.keywords) {
    const hit = fuzzyMatch(query, keyword)
    if (hit && (!best || hit.score * KEYWORD_WEIGHT > best.score)) best = { score: hit.score * KEYWORD_WEIGHT, indices: [] }
  }
  const idHit = fuzzyMatch(query, command.id)
  if (idHit && (!best || idHit.score * ID_WEIGHT > best.score)) best = { score: idHit.score * ID_WEIGHT, indices: [] }
  return best
}

// Ranks the commands available in `context`. With an empty query the recent commands come first in
// most-recent order, followed by the rest in registry order; with a query only matches remain.
export function rankCommands(commands, { query = "", context = {}, t = (key) => key, recent = [] } = {}) {
  const recentRank = new Map(recent.map((id, index) => [id, index]))
  const available = commands
    .map((command, order) => ({ command, order }))
    .filter(({ command }) => isCommandAvailable(command, context))
  const trimmed = String(query).trim()
  if (!trimmed) {
    return available
      .map(({ command, order }) => ({
        command,
        title: commandTitle(command, t),
        score: 0,
        indices: [],
        recent: recentRank.has(command.id),
        order,
      }))
      .sort((a, b) => {
        const ra = recentRank.get(a.command.id) ?? Infinity
        const rb = recentRank.get(b.command.id) ?? Infinity
        return ra - rb || a.order - b.order
      })
  }
  const results = []
  for (const { command, order } of available) {
    const title = commandTitle(command, t)
    const match = matchCommand(command, trimmed, title)
    if (!match) continue
    const isRecent = recentRank.has(command.id)
    results.push({
      command,
      title,
      score: match.score + (isRecent ? RECENT_BONUS : 0),
      indices: match.indices,
      recent: isRecent,
      order,
    })
  }
  return results.sort((a, b) => b.score - a.score || a.order - b.order)
}

// Most-recently-used command ids. Storage failures (private mode, quota, corrupted JSON) degrade to
// an in-memory list instead of breaking the palette.
export function createRecentCommands(storage = globalThis.localStorage, { key = RECENT_COMMANDS_KEY, limit = recentCommandLimit } = {}) {
  let ids = []
  try {
    const parsed = JSON.parse(storage?.getItem(key) ?? "[]")
    if (Array.isArray(parsed)) ids = [...new Set(parsed.filter((id) => typeof id === "string" && id))].slice(0, limit)
  } catch {
    ids = []
  }

  function persist() {
    try {
      storage?.setItem(key, JSON.stringify(ids))
    } catch {
      // Keep the in-memory order when storage is unavailable.
    }
  }

  return Object.freeze({
    list: () => [...ids],
    record(id) {
      if (typeof id !== "string" || !id) return [...ids]
      ids = [id, ...ids.filter((existing) => existing !== id)].slice(0, limit)
      persist()
      return [...ids]
    },
    clear() {
      ids = []
      persist()
    },
  })
}
