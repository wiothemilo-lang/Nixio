import assert from "node:assert/strict"
import test from "node:test"

function fakeElement(tag = "div") {
  const listeners = new Map()
  const element = {
    tagName: String(tag).toUpperCase(),
    children: [],
    listeners,
    textContent: "",
    value: "",
    disabled: false,
    hidden: false,
    className: "",
    files: [],
    append(...nodes) { element.children.push(...nodes) },
    replaceChildren(...nodes) { element.children = nodes },
    addEventListener(type, handler) { listeners.set(type, handler) },
    setAttribute(name, value) { element[name] = String(value) },
    focus() {},
    scrollIntoView() {},
    dispatch(type, event) { return listeners.get(type)?.(event) },
  }
  element.onclick = null
  return element
}

function installDom() {
  const elements = new Map()
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, fakeElement(id))
    return elements.get(id)
  }
  globalThis.document = { getElementById: byId, createElement: (tag) => fakeElement(tag) }
  globalThis.Option = class {
    constructor(text, value) {
      this.text = text
      this.value = value
    }
  }
  globalThis.location = { href: "https://example.test/index.html", origin: "https://example.test" }
  return byId
}

const catalog = {
  series: [{
    title: "Truyện A",
    chapters: [{ title: "Chương 1", pages: ["https://cdn.example.test/a/1.png"] }],
  }],
}

test("importing a catalog clears the search that hid the previous one", async () => {
  const byId = installDom()
  const { setupLibrary } = await import("../src/library.js")
  setupLibrary(async () => {})

  // The user searched the old catalogue and kept typing nothing since.
  byId("catalog-search").value = "abc"
  const file = { text: async () => JSON.stringify(catalog) }
  await byId("catalog-file").dispatch("change", { target: { files: [file], value: "" } })

  assert.equal(byId("library-status").textContent, "Đã nhập 1 truyện.")
  assert.equal(byId("catalog-search").value, "", "a filter for the old catalogue must not survive the import")
  const results = byId("catalog-results").children
  assert.equal(results.length, 1)
  assert.equal(results[0].textContent, "Truyện A")
  // The single imported series is selected, so its chapters are ready to use.
  assert.equal(byId("chapter-select").children.length, 1)
  assert.equal(byId("chapter-select").disabled, false)
  assert.equal(byId("read-chapter").disabled, false)
})

test("a search typed after the import still filters the new catalog", async () => {
  const byId = installDom()
  const { setupLibrary } = await import("../src/library.js")
  setupLibrary(async () => {})

  const file = { text: async () => JSON.stringify(catalog) }
  await byId("catalog-file").dispatch("change", { target: { files: [file], value: "" } })

  byId("catalog-search").value = "không có truyện này"
  byId("catalog-search").dispatch("input", {})
  const results = byId("catalog-results").children
  assert.equal(results.length, 1)
  assert.equal(results[0].textContent, "Không tìm thấy truyện.")
})

test("a chapter downloaded for one project is never imported into a different project", async (t) => {
  const byId = installDom()
  const { setupLibrary } = await import("../src/library.js")
  let target = "first-project"
  const imported = []
  setupLibrary(async (files) => { imported.push(files) }, { getImportTarget: () => target })
  byId("chapter-select").value = "0"
  await byId("catalog-file").dispatch("change", {
    target: { files: [{ text: async () => JSON.stringify(catalog) }], value: "" },
  })
  const previousFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = previousFetch })
  let finish
  globalThis.fetch = async () => new Promise((resolve) => { finish = resolve })
  const pending = byId("import-chapter").onclick()
  target = "second-project"
  finish(new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }))
  await pending
  assert.equal(imported.length, 0)
  assert.equal(byId("import-chapter").disabled, false)
})

test("a slower previous catalog read cannot overwrite the latest file selection", async () => {
  const byId = installDom()
  const { setupLibrary } = await import("../src/library.js")
  setupLibrary(async () => {})
  let finishFirst
  const first = byId("catalog-file").dispatch("change", {
    target: { files: [{ text: () => new Promise((resolve) => { finishFirst = resolve }) }], value: "" },
  })
  const newer = { series: [{ ...catalog.series[0], title: "Truyện mới" }] }
  await byId("catalog-file").dispatch("change", {
    target: { files: [{ text: async () => JSON.stringify(newer) }], value: "" },
  })
  finishFirst(JSON.stringify(catalog))
  await first
  assert.equal(byId("catalog-results").children[0].textContent, "Truyện mới")
})

test("a chapter still imports normally when its target project remains active", async (t) => {
  const byId = installDom()
  const { setupLibrary } = await import("../src/library.js")
  const imported = []
  setupLibrary(async (files, options) => { imported.push({ files, options }) }, { getImportTarget: () => "project" })
  byId("chapter-select").value = "0"
  await byId("catalog-file").dispatch("change", {
    target: { files: [{ text: async () => JSON.stringify(catalog) }], value: "" },
  })
  const previousFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = previousFetch })
  globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } })
  await byId("import-chapter").onclick()
  assert.equal(imported.length, 1)
  assert.equal(imported[0].files.length, 1)
  assert.equal(imported[0].options.target, "project")
  assert.equal(byId("import-chapter").disabled, false)
})

test("a stale catalog failure cannot overwrite the newer result or clear its file input", async () => {
  const byId = installDom()
  const { setupLibrary } = await import("../src/library.js")
  setupLibrary(async () => {})
  let failFirst
  const oldTarget = { files: [{ text: () => new Promise((_resolve, reject) => { failFirst = reject }) }], value: "old.json" }
  const first = byId("catalog-file").dispatch("change", { target: oldTarget })
  await byId("catalog-file").dispatch("change", {
    target: { files: [{ text: async () => JSON.stringify(catalog) }], value: "new.json" },
  })
  failFirst(new Error("old file read failed"))
  await first
  assert.equal(byId("library-status").textContent, "Đã nhập 1 truyện.")
  assert.equal(oldTarget.value, "old.json")
  assert.equal(byId("catalog-search").disabled, false)
})
