import test from "node:test"
import assert from "node:assert/strict"
import * as fonts from "../src/fonts.js"

test("quota, rejected writes and unavailable storage leave usable session faces and a warning", async () => {
  globalThis.document = { fonts: { add() {} } }
  globalThis.FontFace = class { async load() { return this } }
  for (const persist of [async () => false, async () => { throw Error() }, async () => true]) {
    const family = await fonts.loadCustomFont({ name: "Custom.ttf", arrayBuffer: async () => new ArrayBuffer(8) }, { persist })
    assert.equal(fonts.fontStatus(family).fallback, false)
    assert.equal(fonts.fontPersistence(family), await persist().catch(() => false) ? "stored" : "session")
  }
  let failed = false
  await fonts.restoreCustomFonts({ onFailure: () => { failed = true } })
  assert.equal(failed, true)
})
