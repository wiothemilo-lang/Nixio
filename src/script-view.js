import { scriptData, scriptCsv, parseScript, compareScript, mergeScript } from "./script-sync.js"
import { diffWords } from "./text-diff.js"
import { isCurrent, requireData } from "./production-data.js"

export function scriptView(ui) {
  const { body, state, projects, group, el, tr, button, upload, save, say, field } = ui
  const panel = group("section")
  function review(data) {
    const valid = isCurrent(state, projects)
    const rows = compareScript(state, data)
    const all = rows.filter(c => c.kind !== "unchanged" || c.row.notes !== c.here?.notes ||
      c.row.status !== c.here?.status || c.row.speaker !== c.here?.speaker)
    const selected = new Set()
    let index = 0
    function draw() {
      panel.replaceChildren()
      if (!all.length) return say(tr("unchanged"))
      const change = all[index]
      const { row, kind, here } = change
      const options = all.map((c, i) => [String(i), (c.decided ? "✓ " : "") + (i + 1) + " · " + tr(c.kind) + " · " + c.row.text.slice(0, 32)])
      const picker = field("sync", String(index), options)
      picker.node.onchange = () => { index = Number(picker.node.value); draw() }
      const page = state.pages.find(p => p.id === row.page)
      const current = el("p")
      const incoming = el("p")
      for (const part of diffWords(here?.text || "", row.text)) {
        if (part.type !== "insert") current.append(el(part.type === "delete" ? "del" : "span", part.text))
        if (part.type !== "delete") incoming.append(el(part.type === "insert" ? "ins" : "span", part.text))
      }
      const img = el("img")
      img.alt = page?.name || ""
      if (page) img.src = page.url
      const manual = field("edit", change.draft ?? change.resolution ?? row.text, "area")
      manual.node.oninput = () => { change.draft = manual.node.value }
      const choose = field("select", selected.has(change))
      choose.node.disabled = Boolean(change.decided)
      choose.node.onchange = () => choose.node.checked ? selected.add(change) : selected.delete(change)
      const actions = group("row")
      const resolve = value => {
        selected.delete(change)
        change.decided = true
        change.resolution = value
        index = Math.min(all.length - 1, index + 1)
        draw()
      }
      if (!["missing", "ambiguous"].includes(kind)) {
        actions.append(choose.label, button(tr("accept"), () => resolve(row.text)),
          button(tr("edit"), () => resolve(manual.node.value)))
      } else manual.node.disabled = true
      actions.append(button(tr("keep"), () => resolve(undefined)))
      const accept = items => {
        for (const item of items) {
          if (item.decided) continue
          item.decided = true
          item.resolution = item.row.text
        }
        selected.clear()
        draw()
      }
      panel.append(group("row", picker.label, el("strong", tr(kind)), el("span", row.speaker + " · " + row.status)),
        el("p", tr("original") + " · " + row.source + "\n" + row.notes),
        group("pair", group("section", el("strong", tr("local")), current,
          el("p", [here?.speaker, here?.status, here?.notes].filter(Boolean).join(" · "))),
          group("section", el("strong", tr("incoming")), incoming,
            el("p", [row.speaker, row.status, row.notes].filter(Boolean).join(" · ")))),
        group("pair", img, group("section", manual.label, actions)),
        group("row", button(tr("selected"), () => accept(selected)),
          button(tr("safe"), () => accept(all.filter(c => c.kind === "incoming"))),
          button(tr("apply") + " (" + all.filter(c => c.resolution !== undefined).length + ") · " + tr("rejectRest"), () => {
            requireData(valid() && !ui.projectBusy(), "stale")
            const count = mergeScript(state, all, () => ui.checkpoint(undefined, { label: tr("sync"), kind: "script" }))
            ui.render()
            panel.replaceChildren()
            say(tr("done") + " · " + count)
          }, true)))
    }
    draw()
  }
  body.append(group("row", button(tr("download") + " JSON", () => save("dialogue.json", scriptData(state))),
    button(tr("download") + " CSV", () => save("dialogue.csv", new Blob([scriptCsv(scriptData(state))], { type: "text/csv;charset=utf-8" }))),
    upload(tr("load"), ".json,.csv", async file => review(parseScript(await file.text(), /\.csv$/i.test(file.name))))),
    el("p", tr("scriptHelp")), panel)
}
