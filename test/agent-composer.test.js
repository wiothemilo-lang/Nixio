import assert from "node:assert/strict"
import test from "node:test"
import {
  agentModes,
  agentModeOptions,
  createAgentComposer,
  MODE_STORAGE_KEY,
  SEARCH_CONFIG_STORAGE_KEY,
  RECENT_MODELS_STORAGE_KEY,
  FAVORITE_MODELS_STORAGE_KEY,
} from "../src/agent-composer.js"

// Pure unit tests for the composer/picker state module, without the controller DOM harness.
// Expected values were recorded by running the previous inline implementation verbatim (swarm P1-3
// recorder over src/controllers/chat.js @ aacabd6, before the extraction); the storage keys used
// below are the real production keys, so the byte-compatibility of old saved values is pinned.
function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  }
}

function throwingStorage() {
  return {
    getItem() { throw new Error("denied") },
    setItem() { throw new Error("quota") },
  }
}

test("mode persists under the real key and legacy values read identically", () => {
  const storage = fakeStorage()
  const composer = createAgentComposer({ storage })
  assert.equal(composer.getMode(), "agent", "a fresh install starts in Agent mode")

  assert.equal(composer.setMode("ask"), "ask")
  assert.equal(storage.getItem(MODE_STORAGE_KEY), "ask", "the real key khung-thoai-agent-mode holds the raw mode")
  assert.equal(MODE_STORAGE_KEY, "khung-thoai-agent-mode")

  // A new composer over the same storage reads the saved value back (round-trip).
  assert.equal(createAgentComposer({ storage }).getMode(), "ask")

  // Legacy values recorded from the old inline loadMode.
  for (const [saved, expected] of [["plan", "plan"], ["edit", "edit"], ["bogus", "agent"], ["", "agent"]]) {
    storage.setItem(MODE_STORAGE_KEY, saved)
    assert.equal(createAgentComposer({ storage }).getMode(), expected, `saved ${JSON.stringify(saved)} reads as ${expected}`)
  }
})

test("setMode normalizes onto the frozen vocabulary and persists only when asked", () => {
  const storage = fakeStorage()
  const composer = createAgentComposer({ storage })
  // Recorded from the old inline setMode/saveMode pair.
  assert.equal(composer.setMode("bogus"), "agent", "an unknown mode normalizes to agent")
  assert.equal(storage.getItem(MODE_STORAGE_KEY), "agent", "the normalized mode is what gets persisted")
  assert.equal(composer.setMode("plan", { persist: false }), "plan")
  assert.equal(storage.getItem(MODE_STORAGE_KEY), "agent", "persist:false leaves the stored value untouched")
  assert.equal(composer.getMode(), "plan", "the in-memory mode still moved")
  assert.equal(composer.setMode("plan"), "plan")
  assert.equal(storage.getItem(MODE_STORAGE_KEY), "plan")
})

test("mode storage errors fall back to agent and never throw", () => {
  const composer = createAgentComposer({ storage: throwingStorage() })
  assert.equal(composer.getMode(), "agent", "a denied read falls back to agent")
  assert.equal(composer.setMode("ask"), "ask", "a denied write still updates the in-memory mode")
  assert.equal(composer.getMode(), "ask")
})

test("agentModes and agentModeOptions keep the frozen contract §5 shape", () => {
  assert.deepEqual(agentModes, ["ask", "edit", "agent", "plan"])
  assert.deepEqual(agentModeOptions("ask"), { allowEdits: false, planMode: false, scoped: false })
  assert.deepEqual(agentModeOptions("edit"), { allowEdits: true, planMode: false, scoped: true })
  assert.deepEqual(agentModeOptions("agent"), { allowEdits: true, planMode: false, scoped: false })
  assert.deepEqual(agentModeOptions("plan"), { allowEdits: false, planMode: true, scoped: false })
})

test("search config round-trips byte-compatibly under the real key", () => {
  const storage = fakeStorage()
  const composer = createAgentComposer({ storage })
  assert.equal(SEARCH_CONFIG_STORAGE_KEY, "khung-thoai-search-config")
  assert.equal(composer.loadSearchConfig(), null, "nothing stored reads as null")

  composer.saveSearchConfig({ provider: "searxng", searchUrl: "https://url.example" })
  assert.equal(
    storage.getItem(SEARCH_CONFIG_STORAGE_KEY),
    '{"provider":"searxng","searchUrl":"https://url.example"}',
    "the write is byte-identical to the old inline saveSearchConfig (key order, no extra fields)",
  )
  assert.deepEqual(composer.loadSearchConfig(), { provider: "searxng", searchUrl: "https://url.example" })

  composer.saveSearchConfig({ provider: "tavily", searchUrl: "" })
  assert.equal(storage.getItem(SEARCH_CONFIG_STORAGE_KEY), '{"provider":"tavily","searchUrl":""}')
})

test("search config reads validate each field independently and ignore legacy extra fields", () => {
  const storage = fakeStorage()
  const composer = createAgentComposer({ storage })

  // A legacy record written by credential migration carries a searchApiKey; it must keep reading.
  storage.setItem(SEARCH_CONFIG_STORAGE_KEY, JSON.stringify({ provider: "tavily", searchUrl: "https://x", searchApiKey: "KEEP-ME" }))
  assert.deepEqual(composer.loadSearchConfig(), { provider: "tavily", searchUrl: "https://x" })

  // Recorded from the old inline loadSearchConfig: an unknown provider and a non-string URL are
  // each dropped on their own, without disturbing the other field.
  storage.setItem(SEARCH_CONFIG_STORAGE_KEY, JSON.stringify({ provider: "bogus", searchUrl: 42 }))
  assert.deepEqual(composer.loadSearchConfig(), { provider: null, searchUrl: null })
  storage.setItem(SEARCH_CONFIG_STORAGE_KEY, JSON.stringify({ provider: "bogus", searchUrl: "https://keep" }))
  assert.deepEqual(composer.loadSearchConfig(), { provider: null, searchUrl: "https://keep" })

  storage.setItem(SEARCH_CONFIG_STORAGE_KEY, "corrupt{")
  assert.equal(composer.loadSearchConfig(), null, "corrupt JSON reads as null without throwing")
  storage.setItem(SEARCH_CONFIG_STORAGE_KEY, "5")
  assert.equal(composer.loadSearchConfig(), null, "a non-object record reads as null")
})

test("search config storage errors never throw", () => {
  const composer = createAgentComposer({ storage: throwingStorage() })
  assert.equal(composer.loadSearchConfig(), null)
  composer.saveSearchConfig({ provider: "auto", searchUrl: "" }) // must not throw
})

test("search field visibility follows the provider", () => {
  const composer = createAgentComposer({ storage: fakeStorage() })
  assert.deepEqual(composer.searchFieldVisibility("searxng"), { urlField: true, keyField: false })
  assert.deepEqual(composer.searchFieldVisibility("tavily"), { urlField: false, keyField: true })
  assert.deepEqual(composer.searchFieldVisibility("auto"), { urlField: false, keyField: false })
})

test("search request shape keeps the provider and trims url and key", () => {
  const composer = createAgentComposer({ storage: fakeStorage() })
  // Recorded from the old inline readSearchConfig.
  assert.deepEqual(
    composer.searchConfigForRequest({ provider: "tavily", searchUrl: " https://u ", searchApiKey: " key " }),
    { provider: "tavily", searchUrl: "https://u", searchApiKey: "key" },
  )
})

test("skill prefs persist under the real key with the old validation", () => {
  const storage = fakeStorage()
  const composer = createAgentComposer({ storage })
  assert.deepEqual(composer.skillPrefs(), { skillId: "default", customInstructions: "" }, "fresh install defaults")

  const cleaned = composer.persistSkillPrefs({ skillId: "wuxia", customInstructions: " _custom note  " })
  assert.deepEqual(cleaned, { skillId: "wuxia", customInstructions: "_custom note" }, "recorded: trimmed on save")
  assert.equal(storage.getItem("khung-thoai-agent-skill"), '{"skillId":"wuxia","customInstructions":"_custom note"}')
  assert.deepEqual(composer.skillPrefs(), cleaned, "round-trip reads the saved record back")

  assert.deepEqual(
    composer.persistSkillPrefs({ skillId: "nope", customInstructions: "x" }),
    { skillId: "default", customInstructions: "x" },
    "recorded: an unknown skill id is stored as default",
  )
  assert.equal(
    composer.persistSkillPrefs({ skillId: "qc", customInstructions: "y".repeat(2000) }).customInstructions.length,
    1200,
    "recorded: custom instructions cap at 1200 chars",
  )

  // Legacy/corrupt records recorded from the old inline loadSkillPrefs path.
  storage.setItem("khung-thoai-agent-skill", JSON.stringify({ skillId: "bogus", customInstructions: 42 }))
  assert.deepEqual(composer.skillPrefs(), { skillId: "default", customInstructions: "" })
  storage.setItem("khung-thoai-agent-skill", "corrupt{")
  assert.deepEqual(composer.skillPrefs(), { skillId: "default", customInstructions: "" })
})

test("activeSkill and readSkillPrompt normalize falsy ids to the default skill", () => {
  const composer = createAgentComposer({ storage: fakeStorage() })
  assert.equal(composer.activeSkill("").id, "default", "recorded: falsy id resolves to default")
  assert.equal(composer.activeSkill("nope").id, "default", "recorded: unknown id resolves to default")
  assert.equal(composer.activeSkill("wuxia").id, "wuxia")
  assert.equal(composer.readSkillPrompt(), "", "recorded: default skill with no custom text is an empty prompt")
  assert.equal(composer.readSkillPrompt({ skillId: "", customInstructions: "" }), "")
  const prompt = composer.readSkillPrompt({ skillId: "shounen", customInstructions: "My custom instructions" })
  assert.ok(prompt.startsWith("Hồ sơ phong cách: **Manga Shounen / Hành động**."), "the skill prompt leads")
  assert.ok(
    prompt.endsWith("Chỉ dẫn riêng của người dùng cho dự án:\nMy custom instructions"),
    "recorded: the custom instructions block is appended",
  )
})

test("recents dedup, keep the latest 6, most-recent-first, under the real key", () => {
  const storage = fakeStorage()
  const composer = createAgentComposer({ storage })
  assert.equal(RECENT_MODELS_STORAGE_KEY, "khung-thoai-agent-recent-models")
  assert.deepEqual(composer.recentModels(), [])

  // Recorded sequence from the old inline recordRecentModel.
  composer.recordRecentModel("m1")
  assert.equal(storage.getItem(RECENT_MODELS_STORAGE_KEY), '["m1"]')
  composer.recordRecentModel("m2")
  composer.recordRecentModel("m1")
  assert.equal(storage.getItem(RECENT_MODELS_STORAGE_KEY), '["m1","m2"]', "re-using a model moves it to the front")
  for (const m of ["m3", "m4", "m5", "m6", "m7", "m8"]) composer.recordRecentModel(m)
  assert.equal(storage.getItem(RECENT_MODELS_STORAGE_KEY), '["m8","m7","m6","m5","m4","m3"]', "recorded: the list caps at 6")
  assert.deepEqual(composer.recentModels(), ["m8", "m7", "m6", "m5", "m4", "m3"])

  composer.recordRecentModel("")
  composer.recordRecentModel(null)
  assert.equal(storage.getItem(RECENT_MODELS_STORAGE_KEY), '["m8","m7","m6","m5","m4","m3"]', "falsy values are no-ops")
})

test("favorites toggle membership newest-first and cap writes at 12", () => {
  const storage = fakeStorage()
  const composer = createAgentComposer({ storage })
  assert.equal(FAVORITE_MODELS_STORAGE_KEY, "khung-thoai-agent-favorite-models")

  // Recorded sequence from the old inline toggleFavoriteModel.
  composer.toggleFavoriteModel("f1")
  assert.equal(storage.getItem(FAVORITE_MODELS_STORAGE_KEY), '["f1"]')
  composer.toggleFavoriteModel("f2")
  assert.equal(storage.getItem(FAVORITE_MODELS_STORAGE_KEY), '["f2","f1"]', "new favorites prepend")
  composer.toggleFavoriteModel("f1")
  assert.equal(storage.getItem(FAVORITE_MODELS_STORAGE_KEY), '["f2"]', "toggling an existing favorite removes it")
  composer.toggleFavoriteModel("")
  assert.equal(storage.getItem(FAVORITE_MODELS_STORAGE_KEY), '["f2"]', "falsy values are no-ops")

  // Recorded: 13 distinct toggles keep the newest 12 (list writes cap at 12).
  const storage2 = fakeStorage()
  const composer2 = createAgentComposer({ storage: storage2 })
  for (let i = 1; i <= 13; i++) composer2.toggleFavoriteModel(`g${i}`)
  assert.equal(
    storage2.getItem(FAVORITE_MODELS_STORAGE_KEY),
    '["g13","g12","g11","g10","g9","g8","g7","g6","g5","g4","g3","g2"]',
  )
  assert.equal(composer2.favoriteModels().length, 12)
})

test("model list loading filters invalid entries and survives corrupt storage", () => {
  const storage = fakeStorage()
  const composer = createAgentComposer({ storage })
  // Recorded from the old inline loadModelListPref.
  storage.setItem(FAVORITE_MODELS_STORAGE_KEY, JSON.stringify(["a", "", "  ", 42, null, "b"]))
  assert.deepEqual(composer.favoriteModels(), ["a", "b"], "blank and non-string entries are dropped")
  storage.setItem(FAVORITE_MODELS_STORAGE_KEY, "not json{")
  assert.deepEqual(composer.favoriteModels(), [], "corrupt JSON reads as an empty list")
  storage.setItem(FAVORITE_MODELS_STORAGE_KEY, JSON.stringify({ a: 1 }))
  assert.deepEqual(composer.favoriteModels(), [], "a non-array record reads as an empty list")

  const throwing = createAgentComposer({ storage: throwingStorage() })
  assert.deepEqual(throwing.recentModels(), [], "a denied read reads as an empty list")
  throwing.recordRecentModel("m1") // must not throw
  throwing.toggleFavoriteModel("f1") // must not throw
})

test("effort decision: supported models, provider field precedence, auto/empty resolution", () => {
  const composer = createAgentComposer({ storage: fakeStorage() })
  const decide = (overrides) => composer.resolveComposerEffort({
    providerId: "gemini",
    settings: {},
    fieldValue: "",
    selectValue: "",
    resolveDefaultModel: () => undefined,
    currentEffort: "",
    ...overrides,
  })

  // Recorded from the old inline syncComposerEffort decision (real supportsReasoningEffort).
  assert.deepEqual(
    decide({ fieldValue: "gemini-2.5-flash", selectValue: "gemini-2.5-flash", currentEffort: "high" }),
    { rawModel: "gemini-2.5-flash", resolvedModel: "gemini-2.5-flash", supported: true, effort: "high" },
  )
  assert.deepEqual(
    decide({ providerId: "openai", settings: { llmModel: "gpt-5" }, fieldValue: "ignored-field", currentEffort: "high" }),
    { rawModel: "gpt-5", resolvedModel: "gpt-5", supported: true, effort: "high" },
    "recorded: openai reads settings.llmModel, not the provider field",
  )
  assert.deepEqual(
    decide({ providerId: "openai", settings: { llmModel: "gpt-4o" }, currentEffort: "high" }),
    { rawModel: "gpt-4o", resolvedModel: "gpt-4o", supported: false, effort: null },
    "recorded: unsupported models hide the effort and apply nothing",
  )
  assert.deepEqual(
    decide({ providerId: "anthropic", fieldValue: "claude-sonnet-4-6", selectValue: "claude-sonnet-4-6", currentEffort: "high" }),
    { rawModel: "claude-sonnet-4-6", resolvedModel: "claude-sonnet-4-6", supported: true, effort: "high" },
  )
  assert.deepEqual(
    decide({ providerId: "anthropic", fieldValue: "claude-3-opus", selectValue: "claude-3-opus", currentEffort: "high" }),
    { rawModel: "claude-3-opus", resolvedModel: "claude-3-opus", supported: false, effort: null },
  )
  assert.deepEqual(
    decide({ providerId: "zzz", fieldValue: "some-model", selectValue: "some-model", currentEffort: "high" }),
    { rawModel: "some-model", resolvedModel: "some-model", supported: false, effort: null },
    "recorded: an unknown provider supports no effort",
  )

  // Recorded: the picker value is the fallback when the provider field is empty.
  assert.equal(decide({ fieldValue: "", selectValue: "gemini-2.5-flash" }).rawModel, "gemini-2.5-flash")
  assert.equal(
    decide({ providerId: "openai", settings: { llmModel: "" }, fieldValue: "ignored", selectValue: "gpt-5" }).rawModel,
    "gpt-5",
    "recorded: openai falls back to the picker value when llmModel is empty",
  )

  // Recorded: an empty/"auto" raw model resolves through the provider default.
  assert.deepEqual(
    decide({ fieldValue: "auto", selectValue: "auto", resolveDefaultModel: () => "gemini-2.5-flash", currentEffort: "low" }),
    { rawModel: "auto", resolvedModel: "gemini-2.5-flash", supported: true, effort: "low" },
  )
  assert.deepEqual(
    decide({ resolveDefaultModel: () => "gemini-3.1-flash-lite", currentEffort: "high" }),
    { rawModel: "", resolvedModel: "gemini-3.1-flash-lite", supported: true, effort: "high" },
    "recorded: an empty raw model resolves to the provider default model",
  )
  assert.deepEqual(
    decide({ fieldValue: "auto", selectValue: "auto", resolveDefaultModel: () => undefined, currentEffort: "high" }),
    { rawModel: "auto", resolvedModel: "auto", supported: false, effort: null },
    "recorded: an unresolvable default keeps the raw model",
  )

  // Recorded: the applied effort normalizes falsy current values to "" when supported.
  assert.equal(decide({ fieldValue: "gemini-2.5-flash", currentEffort: "" }).effort, "")
  assert.equal(decide({ fieldValue: "gemini-2.5-flash", currentEffort: undefined }).effort, "")
})

test("effort decision keeps the default-model resolver lazy", () => {
  const composer = createAgentComposer({ storage: fakeStorage() })
  let calls = 0
  const spy = (ret) => () => { calls++; return ret }

  composer.resolveComposerEffort({
    providerId: "gemini", settings: {}, fieldValue: "gemini-2.5-flash", selectValue: "gemini-2.5-flash",
    resolveDefaultModel: spy("x"), currentEffort: "high",
  })
  assert.equal(calls, 0, "recorded: the resolver is not called when the raw model is present")

  composer.resolveComposerEffort({
    providerId: "gemini", settings: {}, fieldValue: "auto", selectValue: "auto",
    resolveDefaultModel: spy(undefined), currentEffort: "high",
  })
  assert.equal(calls, 1, "recorded: the resolver is called exactly once for an auto raw model")
})

test("effort decision hides the control when an incomplete provider rejects default-model resolution", () => {
  const composer = createAgentComposer({ storage: fakeStorage() })
  const decision = composer.resolveComposerEffort({
    providerId: "openai",
    settings: { llmModel: "" },
    selectValue: "",
    resolveDefaultModel: () => { throw new Error("Model is required") },
    currentEffort: "high",
  })

  assert.deepEqual(decision, { rawModel: "", resolvedModel: "", supported: false, effort: null })
})

test("blocked model decision reports only flagged selections", () => {
  const composer = createAgentComposer({ storage: fakeStorage() })
  const flag = "unavailableModel"
  const fakeSelect = (value, options) => ({
    value,
    options: options.map(([v, unavailable]) => ({ value: v, dataset: unavailable ? { [flag]: "true" } : {} })),
  })

  // Recorded from the old inline blockedUnavailableModel decision (real selectedUnavailableModel).
  assert.equal(composer.blockedModel(fakeSelect("m1", [["m1", false], ["m2", true]])), null, "a listed model is not blocked")
  assert.equal(composer.blockedModel(fakeSelect("m2", [["m1", false], ["m2", true]])), "m2", "a flagged selection is blocked")
  assert.equal(composer.blockedModel(fakeSelect("m3", [["m1", false]])), null, "no matching option is not blocked")
  assert.equal(composer.blockedModel(null), null)
  assert.equal(composer.blockedModel({ value: "m1" }), null, "a field without options is not blocked")
})

test("modelFieldId maps each provider to its settings field", () => {
  const composer = createAgentComposer({ storage: fakeStorage() })
  // Recorded from the old inline providerModelField switch.
  assert.equal(composer.modelFieldId("gemini"), "gemini-model")
  assert.equal(composer.modelFieldId("anthropic"), "anthropic-model")
  assert.equal(composer.modelFieldId("chatgpt"), "chatgpt-model")
  assert.equal(composer.modelFieldId("openai"), null)
  assert.equal(composer.modelFieldId(undefined), null)
})

test("agent settings assembly attaches on-screen keys only without a vault", () => {
  const composer = createAgentComposer({ storage: fakeStorage() })
  const translationSettings = { provider: "gemini", model: "gemini-2.5-flash", source: "Japanese" }

  // Recorded from the old inline readAgentSettings.
  let reads = 0
  const vault = composer.assembleAgentSettings({
    translationSettings,
    effort: "high",
    credentialsInMain: true,
    readOnScreenKeys: () => { reads++; return { key: "g", apiKey: "l" } },
  })
  assert.deepEqual(vault, { provider: "gemini", model: "gemini-2.5-flash", source: "Japanese", effort: "high" })
  assert.equal(reads, 0, "the password fields are never read when the OS vault holds the keys")

  const noVault = composer.assembleAgentSettings({
    translationSettings,
    effort: "",
    credentialsInMain: false,
    readOnScreenKeys: () => ({ key: "g", apiKey: "l" }),
  })
  assert.deepEqual(noVault, {
    provider: "gemini", model: "gemini-2.5-flash", source: "Japanese", effort: "", key: "g", apiKey: "l",
  })
})
