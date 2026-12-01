// The visual gate captures with one fixed family set, because Chromium resolves the app font
// stack against the host and two machines with different fonts installed compare different
// renderings of the same commit. `test/visual/fontconfig.conf` pins every family the app can
// name; this module owns the names and the checks that keep the pin in step with the stack.

export const FONT_CONFIG_FILE = "test/visual/fontconfig.conf"

export const CANONICAL_SANS_FAMILY = "DejaVu Sans"
export const CANONICAL_MONO_FAMILY = "DejaVu Sans Mono"
export const CANONICAL_FAMILIES = Object.freeze([CANONICAL_SANS_FAMILY, CANONICAL_MONO_FAMILY])

// CSS generic families are keywords, not installed fonts: fontconfig resolves them through the
// alias rules in the pin, so they are pinned under their own name rather than listed as fonts.
const GENERIC_FAMILIES = new Set([
  "sans-serif",
  "serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-sans-serif",
  "ui-serif",
  "ui-monospace",
  "ui-rounded",
  "emoji",
  "math",
  "fangsong",
])

function normalize(family) {
  return family.trim().replace(/^["']|["']$/g, "").toLowerCase()
}

export function cssFontStack(cssText, property) {
  const pattern = new RegExp(`--${property}\\s*:([^;]+);`)
  const match = cssText.match(pattern)
  if (!match) return []
  return match[1]
    .split(",")
    .map((family) => family.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean)
}

export function pinnedFamilies(fontConfigText) {
  const families = []
  for (const match of fontConfigText.matchAll(/<test\s+name="family"><string>([^<]+)<\/string><\/test>/g)) {
    families.push(match[1].trim())
  }
  return families
}

export function missingPins(stack, pinned) {
  const covered = new Set(pinned.map(normalize))
  return [...new Set(stack)]
    .filter((family) => !GENERIC_FAMILIES.has(normalize(family)) && !covered.has(normalize(family)))
    .sort()
}


export function formatFamilies(used) {
  return used
    .filter(([, glyphs]) => glyphs > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([family, glyphs]) => `${family} (${glyphs} glyphs)`)
    .join(", ")
}
