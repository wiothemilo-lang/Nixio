import { buildHandoff, readHandoff, handoffCopy, handoffProfiles, packageLimit } from "./handoff.js"
import { attachQaReviewState } from "./qa-review.js"
import { scriptData } from "./script-sync.js"
import { linkedSeries, retrieveSeries } from "./series.js"
import { auditPagesFonts, waitForStartupFonts } from "./fonts.js"
import { isCurrent, requireData } from "./production-data.js"

const assetUrls = import.meta.glob("./assets/fonts/*", { query: "?url", import: "default" })
async function bundledAssets() {
  const result = {}
  for (const [path, load] of Object.entries(assetUrls)) {
    const response = await fetch(await load())
    requireData(response.ok)
    result[path.split("/").at(-1)] = new Uint8Array(await response.arrayBuffer())
  }
  return result
}

export async function handoffView(ui) {
  const { state, projects, body, field, el, tr, button, group, upload, save, say, exclusive, qaReview } = ui
  let loaded
  const assets = () => loaded ??= bundledAssets().catch(error => {
    loaded = null
    throw error
  })
  const incoming = group("section")
  const valid = isCurrent(state, projects)
  body.append(group("row", upload(tr("openPack"), ".zip", async file => {
    incoming.replaceChildren()
    const { project, extras, kind } = await readHandoff(file, await assets())
    requireData(valid(), "stale")
    const copy = handoffCopy(project)
    incoming.append(el("strong", tr(kind) + " · " + project.pages.length + " · " + tr("verified")),
      group("row", button(tr("download") + " .khungthoai", () => save(copy.name, copy)),
        ...Object.entries(extras).map(([k,v]) => button(k + ".json", () => save(k + ".json", v))),
        button(tr("openCopy"), () => exclusive(async () => {
          requireData(valid() && projects.projectInfo().saved && !state.practiceMode, "saveFirst")
          if (!confirm(tr("openCopy") + "?")) return
          if (await projects.loadProject(copy)) ui.dialog.close()
          else say(tr("failed"))
        }))))
  }, packageLimit)), incoming)
  if (!state.pages.length) return say(tr("empty"))
  await waitForStartupFonts()
  if (!ui.live()) return
  const fonts = auditPagesFonts(state.pages).entries.map(({ family, status }) => ({
    family, source: status.source, state: status.state,
  }))
  const series = linkedSeries(state.projectId, ui.translation.settings())
  const kind = field("pack", "translator", Object.keys(handoffProfiles).map(k => [k, tr(k)]))
  const keys = ["script", "qa", "fonts", "series", "licenses"]
  const options = keys.map(k => field(k, false))
  const preview = el("p")
  const project = projects.projectBlob()
  const selected = key => options[keys.indexOf(key)].node.checked
  function extraFiles() {
    const data = {}
    if (selected("script")) data.script = scriptData(state)
    if (selected("qa")) {
      const lint = ui.exportUi.lintPages(state.pages)
      const issues = attachQaReviewState(lint.issues, qaReview.review())
      data.qa = { total: lint.total, open: issues.filter(f => f.state === "open").length + Math.max(0, lint.total - issues.length) }
    }
    if (selected("fonts")) data.fonts = fonts
    if (selected("series") && series) {
      const relevant = new Set(state.pages.flatMap(page => retrieveSeries(series, page)).map(e => e.source))
      data.series = { ...series, characters: series.characters.filter(c => c.origin !== "suggestion" && relevant.has(c.canonical)),
        summary: "", notes: "", glossary: "" }
    }
    return data
  }
  let version = 0
  async function refresh() {
    const frame = ++version
    preview.textContent = ""
    const extras = extraFiles()
    const fonts = selected("licenses") ? Object.values(await assets()) : []
    if (frame !== version || !ui.live()) return
    const size = project.size + new Blob([JSON.stringify(extras), ...fonts]).size
    preview.textContent = ["chapter.khungthoai", ...Object.keys(extras).map(k => k + ".json"),
      "≈ " + Math.ceil(size / 1024) + " KiB", selected("licenses") ? "+ WOFF2 / OFL" : ""].filter(Boolean).join(" · ")
  }
  kind.node.onchange = () => ui.handle(() => {
    options.forEach(({node},i) => {
      node.disabled = keys[i] === "series" && !series
      node.checked = !node.disabled && handoffProfiles[kind.node.value].includes(keys[i])
      node.onchange = () => ui.handle(refresh)
    })
    return refresh()
  })
  body.append(kind.label, group("grid", ...options.map(o => o.label)), preview, el("p", tr("excluded")),
    ...fonts.map(f => el("p", f.family + " · " + tr(f.source) + " · " + tr(["missing", "failed"].includes(f.state) ? "font-" + f.state : f.state))),
    group("row", button(tr("download") + " ZIP", () => exclusive(async () => {
      requireData(valid(), "stale")
      const profile = kind.node.value
      const extras = extraFiles()
      const bundled = selected("licenses") ? await assets() : {}
      const result = await buildHandoff(profile, project, extras, bundled)
      requireData(valid(), "stale")
      save("Nixio-" + profile + ".zip", result)
      say(tr("done") + " · " + result.size + " B")
    }), true)))
  kind.node.onchange()
}
