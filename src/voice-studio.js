// N03: Dialogue voice consistency studio.
// Versioned Character Voice Cards extending series/style guide with pronouns, honorifics,
// phrasing rules, and explicit allowed exceptions. Local lint provides exact chapter quote
// evidence; unknown speakers stay explicitly `unknown` (never guessed as canonical).

import { inspectPrivate, requireData, string } from "./production-data.js"

export const VOICE_CARD_VERSION = 1
export const MAX_VOICE_CARDS = 120

const norm = (value) => String(value ?? "").normalize("NFC").toLowerCase().trim()
const CJK_RE = /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g

function containsTerm(textNorm, needle) {
  if (!needle) return false
  if (CJK_RE.test(needle)) return textNorm.includes(needle)
  const escaped = needle.replace(REGEX_META_RE, "\\$&")
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escaped}(?:$|[^\\p{L}\\p{N}_])`, "u").test(textNorm)
}

export function normalizeVoiceCard(raw) {
  requireData(raw && typeof raw === "object" && !Array.isArray(raw))
  const canonical = string(String(raw.canonical ?? "").trim(), 120)
  requireData(canonical.length > 0)
  const toList = (val, max = 20) =>
    (Array.isArray(val) ? val : String(val ?? "").split(","))
      .map((s) => String(s ?? "").trim())
      .filter(Boolean)
      .slice(0, max)
  const card = {
    version: VOICE_CARD_VERSION,
    id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim().slice(0, 80) : `voice-${crypto.randomUUID().slice(0, 8)}`,
    canonical,
    aliases: toList(raw.aliases, 20),
    sourceLanguage: string(String(raw.sourceLanguage ?? "").trim(), 40),
    targetLanguage: string(String(raw.targetLanguage ?? "").trim(), 40),
    preferredPronouns: toList(raw.preferredPronouns, 12),
    forbiddenPronouns: toList(raw.forbiddenPronouns, 12),
    honorifics: toList(raw.honorifics, 12),
    phrasingNotes: string(String(raw.phrasingNotes ?? "").trim(), 400),
    allowedExceptions: toList(raw.allowedExceptions, 20),
  }
  inspectPrivate(card)
  return card
}

function matchSpeakerCard(speaker, cards) {
  const clean = norm(speaker)
  if (!clean) return { card: null, ambiguous: false, matches: [] }
  const matches = cards.filter((c) => {
    const names = [c.canonical, ...c.aliases].map(norm)
    return names.includes(clean)
  })
  if (matches.length === 1) return { card: matches[0], ambiguous: false, matches }
  return { card: null, ambiguous: matches.length > 1, matches }
}

/**
 * Lints dialogue across pages against Character Voice Cards.
 * Returns exact quote evidence per finding, tracks conflicting terms, respects allowed exceptions,
 * and marks unassigned speakers as `unknown` without guessing.
 */
export function lintDialogueVoice(pages = [], cards = [], {
  sourceLanguage = "",
  targetLanguage = "",
  pageIndex = null,
} = {}) {
  const validCards = (cards ?? []).slice(0, MAX_VOICE_CARDS).map(normalizeVoiceCard)
  const scopedCards = validCards.filter((c) =>
    (!c.sourceLanguage || !sourceLanguage || norm(c.sourceLanguage) === norm(sourceLanguage)) &&
    (!c.targetLanguage || !targetLanguage || norm(c.targetLanguage) === norm(targetLanguage)),
  )
  const languageSkippedCards = validCards.length - scopedCards.length
  const findings = []
  const unknownSpeakerLines = []

  for (let pIdx = 0; pIdx < (pages ?? []).length; pIdx++) {
    if (Number.isInteger(pageIndex) && pIdx + 1 !== pageIndex) continue
    const page = pages[pIdx]
    for (let bi = 0; bi < (page.boxes ?? []).length; bi++) {
      const box = page.boxes[bi]
      const speaker = String(box.script?.speaker ?? "").trim()
      const text = String(box.text ?? "")
      const textNorm = norm(text)
      if (!speaker) {
        unknownSpeakerLines.push({
          pageId: page.id,
          pageIndex: pIdx + 1,
          boxId: box.id,
          speaker: "unknown",
          quote: text.slice(0, 120),
        })
        continue
      }

      const resolved = matchSpeakerCard(speaker, scopedCards)
      if (resolved.ambiguous) {
        findings.push({
          id: `voice:${page.id}:${box.id}:ambiguous-alias`,
          kind: "ambiguous-alias",
          severity: "warning",
          pageId: page.id,
          pageIndex: pIdx + 1,
          boxId: box.id,
          speaker,
          candidates: resolved.matches.map((m) => m.canonical),
          quote: text.slice(0, 160),
          explanation: `Speaker alias "${speaker}" matches multiple voice cards.`,
        })
        continue
      }
      if (!resolved.card) {
        unknownSpeakerLines.push({
          pageId: page.id,
          pageIndex: pIdx + 1,
          boxId: box.id,
          speaker,
          status: "unlinked-speaker",
          quote: text.slice(0, 120),
        })
        continue
      }

      const card = resolved.card
      const isException = card.allowedExceptions.some((ex) => containsTerm(textNorm, norm(ex)))
      if (isException) continue

      for (const forbidden of card.forbiddenPronouns) {
        const needle = norm(forbidden)
        if (!containsTerm(textNorm, needle)) continue
        findings.push({
          id: `voice:${page.id}:${box.id}:forbidden:${needle}`,
          kind: "forbidden-pronoun",
          severity: "warning",
          pageId: page.id,
          pageIndex: pIdx + 1,
          boxId: box.id,
          speaker: card.canonical,
          term: forbidden,
          preferred: card.preferredPronouns,
          quote: text.slice(0, 160),
          explanation: `"${card.canonical}" uses disallowed form "${forbidden}" (preferred: ${card.preferredPronouns.join(", ") || "none"}).`,
        })
      }
    }
  }

  return {
    cardCount: scopedCards.length,
    languageSkippedCards,
    findingCount: findings.length,
    unknownSpeakerCount: unknownSpeakerLines.length,
    findings,
    unknownSpeakerLines: unknownSpeakerLines.slice(0, 60),
  }
}

export function exportVoiceCardsJson(cards = []) {
  const clean = (cards ?? []).slice(0, MAX_VOICE_CARDS).map(normalizeVoiceCard)
  return JSON.stringify({ schema: "nixio.voice-cards", version: VOICE_CARD_VERSION, cards: clean }, null, 2)
}

export function parseVoiceCardsJson(text) {
  const parsed = JSON.parse(String(text ?? ""))
  requireData(parsed?.schema === "nixio.voice-cards" && parsed?.version === VOICE_CARD_VERSION && Array.isArray(parsed.cards))
  return parsed.cards.slice(0, MAX_VOICE_CARDS).map(normalizeVoiceCard)
}
