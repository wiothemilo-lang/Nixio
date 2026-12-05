import assert from "node:assert/strict"
import test from "node:test"
import http from "node:http"
import { generateKeyPairSync, createSign, createHash } from "node:crypto"
import {
  AUTHORIZE_URL,
  CHATGPT_CODES,
  ChatGptAuth,
  REGISTRATION_CLIENT_ID,
  SCOPES,
  TOKEN_URL,
  pkcePair,
  sanitizeChatGptError,
} from "../desktop/chatgpt-auth.cjs"

const ISSUER = "https://auth.openai.com"
const CLIENT_ID = "client_issued_123"
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }
const NOW = Date.UTC(2026, 11, 1)

function signJwt(claims, { kid = "k1", key = privateKey } = {}) {
  const enc = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const head = enc({ alg: "RS256", kid, typ: "JWT" }) + "." + enc(claims)
  const signer = createSign("RSA-SHA256")
  signer.update(head)
  return head + "." + signer.sign(key).toString("base64url")
}

function memoryStore() {
  const map = new Map()
  return {
    map,
    async read(handle) { return map.get(handle) ?? null },
    async save(handle, value) { map.set(handle, value) },
    async remove(handle) { return map.delete(handle) },
  }
}

function jsonResponse(status, body) {
  return new Response(body === undefined ? "" : JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

// A fake OpenAI: discovery, JWKS, token endpoint (code + refresh), revocation and model list.
function fakeOpenAi({ scope = SCOPES, refreshError = null, refreshScope = scope, idClaims = {}, revokeStatus = 200 } = {}) {
  const calls = []
  let nonce = null
  const fetch = async (url, init = {}) => {
    const body = init.body ? Object.fromEntries(new URLSearchParams(init.body)) : null
    calls.push({ url, method: init.method ?? "GET", body, headers: init.headers ?? {}, redirect: init.redirect })
    if (url === ISSUER + "/.well-known/openid-configuration") {
      return jsonResponse(200, { issuer: ISSUER, jwks_uri: ISSUER + "/.well-known/jwks.json", revocation_endpoint: ISSUER + "/oauth/revoke" })
    }
    if (url === ISSUER + "/.well-known/jwks.json") return jsonResponse(200, { keys: [jwk] })
    if (url === ISSUER + "/oauth/revoke") return jsonResponse(revokeStatus)
    if (url === TOKEN_URL && body.grant_type === "authorization_code") {
      return jsonResponse(200, {
        access_token: "access-1",
        refresh_token: "refresh-1",
        id_token: signJwt({ iss: ISSUER, aud: CLIENT_ID, sub: "user-1", email: "a@example.com", nonce, exp: NOW / 1000 + 3600, ...idClaims }),
        token_type: "Bearer",
        expires_in: 3600,
        scope,
      })
    }
    if (url === TOKEN_URL && body.grant_type === "refresh_token") {
      if (refreshError) return jsonResponse(400, { error: refreshError })
      return jsonResponse(200, { access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600, scope: refreshScope })
    }
    if (url === "https://api.openai.com/v1/models") {
      return jsonResponse(200, { models: [
        { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", visibility: "list" },
        { slug: "hidden-model", display_name: "Hidden", visibility: "hide" },
        { slug: "bad slug/..", display_name: "Bad", visibility: "list" },
      ] })
    }
    return jsonResponse(404, {})
  }
  return { calls, fetch, setNonce(value) { nonce = value } }
}

// Plays the browser: reads the authorize URL, then calls the loopback callback.
function browser(openai, { query = {}, mutate } = {}) {
  const opened = []
  const openExternal = async (url) => {
    const parsed = new URL(url)
    opened.push(parsed)
    openai.setNonce(parsed.searchParams.get("nonce"))
    const redirect = new URL(parsed.searchParams.get("redirect_uri"))
    const params = { code: "code-1", state: parsed.searchParams.get("state"), client_id: CLIENT_ID, ...query }
    for (const [key, value] of Object.entries(params)) if (value !== undefined) redirect.searchParams.set(key, value)
    mutate?.(redirect)
    setImmediate(() => http.get(redirect, (res) => res.resume()).on("error", () => {}))
  }
  return { opened, openExternal }
}

function auth(openai, store, opener, options = {}) {
  return new ChatGptAuth({ store, openExternal: opener.openExternal, fetch: openai.fetch, now: () => NOW, preferredPort: 0, retryDelayMs: 1, ...options })
}

test("PKCE uses an S256 challenge of the verifier without padding", () => {
  const { verifier, challenge } = pkcePair()
  assert.equal(challenge, createHash("sha256").update(verifier).digest("base64url"))
  assert.equal(challenge.includes("="), false)
})

test("first sign-in registers dynamically, validates the ID token and stores tokens only in main", async () => {
  const openai = fakeOpenAi()
  const store = memoryStore()
  const opener = browser(openai)
  const status = await auth(openai, store, opener).signIn()

  const url = opener.opened[0]
  assert.equal(url.origin + url.pathname, AUTHORIZE_URL)
  assert.equal(url.searchParams.get("client_id"), REGISTRATION_CLIENT_ID)
  assert.equal(url.searchParams.get("agent_name_hint"), "Nixio")
  assert.match(url.searchParams.get("ext_agent_host_id"), /^urn:uuid:[0-9a-f-]{36}$/)
  assert.equal(url.searchParams.get("scope"), SCOPES)
  assert.equal(url.searchParams.get("resource"), "https://api.openai.com/v1")
  assert.equal(url.searchParams.get("code_challenge_method"), "S256")
  assert.match(url.searchParams.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)

  const exchange = openai.calls.find((call) => call.url === TOKEN_URL)
  assert.equal(exchange.body.client_id, CLIENT_ID, "the issued client, not the registration entrypoint, exchanges the code")
  assert.equal(exchange.body.redirect_uri, url.searchParams.get("redirect_uri"))
  assert.equal(exchange.body.resource, "https://api.openai.com/v1")
  assert.equal(createHash("sha256").update(exchange.body.code_verifier).digest("base64url"), url.searchParams.get("code_challenge"))
  assert.equal(openai.calls.every((call) => call.redirect === "error"), true)

  assert.deepEqual(status, { signedIn: true, email: "a@example.com", planUsage: true, needsSignIn: false, pending: false, firstPlanUse: true })
  assert.equal(JSON.stringify(status).includes("access-1"), false)
  const record = JSON.parse(store.map.get("chatgpt-session"))
  assert.equal(record.client_id, CLIENT_ID)
  assert.equal(record.subject, "user-1")
  assert.equal(record.ext_agent_host_id, undefined, "the host ID lives in its own record")
  assert.equal(store.map.get("chatgpt-host"), url.searchParams.get("ext_agent_host_id"))
})

test("a reauthorization reuses the issued client, the host ID and the ID-token hint", async () => {
  const openai = fakeOpenAi()
  const store = memoryStore()
  await auth(openai, store, browser(openai)).signIn()
  const hostId = store.map.get("chatgpt-host")
  const second = browser(openai, { query: { client_id: undefined } })
  const status = await auth(openai, store, second).signIn()
  const url = second.opened[0]
  assert.equal(url.searchParams.get("client_id"), CLIENT_ID)
  assert.equal(url.searchParams.has("agent_name_hint"), false)
  assert.equal(url.searchParams.get("ext_agent_host_id"), hostId)
  assert.ok(url.searchParams.get("id_token_hint"))
  assert.equal(url.searchParams.get("login_hint"), "a@example.com")
  assert.equal(status.firstPlanUse, false, "the welcome is shown once")
})

test("a callback for another attempt is ignored and a declined consent stops the attempt", async () => {
  const openai = fakeOpenAi()
  const store = memoryStore()
  const strayThenDenied = {
    opened: [],
    async openExternal(url) {
      const parsed = new URL(url)
      const redirect = new URL(parsed.searchParams.get("redirect_uri"))
      const stray = new URL(redirect)
      stray.searchParams.set("state", "forged")
      stray.searchParams.set("code", "stolen")
      await new Promise((resolve) => http.get(stray, (res) => { assert.equal(res.statusCode, 400); res.resume(); resolve() }))
      redirect.searchParams.set("state", parsed.searchParams.get("state"))
      redirect.searchParams.set("error", "access_denied")
      http.get(redirect, (res) => res.resume())
    },
  }
  await assert.rejects(auth(openai, store, strayThenDenied).signIn(), { code: CHATGPT_CODES.DENIED })
  assert.equal(openai.calls.some((call) => call.url === TOKEN_URL), false, "no code is exchanged")
  assert.equal(store.map.has("chatgpt-session"), false)
})

test("an ID token with a wrong nonce, audience or signature is refused", async () => {
  for (const idClaims of [{ nonce: "other" }, { aud: "someone-else" }, { iss: "https://evil.example" }, { exp: NOW / 1000 - 3600 }]) {
    const openai = fakeOpenAi({ idClaims })
    const store = memoryStore()
    await assert.rejects(auth(openai, store, browser(openai)).signIn(), { code: CHATGPT_CODES.ID_TOKEN })
    assert.equal(store.map.has("chatgpt-session"), false)
  }
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
  const openai = fakeOpenAi()
  const verifier = auth(openai, memoryStore(), browser(openai))
  const forged = signJwt({ iss: ISSUER, aud: CLIENT_ID, sub: "x", exp: NOW / 1000 + 60 }, { key: other })
  await assert.rejects(verifier.verifyIdToken(forged, { clientId: CLIENT_ID }), { code: CHATGPT_CODES.ID_TOKEN })
  const none = Buffer.from('{"alg":"none"}').toString("base64url") + "." + Buffer.from('{"sub":"x"}').toString("base64url") + "."
  await assert.rejects(verifier.verifyIdToken(none, { clientId: CLIENT_ID }), { code: CHATGPT_CODES.ID_TOKEN })
})

test("a grant without ChatGPT plan scope keeps the sign-in but refuses inference", async () => {
  const openai = fakeOpenAi({ scope: "openid profile email offline_access" })
  const store = memoryStore()
  const instance = auth(openai, store, browser(openai))
  const status = await instance.signIn()
  assert.equal(status.signedIn, true)
  assert.equal(status.planUsage, false)
  await assert.rejects(instance.accessToken(), { code: CHATGPT_CODES.PLAN_DISABLED })
  // Enabling it later asks for consent again with the saved client.
  const again = browser(openai, { query: { client_id: undefined } })
  await auth(openai, store, again).signIn()
  assert.equal(again.opened[0].searchParams.get("prompt"), "consent")
})

test("tokens refresh near expiry, once, with rotation; an unusable refresh token asks for sign-in", async () => {
  const openai = fakeOpenAi()
  const store = memoryStore()
  let now = NOW
  const instance = auth(openai, store, browser(openai), { now: () => now })
  await instance.signIn()
  assert.equal(await instance.accessToken(), "access-1")
  now += 58 * 60 * 1000
  const [a, b] = await Promise.all([instance.accessToken(), instance.accessToken()])
  assert.deepEqual([a, b], ["access-2", "access-2"])
  const refreshes = openai.calls.filter((call) => call.body?.grant_type === "refresh_token")
  assert.equal(refreshes.length, 1, "concurrent callers share one refresh")
  assert.deepEqual(
    { client_id: refreshes[0].body.client_id, refresh_token: refreshes[0].body.refresh_token, resource: refreshes[0].body.resource, scope: refreshes[0].body.scope },
    { client_id: CLIENT_ID, refresh_token: "refresh-1", resource: "https://api.openai.com/v1", scope: undefined },
  )
  assert.equal(JSON.parse(store.map.get("chatgpt-session")).refresh_token, "refresh-2")

  const failing = fakeOpenAi({ refreshError: "refresh_token_reused" })
  const store2 = memoryStore()
  let later = NOW
  const expired = auth(failing, store2, browser(failing), { now: () => later })
  await expired.signIn()
  later += 2 * 3600 * 1000
  await assert.rejects(expired.accessToken(), { code: CHATGPT_CODES.REAUTH })
  const status = await expired.status()
  assert.equal(status.signedIn, false)
  assert.equal(status.needsSignIn, true)
  assert.equal(JSON.parse(store2.map.get("chatgpt-session")).client_id, CLIENT_ID, "the registration is kept for reauthorization")
})

test("sign-out revokes the refresh token and clears the session, reporting an unconfirmed revoke", async () => {
  const openai = fakeOpenAi()
  const store = memoryStore()
  const instance = auth(openai, store, browser(openai))
  await instance.signIn()
  const result = await instance.signOut()
  assert.equal(result.revoked, true)
  assert.equal(result.signedIn, false)
  const revoke = openai.calls.find((call) => call.url.endsWith("/oauth/revoke"))
  assert.deepEqual(revoke.body, { token: "refresh-1", token_type_hint: "refresh_token", client_id: CLIENT_ID })
  const retained = JSON.parse(store.map.get("chatgpt-session"))
  assert.equal(retained.client_id, CLIENT_ID)
  for (const key of ["access_token", "refresh_token", "id_token"]) assert.equal(Object.hasOwn(retained, key), false)
  assert.ok(store.map.has("chatgpt-host"), "the host ID outlives a sign-out")
  await instance.signIn()
  const exchanges = openai.calls.filter((call) => call.body?.grant_type === "authorization_code")
  assert.equal(exchanges.length, 2)
  assert.equal(exchanges[1].body.client_id, CLIENT_ID)

  const flaky = fakeOpenAi({ revokeStatus: 503 })
  const store2 = memoryStore()
  const second = auth(flaky, store2, browser(flaky))
  await second.signIn()
  assert.equal((await second.signOut()).revoked, false)
  assert.equal(flaky.calls.filter((call) => call.url.endsWith("/oauth/revoke")).length, 3)
  assert.equal(JSON.parse(store2.map.get("chatgpt-session")).refresh_token, undefined)
})

test("the model list keeps listed, well-formed slugs only", async () => {
  const openai = fakeOpenAi()
  const instance = auth(openai, memoryStore(), browser(openai))
  await instance.signIn()
  assert.deepEqual(await instance.models(), [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol" }])
  const call = openai.calls.find((entry) => entry.url.endsWith("/v1/models"))
  assert.equal(call.headers.Authorization, "Bearer access-1")
})

test("a second sign-in while one is pending is refused, and cancel ends the wait", async () => {
  const openai = fakeOpenAi()
  const instance = auth(openai, memoryStore(), { openExternal: async () => {} })
  const first = instance.signIn()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await assert.rejects(instance.signIn(), { code: CHATGPT_CODES.BUSY })
  assert.equal(instance.cancel(), true)
  await assert.rejects(first, { code: CHATGPT_CODES.CANCELLED })
  assert.equal(instance.cancel(), false)
})

test("errors reaching the renderer are fixed codes", () => {
  assert.equal(sanitizeChatGptError(new Error("token=secret at /home/user")), CHATGPT_CODES.FAILED)
  assert.equal(sanitizeChatGptError(Object.assign(new Error("x"), { code: "CHATGPT_DENIED" })), CHATGPT_CODES.FAILED)
})

test("refresh cannot lend a token after ChatGPT plan scope was removed", async () => {
  const openai = fakeOpenAi({ refreshScope: "openid profile email offline_access resource.invoke" })
  let now = NOW
  const instance = auth(openai, memoryStore(), browser(openai), { now: () => now })
  await instance.signIn()
  now += 2 * 3600 * 1000
  await assert.rejects(instance.models(), { code: CHATGPT_CODES.PLAN_DISABLED })
  assert.equal(openai.calls.some((call) => call.url.endsWith("/v1/models")), false)
  assert.equal((await instance.status()).planUsage, false)
})

test("sign-out blocks new requests and revokes the token rotated by a pending refresh", async () => {
  const openai = fakeOpenAi()
  const store = memoryStore()
  let now = NOW
  let releaseRefresh, announceRefresh
  const blocked = new Promise((resolve) => { releaseRefresh = resolve })
  const started = new Promise((resolve) => { announceRefresh = resolve })
  const instance = auth(openai, store, browser(openai), {
    now: () => now,
    async fetch(url, init) {
      if (new URLSearchParams(init?.body).get("grant_type") === "refresh_token") {
        announceRefresh()
        await blocked
      }
      return openai.fetch(url, init)
    },
  })
  await instance.signIn()
  now += 2 * 3600 * 1000
  const access = assert.rejects(instance.accessToken(), { code: CHATGPT_CODES.NOT_SIGNED_IN })
  await started
  const signOut = instance.signOut()
  await assert.rejects(instance.accessToken(), { code: CHATGPT_CODES.NOT_SIGNED_IN })
  releaseRefresh()
  await access
  assert.equal((await signOut).revoked, true)
  assert.equal(openai.calls.find((call) => call.url.endsWith("/oauth/revoke")).body.token, "refresh-2")
  assert.equal(JSON.parse(store.map.get("chatgpt-session")).refresh_token, undefined)
})
