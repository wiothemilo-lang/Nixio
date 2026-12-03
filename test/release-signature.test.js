import assert from "node:assert/strict"
import test from "node:test"
import os from "node:os"
import path from "node:path"
import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import signature from "../desktop/release-signature.cjs"
import corePackage from "../desktop/core-package.cjs"
import { packageCoreUpdate } from "../scripts/package-release.mjs"
import { signPackage } from "../scripts/sign-release.mjs"

const require = createRequire(import.meta.url)
const pair = signature.generateKeyPair()
const privateKey = signature.parsePrivateKey(pair.privateKey)
const runtime = { platform: "linux", arch: "x64", electron: "45.5.0" }
const payloadFor = (sha256 = "a".repeat(64)) => signature.corePayload({ version: "1.4.2", ...runtime, sha256 })

test("the release key payload covers version, runtime and digest in one fixed order", () => {
  assert.equal(
    payloadFor(),
    JSON.stringify({ version: "1.4.2", platform: "linux", arch: "x64", electron: "45.5.0", sha256: "a".repeat(64) }),
  )
  assert.notEqual(payloadFor("b".repeat(64)), payloadFor())
})

test("a signature covers the exact package tuple and nothing else", () => {
  const signed = signature.signPayload(privateKey, payloadFor())
  assert.equal(signature.verifyPayload(pair.publicKey, payloadFor(), signed), true)
  // Any single field moving breaks it: these are the fields the manifest enforces later.
  for (const altered of [
    payloadFor("b".repeat(64)),
    signature.corePayload({ version: "1.4.3", ...runtime, sha256: "a".repeat(64) }),
    signature.corePayload({ version: "1.4.2", ...runtime, platform: "win32", sha256: "a".repeat(64) }),
    signature.corePayload({ version: "1.4.2", ...runtime, arch: "arm64", sha256: "a".repeat(64) }),
    signature.corePayload({ version: "1.4.2", ...runtime, electron: "46.0.0", sha256: "a".repeat(64) }),
  ]) {
    assert.equal(signature.verifyPayload(pair.publicKey, altered, signed), false)
  }
  const foreign = signature.generateKeyPair()
  assert.equal(signature.verifyPayload(foreign.publicKey, payloadFor(), signed), false)
  // Garbage never throws, it just fails.
  assert.equal(signature.verifyPayload("not base64", payloadFor(), signed), false)
  assert.equal(signature.verifyPayload(pair.publicKey, payloadFor(), "not a signature"), false)
})

test("the committed public key is a usable SPKI key", () => {
  const committed = signature.publicKey()
  assert.equal(typeof committed, "string")
  const key = require("node:crypto").createPublicKey({ key: Buffer.from(committed, "base64"), format: "der", type: "spki" })
  assert.equal(key.asymmetricKeyType, "ed25519")
  assert.equal(signature.verifyPayload(committed, payloadFor(), signature.signPayload(privateKey, payloadFor())), false)
})

test("the signing key may arrive as PKCS#8 DER or as PEM", () => {
  const { privateKey: pem } = generateKeyPairSync("ed25519")
  const parsed = signature.parsePrivateKey(pem.export({ format: "pem", type: "pkcs8" }))
  const signed = signature.signPayload(parsed, payloadFor())
  const publicKey = createPublicKey(pem).export({ format: "der", type: "spki" }).toString("base64")
  assert.equal(signature.verifyPayload(publicKey, payloadFor(), signed), true)
  assert.throws(() => signature.parsePrivateKey(""))
})

test("signPackage signs the digest of the archive it read the manifest from", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nixio-sign-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const resources = path.join(root, "resources")
  await mkdir(path.join(resources, "native-worker"), { recursive: true })
  await writeFile(path.join(resources, "app.asar"), "test asar")
  await writeFile(path.join(resources, "native-worker", corePackage.workerName(runtime.platform)), "worker")
  const file = await packageCoreUpdate({ version: "1.4.2", runtime, resources, outDir: root })

  const written = signPackage(file, privateKey, pair.publicKey)
  assert.equal(written, file + ".sig")
  const encoded = (await readFile(written, "utf8")).trim()
  const digest = createHash("sha256").update(await readFile(file)).digest("hex")
  assert.equal(signature.verifyPayload(pair.publicKey, payloadFor(digest), encoded), true)

  // A key that does not match the committed public key is refused before publishing, instead of
  // producing signatures the app drops silently.
  await assert.rejects(
    async () => signPackage(file, signature.parsePrivateKey(signature.generateKeyPair().privateKey), pair.publicKey),
    /does not match/,
  )

  // A package renamed away from the name its manifest implies would be signed and never offered.
  const renamed = file.replace("Nixio-1.4.2", "Nixio-1.4.9")
  await rename(file, renamed)
  await assert.rejects(async () => signPackage(renamed, privateKey, pair.publicKey), /does not match the manifest/)
  await rename(renamed, file)

  // Bytes swapped after signing no longer match, which is what the app refuses.
  await writeFile(file, "different asar")
  const swapped = createHash("sha256").update(await readFile(file)).digest("hex")
  assert.equal(signature.verifyPayload(pair.publicKey, payloadFor(swapped), encoded), false)
})
