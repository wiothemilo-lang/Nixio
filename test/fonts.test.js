import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import test from "node:test"

import { allFonts, bundledFonts, psdFontName, registerFontName } from "../src/fonts.js"

test("bundled lettering fonts join the picker without becoming custom imports", () => {
  assert.deepEqual(bundledFonts, ["Baloo 2", "Patrick Hand", "Mali", "Be Vietnam Pro"])
  for (const family of bundledFonts) {
    assert.ok(allFonts().includes(family), `${family} is offered`)
    assert.equal(registerFontName(family), family)
    assert.ok(psdFontName(family), `${family} has a PSD name`)
  }
  assert.equal(psdFontName("Baloo 2"), "Baloo2")
  assert.equal(psdFontName("Be Vietnam Pro"), "BeVietnamPro")
})

test("every bundled family ships @font-face subsets and its OFL license text", () => {
  const css = readFileSync(new URL("../src/style.css", import.meta.url), "utf8")
  for (const family of bundledFonts) {
    assert.ok(css.includes(`font-family: "${family}"`), `${family} has @font-face rules`)
  }
  // Each family ships latin, latin-ext and vietnamese subsets (the Vietnamese range
  // U+1EA0-U+1EF9 must be among the declared unicode-ranges).
  const assets = readdirSync(new URL("../src/assets/fonts/", import.meta.url))
  for (const slug of ["baloo-2", "patrick-hand", "mali", "be-vietnam-pro"]) {
    for (const subset of ["latin", "latin-ext", "vietnamese"]) {
      assert.ok(
        assets.some((name) => name.startsWith(`${slug}-`) && name.endsWith(`-${subset}.woff2`)),
        `${slug} ${subset} subset present`,
      )
    }
  }
  assert.ok(css.includes("U+1EA0-1EF9"), "the Vietnamese precomposed range is declared")
  for (const license of ["baloo2", "patrickhand", "mali", "bevietnampro"]) {
    const text = readFileSync(new URL(`../src/assets/fonts/${license}-OFL.txt`, import.meta.url), "utf8")
    assert.ok(text.includes("SIL Open Font License"), `${license} ships the OFL text`)
  }
})
