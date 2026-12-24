import assert from "node:assert/strict"
import test from "node:test"
import {
  allModelNames,
  defaultModelConfig,
  emptyModelConfig,
  modelConfigModelLimit,
  modelConfigProviderLimit,
  modelConfigVersion,
  modelsForEndpoint,
  parseModelConfig,
  sanitizeModelConfig,
  selectedUnavailableModel,
  serializeModelConfig,
  unavailableModelFlag,
} from "../src/model-config.js"

const local = { id: "ollama", label: "Ollama", type: "openai", baseUrl: "http://localhost:11434/v1", models: ["qwen2.5:7b"] }

test("the shipped defaults are a valid document that survives a serialize/parse round trip", () => {
  const parsed = parseModelConfig(serializeModelConfig(defaultModelConfig()))
  assert.equal(parsed.ok, true)
  assert.equal(parsed.config.version, modelConfigVersion)
  assert.ok(parsed.config.providers.length > 1)
  assert.equal(parsed.config.providers[0].type, "gemini")
  assert.equal(parsed.config.providers[0].baseUrl, "", "a fixed endpoint carries no URL")
})

test("empty, malformed and versioned documents fail with a stable code", () => {
  assert.equal(parseModelConfig("   ").error, "empty")
  assert.equal(parseModelConfig("{ providers: [] }").error, "syntax")
  assert.equal(parseModelConfig("[]").error, "shape")
  assert.equal(parseModelConfig('{"version":1}').error, "shape")
  assert.equal(parseModelConfig('{"version":2,"providers":[{"id":"a","label":"A","baseUrl":"http://localhost:1"}]}').error, "version")
  assert.equal(parseModelConfig('{"version":1,"providers":[]}').error, "providers")
  assert.equal(parseModelConfig('{"version":1,"providers":[{"label":"Bad","baseUrl":"ftp://x"}]}').error, "providers")
})

test("a corrupted provider is dropped without losing the valid ones", () => {
  const config = sanitizeModelConfig({
    providers: [
      local,
      null,
      "text",
      { id: "bad-url", label: "Bad", baseUrl: "not a url" },
      { id: "no-label", baseUrl: "http://localhost:2/v1" },
      { ...local, label: "Duplicate id" },
    ],
  })
  // An entry without a label falls back to its id; a duplicate id keeps only the first occurrence.
  assert.deepEqual(config.providers.map((provider) => provider.id), ["ollama", "no-label"])
  assert.equal(config.providers[1].label, "no-label")
})

test("ids are slugged, labels are cleaned and a provider is frozen", () => {
  const [provider] = sanitizeModelConfig({
    providers: [{ id: " My Server! ", label: "  My\nServer  ", baseUrl: "http://localhost:1234/v1" }],
  }).providers
  assert.equal(provider.id, "my-server")
  assert.equal(provider.label, "My Server")
  assert.equal(Object.isFrozen(provider), true)
})

test("models accept strings and objects in the other editor's style, deduplicated", () => {
  const [provider] = sanitizeModelConfig({
    providers: [{ ...local, models: ["a", { id: "b" }, { name: "c" }, { model: "d" }, "a", ""] }],
  }).providers
  assert.deepEqual(provider.models, ["a", "b", "c", "d"])
})

test("the default model must be one of the listed models, otherwise the first one wins", () => {
  const [provider] = sanitizeModelConfig({ providers: [{ ...local, models: ["one", "two"], defaultModel: "gone" }] }).providers
  assert.equal(provider.defaultModel, "one")
  const [kept] = sanitizeModelConfig({ providers: [{ ...local, models: ["one", "two"], defaultModel: "two" }] }).providers
  assert.equal(kept.defaultModel, "two")
  const [none] = sanitizeModelConfig({ providers: [{ ...local, models: [] }] }).providers
  assert.equal(none.defaultModel, "")
})

test("providers and models are capped so a runaway file cannot freeze a picker", () => {
  const many = {
    providers: Array.from({ length: modelConfigProviderLimit + 3 }, (_, index) => ({
      id: `p${index}`,
      label: `P${index}`,
      baseUrl: "http://localhost:11434/v1",
      models: Array.from({ length: modelConfigModelLimit + 4 }, (_, at) => `m${at}`),
    })),
  }
  const config = sanitizeModelConfig(many)
  assert.equal(config.providers.length, modelConfigProviderLimit)
  assert.equal(config.providers[0].models.length, modelConfigModelLimit)
})

test("a gemini provider keeps no base URL even when the file supplies one", () => {
  const [provider] = sanitizeModelConfig({
    providers: [{ id: "gemini", label: "Gemini", type: "gemini", baseUrl: "http://localhost:1/v1", models: ["gemini-3.1-flash-lite"] }],
  }).providers
  assert.equal(provider.baseUrl, "")
})

test("the catalogue answers the models of one endpoint and every known model name", () => {
  const config = sanitizeModelConfig({ providers: [local, { id: "gemini", label: "Gemini", type: "gemini", models: ["g1"] }] })
  assert.deepEqual(modelsForEndpoint(config, local.baseUrl), ["qwen2.5:7b"])
  assert.deepEqual(modelsForEndpoint(config, "http://localhost:9/v1"), [])
  assert.deepEqual(allModelNames(config), ["qwen2.5:7b", "g1"])
})

test("an empty document is still a document", () => {
  const empty = emptyModelConfig()
  assert.deepEqual(serializeModelConfig(empty), '{\n  "version": 1,\n  "providers": []\n}\n')
  assert.equal(sanitizeModelConfig("nonsense").providers.length, 0)
})

test("OpenCode JSON is imported into the existing catalogue without carrying extra fields", () => {
  const parsed = parseModelConfig(JSON.stringify({
    provider: { local: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://localhost:11434/v1" }, models: { a: {}, "vendor/b": {} } } },
    model: "local/vendor/b",
  }))
  assert.equal(parsed.ok, true)
  assert.equal(parsed.preferredProvider, "local")
  assert.equal(parsed.config.providers[0].defaultModel, "vendor/b")
  assert.deepEqual(modelsForEndpoint(parsed.config, "http://localhost:11434/v1"), ["a", "vendor/b"])
  assert.doesNotMatch(serializeModelConfig(parsed.config), /"npm"|"options"/)
})

test("selectedUnavailableModel reports only a selected option marked as not in the catalog", () => {
  const option = (value, marked = false) => ({
    value,
    dataset: marked ? { [unavailableModelFlag]: "true" } : {},
  })
  const select = (value, options) => ({ value, options })

  assert.equal(selectedUnavailableModel(null), null)
  assert.equal(selectedUnavailableModel(select("auto", [])), null)
  assert.equal(selectedUnavailableModel(select("auto", [option("auto")])), null)
  assert.equal(selectedUnavailableModel(select("gemini-9-custom", [option("auto"), option("gemini-9-custom", true)])), "gemini-9-custom")
  // A marked option that is not the current selection blocks nothing.
  assert.equal(selectedUnavailableModel(select("auto", [option("auto"), option("gemini-9-custom", true)])), null)
  // A value no option carries (cleared selection) blocks nothing either.
  assert.equal(selectedUnavailableModel(select("", [option("auto")])), null)
})
