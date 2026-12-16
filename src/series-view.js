import { reviewedTerms, profile, profileFields, characterFields, seriesKey, linkKey, linkedSeries, seriesSelection, continuity } from "./series.js"
import { requireData, uuid } from "./production-data.js"

export function seriesView(ui) {
  const { state, translation, body, field, el, button, group, save, upload, tr, say } = ui
  const settings = translation.settings()
  const link = linkKey + uuid(state.projectId)
  const entries = Object.keys(localStorage).filter(k => k.startsWith(seriesKey)).slice(0, 32)
    .flatMap(k => {
      try { return [profile(JSON.parse(localStorage.getItem(k)))] } catch { return [] }
    })
  const linked = linkedSeries(state.projectId, settings)
  const originalLink = localStorage.getItem(link)
  const choose = field("series", linked?.id || "", [["", tr("new")], ...entries.map(e => [e.id, e.title])])
  const create = () => ({ version: 1, id: crypto.randomUUID(), title: "", source: settings.source, target: settings.target,
    direction: settings.direction, notes: "", glossary: "", typography: "", summary: "", characters: [] })
  const panel = group("section")
  const linkStatus = el("p", localStorage.getItem(link) ? linked?.title || tr("conflict") : tr("unlinked"))
  function edit(item, source = "new") {
    let imported = source === "import"
    const key = seriesKey + item.id
    let original = localStorage.getItem(key)
    if (source === "stored") {
      requireData(original, "stale")
      item = profile(JSON.parse(original))
      requireData(seriesKey + item.id === key, "stale")
    }
    const controls = profileFields.map(k => field(k === "title" ? "name" : k, item[k],
      ["notes", "glossary", "summary"].includes(k) ? "area" : k === "direction" ? [["rtl","RTL"],["ltr","LTR"]] : null))
    const people = group("section")
    const rows = new Set()
    function add(person = {}) {
      requireData(rows.size < 120)
      const inputs = characterFields.map(k => field(k, person[k] || (k === "origin" ? "manual" : ""),
        k === "origin" ? ["manual", "suggestion", "approved"].map(v => [v, tr(v)]) : null))
      const row = group("grid", ...inputs.map(f => f.label), button(tr("remove"), () => {
        row.remove()
        rows.delete(inputs)
      }))
      rows.add(inputs)
      people.append(row)
    }
    item.characters.forEach(add)
    const values = (keys, fields) => Object.fromEntries(keys.map((k,i) => [k, fields[i].node.value]))
    const read = () => profile({ id: item.id, version: 1, ...values(profileFields, controls),
      characters: [...rows].map(row => values(characterFields, row)) })
    function persist(connect) {
      const data = read()
      requireData(original === localStorage.getItem(key) && originalLink === localStorage.getItem(link), "stale")
      if (original) {
        const saved = profile(JSON.parse(original))
        requireData(saved.source === data.source && saved.target === data.target, "conflict")
      }
      requireData(original || entries.length < 32)
      if (connect) {
        requireData(settings.source === data.source && settings.target === data.target, "conflict")
        if (localStorage.getItem(link) !== data.id && !confirm(tr("share"))) return
      }
      if (imported && original && !confirm(tr("replaceSeries") + "\n" + profile(JSON.parse(original)).title + " → " + data.title)) return
      requireData(original === localStorage.getItem(key) && originalLink === localStorage.getItem(link), "stale")
      const serialized = JSON.stringify(data)
      localStorage.setItem(key, serialized)
      // A quota error saving the link can be retried against this exact profile revision.
      original = serialized
      imported = false
      if (connect) localStorage.setItem(link, data.id)
      ui.show("series")
      say(tr("done"))
    }
    const report = group("section")
    function includeMemory() {
      const data = read()
      requireData(settings.source === data.source && settings.target === data.target, "conflict")
      const { lines, conflicts } = reviewedTerms(ui.translationMemory.snapshot(), data)
      const merged = [data.glossary, ...lines].filter(Boolean).join("\n")
      profile({ ...data, glossary: merged })
      report.replaceChildren(el("strong", tr("conflict") + " · " + conflicts.length),
        ...conflicts.map(values => el("p", values.join(" · "))))
      if (lines.length && confirm(tr("addTerms") + " · " + lines.length + "\n" + lines.slice(0, 8).join("\n"))) {
        controls[profileFields.indexOf("glossary")].node.value = merged
      }
      say(tr("addTerms") + " · " + lines.length)
    }
    function inspect() {
      const data = read()
      const { rows: hits, tokens } = seriesSelection(data, ui.selectedPage())
      const issues = continuity(data, state.pages, settings.glossary)
      report.replaceChildren(el("strong", tr("context") + " · " + hits.length + " · ≈ " + tokens + " " + tr("tokens")),
        ...hits.map(r => el("p", r.match + " → " + r.target + " · " + (r.chapter || data.title))),
        el("strong", tr("conflict") + " · " + issues.length))
      const decisionsKey = "nixio.continuity.1." + state.projectId + "." + item.id
      const decisions = new Map(JSON.parse(localStorage.getItem(decisionsKey) || "[]"))
      for (const issue of issues) {
        const result = field("decision", decisions.get(issue.stamp) || "open",
          ["open", "accepted", "ignored", "fixed"].map(v => [v, tr(v)]))
        result.node.onchange = () => ui.handle(() => {
          const current = new Map(JSON.parse(localStorage.getItem(decisionsKey) || "[]"))
          current.set(issue.stamp, result.node.value)
          localStorage.setItem(decisionsKey, JSON.stringify([...current].slice(-500)))
        })
        const row = group("row", el("p", tr(issue.kind) + " · " + issue.detail), result.label)
        if (issue.page >= 0) row.append(button("↗ " + (issue.page + 1), () => {
          const p = state.pages[issue.page]
          ui.dialog.close()
          ui.selectPage(p)
          ui.selectBox(p.boxes[issue.box])
        }))
        report.append(row)
      }
    }
    panel.replaceChildren(group("grid", ...controls.map(c => c.label)), el("p", tr("syntax")), el("p", tr("variants")), people,
      group("row", button("+ " + tr("canonical"), () => add()), button(tr("save"), () => persist(false)),
        button(tr("link"), () => persist(true), true), button(tr("download"), () => save("series.json", read())),
        button(tr("inspect"), inspect), button(tr("addTerms"), includeMemory),
        ...(imported && original ? [button(tr("copy"), () => edit({ ...read(), id: crypto.randomUUID() }))] : [])), report)
    if (item.title) inspect()
  }
  choose.node.onchange = () => ui.handle(() => {
    const selected = entries.find(e => e.id === choose.node.value)
    if (selected) edit(selected, "stored")
    else edit(create())
  })
  body.append(group("row", choose.label, linkStatus, button(tr("unlink"), () => {
    requireData(originalLink === localStorage.getItem(link), "stale")
    localStorage.removeItem(link)
    ui.show("series")
  }), upload(tr("load"), ".json", async file => edit(profile(JSON.parse(await file.text())), "import"), 400000)), panel)
  if (linked) edit(linked, "stored")
  else edit(create())
}
