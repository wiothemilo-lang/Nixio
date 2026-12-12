// @-mention context attachments for the AI Agent composer. Everything here is pure: the chat
// controller builds a plain snapshot of the editor state, these helpers decide which mentions
// resolve to real data right now, turn the picked ones into a compact context block appended to
// the user message, and derive the Edit-mode write scope from them.

export const mentionKinds = Object.freeze([
  "CurrentPage",
  "Selection",
  "SpeechBubble",
  "TextLayer",
  "OriginalImage",
  "Chapter",
  "Glossary",
  "TranslationMemory",
  "Project",
])

// Caps keep the block small: it is stored in the chat history (6000 chars per message) and sent
// with every later turn until compaction folds it away.
export const mentionLimits = Object.freeze({ boxes: 12, boxText: 80, terms: 8, memoryMatches: 5 })

const contextOpen = "<nixio-context>"
const contextClose = "</nixio-context>"
const contextPattern = /\n*<nixio-context>[\s\S]*?<\/nixio-context>\s*$/

const lowerKinds = new Map(mentionKinds.map((kind) => [kind.toLowerCase(), kind]))

export function mentionToken(kind) {
  return `@${kind}`
}

function clip(text, max = mentionLimits.boxText) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

function currentPage(snapshot) {
  const index = snapshot?.currentIndex ?? -1
  return index >= 0 ? snapshot.pages?.[index] ?? null : null
}

function selectedBoxes(snapshot) {
  const ids = new Set(snapshot?.selectedBoxIds ?? [])
  return (snapshot?.currentBoxes ?? []).filter((box) => ids.has(box.id))
}

function activeBox(snapshot) {
  const id = snapshot?.activeBoxId
  return id ? (snapshot?.currentBoxes ?? []).find((box) => box.id === id) ?? null : null
}

function glossaryTerms(snapshot) {
  return Array.isArray(snapshot?.glossaryTerms) ? snapshot.glossaryTerms : []
}

/** Whether one mention resolves to real data in this snapshot. */
export function mentionAvailable(kind, snapshot) {
  const page = currentPage(snapshot)
  switch (kind) {
    case "CurrentPage":
      return Boolean(page)
    case "Selection":
      return selectedBoxes(snapshot).length > 0
    case "SpeechBubble":
      return Boolean(activeBox(snapshot))
    case "TextLayer":
      return Boolean(page && snapshot?.textLayer)
    case "OriginalImage":
      return Boolean(page?.hasImage)
    case "Chapter":
    case "Project":
      return (snapshot?.pages?.length ?? 0) > 0
    case "Glossary":
      return glossaryTerms(snapshot).length > 0
    case "TranslationMemory":
      return (snapshot?.memory?.total ?? 0) > 0
    default:
      return false
  }
}

export function availableMentions(snapshot) {
  return mentionKinds.filter((kind) => mentionAvailable(kind, snapshot))
}

/** Ranks mentions for the autocomplete menu: name prefix first, then name or label substring. */
export function filterMentions(kinds = [], query = "", labelOf = (kind) => kind) {
  const needle = String(query ?? "").trim().toLowerCase()
  if (!needle) return [...kinds]
  const scored = []
  for (const kind of kinds) {
    const name = kind.toLowerCase()
    const label = String(labelOf(kind) ?? "").toLowerCase()
    let score = -1
    if (name.startsWith(needle)) score = 0
    else if (name.includes(needle)) score = 1
    else if (label.includes(needle)) score = 2
    if (score >= 0) scored.push({ kind, score })
  }
  return scored.sort((a, b) => a.score - b.score).map((entry) => entry.kind)
}

/**
 * The `@word` the caret is currently inside, or null. An `@` only opens a mention at the start of
 * the text or after whitespace, so an email address never pops the menu.
 */
export function findMentionQuery(text, caret = String(text ?? "").length) {
  const before = String(text ?? "").slice(0, Math.max(0, caret))
  const match = /(^|\s)@([\p{L}\p{N}_]*)$/u.exec(before)
  if (!match) return null
  const start = before.length - match[2].length - 1
  return { start, end: before.length, query: match[2] }
}

/** Removes the typed `@query` once it became a chip, and returns where the caret belongs. */
export function removeMentionQuery(text, range) {
  const value = String(text ?? "")
  if (!range) return { text: value, caret: value.length }
  const head = value.slice(0, range.start)
  const tail = value.slice(range.end).replace(/^ /, "")
  return { text: head + tail, caret: head.length }
}

/** Known `@Kind` tokens typed straight into the message, in first-seen order. */
export function extractInlineMentions(text) {
  const found = []
  const pattern = /(^|\s)@([A-Za-z]+)\b/g
  let match
  while ((match = pattern.exec(String(text ?? ""))) !== null) {
    const kind = lowerKinds.get(match[2].toLowerCase())
    if (kind && !found.includes(kind)) found.push(kind)
  }
  return found
}

export function uniqueMentions(...lists) {
  const out = []
  for (const list of lists) {
    for (const kind of list ?? []) {
      if (mentionKinds.includes(kind) && !out.includes(kind)) out.push(kind)
    }
  }
  return out
}

function addPageScope(pages, pageId, boxIds = null) {
  if (!pageId) return
  if (boxIds === null) {
    pages[pageId] = null
    return
  }
  if (pages[pageId] === null) return
  pages[pageId] = [...new Set([...(pages[pageId] ?? []), ...boxIds])]
}

/**
 * The write scope an Edit-mode turn may touch. `pages` maps a page id to `null` (any box on that
 * page) or to the box ids allowed there; `glossary` opens the project glossary. Implicit mentions
 * (the always-present current-page chip) only count when nothing explicit narrows the scope, so
 * attaching @Selection limits the edit to the selection instead of the whole page around it.
 */
export function resolveMentionScope(kinds = [], snapshot = {}, { implicit = [] } = {}) {
  const pages = Object.create(null)
  let glossary = false
  const page = currentPage(snapshot)
  const explicitBoxes = kinds.includes("Selection") || kinds.includes("SpeechBubble")
  const apply = (kind) => {
    if (!mentionAvailable(kind, snapshot)) return false
    switch (kind) {
      case "CurrentPage":
      case "TextLayer":
      case "OriginalImage":
        if (!explicitBoxes) addPageScope(pages, page?.id)
        return true
      case "Selection": {
        const ids = selectedBoxes(snapshot).map((box) => box.id)
        if (ids.length !== new Set(snapshot.selectedBoxIds).size) return false
        addPageScope(pages, page?.id, ids)
        return true
      }
      case "SpeechBubble":
        addPageScope(pages, page?.id, [activeBox(snapshot).id])
        return true
      case "Chapter":
        for (const item of snapshot.pages ?? []) addPageScope(pages, item.id)
        return true
      case "Glossary":
        glossary = true
        return true
      default:
        return false
    }
  }
  // Project and translation memory are context, not write grants. A vanished explicit
  // target must never turn into permission to edit the page underneath it.
  const targets = kinds.filter((kind) => kind !== "Project" && kind !== "TranslationMemory")
  if (!targets.length && implicit.includes("CurrentPage")) {
    targets.push(snapshot.selectedBoxIds?.length || snapshot.selectedBoxIds?.size
      ? "Selection" : snapshot.activeBoxId ? "SpeechBubble" : "CurrentPage")
  }
  for (const kind of targets) {
    if (!apply(kind)) return { pages: {}, glossary: false, empty: true }
  }
  return { pages: { ...pages }, glossary, ...(targets.includes("Chapter") && { chapter: true }), empty: !Object.keys(pages).length && !glossary }
}

/** Counts for the scope summary the panel and the review card show. */
export function describeScope(scope) {
  if (!scope) return { pages: 0, wholePages: 0, boxes: 0, glossary: false }
  let wholePages = 0
  let boxes = 0
  for (const value of Object.values(scope.pages ?? {})) {
    if (value === null) wholePages++
    else boxes += value.length
  }
  return { pages: Object.keys(scope.pages ?? {}).length, wholePages, boxes, glossary: Boolean(scope.glossary) }
}

function pageLabel(snapshot, pageId) {
  const index = (snapshot.pages ?? []).findIndex((page) => page.id === pageId)
  return index >= 0 ? `page ${index + 1} "${snapshot.pages[index].name}"` : `page ${pageId}`
}

function scopeLine(scope, snapshot) {
  const parts = []
  for (const [pageId, boxIds] of Object.entries(scope.pages ?? {})) {
    parts.push(boxIds === null ? `${pageLabel(snapshot, pageId)} (any box)` : `boxes ${boxIds.join(", ")} on ${pageLabel(snapshot, pageId)}`)
  }
  if (scope.glossary) parts.push("the project glossary")
  return parts.join("; ")
}

function boxLine(box) {
  const source = box.source && box.source !== box.text ? ` (source: "${clip(box.source)}")` : ""
  return `  - ${box.id}: "${clip(box.text)}"${source}`
}

function describeMention(kind, snapshot) {
  const page = currentPage(snapshot)
  const pageNo = (snapshot.currentIndex ?? -1) + 1
  const total = snapshot.pages?.length ?? 0
  switch (kind) {
    case "CurrentPage":
      return [`@CurrentPage: page ${pageNo}/${total} "${page.name}" (id ${page.id}), ${page.boxCount} boxes`]
    case "Selection": {
      const boxes = selectedBoxes(snapshot)
      return [
        `@Selection: ${boxes.length} selected box(es) on page ${pageNo}`,
        ...boxes.slice(0, mentionLimits.boxes).map(boxLine),
        ...(boxes.length > mentionLimits.boxes ? [`  - … ${boxes.length - mentionLimits.boxes} more`] : []),
      ]
    }
    case "SpeechBubble":
      return [`@SpeechBubble: active box on page ${pageNo}`, boxLine(activeBox(snapshot))]
    case "TextLayer": {
      const layer = snapshot.textLayer
      return [`@TextLayer: layer "${layer.name}" on page ${pageNo}${layer.visible === false ? " (hidden)" : ""}, holds the ${page.boxCount} text boxes of the page`]
    }
    case "OriginalImage":
      return [`@OriginalImage: call inspect_page_image with pageIndex ${pageNo}${snapshot.activeBoxId ? ` (boxId ${snapshot.activeBoxId} to zoom)` : ""} to look at the original page before answering`]
    case "Chapter": {
      const boxes = (snapshot.pages ?? []).reduce((sum, item) => sum + (item.boxCount ?? 0), 0)
      return [`@Chapter: ${total} pages, ${boxes} boxes in total; use list_boxes / search_chapter_text to read them`]
    }
    case "Project": {
      const langs = snapshot.languages ?? {}
      return [`@Project: ${total} pages, ${langs.source || "?"} → ${langs.target || "?"}; use get_project_state for details`]
    }
    case "Glossary": {
      const terms = glossaryTerms(snapshot)
      return [
        `@Glossary: ${terms.length} terms`,
        ...terms.slice(0, mentionLimits.terms).map((term) => `  - ${clip(term.source, 40)} = ${clip(term.target, 40)}`),
        ...(terms.length > mentionLimits.terms ? ["  - … use query_terminology for the rest"] : []),
      ]
    }
    case "TranslationMemory": {
      const memory = snapshot.memory
      const matches = (memory.matches ?? []).slice(0, mentionLimits.memoryMatches)
      return [
        `@TranslationMemory: ${memory.total} pairs (${memory.reviewed ?? 0} reviewed)`,
        ...matches.map((match) => `  - ${match.kind}${match.reviewed ? ", reviewed" : ""}: "${clip(match.source, 50)}" → "${clip(match.target, 50)}"`),
      ]
    }
    default:
      return []
  }
}

/**
 * The structured block appended to the user message. Unavailable mentions are skipped instead of
 * invented, and the Edit-mode scope is spelled out so the model knows the boundary the tools
 * enforce.
 */
export function buildContextBlock(kinds = [], snapshot = {}, { mode = "agent", scope = null } = {}) {
  const resolved = kinds.filter((kind) => mentionAvailable(kind, snapshot))
  const lines = []
  for (const kind of resolved) lines.push(...describeMention(kind, snapshot))
  if (mode === "ask") lines.push("mode: ask — read-only, answer without modifying the project")
  if (mode === "edit" && scope && !scope.empty) {
    lines.push(`edit_scope: only modify ${scopeLine(scope, snapshot)}. Write tools that touch anything else are rejected.`)
  }
  if (!lines.length) return ""
  const header = resolved.length ? `mentions: ${resolved.map(mentionToken).join(" ")}` : "mentions: none"
  return [contextOpen, header, ...lines, contextClose].join("\n")
}

export function appendContextBlock(text, block) {
  const body = String(text ?? "").trim()
  return block ? `${body}\n\n${block}` : body
}

/** Splits a stored user message back into what the user typed and the mentions it carried. */
export function stripContextBlock(text) {
  const value = String(text ?? "")
  const match = contextPattern.exec(value)
  if (!match) return { text: value, kinds: [] }
  const header = /mentions: ([^\n]*)/.exec(match[0])?.[1] ?? ""
  const kinds = uniqueMentions(extractInlineMentions(header))
  return { text: value.slice(0, match.index).trimEnd(), kinds }
}
