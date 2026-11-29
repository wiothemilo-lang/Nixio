import assert from "node:assert/strict"
import test from "node:test"
import { readFile, readdir } from "node:fs/promises"

const root = new URL("../", import.meta.url)
const markup = await readFile(new URL("index.html", root), "utf8")
const ids = [...markup.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1])

async function sources() {
  const files = []
  for (const dir of ["src/", "src/controllers/"]) {
    for (const name of await readdir(new URL(dir, root))) {
      if (name.endsWith(".js")) files.push(dir + name)
    }
  }
  return files
}

// Controllers look elements up by id and assume they exist; a shell refactor that drops or renames
// one of them would only fail at runtime, when a button silently stops working.
test("every element id the scripts look up exists in index.html", async () => {
  const known = new Set(ids)
  const missing = []
  for (const file of await sources()) {
    const source = await readFile(new URL(file, root), "utf8")
    const lookups = [
      ...source.matchAll(/(?:byId|getElementById)\(\s*"([\w-]+)"\s*\)/g),
      ...source.matchAll(/querySelector(?:All)?\(\s*"#([\w-]+)/g),
    ]
    for (const [, id] of lookups) {
      if (!known.has(id)) missing.push(`${id} (${file})`)
    }
  }
  assert.deepEqual([...new Set(missing)], [])
})

test("index.html never repeats an element id", () => {
  const seen = new Set()
  const repeated = ids.filter((id) => (seen.has(id) ? true : (seen.add(id), false)))
  assert.deepEqual(repeated, [])
})

test("menu and shell proxies point at controls that exist", () => {
  const known = new Set(ids)
  for (const [, target] of markup.matchAll(/data-proxy="([\w-]+)"/g)) {
    assert.ok(known.has(target), `data-proxy target #${target} must exist`)
  }
  for (const [, target] of markup.matchAll(/data-proxy-requires="([\w-]+)"/g)) {
    assert.ok(known.has(target), `data-proxy-requires target #${target} must exist`)
  }
  for (const [, target] of markup.matchAll(/aria-controls="([\w-]+)"/g)) {
    assert.ok(known.has(target), `aria-controls target #${target} must exist`)
  }
})
