import { drawLetteringPreview } from "./canvas.js"
import { redrawLayout } from "./redraw.js"
import { cleanupRectangle } from "./cleanup.js"
import { attachQaReviewState, qaReviewStates } from "./qa-review.js"
import { waitForStartupFonts } from "./fonts.js"
import { isCurrent, requireData } from "./production-data.js"
import { inspectCleanupMetricsBatch, inspectLayout, targetFor, proofImage, pruneProof } from "./visual-proof.js"

export async function proofView(ui) {
  const { state, projects, el, button, field, body, group, say, tr, qaReview } = ui
  requireData(state.pages.length, "empty")
  const pages = state.pages
  let valid = isCurrent(state, projects)
  const sheet = el("div", "", "proof-strip prod-row")
  const tools = group("row")
  const view = group("pair")
  const info = el("p")
  body.append(info, sheet, tools, view)
  const sample = el("canvas")
  const raw = []
  const tiles = []
  let scanned = 0
  let index = 0
  let selected = 0
  const all = [["", tr("all")]]
  const severity = field("severity", "", all.concat(["warning", "info", "error"].map(k => [k, tr(k)])))
  const filter = field("page", "", all.concat(pages.map((p,i) => [String(i+1), String(i+1)])))
  const modes = ["marks", "margins", "direction", "masks", "before"].map(k => field(k, k === "marks"))
  const report = () => attachQaReviewState(raw, qaReview.review())
  function go(n) {
    index += n
    draw()
  }
  const describe = issue => [tr(issue.type), issue.message || issue.detail, issue.suggestion].filter(Boolean).join(" · ")
  let painting = 0
  const proof = el("canvas")
  const preview = el("div", "", "prod-preview")
  const detail = group("section")
  view.append(preview, detail)
  function draw() {
    if (!ui.live() || !valid()) return say(tr("stale"))
    const findings = report()
    const list = findings.filter(f => (!severity.node.value || f.severity === severity.node.value) &&
      (!filter.node.value || f.pageIndex === Number(filter.node.value)))
    index = list.length ? (index + list.length) % list.length : 0
    const finding = list[index]
    const open = findings.filter(f => f.state === "open")
    info.textContent = tr("done") + " " + (findings.length - open.length) + "/" + findings.length +
      " · " + tr("open") + " " + open.length + " · " + tr("unplaced") + " " + state.queue.length
    const perPage = Map.groupBy(open, issue => issue.pageIndex)
    info.textContent += " · " + tr("readyPages") + " " +
      pages.slice(0, scanned).filter((_, i) => !perPage.get(i + 1)?.some(f => f.severity === "warning")).length + "/" + pages.length
    tiles.forEach((node,i) => {
      if (i >= scanned) {
        node.lastChild.textContent = (i+1) + " · …"
        node.title = tr("proof") + "…"
        node.setAttribute("aria-label", pages[i].name + " · " + node.title)
        return
      }
      const pageIssues = perPage.get(i + 1) || []
      node.lastChild.textContent = (i+1) + " · " + (pageIssues.length ? "! " + pageIssues.length : "✓")
      node.title = [...new Set(pageIssues.map(f => tr(f.type)))].join("\n") || tr("ready")
      node.setAttribute("aria-label", pages[i].name + " · " + node.title)
    })
    selected = (finding?.pageIndex || Number(filter.node.value) || 1) - 1
    const page = pages[selected]
    const [marks, margins, order, masks, before] = modes.map(c => c.node.checked)
    preview.replaceChildren(proof)
    const frame = ++painting
    const layout = before || !page.boxes.some(b => b.cleanup) ? null : redrawLayout(page)
    const paint = () => {
      if (ui.live() && valid() && frame === painting) {
        drawLetteringPreview(proof, page, 768, { patches: layout?.patches, before })
      }
    }
    if (layout?.pending) {
      proof.width = 1
      ui.handle(async () => {
        await layout.pending
        paint()
      })
    } else paint()
    function overlay(box, title, style) {
      const marker = el("span", "", "prod-overlay")
      Object.assign(marker.style, { left: box.x * 100 + "%", top: box.y * 100 + "%", width: box.w * 100 + "%",
        height: box.h * 100 + "%", borderStyle: style, transform: "rotate(" + (box.rotation || 0) + "deg)" })
      marker.append(el("b", title))
      preview.append(marker)
    }
    if (margins) overlay({ x: .04, y: .04, w: .92, h: .92 }, "4%", "dotted")
    for (const [i, b] of page.boxes.slice(0,300).entries()) {
      const issues = (perPage.get(selected + 1) || []).filter(f => f.boxIndex === i)
      if (masks && b.cleanup) overlay(cleanupRectangle(b), "▧", "dashed")
      if (order || (marks && issues.length)) {
        const labels = issues.map(f => ({ overflow: "↕", collision: "⊗", confidence: "?", untranslated_source: "文" })[f.type] ||
          (f.severity === "info" ? "i" : "!"))
        overlay(b, [order ? i+1 : "", ...new Set(marks ? labels : [])].join(" "), finding?.boxIndex === i ? "solid" : "dashed")
      }
    }
    detail.replaceChildren(el("strong", page.name))
    const locate = button(tr("locate"), () => {
      const dest = finding ? targetFor(pages, finding) : { page }
      requireData(valid() && dest, "stale")
      ui.dialog.close()
      ui.selectPage(dest.page)
      if (dest.box) ui.selectBox(dest.box)
      // The editor replaces its DOM outlines on every render. Keep proof marks
      // in that transient layer so edits discard them and exports never see them.
      const outlines = ui.byId("overlays")
      for (const marker of preview.querySelectorAll(".prod-overlay")) {
        const copy = marker.cloneNode(true)
        copy.setAttribute("aria-hidden", "true")
        outlines.append(copy)
      }
      ui.byId("stage").focus({ preventScroll: true })
    })
    if (!finding) {
      detail.append(el("p", tr("noMatches")), locate)
      return
    }
    const dest = targetFor(pages, finding)
    const note = field("notes", finding.note)
    const resolution = field("decision", finding.state, qaReviewStates.map(key => [key, tr(key)]))
    detail.append(el("strong", (index+1) + "/" + list.length + " · " + tr(finding.severity)),
      el("p", describe(finding)),
      el("p", dest?.box?.text), resolution.label, note.label, group("row",
        button(tr("apply"), () => {
          requireData(valid() && dest, "stale")
          if (resolution.node.value === "ignored" && !note.node.value.trim()) return say(tr("reason"))
          if (note.node.value.length > 400) return say(tr("invalid"))
          const review = qaReview.review()
          const cleaned = pruneProof(review, raw, scanned === pages.length)
          if (cleaned !== review) qaReview.replace(cleaned)
          const result = qaReview.set(finding.id, { state: resolution.node.value, note: note.node.value, boxStamp: finding.boxStamp })
          requireData(!result.error, "invalid")
          projects.changed()
          valid = isCurrent(state, projects)
          ui.renderPages()
          go(1)
        }, true),
        locate))
  }
  await waitForStartupFonts()
  if (!ui.live()) return
  for (const [i, page] of pages.entries()) {
    if (!ui.live()) return
    requireData(valid(), "stale")
    say(tr("proof") + " " + (i+1) + "/" + pages.length)
    const img = el("img")
    img.src = ui.pageThumbnailSrc(page)
    img.alt = page.name
    const tile = button("", () => {
      filter.node.value = String(i+1)
      index = 0
      draw()
    })
    tile.append(img, el("span", String(i+1)))
    tiles.push(tile)
    sheet.append(tile)
    const lint = ui.exportUi.lintPages([page])
    let cleaned = null
    let batchMetricsById = null
    if (page.boxes.some(b => b.cleanup)) {
      try {
        cleaned = await proofImage(sample, page)
        if (cleaned) {
          const batch = await inspectCleanupMetricsBatch(cleaned, page, {
            pixelCache: ui.pixelCache ?? null,
            projectId: ui.state?.projectId ?? null,
            revision: ui.getProjectRevision?.() ?? 0,
          })
          if (batch.metrics.length) {
            batchMetricsById = new Map(batch.metrics.map((m) => [m.id, m]))
          }
          if (batch.incomplete) {
            raw.push({ id: "proof:" + page.id + ":incomplete", type: "incompleteCleanup", pageIndex: i+1, severity: "warning" })
          }
        }
      } catch (error) {
        if (error.message !== "incompleteCleanup") throw error
        raw.push({ id: "proof:" + page.id + ":incomplete", type: "incompleteCleanup", pageIndex: i+1, severity: "warning" })
      }
    }
    raw.push(...lint.issues, ...inspectLayout(page, i+1, { sample: cleaned, batchMetricsById }))
    if (lint.total > lint.issues.length) raw.push({ id: "proof:" + page.id + ":limit", type: "truncated", pageIndex: i+1, severity: "warning" })
    scanned++
    await new Promise(resolve => requestAnimationFrame(resolve))
  }
  if (!ui.live()) return
  for (const f of [filter, severity, ...modes]) f.node.onchange = () => {
    if (f === filter || f === severity) index = 0
    draw()
  }
  tools.append(filter.label, severity.label, ...modes.map(f => f.label), button(tr("prev"), () => go(-1)),
    button(tr("next"), () => go(1)), button(tr("download") + " JSON", () => ui.save("proof.json", {
      version: 1, findings: report().map(({ id, type, pageIndex, boxIndex, state, severity }) => ({ id, type, pageIndex, boxIndex, state, severity })),
    })))
  say(tr("proofHint"))
  draw()
}
