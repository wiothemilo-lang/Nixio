// Signs the core packages of a release so the app can tell a package the maintainer published from
// one that merely arrived with a matching digest. Reads the manifest out of each package instead of
// parsing the file name, so a renamed artifact cannot borrow another package's signature.
//
//   node scripts/sign-release.mjs release-assets            # sign every *.nxupdate in place
//   NXUPDATE_SIGNING_KEY=<base64 pkcs8> node scripts/sign-release.mjs release-assets
//   node scripts/sign-release.mjs --keygen                  # print a fresh key pair
import { createHash } from "node:crypto"
import { closeSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"
import corePackage from "../desktop/core-package.cjs"
import signature from "../desktop/release-signature.cjs"

const { readPackage } = corePackage
const { corePayload, generateKeyPair, parsePrivateKey, publicKey, publicKeyFile, signPayload, verifyPayload } = signature

export function signPackage(file, privateKey, verifyKey = publicKey()) {
  const fd = openSync(file, "r")
  let manifest
  try {
    ;({ manifest } = readPackage(fd))
  } finally {
    closeSync(fd)
  }
  // The app looks the asset up by the name it computes from its runtime, so a package whose name and
  // manifest disagree is signed but never offered.
  if (corePackage.coreAssetName(manifest.version, manifest) !== path.basename(file)) {
    throw new Error(`${path.basename(file)} does not match the manifest it carries.`)
  }
  const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex")
  const payload = corePayload({ ...manifest, sha256 })
  const encoded = signPayload(privateKey, payload)
  // A key that does not match the committed public key yields signatures the app silently drops,
  // so the release would quietly lose lightweight updates. Fail here instead.
  if (verifyKey && !verifyPayload(verifyKey, payload, encoded)) {
    throw new Error(`The signing key does not match ${path.basename(publicKeyFile)}.`)
  }
  writeFileSync(file + ".sig", encoded + "\n", "utf8")
  return file + ".sig"
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args[0] === "--keygen") {
    const pair = generateKeyPair()
    console.log(`PUBLIC  (commit as ${path.relative(process.cwd(), publicKeyFile)}):\n${pair.publicKey}\n`)
    console.log(`PRIVATE (repo secret NXUPDATE_SIGNING_KEY):\n${pair.privateKey}`)
    process.exit(0)
  }
  const directory = args[0]
  if (!directory) {
    console.error("Usage: sign-release.mjs <assets-dir> | --keygen")
    process.exit(2)
  }
  const key = process.env.NXUPDATE_SIGNING_KEY
  if (!key) {
    console.error("NXUPDATE_SIGNING_KEY is not set; nothing was signed.")
    process.exit(1)
  }
  const privateKey = parsePrivateKey(key)
  if (!publicKey()) {
    console.error(`No ${path.basename(publicKeyFile)} is committed; signatures were not cross-checked.`)
  }
  const packages = readdirSync(directory).filter((name) => name.endsWith(corePackage.extension))
  for (const name of packages) {
    const written = signPackage(path.join(directory, name), privateKey)
    console.log("signed " + path.basename(written))
  }
  if (!packages.length) console.error("No core package was found in " + directory + "; nothing was signed.")
}
