import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { LOCALES, CATALOGUES } from "../locales/index.js"
import { learningEvents, loadLearningContent } from "../src/learning-content.js"
import { buildNixioCommands } from "../src/nixio-commands.js"

function uniqueIds(items) {
  const ids = new Set(items.map(({ id }) => id))
  assert.equal(ids.size, items.length)
  return ids
}

test("every learning path and article resolves to localized content and real controls", async () => {
  const markup = await readFile(new URL("../index.html", import.meta.url), "utf8")
  const targets = new Set(Array.from(markup.matchAll(/\bid="([^"]+)"/g), ([, id]) => id))
  const commands = buildNixioCommands({ byId: (id) => targets.has(id) ? {} : null })
  const commandIds = uniqueIds(commands)
  for (const code of Object.keys(LOCALES)) {
    const { paths, articles, categories, fallback } = await loadLearningContent(code)
    assert.ok(fallback, code)
    const topicIds = uniqueIds(categories)
    const articleIds = uniqueIds(articles)
    uniqueIds(paths)
    uniqueIds(paths.flatMap(({ steps }) => steps))
    for (const category of categories) assert.ok(category.title, category.id)
    for (const path of paths) {
      assert.ok(path.title && path.summary && path.difficultyLabel && topicIds.has(path.category), path.id)
      for (const step of path.steps) {
        assert.ok(step.title && step.description && targets.has(step.target), step.id)
        if (step.event) assert.ok(learningEvents.includes(step.event), step.event)
        if (step.command) assert.ok(commandIds.has(step.command), step.command)
      }
    }
    for (const article of articles) {
      assert.ok(article.title && article.summary && article.body?.length && topicIds.has(article.category), article.id)
      assert.ok(article.related.every((id) => articleIds.has(id)), article.id)
      for (const action of article.actions) {
        assert.ok(action.title && (commandIds.has(action.command) || targets.has(action.target)), action.id)
      }
    }
    for (const id of ["help.learning", "help.firstPage", "help.practice"]) {
      const command = commands.find((command) => command.id === id)
      assert.ok(CATALOGUES[code][command.titleKey], id)
      assert.ok(command.when({ hasPage: false }), id)
    }
  }
})
