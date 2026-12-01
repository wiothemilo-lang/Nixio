const { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } = require("node:crypto")
const { readFileSync } = require("node:fs")
const path = require("node:path")

// A core package is code the app starts instead of the installed one, so the release digest it
// carries is worthless unless someone proves they published that digest. The signature covers the
// exact tuple the manifest enforces, so a swapped platform, Electron version or digest fails.
const publicKeyFile = path.join(__dirname, "release-key.pub")

function corePayload({ version, platform, arch, electron, sha256 }) {
  return JSON.stringify({ version, platform, arch, electron, sha256 })
}

function publicKey() {
  try {
    const raw = readFileSync(publicKeyFile, "utf8").trim()
    return raw ? raw : null
  } catch {
    return null
  }
}

function parsePrivateKey(raw) {
  const text = String(raw || "").trim()
  if (!text) throw new Error("Missing signing key.")
  return text.includes("BEGIN")
    ? createPrivateKey(text)
    : createPrivateKey({ key: Buffer.from(text, "base64"), format: "der", type: "pkcs8" })
}

function signPayload(privateKey, payload) {
  return sign(null, Buffer.from(payload), privateKey).toString("base64")
}

function verifyPayload(encodedKey, payload, encodedSignature) {
  try {
    const key = createPublicKey({ key: Buffer.from(encodedKey, "base64"), format: "der", type: "spki" })
    return verify(null, Buffer.from(payload), key, Buffer.from(encodedSignature, "base64"))
  } catch {
    return false
  }
}

function generateKeyPair() {
  const { publicKey: pub, privateKey: priv } = generateKeyPairSync("ed25519")
  return {
    publicKey: pub.export({ format: "der", type: "spki" }).toString("base64"),
    privateKey: priv.export({ format: "der", type: "pkcs8" }).toString("base64"),
  }
}

module.exports = { corePayload, publicKey, publicKeyFile, parsePrivateKey, signPayload, verifyPayload, generateKeyPair }
