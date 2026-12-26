import assert from "node:assert/strict"
import test from "node:test"
import { readProject, writeProject } from "../src/project.js"
import { setupDialogs } from "../src/controllers/dialogs.js"
import { createTranslator } from "../src/i18n.js"
import { lintStyleGuide, normalizeStyleGuide, styleGuideFieldIds, styleGuideFields, styleGuidePrompt } from "../src/style-guide.js"
import { boxTextStamp } from "../src/qa-review.js"
import { translationNotes, translationSignature } from "../src/translation.js"
import { createAgentTools } from "../src/agent-tools.js"

const guide = {
  register: "formal",
  pronouns: "Nhân vật chính xưng tớ/cậu",
  quotes: "curly",
  casing: "sentence",
  sfx: "translate",
  notes: "Không dùng từ lóng hiện đại",
}

test("normalizeStyleGuide canonicalizes known fields and drops the rest", () => {
  assert.equal(normalizeStyleGuide(null), null)
  assert.equal(normalizeStyleGuide(""), null)
  assert.equal(normalizeStyleGuide({}), null)
  assert.equal(normalizeStyleGuide("not json"), null)
  assert.equal(normalizeStyleGuide({ register: "bogus", pronouns: "  " }), null)
  assert.deepEqual(
    normalizeStyleGuide({ ...guide, unknown: "x", quotes: "curly", pronouns: "  a   b  " }),
    { ...guide, pronouns: "a b" },
  )
  assert.equal(normalizeStyleGuide(JSON.stringify(guide)).register, "formal")
})

test("normalizeStyleGuide strict mode rejects malformed guides for file validation", () => {
  assert.throws(() => normalizeStyleGuide({ register: "bogus" }, { strict: true }))
  assert.throws(() => normalizeStyleGuide({ pronouns: 42 }, { strict: true }))
  assert.throws(() => normalizeStyleGuide("[1,2]", { strict: true }))
  assert.equal(normalizeStyleGuide({}, { strict: true }), null)
})

test("normalizeStyleGuide clips text fields to their bounds", () => {
  const clean = normalizeStyleGuide({ pronouns: "x".repeat(900), notes: "y".repeat(5000) })
  assert.equal(clean.pronouns.length, 401) // 400 chars + ellipsis
  assert.equal(clean.notes.length, 1201)
})

test("styleGuidePrompt is bounded, deterministic and empty without a guide", () => {
  assert.equal(styleGuidePrompt(null), "")
  assert.equal(styleGuidePrompt({}), "")
  const prompt = styleGuidePrompt(guide)
  assert.match(prompt, /Quy tắc phong cách dịch của dự án/)
  assert.match(prompt, /Giọng điệu: Giọng điệu trang trọng/)
  assert.match(prompt, /Xưng hô và đại từ: Nhân vật chính xưng tớ\/cậu/)
  assert.match(prompt, /Dấu ngoặc kép: Dùng dấu ngoặc kép cong/)
  assert.match(prompt, /Cách viết hoa: Chỉ viết hoa/)
  assert.match(prompt, /Âm thanh \/ SFX: Luôn dịch/)
  assert.match(prompt, /Ghi chú: Không dùng từ lóng/)
  assert.equal(styleGuidePrompt(guide), prompt)
  assert.equal(styleGuidePrompt({ notes: "n".repeat(5000) }).length < 1600, true)
  // Field order in the prompt follows styleGuideFields, not input key order.
  const reordered = styleGuidePrompt({ notes: "ghi chú", register: "casual" })
  assert.ok(reordered.indexOf("Giọng điệu") < reordered.indexOf("Ghi chú"))
})

test("translationNotes injects the compiled guide so signatures track it", () => {
  const plain = translationNotes({ notes: "n", skillPrompt: "", styleGuide: null })
  assert.equal(plain, "n")
  const withGuide = translationNotes({ notes: "n", skillPrompt: "", styleGuide: guide })
  assert.match(withGuide, /^n\n\nQuy tắc phong cách/)
  const base = { source: "Japanese", target: "Vietnamese", notes: "n", direction: "rtl", model: "auto", glossary: "" }
  assert.notEqual(translationSignature({ ...base, styleGuide: guide }), translationSignature(base))
})

test("project file round-trips the style guide and stays backwards compatible", async () => {
  const base = {
    pages: [{
      file: new File([Uint8Array.of(1)], "trang.png"),
      name: "trang.png",
      boxes: [],
      unplaced: [],
    }],
    queue: [],
    settings: {
      "script-text": "", direction: "rtl", "gemini-model": "auto",
      "source-language": "Japanese", "target-language": "Vietnamese",
      "translation-notes": "", "translation-glossary": "",
    },
    currentPage: 0,
    fit: true,
  }
  const opened = await readProject(writeProject({ ...base, styleGuide: guide }))
  assert.deepEqual(opened.styleGuide, guide)
  const legacy = await readProject(writeProject(base))
  assert.equal(legacy.styleGuide, undefined)
  assert.throws(() => writeProject({ ...base, styleGuide: { register: "bogus" } }))
})

const lintPages = (texts) => [{
  name: "trang-1.png",
  boxes: texts.map((text, i) => ({ id: "b" + (i + 1), text })),
}]

test("lintStyleGuide reports quote, casing and SFX violations with page and box", () => {
  const qa = lintStyleGuide(lintPages([
    'Cô ấy nói "đi ngay".',       // straight quotes vs curly rule
    "ĐỪNG ĐI VỘI QUÁ!",          // all-caps words vs sentence casing
    "BÙm!!!",                    // SFX left in place vs translate rule
    "Câu bình thường, ổn.",      // clean
  ]), { quotes: "curly", casing: "sentence", sfx: "translate" })
  assert.equal(qa.total, 3)
  assert.equal(qa.byType.quote_style, 1)
  assert.equal(qa.byType.casing, 1)
  assert.equal(qa.byType.sfx, 1)
  for (const issue of qa.issues) {
    assert.equal(issue.pageIndex, 1)
    assert.equal(issue.pageName, "trang-1.png")
    assert.equal(issue.severity, "warning")
  }
  assert.deepEqual(qa.issues.map((i) => i.boxId), ["b1", "b2", "b3"])
})

test("lintStyleGuide bounds issue snippets for very long box text", () => {
  const long = 'Cô ấy nói "đi ngay". ' + "từ ".repeat(100)
  const qa = lintStyleGuide(lintPages([long]), { quotes: "curly" })
  assert.equal(qa.byType.quote_style, 1)
  const issue = qa.issues.find((i) => i.type === "quote_style")
  assert.ok(issue.snippet.length <= 45, `snippet length ${issue.snippet.length}`)
  assert.ok(issue.snippet.endsWith("…"))
})

test("lintStyleGuide respects keep policy, title casing and empty guides", () => {
  const pages = lintPages(["BÙM!", "Đi nào!"])
  assert.equal(lintStyleGuide(pages, { sfx: "keep" }).total, 0)
  assert.equal(lintStyleGuide(pages, null).total, 0)
  const title = lintStyleGuide(lintPages(["đi nào ngay", "Đi Nào Ngay"]), { casing: "title" })
  assert.equal(title.byType.casing, 1)
  assert.equal(title.issues[0].boxId, "b1")
  const drop = lintStyleGuide(lintPages(["RẦM!", "Đi thôi!"]), { sfx: "drop" })
  assert.equal(drop.byType.sfx, 1)
  assert.equal(drop.issues[0].boxId, "b1")
})

test("check_style_guide tool lints pages 0-token and reports when no guide exists", async () => {
  const state = {
    pages: [{
      id: "p1",
      name: "trang-1.png",
      boxes: [{ id: "b1", text: "BÙM!!!" }],
      unplaced: [],
    }],
    queue: [],
    presets: [],
  }
  const tools = createAgentTools({
    state,
    byId: () => ({ value: "" }),
    selectedPage: () => state.pages[0],
    selectedIndex: () => 0,
    selectPage: () => {},
    checkpoint: () => {},
    render: () => {},
    readTranslationSettings: () => ({ styleGuide: { sfx: "translate", quotes: "curly" } }),
  })
  const result = await tools.execute("check_style_guide", {})
  assert.equal(result.ok, true)
  assert.equal(result.data.active, true)
  assert.equal(result.data.total, 1)
  assert.equal(result.data.issues[0].boxId, "b1")
  const scoped = await tools.execute("check_style_guide", { pageIndex: 1 })
  assert.equal(scoped.data.total, 1)

  const empty = createAgentTools({
    state,
    byId: () => ({ value: "" }),
    selectedPage: () => state.pages[0],
    selectedIndex: () => 0,
    selectPage: () => {},
    checkpoint: () => {},
    render: () => {},
    readTranslationSettings: () => ({}),
  })
  const inactive = await empty.execute("check_style_guide", {})
  assert.equal(inactive.data.active, false)
  assert.equal(inactive.data.total, 0)
})

test("styleGuideFields covers the documented guide dimensions", () => {
  assert.deepEqual(styleGuideFieldIds, ["register", "pronouns", "quotes", "casing", "sfx", "notes"])
  for (const id of styleGuideFieldIds) {
    assert.ok(styleGuideFields.some((field) => field.id === id))
  }
})

test("style-guide findings carry the identity the triage board stores its decisions against", () => {
  const qa = lintStyleGuide([{
    id: "p1", name: "trang-1.png",
    boxes: [{ id: "b1", text: "Câu ổn." }, { id: "b2", text: 'Cô ấy nói "đi ngay".' }],
  }], { quotes: "curly" })
  const [issue] = qa.issues
  assert.equal(issue.boxIndex, 1, "the row can send the user back to its box")
  assert.equal(issue.id, "1:1:quote_style")
  assert.equal(issue.boxStamp, boxTextStamp('Cô ấy nói "đi ngay".'))
  assert.equal(issue.boxStamp.length, 8)
})

// --- Dialog rendering harness ---------------------------------------------------------------------
// The style-guide dialog builds its controls through the global document and Option, so these tests
// install a small fake DOM whose byId lookup returns the very controls the dialog created: assigning
// an id registers the node, which is what lets a re-render be observed through byId.
function installDialogDom() {
  const registry = new Map()
  const documentRef = {
    activeElement: null,
    createElement(tag) {
      const node = {
        tagName: tag.toUpperCase(),
        children: [],
        className: "",
        textContent: "",
        value: "",
        placeholder: "",
        rows: 0,
        maxLength: 0,
        type: "",
        open: false,
        onclick: null,
        oninput: null,
        onchange: null,
        append(...nodes) { node.children.push(...nodes) },
        replaceChildren(...nodes) { node.children = [...nodes] },
        showModal() { node.open = true },
        close() { node.open = false },
        focus() { documentRef.activeElement = node },
        select() {},
        scrollIntoView() {},
        setAttribute() {},
        removeAttribute() {},
      }
      Object.defineProperty(node, "id", {
        get() { return node._id ?? "" },
        set(value) { node._id = value; registry.set(value, node) },
      })
      return node
    },
  }
  class FakeOption {
    constructor(text, value) {
      this.text = text
      this.value = value
      this.textContent = text
    }
  }
  globalThis.document = documentRef
  globalThis.Option = FakeOption
  const byId = (id) => {
    if (!registry.has(id)) {
      const node = documentRef.createElement("div")
      node._id = id
      registry.set(id, node)
    }
    return registry.get(id)
  }
  return { byId, documentRef }
}

// Mimics main.js: one live t closure over the active locale, so a switch changes what the same t
// returns and the panels redraw through their refresh entry points.
function liveTranslator(initial) {
  let locale = initial
  const translators = new Map()
  return {
    t: (key, params) => {
      if (!translators.has(locale)) translators.set(locale, createTranslator(locale))
      return translators.get(locale).t(key, params)
    },
    setLocale(next) { locale = next },
  }
}

function dialogArgs(byId, state, overrides = {}) {
  return {
    state,
    byId,
    status() {},
    checkpoint() {},
    render() {},
    selectPage() {},
    selectBox() {},
    listButton: (label, onClick) => ({ label, onClick }),
    projectBusy: () => false,
    commitLiveForm() {},
    editorSnapshot: () => null,
    ...overrides,
  }
}

const fieldTitle = (byId, index) => byId("style-guide-fields").children[index].children[0].textContent
const fieldControl = (byId, index) => byId("style-guide-fields").children[index].children[1]

test("the style-guide dialog renders its field labels, options and placeholders in the active locale", () => {
  for (const [locale, register, pronouns, natural, defaultOption, pronounsPlaceholder] of [
    ["en", "Tone / style", "Pronouns & forms of address", "Natural, everyday", "Default", "E.g. the protagonist uses “I”, the villain uses “thou”…"],
    ["ja", "口調・文体", "一人称・呼び方", "自然で日常的", "既定", "例: 主人公は「僕」、敵役は「貴様」…"],
  ]) {
    const { byId } = installDialogDom()
    const translator = liveTranslator(locale)
    setupDialogs({ ...dialogArgs(byId, { styleGuide: null, pages: [] }), t: translator.t })

    assert.equal(fieldTitle(byId, 0), register, `${locale} register label`)
    assert.equal(fieldTitle(byId, 1), pronouns, `${locale} pronouns label`)
    const registerSelect = fieldControl(byId, 0)
    assert.equal(registerSelect.children[0].text, defaultOption, `${locale} default option`)
    assert.equal(registerSelect.children[1].text, natural, `${locale} first register option`)
    assert.equal(registerSelect.children[1].value, "natural", "the stored enum value is never translated")
    assert.equal(fieldControl(byId, 1).placeholder, pronounsPlaceholder, `${locale} pronouns placeholder`)
  }
})

test("a locale switch re-renders the style-guide labels and keeps drafts, focus and prompt wording", () => {
  const { byId, documentRef } = installDialogDom()
  const translator = liveTranslator("vi")
  const state = { styleGuide: null, pages: [] }
  const api = setupDialogs({ ...dialogArgs(byId, state), t: translator.t })
  assert.equal(fieldTitle(byId, 0), "Giọng điệu / văn phong")

  // The user picks a register and types a draft before switching the interface language.
  byId("sg-register").value = "formal"
  byId("sg-pronouns").value = "Nhân vật chính xưng tớ"
  byId("sg-pronouns").focus()
  const promptBefore = styleGuidePrompt({ register: "formal", pronouns: "Nhân vật chính xưng tớ" })

  translator.setLocale("en")
  api.refreshStyleGuide()
  assert.equal(fieldTitle(byId, 0), "Tone / style")
  assert.equal(fieldControl(byId, 0).children[2].text, "Formal, respectful")
  assert.equal(byId("sg-register").value, "formal", "the selection survives the re-render")
  assert.equal(byId("sg-pronouns").value, "Nhân vật chính xưng tớ", "the typed draft survives")
  assert.equal(documentRef.activeElement, byId("sg-pronouns"), "focus returns to the same field")

  translator.setLocale("ja")
  api.refreshStyleGuide()
  assert.equal(fieldTitle(byId, 0), "口調・文体")
  assert.equal(byId("sg-register").value, "formal")
  assert.equal(byId("sg-pronouns").value, "Nhân vật chính xưng tớ")
  assert.equal(documentRef.activeElement, byId("sg-pronouns"))

  // Neither the stored enum values nor the prompt wording follow the interface language.
  assert.deepEqual({ register: byId("sg-register").value }, { register: "formal" })
  assert.equal(styleGuidePrompt({ register: "formal", pronouns: "Nhân vật chính xưng tớ" }), promptBefore)
  assert.match(promptBefore, /Giọng điệu trang trọng/)
})

test("saving and reopening the style-guide dialog preserves the guide data", () => {
  const { byId } = installDialogDom()
  const translator = liveTranslator("en")
  const state = { styleGuide: null, pages: [] }
  const checkpoints = []
  const api = setupDialogs({
    ...dialogArgs(byId, state),
    t: translator.t,
    checkpoint: (snapshot, meta) => checkpoints.push(meta),
    editorSnapshot: () => ({ before: true }),
  })

  api.openStyleGuide()
  assert.equal(byId("style-guide-dialog").open, true)
  byId("sg-register").value = "casual"
  byId("sg-notes").value = "No modern slang"
  byId("save-style-guide").onclick()

  assert.deepEqual(state.styleGuide, { register: "casual", notes: "No modern slang" })
  assert.equal(byId("style-guide-dialog").open, false)
  assert.equal(checkpoints.length, 1)
  assert.equal(checkpoints[0].kind, "settings")

  api.openStyleGuide()
  assert.equal(byId("sg-register").value, "casual", "the stored enum value fills the form untranslated")
  assert.equal(byId("sg-notes").value, "No modern slang")
})

