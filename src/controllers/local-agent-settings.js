const sources = new Set(["path", "install", "missing"])

export function setupLocalAgentSettings({ byId, t, desktop = globalThis.khungThoaiDesktop } = {}) {
  const root = byId("local-agent-settings")
  const notice = byId("local-agent-notice")
  const scanButton = byId("local-agent-scan")
  const rows = [...root.querySelectorAll("[data-local-agent]")]
  const supported = typeof desktop?.localAgentScan === "function"
  const results = new Map()
  let scanning = false
  let attempted = false
  let noticeKey = supported ? "start" : "desktop"

  function render() {
    scanButton.hidden = !supported
    scanButton.disabled = scanning
    notice.textContent = t(`settings.localAgent.${noticeKey}`, { count: [...results.values()].filter(source => source !== "missing").length })
    for (const row of rows) {
      const source = results.get(row.dataset.localAgent) ?? "unknown"
      const status = row.querySelector("[data-local-agent-status]")
      const reveal = row.querySelector("[data-local-agent-reveal]")
      status.textContent = t(`settings.localAgent.${source}`)
      status.dataset.source = source
      reveal.hidden = source !== "path" && source !== "install"
      reveal.disabled = scanning
    }
  }

  async function scan() {
    if (!supported || scanning) return
    scanning = true
    attempted = true
    noticeKey = "scanning"
    render()
    try {
      const response = await desktop.localAgentScan()
      if (!Array.isArray(response)) throw new Error("Invalid local agent scan response")
      results.clear()
      for (const { id, source } of response) if (sources.has(source)) results.set(id, source)
      noticeKey = "finished"
    } catch {
      results.clear()
      noticeKey = "scanFailed"
    } finally {
      scanning = false
      render()
    }
  }

  scanButton.addEventListener("click", scan)
  for (const row of rows) {
    const reveal = row.querySelector("[data-local-agent-reveal]")
    reveal.addEventListener("click", async () => {
      let opened = false
      try { opened = await desktop?.localAgentReveal?.(row.dataset.localAgent) } catch { /* The file may have been moved. */ }
      if (opened) return
      noticeKey = "revealFailed"
      render()
    })
    const guide = row.querySelector("a")
    guide.addEventListener("click", async (event) => {
      if (!desktop?.openExternal) return
      event.preventDefault()
      try { await desktop.openExternal(guide.href) } catch {
        noticeKey = "guideFailed"
        render()
      }
    })
  }
  render()

  return {
    render,
    refreshIfVisible() {
      if (!attempted && root.closest("dialog")?.open && !root.closest("[hidden]")) void scan()
    },
  }
}
