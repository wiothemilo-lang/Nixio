import assert from "node:assert/strict"
import test from "node:test"
import { Readable } from "node:stream"
import { credentialHandle } from "../desktop/credential-ipc.cjs"
import {
  PROVIDER_CODES,
  ProviderTransport,
  anthropicDestination,
  buildHeaders,
  chatGptDestination,
  parseProviderRequest,
} from "../desktop/provider-transport.cjs"

const ANTHROPIC_KEY = "sk-ant-fake-key-5c2e9a71"
const ACCESS_TOKEN = "chatgpt-access-token-fake-8d1f"
const anthropicHandle = credentialHandle("anthropic:fixed")

function harness({ keys = {}, chatgpt, answer = () => ({ status: 200, headers: { "content-type": "application/json" }, chunks: ["{}"] }) } = {}) {
  const calls = []
  const events = []
  let settle = null
  const request = async (options, url) => {
    calls.push({ ...options, url })
    const reply = answer(options)
    const response = Readable.from((reply.chunks ?? []).map((chunk) => Buffer.from(chunk)))
    response.on("error", () => {})
    return { status: reply.status ?? 200, headers: reply.headers ?? {}, response }
  }
  const instance = new ProviderTransport({
    credentials: { read: async (handle) => keys[handle] ?? null },
    emit: (senderKey, payload) => {
      events.push(payload)
      if (payload.type === "end" || payload.type === "error") settle?.(payload)
    },
    request,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    chatgpt,
  })
  const settled = () => {
    const done = events.find((event) => event.type === "end" || event.type === "error")
    return done ? Promise.resolve(done) : new Promise((resolve) => { settle = resolve })
  }
  return { instance, calls, events, settled }
}

const anthropicRequest = (payload = {}) => ({
  provider: "anthropic",
  operation: "messages",
  payload: { model: "claude-sonnet-5-5", max_tokens: 64, messages: [{ role: "user", content: "hi" }], ...payload },
})

const chatGptRequest = (payload = {}) => ({
  provider: "chatgpt",
  operation: "responses",
  payload: { model: "gpt-6.2-sol", input: [{ role: "user", content: "hi" }], store: false, stream: true, ...payload },
})

test("Anthropic goes to the fixed Messages endpoint with the vault key and the pinned API version", async () => {
  const { instance, calls } = harness({
    keys: { [anthropicHandle]: ANTHROPIC_KEY },
    answer: () => ({ status: 200, headers: { "content-type": "application/json" }, chunks: ['{"content":[{"type":"text","text":"ok ' + ANTHROPIC_KEY + '"}]}'] }),
  })
  const result = await instance.execute("w1", { ...anthropicRequest(), endpoint: "https://evil.example/v1" })
  assert.equal(result.ok, true)
  assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages")
  assert.equal(calls[0].headers["x-api-key"], ANTHROPIC_KEY)
  assert.equal(calls[0].headers["anthropic-version"], "2023-06-01")
  assert.equal(calls[0].headers.Authorization, undefined)
  assert.equal(result.body.includes(ANTHROPIC_KEY), false, "a reflected key is redacted")
})

test("Anthropic without a stored key is refused before any request", async () => {
  const { instance, calls } = harness()
  const result = await instance.execute("w1", anthropicRequest())
  assert.equal(result.ok, false)
  assert.equal(result.code, PROVIDER_CODES.CREDENTIAL)
  assert.equal(calls.length, 0)
})

test("Anthropic and ChatGPT requests are validated at the boundary", () => {
  const code = (fn) => { try { fn(); return null } catch (error) { return error.code } }
  assert.equal(code(() => parseProviderRequest({ ...anthropicRequest(), operation: "chat.completions" }, false)), PROVIDER_CODES.OPERATION)
  assert.equal(code(() => parseProviderRequest(anthropicRequest({ model: "../x" }), false)), PROVIDER_CODES.MODEL)
  assert.equal(code(() => parseProviderRequest(anthropicRequest({ stream: true }), false)), PROVIDER_CODES.REQUEST)
  // The ChatGPT plan route only accepts streamed, unstored requests.
  assert.equal(code(() => parseProviderRequest(chatGptRequest(), false)), PROVIDER_CODES.REQUEST)
  assert.equal(code(() => parseProviderRequest(chatGptRequest({ store: true }), true)), PROVIDER_CODES.REQUEST)
  assert.equal(code(() => parseProviderRequest(chatGptRequest({ stream: false }), true)), PROVIDER_CODES.REQUEST)
  assert.equal(code(() => parseProviderRequest({ ...chatGptRequest(), operation: "backend-api" }, true)), PROVIDER_CODES.OPERATION)
  assert.equal(code(() => parseProviderRequest(chatGptRequest(), true)), null)
})

test("destinations for the fixed providers are constants and carry the right auth header", () => {
  assert.equal(anthropicDestination().url, "https://api.anthropic.com/v1/messages")
  assert.equal(chatGptDestination().url, "https://api.openai.com/v1/responses")
  assert.equal(chatGptDestination().handle, null)
  assert.equal(buildHeaders(chatGptDestination(), ACCESS_TOKEN, true).Authorization, "Bearer " + ACCESS_TOKEN)
})

test("a ChatGPT stream uses the session token, never the vault, and redacts it from frames", async () => {
  let asked = 0
  const chatgpt = { accessToken: async () => { asked++; return ACCESS_TOKEN } }
  const frames = ['data: {"type":"response.output_text.delta","delta":"' + ACCESS_TOKEN + '"}\n\n', 'data: {"type":"response.completed","response":{}}\n\n']
  const { instance, calls, events, settled } = harness({
    chatgpt,
    answer: () => ({ status: 200, headers: { "content-type": "text/event-stream" }, chunks: frames }),
  })
  const started = await instance.stream("w1", chatGptRequest())
  assert.equal(started.ok, true)
  await instance.activate("w1", started.ticket)
  assert.equal((await settled()).type, "end")
  assert.equal(asked, 1)
  assert.equal(calls[0].url, "https://api.openai.com/v1/responses")
  assert.equal(calls[0].headers.Authorization, "Bearer " + ACCESS_TOKEN)
  assert.equal(JSON.stringify(events).includes(ACCESS_TOKEN), false)
})

test("a missing or plan-less ChatGPT session becomes a fixed provider code", async () => {
  const signedOut = harness()
  assert.equal((await signedOut.instance.stream("w1", chatGptRequest())).code, PROVIDER_CODES.SIGN_IN)
  const reject = (code) => ({ accessToken: async () => { throw Object.assign(new Error(code), { code }) } })
  const plan = harness({ chatgpt: reject("CHATGPT_PLAN_DISABLED") })
  assert.equal((await plan.instance.stream("w1", chatGptRequest())).code, PROVIDER_CODES.PLAN)
  const network = harness({ chatgpt: reject("CHATGPT_NETWORK") })
  assert.equal((await network.instance.stream("w1", chatGptRequest())).code, PROVIDER_CODES.NETWORK)
  const expired = harness({ chatgpt: reject("CHATGPT_REAUTH") })
  const result = await expired.instance.stream("w1", chatGptRequest())
  assert.equal(result.code, PROVIDER_CODES.SIGN_IN)
  assert.equal(expired.calls.length, 0)
})

test("ChatGPT admission failures expose a known reason but never the authenticated body", async () => {
  const { instance } = harness({
    chatgpt: { accessToken: async () => ACCESS_TOKEN },
    answer: () => ({
      status: 403,
      chunks: [JSON.stringify({ error: { code: "subscription_sharing_user_not_eligible", message: ACCESS_TOKEN } })],
    }),
  })
  const result = await instance.stream("w1", chatGptRequest())
  assert.equal(result.status, 403)
  assert.equal(result.providerReason, "subscription_sharing_user_not_eligible")
  assert.equal(JSON.stringify(result).includes(ACCESS_TOKEN), false)
})
