import assert from "node:assert/strict"
import test from "node:test"
import { setupAiProviders } from "../src/controllers/ai-providers.js"
import { translate } from "../src/i18n.js"

function fakeElement(tag = "div") {
  const element = {
    tag,
    value: "",
    textContent: "",
    hidden: false,
    disabled: false,
    label: "",
    dataset: {},
    children: [],
    onclick: null,
    append(...nodes) { element.children.push(...nodes) },
    replaceChildren(...nodes) { element.children = [...nodes] },
    querySelector(selector) {
      if (selector === "optgroup[data-custom]") return element.children.find((child) => child.tag === "optgroup" && child.dataset.custom) ?? null
      return null
    },
    remove() { element.removed = true },
  }
  return element
}

function setup({ desktop = null } = {}) {
  const elements = new Map()
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, fakeElement())
    return elements.get(id)
  }
  globalThis.document = { createElement: (tag) => fakeElement(tag) }
  let changes = 0
  const controller = setupAiProviders({ byId, t: (key, params) => translate("vi", key, params), onChange: () => changes++, desktop })
  return { byId, controller, changes: () => changes }
}

test("without the desktop bridge ChatGPT sign-in explains it is desktop only", async () => {
  const { byId, controller } = setup()
  await controller.refreshChatGpt()
  assert.match(byId("chatgpt-account").textContent, /desktop/)
  assert.equal(byId("chatgpt-sign-in").hidden, true)
})

test("sign-in, model list, usage link and sign-out run through the desktop bridge only", async () => {
  let signedIn = false
  const opened = []
  const desktop = {
    chatgptStatus: async () => ({ signedIn, email: signedIn ? "a@example.com" : null, planUsage: signedIn, needsSignIn: false, pending: false }),
    chatgptSignIn: async () => { signedIn = true; return { signedIn: true, email: "a@example.com", planUsage: true, pending: false, firstPlanUse: true } },
    chatgptModels: async () => [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol" }],
    chatgptSignOut: async () => { signedIn = false; return { signedIn: false, revoked: false } },
    chatgptCancel: async () => true,
    openExternal: async (url) => { opened.push(url) },
  }
  const { byId, controller, changes } = setup({ desktop })
  await controller.refreshChatGpt()
  assert.match(byId("chatgpt-account").textContent, /Chưa đăng nhập/)
  await byId("chatgpt-sign-in").onclick()
  assert.match(byId("chatgpt-account").textContent, /Bạn đang dùng gói ChatGPT/)
  assert.equal(byId("chatgpt-model").children[0].value, "gpt-6.2-sol")
  assert.equal(byId("chatgpt-usage").hidden, false)
  byId("chatgpt-manage-usage").onclick()
  assert.deepEqual(opened, ["https://chatgpt.com/settings/usage"])
  await byId("chatgpt-sign-out").onclick()
  assert.match(byId("chatgpt-account").textContent, /chưa xác nhận được việc thu hồi/)
  assert.equal(changes(), 2)
})

test("a failed sign-in shows the localized text for its code", async () => {
  const desktop = {
    chatgptStatus: async () => ({ signedIn: false }),
    chatgptSignIn: async () => { throw new Error("CHATGPT_DENIED") },
  }
  const { byId } = setup({ desktop })
  await byId("chatgpt-sign-in").onclick()
  assert.match(byId("chatgpt-account").textContent, /từ chối/)
})
