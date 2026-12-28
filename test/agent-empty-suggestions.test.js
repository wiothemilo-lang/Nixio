import assert from "node:assert/strict"
import test from "node:test"
import { planEmptySuggestions } from "../src/agent-composer.js"

// Pins for the pure empty-state suggestion plan (swarm P2-3 dock slice 3). The plan decides what
// the empty state offers: at most three suggestions that depend on the real selection, or a single
// guidance pointer when the composer cannot act yet (no page open, no model configured). Keys are
// returned as strings so the pins hold before and after the orchestrator commits the locale
// strings — the controller skips any suggestion whose label key is still missing.

test("planEmptySuggestions: no model configured anywhere leads to settings, whatever the selection", () => {
  assert.deepEqual(planEmptySuggestions({ hasPage: true, selectedCount: 3, modelCount: 0 }), {
    guidance: "settings",
    suggestions: [],
  })
  assert.deepEqual(planEmptySuggestions({ hasPage: false, selectedCount: 0, modelCount: 0 }), {
    guidance: "settings",
    suggestions: [],
  })
  assert.deepEqual(planEmptySuggestions({}), { guidance: "settings", suggestions: [] })
})

test("planEmptySuggestions: no page open guides to open a page instead of suggesting", () => {
  assert.deepEqual(planEmptySuggestions({ hasPage: false, selectedCount: 0, modelCount: 2 }), {
    guidance: "openPage",
    suggestions: [],
  })
  assert.deepEqual(planEmptySuggestions({ hasPage: false, selectedCount: 2, modelCount: 2 }), {
    guidance: "openPage",
    suggestions: [],
  })
})

test("planEmptySuggestions: a page with no selection offers the three page-level checks", () => {
  const plan = planEmptySuggestions({ hasPage: true, selectedCount: 0, modelCount: 1 })
  assert.equal(plan.guidance, null)
  assert.deepEqual(plan.suggestions.map((s) => s.id), ["glossary", "overflow", "untranslated"])
  assert.deepEqual(plan.suggestions.map((s) => s.labelKey), [
    "agent.suggest.glossary",
    "learn.promptOverflow",
    "learn.promptUntranslated",
  ])
  assert.deepEqual(plan.suggestions.map((s) => s.promptKey), [
    "agent.suggest.glossaryPrompt",
    "learn.promptOverflow",
    "learn.promptUntranslated",
  ])
})

test("planEmptySuggestions: a real selection puts the shorten suggestion first with its count", () => {
  const plan = planEmptySuggestions({ hasPage: true, selectedCount: 3, modelCount: 1 })
  assert.equal(plan.guidance, null)
  assert.equal(plan.suggestions.length, 3, "never more than three")
  assert.deepEqual(plan.suggestions.map((s) => s.id), ["shorten", "glossary", "overflow"])
  assert.deepEqual(plan.suggestions[0], {
    id: "shorten",
    labelKey: "agent.suggest.shortenSelected",
    promptKey: "agent.suggest.shortenSelectedPrompt",
    params: { count: 3 },
  })
  assert.deepEqual(plan.suggestions[1].params, {})
  assert.deepEqual(plan.suggestions[2].params, {})
})

test("planEmptySuggestions: the count rides along as a param, and a single selected frame still counts", () => {
  const single = planEmptySuggestions({ hasPage: true, selectedCount: 1, modelCount: 1 })
  assert.equal(single.suggestions[0].id, "shorten")
  assert.deepEqual(single.suggestions[0].params, { count: 1 })
  const many = planEmptySuggestions({ hasPage: true, selectedCount: 12, modelCount: 1 })
  assert.deepEqual(many.suggestions[0].params, { count: 12 })
})

test("planEmptySuggestions: never more than three suggestions, and non-positive counts mean no selection", () => {
  for (const selectedCount of [0, -1, NaN]) {
    const plan = planEmptySuggestions({ hasPage: true, selectedCount, modelCount: 5 })
    assert.ok(plan.suggestions.length <= 3)
    assert.equal(plan.suggestions.some((s) => s.id === "shorten"), false, `selectedCount ${selectedCount} is no selection`)
  }
  const plan = planEmptySuggestions({ hasPage: true, selectedCount: 2, modelCount: 5 })
  assert.ok(plan.suggestions.length <= 3)
})
