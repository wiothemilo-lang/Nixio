import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"

// The three stylesheets are one design system: components read tokens, and the token blocks are the
// only place a literal colour, type size or corner radius may appear.
const sheets = {}
for (const name of ["style.css", "agent-panel.css", "command-palette.css"]) {
  sheets[name] = await readFile(new URL(`../src/${name}`, import.meta.url), "utf8")
}

// Token blocks (`:root`, `:root[data-theme="dark"]`, the agent panel's local `#chat-panel` layer) are
// where literals belong; every declaration outside them has to go through var().
const TOKEN_BLOCK = /(^|\n)(:root[^{]*|#chat-panel)\s*\{[^}]*\}/g

function componentCss(source) {
  // Custom properties are token definitions wherever they sit, including the palette's own layer.
  return source.replace(TOKEN_BLOCK, "\n").replace(/^\s*--[\w-]+:[^;]*;/gm, "")
}

// Blanks out var(...) with its fallback's own parentheses, so a literal inside a fallback is not
// mistaken for a component colour.
function withoutVars(source) {
  let out = ""
  for (let index = 0; index < source.length; index += 1) {
    if (!source.startsWith("var(", index)) {
      out += source[index]
      continue
    }
    let depth = 0
    let cursor = index + 3
    for (; cursor < source.length; cursor += 1) {
      if (source[cursor] === "(") depth += 1
      else if (source[cursor] === ")" && --depth === 0) break
    }
    out += " "
    index = cursor
  }
  return out
}

function declarations(source, property) {
  const found = []
  for (const match of source.matchAll(new RegExp(`(?:^|[;{\\s])${property}\\s*:\\s*([^;}]+)`, "g"))) {
    found.push(match[1].trim())
  }
  return found
}

const typeScale = new Set([
  "--fs-2xs", "--fs-xs", "--fs-sm", "--fs-md", "--fs-agent", "--fs-title", "--fs-heading", "--fs-display",
  "--ap-fs", "--ap-fs-small", "--ap-fs-msg",
])
const radiusScale = new Set([
  "--radius-2xs", "--radius-xs", "--radius-sm", "--radius-md", "--radius-lg", "--radius-full",
  "--ap-r-xs", "--ap-r-sm", "--ap-r-md", "--ap-r-full",
])

test("type sizes and radii outside the token blocks come from the shared scale", () => {
  const checked = { "font-size": [typeScale, 0], "border-radius": [radiusScale, 0] }
  for (const [name, source] of Object.entries(sheets)) {
    const css = componentCss(source)
    for (const [property, state] of Object.entries(checked)) {
      for (const value of declarations(css, property)) {
        if (/^(0|inherit|initial|unset|revert)$/.test(value)) continue
        // A var() fallback is a documented safety net for a stylesheet loaded on its own.
        const head = value.replace(/var\((--[\w-]+)[^)]*\)/g, "var($1)")
        assert.deepEqual(head.match(/\d*\.?\d+px/g) ?? [], [], `${name}: ${property}: ${value} must read a token, not a literal`)
        const tokens = [...value.matchAll(/var\((--[\w-]+)/g)].map((hit) => hit[1])
        assert.ok(tokens.length > 0, `${name}: ${property}: ${value} must read a token`)
        for (const token of tokens) assert.ok(state[0].has(token), `${name}: ${token} is not on the ${property} scale`)
        state[1] += 1
      }
    }
  }
  assert.ok(checked["font-size"][1] > 80, "premise: the sheets set type sizes in many places")
  assert.ok(checked["border-radius"][1] > 40, "premise: the sheets set radii in many places")
})

test("components never hardcode a colour outside the token blocks", () => {
  for (const [name, source] of Object.entries(sheets)) {
    const literals = withoutVars(componentCss(source)).match(/#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla)\(/g) ?? []
    assert.deepEqual(literals, [], `${name}: hardcoded colour(s) ${literals.join(", ")} belong in a token`)
  }
})

test("the shared token blocks define the scale the components read", () => {
  for (const token of [...typeScale, ...radiusScale]) {
    if (token.startsWith("--ap-")) {
      assert.match(sheets["agent-panel.css"], new RegExp(`${token}:`), `${token} must be defined by the agent panel`)
    } else {
      assert.match(sheets["style.css"], new RegExp(`${token}:`), `${token} must be defined in :root`)
    }
  }
  // A phantom name (`--fs-ui`) used to make the agent panel silently render its 12.5px fallback.
  assert.doesNotMatch(sheets["agent-panel.css"], /var\(--fs-ui/)
  assert.doesNotMatch(sheets["agent-panel.css"], /var\(--fs-small/)
})
