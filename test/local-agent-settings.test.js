import assert from "node:assert/strict"
import test from "node:test"
import { setupLocalAgentSettings } from "../src/controllers/local-agent-settings.js"

function element() {
  const listeners = new Map()
  return { dataset: {}, addEventListener: (event, handler) => listeners.set(event, handler), click: event => listeners.get("click")?.(event) }
}

function settingsFixture(desktop) {
  const status = element(), guide = element(), reveal = element()
  const dialog = { open: false }
  guide.href = "https://learn.chatgpt.com/docs/codex/cli"
  const row = {
    dataset: { localAgent: "codex" },
    querySelector: selector => ({ "[data-local-agent-status]": status, "[data-local-agent-reveal]": reveal, a: guide })[selector],
  }
  const root = { querySelectorAll: () => [row], closest: selector => selector === "dialog" ? dialog : null }
  const notice = element(), scan = element()
  const byId = id => ({ "local-agent-settings": root, "local-agent-notice": notice, "local-agent-scan": scan })[id]
  const settings = setupLocalAgentSettings({ byId, desktop, t: key => key })
  return { settings, dialog, status, notice, scan, reveal, guide }
}

test("detects lazily in the visible settings dialog, reveals a found CLI and retries missing files", async () => {
  let scans = 0
  const revealed = [], opened = []
  const { settings, status, dialog, scan, notice, guide, reveal } = settingsFixture({
    localAgentScan: async () => { scans++; return [{ id: "codex", source: scans === 1 ? "path" : "missing" }] },
    localAgentReveal: async id => { revealed.push(id); return false },
    openExternal: async url => opened.push(url),
  })
  settings.refreshIfVisible()
  assert.equal(scans, 0)
  dialog.open = true
  settings.refreshIfVisible()
  assert.equal(scan.disabled, true)
  await Promise.resolve()
  settings.refreshIfVisible()
  assert.equal(scans, 1)
  assert.equal(status.dataset.source, "path")
  assert.equal(reveal.hidden, false)
  await reveal.click()
  assert.deepEqual(revealed, ["codex"])
  assert.match(notice.textContent, /revealFailed$/)
  await guide.click({ preventDefault() {} })
  assert.deepEqual(opened, [guide.href])
  await scan.click()
  assert.equal(reveal.hidden, true)
  assert.equal(status.dataset.source, "missing")
})

test("Web shows the guide and desktop-only scan state", () => {
  const { scan, reveal, notice } = settingsFixture(null)
  assert.equal(scan.hidden, true)
  assert.equal(reveal.hidden, true)
  assert.match(notice.textContent, /desktop$/)
})
