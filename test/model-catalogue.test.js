import assert from "node:assert/strict"
import test from "node:test"
import { catalogueChoices, sameModel, settingsForModel, translationChoice } from "../src/model-catalogue.js"
import { parseModelConfig } from "../src/model-config.js"

test("two gateways with identical IDs keep distinct metadata and API aliases without changing Translation", () => {
  const providers = ["one", "two"].map(id => ({
    id, label: id, type: "openai", baseUrl: "https://" + id + ".example/v1",
    models: [{ id: "alias/shared", apiId: "vendor/model-name", name: "Model", variants: id === "one" ? ["low"] : ["high"] }],
    defaultModel: "alias/shared",
  }))
  const { config } = parseModelConfig(JSON.stringify({ version: 1, providers }))
  const choices = catalogueChoices(config, () => null)
  const base = { provider: "openai", baseUrl: providers[0].baseUrl, llmModel: "vendor/model-name" }
  assert.equal(translationChoice(base, choices).providerId, "one")
  const target = choices.find(item => sameModel(item, { providerId: "two", id: "alias/shared" }))
  assert.deepEqual(target.efforts, ["high"])
  const chat = settingsForModel(base, target, choices, "high")
  assert.equal(chat.llmModel, "vendor/model-name")
  assert.equal(chat.modelMetadata.providerId, "two")
  assert.equal(chat.baseUrl, providers[1].baseUrl)
  assert.equal(base.baseUrl, providers[0].baseUrl)
  assert.equal(base.effort, undefined)
})
