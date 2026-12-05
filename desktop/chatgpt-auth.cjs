const http = require("node:http")
const { createHash, createPublicKey, randomBytes, randomUUID, verify } = require("node:crypto")

// Sign in with ChatGPT for open-source apps (ChatGPT plan usage), as documented at
// https://developers.openai.com/siwc/token-sharing-open-source. Main-process only: tokens live in the
// OS-protected session store, are attached to requests here, and never cross IPC.

const CHANNEL_PREFIX = "khung-thoai:"
const CHATGPT_CHANNELS = Object.freeze({
  status: CHANNEL_PREFIX + "chatgpt-status",
  signIn: CHANNEL_PREFIX + "chatgpt-sign-in",
  cancel: CHANNEL_PREFIX + "chatgpt-cancel",
  signOut: CHANNEL_PREFIX + "chatgpt-sign-out",
  models: CHANNEL_PREFIX + "chatgpt-models",
})

const AUTH_ISSUER = "https://auth.openai.com"
const AUTHORIZE_URL = AUTH_ISSUER + "/api/accounts/authorize"
const TOKEN_URL = AUTH_ISSUER + "/api/accounts/oauth/token"
const DISCOVERY_URL = AUTH_ISSUER + "/.well-known/openid-configuration"
const AUTH_HOST = "auth.openai.com"
const RESOURCE = "https://api.openai.com/v1"
const MODELS_URL = RESOURCE + "/models"
// First-time registration entrypoint only; the issued client ID replaces it for every later call.
const REGISTRATION_CLIENT_ID = "dynamic_agent_client"
const AGENT_NAME = "Nixio"
const SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
const PLAN_SCOPE = "chatgpt.tokens.use.direct"
const CALLBACK_HOST = "127.0.0.1"
const CALLBACK_PATH = "/auth/callback"
const PREFERRED_PORT = 1455
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000
const HTTP_TIMEOUT_MS = 30000
const REFRESH_MARGIN_MS = 5 * 60 * 1000
const CLOCK_SKEW_S = 300
const MAX_AUTH_RESPONSE_BYTES = 256 * 1024
const MAX_MODELS = 100
const MODEL_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const SESSION_HANDLE = "chatgpt-session"
const HOST_HANDLE = "chatgpt-host"
const REVOKE_ATTEMPTS = 3
const UNUSABLE_REFRESH_CODES = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
])

// Codes, not prose: the renderer owns the localized wording for every one of them.
const CHATGPT_CODES = Object.freeze({
  UNTRUSTED: "CHATGPT_UNTRUSTED",
  NOT_SIGNED_IN: "CHATGPT_NOT_SIGNED_IN",
  PLAN_DISABLED: "CHATGPT_PLAN_DISABLED",
  REAUTH: "CHATGPT_REAUTH",
  BUSY: "CHATGPT_BUSY",
  CANCELLED: "CHATGPT_CANCELLED",
  DENIED: "CHATGPT_DENIED",
  TIMEOUT: "CHATGPT_TIMEOUT",
  PORT: "CHATGPT_PORT",
  REGISTRATION: "CHATGPT_REGISTRATION",
  ID_TOKEN: "CHATGPT_ID_TOKEN",
  ACCOUNT_MISMATCH: "CHATGPT_ACCOUNT_MISMATCH",
  STORAGE: "CHATGPT_STORAGE",
  NETWORK: "CHATGPT_NETWORK",
  FAILED: "CHATGPT_FAILED",
})

class ChatGptAuthError extends Error {
  constructor(code, { oauthError, status } = {}) {
    super(code)
    this.name = "ChatGptAuthError"
    this.code = code
    if (oauthError) this.oauthError = oauthError
    if (Number.isInteger(status)) this.status = status
  }
}

const authError = (code, options) => new ChatGptAuthError(code, options)
const base64url = (buffer) => Buffer.from(buffer).toString("base64url")

function pkcePair(random = randomBytes) {
  const verifier = base64url(random(32))
  return { verifier, challenge: base64url(createHash("sha256").update(verifier).digest()) }
}

function decodeJwtPart(part) {
  try {
    const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"))
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object")
    return value
  } catch {
    throw authError(CHATGPT_CODES.ID_TOKEN)
  }
}

function scopeList(value) {
  return typeof value === "string" ? value.split(/\s+/).filter(Boolean).sort() : []
}

// A documented OAuth error is either `{error: "code"}` or `{error: {code}}`; anything else has no code.
function oauthErrorCode(body) {
  if (!body || typeof body !== "object") return ""
  if (typeof body.error === "string") return body.error
  if (typeof body.error?.code === "string") return body.error.code
  return ""
}

async function readBounded(response, maxBytes) {
  if (!response.body?.getReader) {
    const text = await response.text()
    if (Buffer.byteLength(text) > maxBytes) throw authError(CHATGPT_CODES.NETWORK)
    return text
  }
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      reader.cancel().catch(() => {})
      throw authError(CHATGPT_CODES.NETWORK)
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks).toString("utf8")
}

function callbackPage() {
  return "<!doctype html><meta charset=\"utf-8\"><title>Nixio</title>" +
    "<p style=\"font:16px system-ui;margin:3em\">Đăng nhập hoàn tất. Bạn có thể đóng tab này và quay lại Nixio." +
    "<br>Sign-in complete. You can close this tab and return to Nixio.</p>"
}

// One loopback listener per attempt. Requests that do not carry this attempt's `state` are answered
// with 400 and ignored, so another local page cannot end or hijack the attempt.
function listenForCallback(expectedState, { preferredPort = PREFERRED_PORT } = {}) {
  let settle
  const result = new Promise((resolve) => { settle = resolve })
  const server = http.createServer((request, response) => {
    let url
    try { url = new URL(request.url, "http://" + CALLBACK_HOST) } catch { url = null }
    const headers = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", Connection: "close" }
    if (request.method !== "GET" || !url || url.pathname !== CALLBACK_PATH || url.searchParams.get("state") !== expectedState) {
      response.writeHead(400, headers)
      response.end()
      return
    }
    response.writeHead(200, headers)
    response.end(callbackPage())
    settle(url.searchParams)
  })
  const close = () => new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
  return new Promise((resolve, reject) => {
    const start = (port, canFallback) => {
      server.once("error", (error) => {
        if (canFallback && error?.code === "EADDRINUSE") start(0, false)
        else reject(authError(CHATGPT_CODES.PORT))
      })
      server.listen(port, CALLBACK_HOST, () => {
        const { port: bound } = server.address()
        resolve({ redirectUri: `http://${CALLBACK_HOST}:${bound}${CALLBACK_PATH}`, result, close })
      })
    }
    start(preferredPort, preferredPort !== 0)
  })
}

class ChatGptAuth {
  constructor({ store, openExternal, fetch: fetchImpl = globalThis.fetch, now = Date.now, random = randomBytes, preferredPort = PREFERRED_PORT, timeoutMs = SIGN_IN_TIMEOUT_MS, retryDelayMs = 500 } = {}) {
    if (!store || typeof store.read !== "function" || typeof store.save !== "function" || typeof store.remove !== "function") {
      throw new TypeError("ChatGptAuth needs a credential store.")
    }
    if (typeof openExternal !== "function") throw new TypeError("ChatGptAuth needs a browser opener.")
    if (typeof fetchImpl !== "function") throw new TypeError("ChatGptAuth needs fetch.")
    this.store = store
    this.openExternal = openExternal
    this.fetch = fetchImpl
    this.now = now
    this.random = random
    this.preferredPort = preferredPort
    this.timeoutMs = timeoutMs
    this.retryDelayMs = retryDelayMs
    this.pending = null
    this.refreshing = null
    this.signingOut = null
    this.sessionRevision = 0
    this.discovery = null
    this.jwks = null
  }

  // Safe for the renderer: account label and switches only, never a token or a host ID.
  async status() {
    const record = await this.readSession()
    return this.publicStatus(record)
  }

  publicStatus(record, extra = {}) {
    const signedIn = Boolean(record?.access_token && record?.refresh_token)
    return {
      signedIn,
      email: signedIn && typeof record.email === "string" ? record.email : null,
      planUsage: signedIn && Array.isArray(record.scopes) && record.scopes.includes(PLAN_SCOPE),
      needsSignIn: Boolean(record?.client_id) && !signedIn,
      pending: Boolean(this.pending),
      ...extra,
    }
  }

  async signIn() {
    if (this.pending || this.signingOut || this.refreshing) throw authError(CHATGPT_CODES.BUSY)
    const controller = new AbortController()
    const result = this.runSignIn(controller.signal)
    this.pending = { controller, result }
    try {
      const status = await result
      return { ...status, pending: false }
    } finally {
      this.pending = null
    }
  }

  cancel() {
    if (!this.pending) return false
    this.pending.controller.abort()
    return true
  }

  async runSignIn(signal) {
    const hostId = await this.hostId()
    const previous = await this.readSession()
    const savedClientId = typeof previous?.client_id === "string" && previous.client_id ? previous.client_id : null
    const pkce = pkcePair(this.random)
    const state = base64url(this.random(24))
    const nonce = base64url(this.random(24))
    const listener = await listenForCallback(state, { preferredPort: this.preferredPort })
    try {
      const params = new URLSearchParams({
        client_id: savedClientId ?? REGISTRATION_CLIENT_ID,
        ...(!savedClientId && { agent_name_hint: AGENT_NAME }),
        ext_agent_host_id: hostId,
        ...(savedClientId && typeof previous.id_token === "string" && previous.id_token && { id_token_hint: previous.id_token }),
        ...(savedClientId && typeof previous.email === "string" && previous.email && { login_hint: previous.email }),
        response_type: "code",
        redirect_uri: listener.redirectUri,
        scope: SCOPES,
        resource: RESOURCE,
        state,
        nonce,
        code_challenge_method: "S256",
        code_challenge: pkce.challenge,
        // Re-asking for consent only when a previous grant lacked plan usage; never on ordinary sign-in.
        ...(savedClientId && previous.planDeclined === true && { prompt: "consent" }),
      })
      await this.openExternal(AUTHORIZE_URL + "?" + params.toString())
      const query = await this.waitForCallback(listener.result, signal)
      if (query.get("error")) {
        throw authError(query.get("error") === "access_denied" ? CHATGPT_CODES.DENIED : CHATGPT_CODES.FAILED)
      }
      const issued = query.get("client_id")
      let clientId = savedClientId
      if (savedClientId) {
        if (issued && issued !== savedClientId) throw authError(CHATGPT_CODES.REGISTRATION)
      } else {
        if (!issued) throw authError(CHATGPT_CODES.REGISTRATION)
        clientId = issued
      }
      const code = query.get("code")
      if (!code) throw authError(CHATGPT_CODES.FAILED)
      const tokens = await this.postForm(TOKEN_URL, {
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        code_verifier: pkce.verifier,
        redirect_uri: listener.redirectUri,
        resource: RESOURCE,
      }, signal)
      this.assertTokenSet(tokens, { requireIdToken: true })
      const claims = await this.verifyIdToken(tokens.id_token, { clientId, nonce })
      if (savedClientId && previous.subject && previous.subject !== claims.sub) {
        throw authError(CHATGPT_CODES.ACCOUNT_MISMATCH)
      }
      const scopes = scopeList(tokens.scope)
      const planUsage = scopes.includes(PLAN_SCOPE)
      const firstPlanUse = planUsage && previous?.welcomed !== true
      const record = {
        version: 1,
        email: typeof claims.email === "string" ? claims.email : null,
        issuer: AUTH_ISSUER,
        subject: claims.sub,
        client_id: clientId,
        id_token: tokens.id_token,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        token_type: typeof tokens.token_type === "string" ? tokens.token_type : "Bearer",
        expires_at: this.now() + Math.max(0, Number(tokens.expires_in) || 0) * 1000,
        scopes,
        planDeclined: !planUsage,
        welcomed: previous?.welcomed === true || planUsage,
        saved_at: new Date(this.now()).toISOString(),
      }
      if (signal.aborted) throw authError(CHATGPT_CODES.CANCELLED)
      await this.writeSession(record)
      return this.publicStatus(record, { firstPlanUse })
    } finally {
      await listener.close()
    }
  }

  waitForCallback(result, signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(() => reject(authError(CHATGPT_CODES.TIMEOUT))), this.timeoutMs)
      const onAbort = () => finish(() => reject(authError(CHATGPT_CODES.CANCELLED)))
      const finish = (action) => {
        clearTimeout(timer)
        signal.removeEventListener("abort", onAbort)
        action()
      }
      if (signal.aborted) return onAbort()
      signal.addEventListener("abort", onAbort, { once: true })
      result.then((query) => finish(() => resolve(query)))
    })
  }

  assertTokenSet(tokens, { requireIdToken }) {
    const fine = tokens && typeof tokens.access_token === "string" && tokens.access_token &&
      typeof tokens.refresh_token === "string" && tokens.refresh_token &&
      (!requireIdToken || (typeof tokens.id_token === "string" && tokens.id_token))
    if (!fine) throw authError(CHATGPT_CODES.FAILED)
  }

  // Returns a current access token for a ChatGPT-plan request, refreshing near expiry. Refreshes are
  // serialized so two requests never race a rotating refresh token.
  async accessToken() {
    const revision = this.sessionRevision
    this.assertSessionCurrent(revision)
    const record = await this.readSession()
    this.assertSessionCurrent(revision)
    if (!record?.access_token || !record?.refresh_token) throw authError(CHATGPT_CODES.NOT_SIGNED_IN)
    if (!record.scopes?.includes(PLAN_SCOPE)) throw authError(CHATGPT_CODES.PLAN_DISABLED)
    if (Number(record.expires_at) - this.now() > REFRESH_MARGIN_MS) return record.access_token
    if (!this.refreshing) {
      this.refreshing = this.refresh().finally(() => { this.refreshing = null })
    }
    const refreshed = await this.refreshing
    this.assertSessionCurrent(revision)
    if (!refreshed.scopes?.includes(PLAN_SCOPE)) throw authError(CHATGPT_CODES.PLAN_DISABLED)
    return refreshed.access_token
  }

  assertSessionCurrent(revision) {
    if (this.signingOut || revision !== this.sessionRevision) throw authError(CHATGPT_CODES.NOT_SIGNED_IN)
  }

  async refresh() {
    const record = await this.readSession()
    if (!record?.refresh_token) throw authError(CHATGPT_CODES.NOT_SIGNED_IN)
    let tokens
    try {
      tokens = await this.postForm(TOKEN_URL, {
        grant_type: "refresh_token",
        client_id: record.client_id,
        refresh_token: record.refresh_token,
        resource: RESOURCE,
      })
    } catch (error) {
      if (UNUSABLE_REFRESH_CODES.has(error?.oauthError)) {
        // Keep the registration and ID token for re-authorization; drop only the unusable token set.
        await this.writeSession({ ...record, access_token: null, refresh_token: null, expires_at: 0 })
        throw authError(CHATGPT_CODES.REAUTH)
      }
      throw error instanceof ChatGptAuthError ? error : authError(CHATGPT_CODES.NETWORK)
    }
    if (typeof tokens?.access_token !== "string" || !tokens.access_token) throw authError(CHATGPT_CODES.FAILED)
    let idToken = record.id_token
    if (typeof tokens.id_token === "string" && tokens.id_token) {
      const claims = await this.verifyIdToken(tokens.id_token, { clientId: record.client_id })
      if (claims.sub !== record.subject) throw authError(CHATGPT_CODES.ACCOUNT_MISMATCH)
      idToken = tokens.id_token
    }
    const next = {
      ...record,
      id_token: idToken,
      access_token: tokens.access_token,
      refresh_token: typeof tokens.refresh_token === "string" && tokens.refresh_token ? tokens.refresh_token : record.refresh_token,
      expires_at: this.now() + Math.max(0, Number(tokens.expires_in) || 0) * 1000,
      scopes: typeof tokens.scope === "string" ? scopeList(tokens.scope) : record.scopes,
      saved_at: new Date(this.now()).toISOString(),
    }
    await this.writeSession(next)
    return next
  }

  signOut() {
    if (!this.signingOut) {
      this.sessionRevision += 1
      this.signingOut = this.clearSession().finally(() => { this.signingOut = null })
    }
    return this.signingOut
  }

  async clearSession() {
    this.cancel()
    // An in-flight refresh may rotate the token. Revoke the last token it wrote.
    await Promise.allSettled([this.pending?.result, this.refreshing])
    const record = await this.readSession()
    const revoked = !record?.refresh_token || await this.revoke(record)
    if (record) {
      await this.writeSession({
        version: record.version,
        email: record.email,
        issuer: record.issuer,
        subject: record.subject,
        client_id: record.client_id,
        welcomed: record.welcomed,
      })
    }
    return { ...this.publicStatus(null), revoked }
  }

  async revoke(record) {
    for (let attempt = 0; attempt < REVOKE_ATTEMPTS; attempt++) {
      try {
        const discovery = await this.openIdConfiguration()
        const endpoint = this.authUrl(discovery.revocation_endpoint)
        const response = await this.request(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
          body: new URLSearchParams({ token: record.refresh_token, token_type_hint: "refresh_token", client_id: record.client_id }).toString(),
        })
        if (response.status === 200) return true
        if (response.status < 500) return false
      } catch {}
      if (attempt + 1 < REVOKE_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * 2 ** attempt))
    }
    return false
  }

  async models() {
    const revision = this.sessionRevision
    const token = await this.accessToken()
    this.assertSessionCurrent(revision)
    const response = await this.request(MODELS_URL, { headers: { Authorization: "Bearer " + token, Accept: "application/json" } })
    if (response.status === 401) throw authError(CHATGPT_CODES.REAUTH, { status: 401 })
    if (response.status < 200 || response.status >= 300) throw authError(CHATGPT_CODES.NETWORK, { status: response.status })
    let body
    try { body = JSON.parse(await readBounded(response, MAX_AUTH_RESPONSE_BYTES)) } catch { throw authError(CHATGPT_CODES.NETWORK) }
    this.assertSessionCurrent(revision)
    const list = Array.isArray(body?.models) ? body.models : []
    return list
      .filter((model) => model?.visibility === "list" && typeof model.slug === "string" && MODEL_SLUG_PATTERN.test(model.slug))
      .slice(0, MAX_MODELS)
      .map((model) => ({
        slug: model.slug,
        name: typeof model.display_name === "string" && model.display_name.trim() ? model.display_name.trim().slice(0, 80) : model.slug,
      }))
  }

  async hostId() {
    let value = null
    try { value = await this.store.read(HOST_HANDLE) } catch { throw authError(CHATGPT_CODES.STORAGE) }
    if (typeof value === "string" && value.startsWith("urn:uuid:")) return value
    value = "urn:uuid:" + randomUUID()
    try { await this.store.save(HOST_HANDLE, value) } catch { throw authError(CHATGPT_CODES.STORAGE) }
    return value
  }

  async readSession() {
    let raw
    try { raw = await this.store.read(SESSION_HANDLE) } catch { throw authError(CHATGPT_CODES.STORAGE) }
    if (!raw) return null
    try {
      const record = JSON.parse(raw)
      return record && typeof record === "object" && !Array.isArray(record) ? record : null
    } catch {
      return null
    }
  }

  async writeSession(record) {
    try { await this.store.save(SESSION_HANDLE, JSON.stringify(record)) } catch { throw authError(CHATGPT_CODES.STORAGE) }
  }

  authUrl(value) {
    let url
    try { url = new URL(value) } catch { throw authError(CHATGPT_CODES.FAILED) }
    if (url.protocol !== "https:" || url.hostname !== AUTH_HOST || url.username || url.password) {
      throw authError(CHATGPT_CODES.FAILED)
    }
    return url.toString()
  }

  async request(url, init = {}, signal) {
    const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS)
    try {
      return await this.fetch(url, {
        ...init,
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
    } catch {
      if (signal?.aborted) throw authError(CHATGPT_CODES.CANCELLED)
      throw authError(CHATGPT_CODES.NETWORK)
    }
  }

  async getJson(url) {
    const response = await this.request(url, { headers: { Accept: "application/json" } })
    if (response.status !== 200) throw authError(CHATGPT_CODES.NETWORK, { status: response.status })
    try { return JSON.parse(await readBounded(response, MAX_AUTH_RESPONSE_BYTES)) } catch { throw authError(CHATGPT_CODES.NETWORK) }
  }

  async postForm(url, fields, signal) {
    const response = await this.request(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams(fields).toString(),
    }, signal)
    let body = null
    try { body = JSON.parse(await readBounded(response, MAX_AUTH_RESPONSE_BYTES)) } catch {}
    if (response.status !== 200) {
      const code = response.status >= 500 || response.status === 429 ? CHATGPT_CODES.NETWORK : CHATGPT_CODES.FAILED
      throw authError(code, { oauthError: oauthErrorCode(body), status: response.status })
    }
    if (!body || typeof body !== "object") throw authError(CHATGPT_CODES.FAILED)
    return body
  }

  async openIdConfiguration() {
    if (!this.discovery) {
      const config = await this.getJson(DISCOVERY_URL)
      if (config?.issuer !== AUTH_ISSUER) throw authError(CHATGPT_CODES.ID_TOKEN)
      this.discovery = config
    }
    return this.discovery
  }

  async signingKey(kid) {
    for (let pass = 0; pass < 2; pass++) {
      if (!this.jwks || pass === 1) {
        const discovery = await this.openIdConfiguration()
        this.jwks = await this.getJson(this.authUrl(discovery.jwks_uri))
      }
      const key = Array.isArray(this.jwks?.keys) ? this.jwks.keys.find((entry) => entry?.kid === kid) : null
      if (key) return key
    }
    throw authError(CHATGPT_CODES.ID_TOKEN)
  }

  // Signature against the published JWKS, then issuer, audience (the issued client), expiry and the
  // attempt's nonce. Only RS256 and ES256 are accepted; `none` and HMAC never verify.
  async verifyIdToken(token, { clientId, nonce } = {}) {
    const parts = typeof token === "string" ? token.split(".") : []
    if (parts.length !== 3) throw authError(CHATGPT_CODES.ID_TOKEN)
    const header = decodeJwtPart(parts[0])
    const claims = decodeJwtPart(parts[1])
    if (header.alg !== "RS256" && header.alg !== "ES256") throw authError(CHATGPT_CODES.ID_TOKEN)
    const jwk = await this.signingKey(header.kid)
    let valid = false
    try {
      const key = createPublicKey({ key: jwk, format: "jwk" })
      const signed = Buffer.from(parts[0] + "." + parts[1])
      const signature = Buffer.from(parts[2], "base64url")
      valid = header.alg === "ES256"
        ? verify("sha256", signed, { key, dsaEncoding: "ieee-p1363" }, signature)
        : verify("sha256", signed, key, signature)
    } catch {
      valid = false
    }
    if (!valid) throw authError(CHATGPT_CODES.ID_TOKEN)
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    const nowS = Math.floor(this.now() / 1000)
    if (claims.iss !== AUTH_ISSUER || !audience.includes(clientId)) throw authError(CHATGPT_CODES.ID_TOKEN)
    if (!Number.isFinite(claims.exp) || claims.exp + CLOCK_SKEW_S < nowS) throw authError(CHATGPT_CODES.ID_TOKEN)
    if (nonce !== undefined && claims.nonce !== nonce) throw authError(CHATGPT_CODES.ID_TOKEN)
    if (typeof claims.sub !== "string" || !claims.sub) throw authError(CHATGPT_CODES.ID_TOKEN)
    return claims
  }
}

// Fixed codes only; the renderer maps each to localized text.
function sanitizeChatGptError(error) {
  if (error instanceof ChatGptAuthError && Object.values(CHATGPT_CODES).includes(error.code)) return error.code
  return CHATGPT_CODES.FAILED
}

module.exports = {
  AUTHORIZE_URL,
  CHATGPT_CHANNELS,
  CHATGPT_CODES,
  ChatGptAuth,
  ChatGptAuthError,
  PLAN_SCOPE,
  REGISTRATION_CLIENT_ID,
  RESOURCE,
  SCOPES,
  TOKEN_URL,
  listenForCallback,
  pkcePair,
  sanitizeChatGptError,
}
