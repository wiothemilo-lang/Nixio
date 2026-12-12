import assert from "node:assert/strict"
import test from "node:test"
import { SLASH_COMMANDS, parseSlashCommand } from "../src/agent-commands.js"
import { BUILTIN_SKILLS } from "../src/agent-skills.js"

test("slash command flags only match the first word of the argument", () => {
  // "off now" used to read as a plan prompt, which turned Plan Mode ON for a user who asked to leave it.
  assert.deepEqual(parseSlashCommand("/plan off"), { kind: "plan", enabled: false })
  assert.deepEqual(parseSlashCommand("/plan OFF"), { kind: "plan", enabled: false })
  assert.equal(parseSlashCommand("/plan off now").kind, "usage")
  assert.match(parseSlashCommand("/plan off now").text, /\/plan off/)

  // "ai now" used to fall back to the deterministic compact without telling anyone.
  assert.deepEqual(parseSlashCommand("/compact ai"), { kind: "compact", useLlm: true })
  assert.deepEqual(parseSlashCommand("/compact AI"), { kind: "compact", useLlm: true })
  assert.equal(parseSlashCommand("/compact ai now").kind, "usage")
  assert.equal(parseSlashCommand("/compact ai now").useLlm, undefined)
  assert.deepEqual(parseSlashCommand("/compact"), { kind: "compact", useLlm: false })

  // A plan prompt that starts with any other word still runs as a prompt.
  assert.deepEqual(parseSlashCommand("/plan kiểm tra chương"), { kind: "plan", enabled: true, prompt: "kiểm tra chương" })
  assert.deepEqual(parseSlashCommand("/plan"), { kind: "plan", enabled: true })

  assert.equal(parseSlashCommand("xin chào"), null)
  assert.equal(parseSlashCommand("/help").kind, "help")
  assert.deepEqual(parseSlashCommand("/skill shounen"), { kind: "skill", skillId: "shounen" })
})

test("lettering uses the normal prompt flow with an optional page request", () => {
  const command = parseSlashCommand("/letter trang 2")
  assert.equal(command.kind, "prompt")
  assert.match(command.prompt, /trang 2/)
  assert.match(command.prompt, /list_unplaced_dialogue.*place_unplaced_dialogue/)
  assert.match(parseSlashCommand("/letter").prompt, /trang đang mở/)
  assert.match(parseSlashCommand("/help").text, /\/letter/)
})

test("specialized slash commands and skills cover layout, fonts, continuity, cleanup, preflight and sfx", () => {
  assert.match(parseSlashCommand("/layout trang 1").prompt, /detect_layout_collisions/)
  assert.match(parseSlashCommand("/fonts").prompt, /inspect_fonts/)
  assert.match(parseSlashCommand("/continuity Naruto").prompt, /search_translation_memory/)
  assert.match(parseSlashCommand("/cleanup").prompt, /inspect_cleanup_quality/)
  assert.match(parseSlashCommand("/preflight").prompt, /check_export_preflight.*inspect_fonts.*inspect_qa_findings/)
  const names = new Set(SLASH_COMMANDS.map((c) => c.name))
  for (const required of ["layout", "fonts", "continuity", "cleanup", "preflight", "letter", "qc", "plan", "help"]) {
    assert.ok(names.has(required), `missing ${required} in SLASH_COMMANDS`)
  }
  const skillIds = BUILTIN_SKILLS.map((s) => s.id)
  assert.equal(new Set(skillIds).size, skillIds.length, "no duplicate skill ids")
  assert.ok(skillIds.includes("sfx"))
  assert.ok(skillIds.includes("cleanup"))
})
