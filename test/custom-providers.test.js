import assert from "node:assert/strict"
import test from "node:test"
import {
  PROVIDER_CONFIG_CODES,
  customModelLimit,
  customProviderLimit,
  parseProviderConfig,
} from "../src/custom-providers.js"

const opencodeStyle = {
  $schema: "https://opencode.ai/config.json",
  provider: {
    openrouter: {
      npm: "@ai-sdk/openai-compatible",
      name: "OpenRouter",
      options: { baseURL: "https://openrouter.ai/api/v1/" },
      models: { "deepseek/deepseek-v4.1-flash": { name: "DeepSeek V4.1 Flash", limit: { context: 128000 } } },
    },
    local: { options: { baseURL: "http://localhost:11434/v1" }, models: { "qwen2.5:7b": {} } },
  },
  model: "openrouter/deepseek/deepseek-v4.1-flash",
}

test("an OpenCode provider block becomes selectable OpenAI-compatible models", () => {
  const parsed = parseProviderConfig(JSON.stringify(opencodeStyle))
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.models.map((model) => [model.ref, model.baseUrl, model.modelName]), [
    ["openrouter/deepseek/deepseek-v4.1-flash", "https://openrouter.ai/api/v1", "DeepSeek V4.1 Flash"],
    ["local/qwen2.5:7b", "http://localhost:11434/v1", "qwen2.5:7b"],
  ])
  assert.equal(parsed.defaultModel.ref, "openrouter/deepseek/deepseek-v4.1-flash")
  assert.equal(parsed.providers[1].name, "local", "a missing name falls back to the id")
})

test("a config that carries a key, token or header is refused without echoing it", () => {
  for (const options of [
    { baseURL: "https://api.example.com/v1", apiKey: "sk-secret-1" },
    { baseURL: "https://api.example.com/v1", headers: { Authorization: "Bearer sk-secret-1" } },
    { baseURL: "https://api.example.com/v1", apiKey: "{env:OPENROUTER_API_KEY}" },
  ]) {
    const parsed = parseProviderConfig({ provider: { p: { options, models: { m: {} } } } })
    assert.equal(parsed.ok, false)
    assert.equal(parsed.errors[0].code, PROVIDER_CONFIG_CODES.SECRET)
    assert.equal(JSON.stringify(parsed).includes("sk-secret-1"), false)
  }
})

test("unsupported adapters, bad URLs, ids and defaults are reported with their path", () => {
  const code = (config) => parseProviderConfig(config).errors?.[0]?.code
  assert.equal(code({ provider: { a: { npm: "@ai-sdk/anthropic", options: { baseURL: "https://x.example" }, models: { m: {} } } } }), PROVIDER_CONFIG_CODES.NPM)
  assert.equal(code({ provider: { a: { options: { baseURL: "http://api.example.com/v1" }, models: { m: {} } } } }), PROVIDER_CONFIG_CODES.BASE_URL)
  assert.equal(code({ provider: { a: { options: { baseURL: "https://x.example/v1?key=1" }, models: { m: {} } } } }), PROVIDER_CONFIG_CODES.BASE_URL)
  assert.equal(code({ provider: { "Bad Id": { options: { baseURL: "https://x.example" }, models: { m: {} } } } }), PROVIDER_CONFIG_CODES.PROVIDER_ID)
  assert.equal(code({ provider: { a: { options: { baseURL: "https://x.example" }, models: {} } } }), PROVIDER_CONFIG_CODES.NO_MODELS)
  assert.equal(code({ provider: { a: { options: { baseURL: "https://x.example" }, models: { " m": {} } } } }), PROVIDER_CONFIG_CODES.MODEL_ID)
  assert.equal(code({ provider: { a: { options: { baseURL: "https://x.example" }, models: { m: {} } } }, model: "a/zz" }), PROVIDER_CONFIG_CODES.DEFAULT_MODEL)
  assert.equal(code("{not json"), PROVIDER_CONFIG_CODES.JSON)
  assert.equal(code("[]"), PROVIDER_CONFIG_CODES.SHAPE)
  assert.equal(code("x".repeat(70000)), PROVIDER_CONFIG_CODES.TOO_LARGE)
  const many = Object.fromEntries(Array.from({ length: customProviderLimit + 1 }, (_, i) => ["p" + i, { options: { baseURL: "https://x.example" }, models: { m: {} } }]))
  assert.equal(code({ provider: many }), PROVIDER_CONFIG_CODES.TOO_MANY_PROVIDERS)
  const models = Object.fromEntries(Array.from({ length: customModelLimit + 1 }, (_, i) => ["m" + i, {}]))
  assert.equal(code({ provider: { a: { options: { baseURL: "https://x.example" }, models } } }), PROVIDER_CONFIG_CODES.TOO_MANY_MODELS)
})

function currentConfig(model) {
  return { providers: { p: { settings: { baseUrl: "https://example.org/v1" }, models: { "team/m": model } } } }
}

test("current OpenCode diagnostics identify ignored settings and unsupported efforts without keeping them", () => {
  const config = currentConfig({
    capabilities: { reasoning: { supported: true, effort: ["low", "extreme", "medium"] } },
    settings: { reasoningEffort: "medium", temperature: 0.9 },
    variants: [{ id: "high", disabled: true }],
  })
  config.providers.p.settings.timeout = 7
  const result = parseProviderConfig(config)
  const path = "$.providers.p.models.team/m"
  assert.deepEqual(result.warnings, [
    "$.providers.p.settings.timeout",
    path + ".settings.temperature",
    path + ".capabilities.reasoning.effort[1]",
    path + ".variants[0]",
  ])
  assert.deepEqual(result.models[0].variants, ["low", "medium"])
  assert.equal(result.models[0].defaultVariant, "medium")
  assert.equal(result.models[0].settings, undefined)
})

test("invalid OpenCode fields report the original source path rather than the normalized field", () => {
  for (const [model, field] of [
    [{ modelID: "" }, "modelID"],
    [{ capabilities: { tools: "no" } }, "capabilities.tools"],
    [{ modalities: { input: "image" } }, "modalities.input"],
    [{ limit: { context: 2, output: 3 } }, "limit.output"],
    [{ capabilities: { reasoning: { supported: 1 } } }, "capabilities.reasoning.supported"],
    [{ defaultVariant: "high", variants: ["low"] }, "defaultVariant"],
  ]) {
    const result = parseProviderConfig(currentConfig(model))
    assert.equal(result.ok, false)
    assert.equal(result.errors[0].path, "$.providers.p.models.team/m." + field)
  }
  assert.equal(parseProviderConfig({ ...currentConfig({}), provider: {} }).errors[0].path, "$.provider")
})

test("OpenCode import rejects nested credential fields and references even in ignored arrays", () => {
  for (const extra of [
    { "X-API-Key": "private-value" }, { access_token: "private-value" }, { headers: ["private-value"] },
    "{file:private-value}", "{env:PRIVATE_VALUE}", "${PRIVATE_VALUE}", { "{env:PRIVATE_VALUE}": true },
  ]) {
    const result = parseProviderConfig(currentConfig({ extra: [extra] }))
    assert.equal(result.errors[0].code, PROVIDER_CONFIG_CODES.SECRET)
    assert.deepEqual(result.warnings, [])
    assert.doesNotMatch(JSON.stringify(result), /private[-_]value/i)
  }
})
