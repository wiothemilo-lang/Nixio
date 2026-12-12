import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  allModelNames,
  defaultModelConfig,
  emptyModelConfig,
  modelConfigModelLimit,
  modelEntries,
  modelConfigProviderLimit,
  modelConfigVersion,
  modelsForEndpoint,
  parseModelConfig,
  sanitizeModelConfig,
  serializeModelConfig,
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

test("the example and legacy v1 shorthand survive canonical serialization", () => {
  const example = readFileSync(new URL("../model-config.example.json", import.meta.url), "utf8")
  const parsed = parseModelConfig(example)
  assert.deepEqual(parsed.warnings, [])
  const { $schema, ...expected } = JSON.parse(example)
  assert.equal($schema, "./model-config.schema.json")
  assert.deepEqual(JSON.parse(serializeModelConfig(parsed.config)), expected)
  const legacy = parseModelConfig(JSON.stringify({
    version: 1, providers: [{ ...local, models: ["a", { id: "b" }, { name: "c" }, { model: "d" }] }],
  }))
  assert.deepEqual(legacy.config.providers[0].models, ["a", "b", "c", "d"])
  assert.deepEqual(parseModelConfig(serializeModelConfig(legacy.config)), legacy)
})

test("both OpenCode formats preserve slash aliases, capabilities and defaults across v1 reloads", () => {
  const alias = "team/editor"
  const metadata = {
    id: alias, name: "Editor", apiId: "vendor/upstream", toolCalling: false, vision: true, streaming: false,
    context: 32000, output: 2048, variants: ["low", "high"], defaultVariant: "high",
  }
  const common = { name: metadata.name, limit: { context: 32000, output: 2048 } }
  const legacy = {
    ...common, id: metadata.apiId, tool_call: false, streaming: false, modalities: { input: ["image"] },
    variants: { low: {}, high: {} }, options: { reasoningEffort: "high" },
  }
  const current = {
    ...common, modelID: metadata.apiId, capabilities: { tools: false, streaming: false, input: ["image"] },
    variants: [{ id: "low" }, { id: "deep", settings: { reasoningEffort: "high" } }], defaultVariant: "high",
  }
  const options = { baseURL: local.baseUrl }
  for (const source of [
    { provider: { p: { options, models: { a: {}, [alias]: legacy } } } },
    { providers: { p: { package: "@opencode/ai/providers/openai-compatible", settings: options, models: { a: {}, [alias]: current } } } },
  ]) {
    const parsed = parseModelConfig(JSON.stringify({ ...source, model: "p/" + alias }))
    assert.equal(parsed.ok, true)
    assert.deepEqual(parsed.warnings, [])
    assert.equal(parsed.preferredProvider, "p")
    assert.equal(parsed.config.providers[0].defaultModel, alias)
    assert.deepEqual(parsed.config.providers[0].models, ["a", metadata])
    assert.deepEqual(modelEntries(parsed.config)[1], {
      providerId: "p", providerLabel: "p", type: "openai", baseUrl: local.baseUrl, ...metadata,
    })
    assert.deepEqual(modelsForEndpoint(parsed.config, local.baseUrl), ["a", metadata.apiId])
    assert.deepEqual(parseModelConfig(serializeModelConfig(parsed.config)), parsed)
  }
})

test("v1 ignored fields are reported, not persisted, and invalid edits reject the entire document", () => {
  const parse = provider => parseModelConfig(JSON.stringify({ providers: [local, { ...local, id: "other", ...provider }] }))
  const parsed = parse({ ignored: true, models: [{ id: "m", cost: 2 }] })
  assert.deepEqual(parsed.warnings, ["$.providers[1].ignored", "$.providers[1].models[0].cost"])
  assert.doesNotMatch(serializeModelConfig(parsed.config), /ignored|cost/)
  for (const [provider, field] of [
    [{ id: local.id }, "id"],
    [{ id: { toString: null } }, "id"],
    [{ baseUrl: "https://user:password@example.com" }, "baseUrl"],
    [{ models: ["a", { id: "a" }] }, "models[1]"],
    [{ models: [{ id: "m", context: 10, output: 11 }] }, "models[0].output"],
    [{ models: [{ id: "m", variants: ["low", "low"] }] }, "models[0].variants[1]"],
    [{ models: [{ id: "m", variants: [], defaultVariant: "low" }] }, "models[0].defaultVariant"],
    [{ defaultModel: "missing" }, "defaultModel"],
  ]) {
    const failed = parse(provider)
    assert.equal(failed.path, "$.providers[1]." + field)
    assert.equal(failed.ok, false)
    assert.equal(failed.config, undefined)
  }
  assert.equal(parseModelConfig(JSON.stringify({ providers: [local], preferredProvider: "missing" })).path, "$.preferredProvider")
})

test("v1 secrets in discarded fields never reach diagnostics or serialization", () => {
  const document = { providers: [local], extra: [{ api_key: "private-value" }] }
  const parsed = parseModelConfig(JSON.stringify(document))
  assert.deepEqual(parsed.detail, { code: "secret-in-config", path: "$.extra[0].api_key" })
  assert.doesNotMatch(JSON.stringify(parsed), /private-value/)
  assert.deepEqual(sanitizeModelConfig(document), emptyModelConfig())
  assert.doesNotMatch(serializeModelConfig(document), /private-value/)
})
