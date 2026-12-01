import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  CANONICAL_FAMILIES,
  FONT_CONFIG_FILE,
  cssFontStack,
  formatFamilies,
  missingPins,
  pinnedFamilies,
} from "../scripts/lib/visual-fonts.mjs"

const root = fileURLToPath(new URL("..", import.meta.url))

async function read(relative) {
  return readFile(path.join(root, relative), "utf8")
}

test("every family the app font stacks name is pinned by the visual font config", async () => {
  const css = await read("src/style.css")
  const config = await read(FONT_CONFIG_FILE)
  const stack = [...cssFontStack(css, "font-sans"), ...cssFontStack(css, "font-mono")]
  assert.ok(stack.includes("Roboto"), "style.css should still declare the UI font stack")
  assert.ok(stack.includes("ui-monospace"), "style.css should still declare the mono font stack")
  assert.deepEqual(missingPins(stack, pinnedFamilies(config)), [])
})

test("cssFontStack reads a declaration list without quotes and keeps vendor families", () => {
  const css = ":root { --font-sans: \"Inter\", -apple-system, \"Noto Sans\", sans-serif; }"
  assert.deepEqual(cssFontStack(css, "font-sans"), ["Inter", "-apple-system", "Noto Sans", "sans-serif"])
  assert.deepEqual(cssFontStack(css, "font-mono"), [])
})

test("pinnedFamilies lists the families the fontconfig rules target", async () => {
  const pinned = pinnedFamilies(await read(FONT_CONFIG_FILE))
  assert.ok(pinned.includes("Roboto"))
  assert.ok(pinned.includes("Noto Sans"))
  assert.ok(pinned.includes("sans-serif"))
  assert.ok(pinned.includes("monospace"))
})

test("missingPins reports host families the pin does not cover and ignores generic keywords", () => {
  assert.deepEqual(missingPins(["Inter", "Roboto", "sans-serif", "monospace"], ["Inter", "Roboto"]), [])
  assert.deepEqual(missingPins(["Inter", "Roboto", "Segoe UI"], ["inter", "Noto Sans"]), ["Roboto", "Segoe UI"])
})


test("formatFamilies orders by glyph count and drops empty entries", () => {
  assert.equal(
    formatFamilies([["DejaVu Sans", 883], ["DejaVu Sans Mono", 0], ["Liberation Sans", 12]]),
    "DejaVu Sans (883 glyphs), Liberation Sans (12 glyphs)",
  )
})
