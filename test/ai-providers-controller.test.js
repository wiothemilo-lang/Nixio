import assert from "node:assert/strict"
import test from "node:test"
import { CUSTOM_PRESET_PREFIX, PROVIDER_CONFIG_EXAMPLE, setupAiProviders } from "../src/controllers/ai-providers.js"
import { PROVIDER_CONFIG_STORAGE_KEY } from "../src/custom-providers.js"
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

function setup({ desktop = null, stored = null } = {}) {
  const elements = new Map()
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, fakeElement())
    return elements.get(id)
  }
  const map = new Map(stored ? [[PROVIDER_CONFIG_STORAGE_KEY, stored]] : [])
  const storage = { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), removeItem: (key) => map.delete(key) }
  globalThis.document = { createElement: (tag) => fakeElement(tag) }
  let changes = 0
  const controller = setupAiProviders({ byId, t: (key, params) => translate("vi", key, params), onChange: () => changes++, desktop, storage })
  return { byId, map, controller, changes: () => changes }
}

test("a valid provider config adds a custom preset group and selects its default model", () => {
  const { byId, map, controller } = setup()
  byId("provider-config-example").onclick()
  assert.equal(byId("provider-config").value, PROVIDER_CONFIG_EXAMPLE)
  const model = controller.applyProviderConfig()
  assert.equal(model.ref, "openrouter/deepseek/deepseek-v4.1-flash")
  assert.equal(map.get(PROVIDER_CONFIG_STORAGE_KEY), PROVIDER_CONFIG_EXAMPLE)
  const group = byId("llm-preset").children.find((child) => child.tag === "optgroup")
  assert.equal(group.children.length, 3)
  assert.equal(group.children[0].value, CUSTOM_PRESET_PREFIX + "openrouter/deepseek/deepseek-v4.1-flash")
  assert.equal(controller.customModel(group.children[2].value).baseUrl, "http://localhost:11434/v1")
  assert.equal(controller.customModel("ollama"), null)
  assert.match(byId("provider-config-status").textContent, /2 nhà cung cấp, 3 model/)
})

test("a config with a key is refused with a localized message and is not stored", () => {
  const { byId, map, controller } = setup()
  byId("provider-config").value = JSON.stringify({ provider: { a: { options: { baseURL: "https://x.example", apiKey: "sk-1" }, models: { m: {} } } } })
  assert.equal(controller.applyProviderConfig(), null)
  assert.equal(map.has(PROVIDER_CONFIG_STORAGE_KEY), false)
  assert.equal(byId("provider-config-status").dataset.error, "true")
  assert.match(byId("provider-config-status").textContent, /không lưu khóa/)
  assert.equal(byId("provider-config-status").textContent.includes("sk-1"), false)
})

test("a stored config is restored on startup", () => {
  const { byId } = setup({ stored: PROVIDER_CONFIG_EXAMPLE })
  assert.equal(byId("provider-config").value, PROVIDER_CONFIG_EXAMPLE)
  assert.equal(byId("llm-preset").children.length, 1)
})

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
