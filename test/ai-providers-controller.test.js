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

test("a stale ChatGPT model list cannot repopulate the selector after sign-out", async () => {
  let resolveModels
  const models = new Promise((resolve) => { resolveModels = resolve })
  const { byId, controller } = setup({
    desktop: {
      chatgptStatus: async () => ({ signedIn: true, planUsage: true }),
      chatgptModels: () => models,
      chatgptSignIn: async () => {},
      chatgptSignOut: async () => ({ signedIn: false, revoked: true }),
    },
  })
  const refresh = controller.refreshChatGpt()
  await Promise.resolve()
  await byId("chatgpt-sign-out").onclick()
  resolveModels([{ slug: "gpt-visible", name: "GPT Visible" }])
  await refresh
  assert.deepEqual(byId("chatgpt-model").children, [])
})

test("a model no longer offered by the ChatGPT account is not restored", async () => {
  const { byId, controller } = setup({
    desktop: {
      chatgptStatus: async () => ({ signedIn: true, planUsage: true }),
      chatgptModels: async () => [{ slug: "gpt-visible", name: "GPT Visible" }],
      chatgptSignIn: async () => {},
    },
  })
  const selector = byId("chatgpt-model")
  selector.dataset.saved = "unlisted"
  await controller.refreshChatGpt()
  assert.deepEqual(selector.children.map((option) => option.value), ["gpt-visible"])
  assert.equal(selector.value, "gpt-visible")
})

test("a late status refresh cannot restore an account after a newer signed-out status", async () => {
  let firstStatus
  let calls = 0
  const { byId, controller } = setup({ desktop: {
    chatgptSignIn: async () => {},
    chatgptStatus: () => ++calls === 1 ? new Promise(resolve => { firstStatus = resolve }) : Promise.resolve({ signedIn: false }),
    chatgptModels: async () => [{ slug: "stale-model", name: "Stale" }],
  } })
  const first = controller.refreshChatGpt()
  await controller.refreshChatGpt()
  firstStatus({ signedIn: true, planUsage: true, email: "old@example.com" })
  await first
  assert.match(byId("chatgpt-account").textContent, /Chưa đăng nhập/)
  assert.equal(byId("chatgpt-model").children.length, 0)
})

test("a late model refresh cannot replace the newest account model list", async () => {
  let finish
  let started
  const waiting = new Promise(resolve => { started = resolve })
  let calls = 0
  const { byId, controller } = setup({ desktop: {
    chatgptSignIn: async () => {},
    chatgptStatus: async () => ({ signedIn: true, planUsage: true }),
    chatgptModels: () => ++calls === 1 ? new Promise(resolve => { finish = resolve; started() }) : Promise.resolve([{ slug: "new-model", name: "New" }]),
  } })
  const first = controller.refreshChatGpt()
  await waiting
  await controller.refreshChatGpt()
  finish([{ slug: "old-model", name: "Old" }])
  await first
  assert.equal(byId("chatgpt-model").value, "new-model")
})

test("refreshing while sign-in is pending still allows sign-in to finish", async () => {
  let finish
  const { byId, controller } = setup({ desktop: {
    chatgptSignIn: () => new Promise(resolve => { finish = resolve }),
    chatgptStatus: async () => ({ pending: true, signedIn: false }),
    chatgptModels: async () => [{ slug: "signed-in-model", name: "Model" }],
  } })
  const pending = byId("chatgpt-sign-in").onclick()
  await controller.refreshChatGpt()
  finish({ signedIn: true, planUsage: true, email: "current@example.com" })
  await pending
  assert.equal(byId("chatgpt-model").value, "signed-in-model")
  assert.equal(byId("chatgpt-sign-in").disabled, false)
})

test("an older failed model refresh cannot clear the newest successful models", async () => {
  let fail
  let started
  const waiting = new Promise(resolve => { started = resolve })
  let calls = 0
  const { byId, controller } = setup({ desktop: {
    chatgptSignIn: async () => {},
    chatgptStatus: async () => ({ signedIn: true, planUsage: true }),
    chatgptModels: () => ++calls === 1 ? new Promise((_, reject) => { fail = reject; started() }) : Promise.resolve([{ slug: "current-model", name: "Current" }]),
  } })
  const old = controller.refreshChatGpt()
  await waiting
  await controller.refreshChatGpt()
  fail(Error("CHATGPT_NETWORK"))
  await old
  assert.equal(byId("chatgpt-model").value, "current-model")
  assert.equal(byId("chatgpt-usage").hidden, false)
})

test("a pending status read cannot put the UI back into signing-in after sign-in completes", async () => {
  let finishSignIn
  let finishStatus
  const { byId, controller } = setup({ desktop: {
    chatgptSignIn: () => new Promise(resolve => { finishSignIn = resolve }),
    chatgptStatus: () => new Promise(resolve => { finishStatus = resolve }),
    chatgptModels: async () => [{ slug: "ready-model", name: "Ready" }],
  } })
  const signIn = byId("chatgpt-sign-in").onclick()
  const refresh = controller.refreshChatGpt()
  finishSignIn({ signedIn: true, planUsage: true })
  await signIn
  finishStatus({ pending: true, signedIn: false })
  await refresh
  assert.equal(byId("chatgpt-sign-in").disabled, false)
  assert.equal(byId("chatgpt-usage").hidden, false)
  assert.equal(byId("chatgpt-model").value, "ready-model")
})
