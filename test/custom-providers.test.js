import assert from "node:assert/strict"
import test from "node:test"
import {
  PROVIDER_CONFIG_CODES,
  PROVIDER_CONFIG_STORAGE_KEY,
  customModelLimit,
  customProviderLimit,
  loadProviderConfigText,
  parseProviderConfig,
  saveProviderConfigText,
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

function memoryStorage() {
  const map = new Map()
  return { map, getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), removeItem: (key) => map.delete(key) }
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

test("only a valid config is persisted, and an empty one clears storage", () => {
  const storage = memoryStorage()
  assert.equal(saveProviderConfigText('{"provider":{"a":{"options":{"apiKey":"k"}}}}', storage).ok, false)
  assert.equal(storage.map.has(PROVIDER_CONFIG_STORAGE_KEY), false)
  const text = JSON.stringify(opencodeStyle)
  assert.equal(saveProviderConfigText(text, storage).ok, true)
  assert.equal(loadProviderConfigText(storage), text)
  assert.equal(saveProviderConfigText("  ", storage).ok, true)
  assert.equal(loadProviderConfigText(storage), "")
})
