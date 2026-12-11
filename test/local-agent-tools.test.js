import assert from "node:assert/strict"
import test from "node:test"
import localAgentTools from "../desktop/local-agent-tools.cjs"

const { createLocalAgentTools } = localAgentTools

test("discovers PATH and known Unix locations without exposing paths or accepting arbitrary reveal targets", async () => {
  const executables = new Set(["/opt/homebrew/bin/codex", "/users/editor/.local/bin/claude", "/tools/bin/agy"])
  const lookedUp = []
  const revealed = []
  const agents = createLocalAgentTools({
    platform: "darwin", home: "/users/editor", env: { PATH: ".:/tools/bin:/tools/bin" },
    isExecutable: async file => { lookedUp.push(file); return executables.has(file) },
    reveal: file => revealed.push(file),
  })
  assert.equal(await agents.revealLocation("codex"), false, "reveal requires a completed scan")
  const scan = agents.scan()
  assert.equal(agents.scan(), scan, "concurrent requests share one scan")
  assert.deepEqual(await scan, [
    { id: "codex", source: "install" }, { id: "claude", source: "install" }, { id: "antigravity", source: "path" },
  ])
  assert.ok(lookedUp.every(file => file.startsWith("/")), "relative PATH entries are ignored")
  assert.equal(await agents.revealLocation("/users/editor/.local/bin/claude"), false)
  assert.equal(await agents.revealLocation("claude"), true)
  assert.deepEqual(revealed, ["/users/editor/.local/bin/claude"])
  executables.delete("/users/editor/.local/bin/claude")
  assert.equal(await agents.revealLocation("claude"), false, "a removed launcher is never revealed")
  assert.equal((await agents.scan())[1].source, "missing")
})

test("Windows resolves official native and npm launchers, skipping relative and remote PATH directories", async () => {
  const files = new Set(["C:\\Profile\\AppData\\Roaming\\npm\\codex.cmd", "C:\\Profile\\.local\\bin\\claude.exe", "C:\\Profile\\AppData\\Local\\agy\\bin\\agy.exe"])
  const lookedUp = []
  const agents = createLocalAgentTools({
    platform: "win32", home: "C:\\Profile",
    env: { Path: '"C:\\Program Files\\CLI";D:relative;\\\\remote\\share', APPDATA: "C:\\Profile\\AppData\\Roaming", LOCALAPPDATA: "C:\\Profile\\AppData\\Local" },
    isExecutable: async (file, windows) => { assert.equal(windows, true); lookedUp.push(file); return files.has(file) },
  })
  assert.deepEqual((await agents.scan()).map(result => result.source), ["install", "install", "install"])
  assert.match(lookedUp[0], /^C:\\Program Files\\CLI\\codex\.exe$/)
  assert.ok(lookedUp.every(file => file.startsWith("C:\\")))
})
