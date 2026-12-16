import { parseCsv } from "./io.js"
import { fields, uuid, requireData, string } from "./production-data.js"
import { boxTextStamp } from "./qa-review.js"
import { layerLocked, pageLayers } from "./layers.js"

const columns = ["id", "page", "order", "source", "base", "text", "speaker", "status", "notes", "revision"]
const header = ["version", "project", ...columns]
const maxRows = 5000
const revision = row => boxTextStamp(JSON.stringify([row.id, row.page, row.source, row.base]))

export function scriptData(state) {
  const rows = []
  function add(page, box, order) {
    const row = { id: box.id || "", page, order, source: box.script?.source ?? box.translationStamp?.source ?? box.source ?? box.text,
      base: box.text, text: box.text, speaker: box.script?.speaker || "", notes: box.script?.notes || "",
      status: box.script?.status || (box.translationStamp ? "translated" : "draft") }
    rows.push({ ...row, revision: revision(row) })
  }
  for (const page of state.pages) {
    page.boxes.forEach((box, i) => add(page.id, box, i + 1))
    page.unplaced.forEach((line, i) => add(page.id, { text: line.text, source: line.source }, page.boxes.length + i + 1))
  }
  state.queue.forEach((text, i) => add("", { text }, i + 1))
  return validateScript({ version: 1, project: state.projectId, rows })
}

export function validateScript(data) {
  fields(data, ["version", "project", "rows"])
  requireData(data.version === 1 && uuid(data.project) && Array.isArray(data.rows) && data.rows.length <= maxRows)
  for (const row of data.rows) {
    fields(row, columns)
    if (row.id !== "") uuid(row.id)
    if (row.page !== "") uuid(row.page)
    requireData(Number.isInteger(row.order) && row.order > 0 && row.order <= maxRows)
    for (const key of ["source", "base", "text"]) string(row[key], 16000)
    for (const key of ["speaker", "status", "notes"]) string(row[key], 1000)
    requireData(row.revision === revision(row) || (!row.base && !row.revision && row.revision === ""))
  }
  requireData(new Blob([JSON.stringify(data)]).size <= 4194304)
  return data
}

// Prefix spreadsheet formulas and double literal apostrophes so decoding is reversible.
const quote = v => '"' + String(v).replace(/^(?='|\s*[=+@\-\t\r])/, "'").replaceAll('"', '""') + '"'
export function scriptCsv(data) {
  validateScript(data)
  requireData(data.rows.length > 0, "empty")
  const text = [header.join(","), ...data.rows.map(row =>
    [1, data.project, ...columns.map(key => row[key])].map(quote).join(","))].join("\r\n")
  requireData(new Blob([text]).size <= 4194304)
  return text
}

export function parseScript(text, csv = false) {
  requireData(new Blob([text]).size <= 4194304)
  if (!csv) return validateScript(JSON.parse(text))
  const [names, ...lines] = parseCsv(text, { delimiter: "," })
  requireData(names?.length === header.length && header.every((key, i) => names[i] === key) && lines.length && lines.length <= maxRows)
  const project = lines[0][1]
  const rows = lines.map(cells => {
    requireData(cells.length === header.length && cells[0] === "1" && cells[1] === project && /^[1-9]\d*$/.test(cells[4]))
    return Object.fromEntries(columns.map((key, i) => [key, key === "order" ? Number(cells[i + 2]) :
      cells[i + 2].replace(/^'(?='|\s*[=+@\-\t\r])/, "")]))
  })
  return validateScript({ version: 1, project, rows })
}

export function classify(base, local, incoming) {
  if (local === incoming) return base === local ? "unchanged" : "identical"
  if (local === base) return "incoming"
  if (incoming === base) return "local"
  return "concurrent"
}

export function compareScript(state, incoming) {
  requireData(validateScript(incoming).project === state.projectId, "stale")
  const current = scriptData(state)
  const local = new Map(current.rows.filter(r => r.id).map(r => [r.id, r]))
  const counts = new Map()
  for (const r of incoming.rows) counts.set(r.id, (counts.get(r.id) || 0) + 1)
  const result = incoming.rows.map(row => {
    const here = local.get(row.id)
    const kind = !row.id || counts.get(row.id) !== 1 || (here && row.page !== here.page) ? "ambiguous"
      : !here ? row.revision ? "missing" : "added" : classify(row.base, here.text, row.text)
    return { kind, row, here }
  })
  for (const row of local.values()) if (!counts.has(row.id)) result.push({ kind: "missing", row, here: row })
  return result
}

export function mergeScript(state, changes, commit) {
  const writes = []
  const seen = new Set()
  for (const { row, here, kind, resolution } of changes) {
    if (resolution === undefined) continue
    requireData(!["ambiguous", "missing"].includes(kind) && !seen.has(row.id))
    seen.add(row.id)
    const page = state.pages.find(p => p.id === row.page)
    requireData(page && !layerLocked(pageLayers(page).find(layer => layer.kind === "text")), "locked")
    const target = page.boxes.find(b => b.id === row.id)
    const text = string(resolution, 16000)
    if (kind === "added") {
      requireData(!target && text.trim() && !page.unplaced.some(line => line.id === row.id))
      writes.push(() => page.unplaced.push({ id: row.id, box: null, text, source: row.source }))
    } else {
      requireData(target && target.text === here?.text && row.id === here.id, "stale")
      const { speaker, status, notes } = row
      writes.push(() => {
        target.text = text
        target.script = { speaker, status, notes, source: row.source }
      })
    }
  }
  if (writes.length) {
    commit()
    for (const write of writes) write()
  }
  return writes.length
}
