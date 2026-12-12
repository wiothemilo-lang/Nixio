import assert from "node:assert/strict"
import test from "node:test"
import {
  appendContextBlock,
  availableMentions,
  buildContextBlock,
  describeScope,
  extractInlineMentions,
  filterMentions,
  findMentionQuery,
  mentionKinds,
  removeMentionQuery,
  resolveMentionScope,
  stripContextBlock,
  uniqueMentions,
} from "../src/agent-mentions.js"

function snapshot(overrides = {}) {
  return {
    currentIndex: 1,
    pages: [
      { id: "p1", name: "001.png", boxCount: 2, hasImage: true },
      { id: "p2", name: "002.png", boxCount: 3, hasImage: true },
    ],
    currentBoxes: [
      { id: "b1", text: "Xin chào", source: "こんにちは" },
      { id: "b2", text: "Đi thôi" },
      { id: "b3", text: "Khoan đã" },
    ],
    selectedBoxIds: ["b1", "b3"],
    activeBoxId: "b3",
    textLayer: { id: "layer-text", name: "Chữ", visible: true },
    glossaryTerms: [{ source: "勇者", target: "Dũng sĩ" }],
    memory: { total: 4, reviewed: 1, matches: [{ kind: "exact", reviewed: true, source: "こんにちは", target: "Xin chào" }] },
    languages: { source: "Japanese", target: "Vietnamese" },
    ...overrides,
  }
}

test("only mentions backed by real data are offered", () => {
  assert.deepEqual(availableMentions(snapshot()), [...mentionKinds])
  const bare = snapshot({ selectedBoxIds: [], activeBoxId: null, textLayer: null, glossaryTerms: [], memory: null })
  assert.deepEqual(availableMentions(bare), ["CurrentPage", "OriginalImage", "Chapter", "Project"])
  assert.deepEqual(availableMentions({ currentIndex: -1, pages: [] }), [])
})

test("the autocomplete ranks name prefixes before substrings and labels", () => {
  const kinds = ["CurrentPage", "Selection", "SpeechBubble", "Glossary"]
  assert.deepEqual(filterMentions(kinds, "s"), ["Selection", "SpeechBubble", "Glossary"])
  assert.deepEqual(filterMentions(kinds, "thuật", (kind) => (kind === "Glossary" ? "Bảng thuật ngữ" : kind)), ["Glossary"])
  assert.deepEqual(filterMentions(kinds, ""), kinds)
})

test("an @ opens a mention only at a word start", () => {
  assert.deepEqual(findMentionQuery("Dịch @Sel", 9), { start: 5, end: 9, query: "Sel" })
  assert.deepEqual(findMentionQuery("@", 1), { start: 0, end: 1, query: "" })
  assert.equal(findMentionQuery("mail me@host", 12), null)
  assert.equal(findMentionQuery("@Sel xong", 9), null, "the caret has left the token")
})

test("a picked mention removes the typed token and keeps the caret in place", () => {
  const range = findMentionQuery("Dịch @Sel giúp", 9)
  assert.deepEqual(removeMentionQuery("Dịch @Sel giúp", range), { text: "Dịch giúp", caret: 5 })
})

test("typed @Kind tokens are recognised case-insensitively and deduplicated", () => {
  assert.deepEqual(extractInlineMentions("Xem @glossary và @Selection, rồi @Glossary"), ["Glossary", "Selection"])
  assert.deepEqual(extractInlineMentions("gửi a@Selection"), [])
  assert.deepEqual(uniqueMentions(["Selection"], ["Selection", "Nope", "Chapter"]), ["Selection", "Chapter"])
})

test("explicit box mentions narrow the scope even with the implicit page chip", () => {
  const snap = snapshot()
  const scope = resolveMentionScope(["Selection"], snap, { implicit: ["CurrentPage"] })
  assert.deepEqual(scope.pages, { p2: ["b1", "b3"] })
  assert.equal(scope.glossary, false)
  const implicit = ["CurrentPage"]
  assert.deepEqual(resolveMentionScope([], snap, { implicit }).pages, scope.pages)
  const active = snapshot({ selectedBoxIds: [] })
  assert.deepEqual(resolveMentionScope(["Project"], active, { implicit }).pages, { p2: ["b3"] })
  const pageOnly = resolveMentionScope([], snapshot({ selectedBoxIds: [], activeBoxId: null }), { implicit })
  assert.deepEqual(pageOnly.pages, { p2: null })
  assert.deepEqual(resolveMentionScope(["SpeechBubble", "CurrentPage"], snap).pages, { p2: ["b3"] })
  assert.deepEqual(resolveMentionScope(["CurrentPage", "Selection"], snap), scope)
  assert.deepEqual(resolveMentionScope(["CurrentPage"], snap).pages, { p2: null })
  const chapter = resolveMentionScope(["Chapter", "Glossary"], snap)
  assert.deepEqual(chapter.pages, { p1: null, p2: null })
  assert.equal(chapter.glossary, true)
  assert.deepEqual(resolveMentionScope(["Selection", "CurrentPage", "Chapter"], snap).pages, chapter.pages)
  assert.equal(resolveMentionScope([], snap).empty, true)
  assert.equal(resolveMentionScope(["Project"], snap).empty, true)
  assert.equal(resolveMentionScope([], snap, { implicit: ["Chapter"] }).empty, true)
  assert.deepEqual(resolveMentionScope(["Selection", "Project"], snap), scope)
  assert.equal(resolveMentionScope(["TranslationMemory"], snap).empty, true, "memory is context, not a write target")
  assert.deepEqual(describeScope(scope), { pages: 1, wholePages: 0, boxes: 2, glossary: false })
})

test("the context block carries real ids, texts and the edit boundary", () => {
  const snap = snapshot()
  const scope = resolveMentionScope(["Selection"], snap)
  const block = buildContextBlock(["CurrentPage", "Selection", "Glossary", "TranslationMemory", "OriginalImage"], snap, { mode: "edit", scope })
  assert.match(block, /^<nixio-context>\nmentions: @CurrentPage @Selection @Glossary @TranslationMemory @OriginalImage/)
  assert.match(block, /page 2\/2 "002\.png" \(id p2\), 3 boxes/)
  assert.match(block, /b1: "Xin chào" \(source: "こんにちは"\)/)
  assert.match(block, /b3: "Khoan đã"/)
  assert.doesNotMatch(block, /b2:/)
  assert.match(block, /勇者 = Dũng sĩ/)
  assert.match(block, /4 pairs \(1 reviewed\)/)
  assert.match(block, /inspect_page_image with pageIndex 2/)
  assert.match(block, /edit_scope: only modify boxes b1, b3 on page 2 "002\.png"/)
  assert.match(buildContextBlock([], snap, { mode: "ask" }), /mode: ask/)
  assert.equal(buildContextBlock(["Glossary"], snapshot({ glossaryTerms: [] })), "", "an unresolved mention is dropped, not invented")
})

test("a stored message splits back into the typed text and its mentions", () => {
  const snap = snapshot()
  const message = appendContextBlock("Sửa lỗi chính tả ", buildContextBlock(["Selection", "Glossary"], snap))
  assert.deepEqual(stripContextBlock(message), { text: "Sửa lỗi chính tả", kinds: ["Selection", "Glossary"] })
  assert.deepEqual(stripContextBlock("Không có ngữ cảnh"), { text: "Không có ngữ cảnh", kinds: [] })
  assert.equal(appendContextBlock("Chỉ chữ", ""), "Chỉ chữ")
})

test("a missing Edit target never falls through to broader implicit page access", () => {
  const implicit = ["CurrentPage"]
  const stale = snapshot({ selectedBoxIds: ["b1", "gone"] })
  assert.equal(resolveMentionScope([], stale, { implicit }).empty, true)
  assert.equal(resolveMentionScope(["Selection"], stale, { implicit }).empty, true)
  assert.equal(resolveMentionScope(["Selection"], snapshot({ selectedBoxIds: [] }), { implicit }).empty, true)
  assert.equal(resolveMentionScope(["SpeechBubble"], snapshot({ activeBoxId: "gone" }), { implicit }).empty, true)
})
