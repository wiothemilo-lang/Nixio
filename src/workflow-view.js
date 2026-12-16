import { recipes, recipe, stages, defaults, workflow, planJobs, recover } from "./chapter-workflow.js"
import { digest, projectFingerprint, requireData, isCurrent } from "./production-data.js"
import { autoFitBox, textOverflows, makeBox } from "./canvas.js"
import { detectLetteringBubbles } from "./bubble-processing.js"
import { cleanRawPageImage } from "./raw-cleanup.js"
import { openBubbleSlots, toRectangle, toCoordinates, matchDialogue, overlapScore } from "./placement.js"
import { layerLocked, pageLayers } from "./layers.js"
import { translationMemoryScope } from "./translation-memory.js"
import { recordBoxTranslation, staleBoxes } from "./incremental-translation.js"
import { waitForStartupFonts } from "./fonts.js"

function actions(ui) {
  const { state, projects, translation, translationMemory, exportUi, tr, ocr } = ui
  return async ({ stage, page: id }, record) => {
    const page = state.pages.find(p => p.id === id)
    const valid = isCurrent(state, projects, page)
    requireData(!ui.projectBusy() && (!id || page), "stale")
    const settings = translation.settings()
    function approve(message) {
      requireData(window.confirm(message + "\n" + tr("approve")), "declined")
    }
    const locked = () => stage === "redraw" ? layerLocked(pageLayers(page).find(l => l.kind === "cleanup")) : ui.textLayerLocked(page)
    function apply(run) {
      requireData(valid(), "stale")
      requireData(!locked(), "locked")
      ui.checkpoint(undefined, { label: tr(stage) + " · " + page.name, kind: "page" })
      run()
      ui.render()
    }
    if (stage === "validate") {
      requireData(page.image.naturalWidth && page.image.naturalHeight && page.file.size > 0)
      return
    }
    if (["raw", "bubbles", "ocr"].includes(stage)) {
      requireData(page.image.naturalWidth * page.image.naturalHeight * 16 <= record.config.limits.memoryMB * 1048576, "overMemory")
    }
    if (stage === "raw") {
      requireData(!page.comicLayout && !pageLayers(page).some(layerLocked), "locked")
      const { file } = await cleanRawPageImage(page, { strength: record.config.limits.strength / 100 })
      requireData(valid(), "stale")
      const decoded = await ui.openImage(file)
      if (!valid()) ui.releasePageImage(decoded)
      apply(() => ui.replaceScan(page, decoded))
    } else if (stage === "bubbles") {
      const regions = openBubbleSlots(page.boxes, await detectLetteringBubbles(page.image, settings.direction))
      if (regions.length) apply(() => {
        for (const rect of regions) page.boxes.push({ ...makeBox(page, rect, "", state.defaultFont), fill: false })
      })
    } else if (stage === "ocr") {
      const { lines } = await ocr.recognize({ page })
      requireData(lines.length > 0, "empty")
      approve(page.name + "\n" + lines.slice(0, 15).map(l => l.text).join("\n").slice(0, 900))
      apply(() => {
        for (const line of lines) {
          const hit = page.boxes.find(b => overlapScore(toCoordinates(b), line.box) > .5)
          if (hit?.text) {
            if (hit.text !== line.text) page.unplaced.push(line)
          } else {
            const box = hit || makeBox(page, toRectangle(line.box), line.text, state.defaultFont)
            Object.assign(box, { text: line.text, fill: false, ocrConfidence: line.confidence })
            if (!hit) page.boxes.push(box)
          }
        }
      })
    } else if (stage === "review") {
      await ui.review(page)
    } else if (stage === "memory") {
      const { hits } = translationMemory.plan(staleBoxes(page, settings), { scope: translationMemoryScope(settings), page: page.name })
      if (hits.length) apply(() => {
        translationMemory.apply(hits)
        for (const hit of hits) recordBoxTranslation(hit.box, { source: hit.source, settings, page })
      })
    } else if (stage === "translate") {
      requireData(!locked(), "locked")
      if (!staleBoxes(page, settings).length) return
      approve(page.name + "\n" + tr("paid"))
      requireData(await translation.translateChangedBoxes([page], { singleAttempt: true }) && page.translationJob?.state === "done" &&
        !staleBoxes(page, settings).length, "failed")
    } else if (stage === "terms" || stage === "qa") {
      const { issues } = exportUi.lintPages([page])
      const found = issues.filter(item => stage === "qa" || /term|glossary/.test(item.type))
      if (found.length) approve(page.name + " · " + found.length + "\n" + found.slice(0, 8).map(i => i.message || i.type).join("\n"))
    } else if (stage === "redraw") {
      if (page.boxes.some(b => b.text && !b.cleanup)) apply(() => {
        for (const box of page.boxes) if (box.text && !box.cleanup) {
          box.cleanup = true
          if (record.config.steps.includes("raw")) box.cleanupMode = "content-aware"
        }
      })
    } else if (stage === "place") {
      const regions = page.boxes.filter(b => !b.text).map(b => ({ box: toCoordinates(b), target: b }))
      const { placed, unplaced } = matchDialogue(page.unplaced, regions)
      if (placed.length || (regions.length && state.queue.length)) apply(() => {
        for (const { line, region } of placed) region.target.text = line.text
        page.unplaced = unplaced
        for (const { target } of regions) if (!target.text && state.queue.length) target.text = state.queue.shift()
      })
    } else if (stage === "fit" || stage === "layout") {
      await waitForStartupFonts()
      requireData(valid(), "stale")
      if (stage === "fit") {
        const sizes = page.boxes.map(b => b.text ? autoFitBox(page, b) : b.size)
        if (sizes.some((size, i) => page.boxes[i].size !== size)) apply(() => page.boxes.forEach((b, i) => { b.size = sizes[i] }))
      } else {
        const bad = page.boxes.filter(b => textOverflows(page, b))
        if (bad.length) approve(page.name + " · " + bad.length + "\n" + bad.slice(0, 6).map(b => b.text).join("\n"))
      }
    } else if (stage === "preflight") {
      await waitForStartupFonts()
      requireData(valid(), "stale")
      const { issues, board } = exportUi.prepareBoard(state.pages, { format: "png" })
      const warnings = [...issues, ...board.blocking]
      if (warnings.length) approve(tr("preflight") + " · " + warnings.length + "\n" + warnings.slice(0, 10).map(i => i.text || i.message).join("\n"))
    } else if (stage === "export") {
      approve(tr("export"))
      requireData(await exportUi.exportWorkflow(), "failed")
    } else requireData(false)
  }
}

export function workflowView(ui) {
  const { el, button, body, tr, field, group, state, projects, upload, save, say, exclusive } = ui
  const native = ui.hasOcr()
  const store = "nixio.recipes.1"
  const custom = JSON.parse(localStorage.getItem(store) || "[]")
  requireData(Array.isArray(custom) && custom.length <= 30)
  const built = Object.entries(recipes).map(([key, steps]) => ({ name: tr(key), version: 1, steps: steps.split(" "), limits: defaults }))
  const all = built.concat(custom.map(item => recipe(item, true)))
  const picker = field("flow", "0", all.map((item, i) => [String(i), item.name]))
  const name = field("name")
  const checks = stages.map(key => field(key, false))
  const numbers = Object.keys(defaults).map(key => field(key, defaults[key]))
  function set(config) {
    name.node.value = config.name
    checks.forEach(({ node }, i) => { node.checked = config.steps.includes(stages[i]) })
    numbers.forEach(({ node }, i) => { node.value = config.limits[Object.keys(defaults)[i]] })
  }
  const read = () => recipe({
    version: 1, name: name.node.value.trim(), steps: stages.filter((_, i) => checks[i].node.checked),
    limits: Object.fromEntries(Object.keys(defaults).map((key, i) => [key, numbers[i].node.valueAsNumber])),
  }, native)
  checks[0].node.disabled = true
  checks[3].node.disabled = !native
  picker.node.onchange = () => set(all[picker.node.value])
  set(all[0])
  function persist(rename) {
    const item = read()
    const index = rename ? Number(picker.node.value) - built.length : custom.findIndex(c => c.name === item.name)
    if (rename) requireData(index >= 0 && !custom.some((c,i) => i !== index && c.name === item.name))
    if (index >= 0 && !confirm(tr("replace"))) return
    requireData(index >= 0 || custom.length < 30)
    custom[index >= 0 ? index : custom.length] = item
    localStorage.setItem(store, JSON.stringify(custom))
    ui.show("flow")
  }
  const config = el("fieldset", "", "prod-section")
  config.append(group("row", picker.label, name.label, button(tr("save"), () => persist(false)), button(tr("rename"), () => persist(true)),
    upload(tr("load"), ".json", async file => set(recipe(JSON.parse(await file.text()), native)), 16384),
    button(tr("download"), () => save("recipe.json", read()))),
    group("grid", ...checks.map(c => c.label)), el("p", tr("limits") + (native ? "" : " " + tr("noOcr"))),
    group("grid", ...numbers.map(n => n.label)), group("row", button(tr("low"), () => {
      numbers[1].node.value = 160
      numbers[2].node.value = 3
      numbers[3].node.value = 12000
    }), upload(tr("load") + " PNG / JPEG / PSD", "image/*,.psd", async file => {
      requireData((await ui.importPages([file])).length)
      say(tr("done"))
    }, 128 * 1048576)))
  const controls = group("row")
  const meter = el("progress")
  meter.value = 0
  const details = el("p")
  const review = group("section")
  const key = "nixio.workflow.1." + state.projectId
  let engine
  let cancelReview
  let expected = localStorage.getItem(key)
  const identify = async () => {
    const valid = isCurrent(state, projects)
    const fingerprint = await projectFingerprint(projects.projectBlob(), state.pages, ui.translation.settings())
    requireData(valid(), "stale")
    return { project: state.projectId, generation: projects.generation, fingerprint, pages: state.pages.map(p => p.id) }
  }
  function update(info) {
    const { state: mode, cursor, total, job, used, eta, error } = info
    config.disabled = mode === "running"
    meter.max = total
    meter.value = cursor
    const page = state.pages.find(p => p.id === job?.page)
    const stats = [tr(mode), cursor + "/" + total, job && tr(job.stage), page?.name, eta && tr("eta", { n: eta }),
      used.tokens + " " + tr("tokens"), "$" + (used.cents / 100).toFixed(4), used.unpriced && "?", error && tr(["storage", "failed", "invalid", "stale", "locked", "empty", "declined", "budget", "overMemory"].includes(error) ? error : "failed")].filter(Boolean)
    say(stats.join(" · "))
    const jobs = planJobs(running.config, running.pages)
    details.textContent = running.config.steps.map(stage => {
      const indexes = jobs.map((j,i) => j.stage === stage ? i : -1).filter(i => i >= 0)
      return tr(stage) + " " + indexes.filter(i => info.history[i] === "done").length + "/" + indexes.length +
        (indexes.some(i => info.history[i] === "skip") ? " ↷" : "")
    }).join(" · ")
    if (mode === "running") {
      if (controls.dataset.running) return
      controls.dataset.running = "1"
      controls.replaceChildren(button(tr("pause"), () => { engine.pause(); say(tr("readOnly")) }),
        button(tr("cancel"), () => { engine.cancel(); cancelReview?.(); say(tr("cancelling")) }))
    } else {
      delete controls.dataset.running
      controls.replaceChildren()
      if (mode === "failed" || mode === "paused") {
        const choice = mode === "failed" ? "retry" : "resume"
        controls.append(button(tr(choice), () => go(choice), true), button(tr("skip"), () => go("skip")),
          button(tr("cancel"), () => engine.cancel()))
      } else {
        if (localStorage.getItem(key) === expected) localStorage.removeItem(key)
        expected = null
        initial()
      }
    }
  }
  let running
  const guarded = action => exclusive(() => navigator.locks.request(key, { ifAvailable: true }, lock => {
    requireData(lock, "busy")
    return action()
  }))
  const go = action => guarded(() => engine.run(action))
  function initial() {
    controls.replaceChildren(button(tr("start"), () => begin(false), true))
    if (expected) controls.append(button(tr("recover"), () => begin(true)))
  }
  async function begin(resume) {
    return guarded(async () => {
      requireData(state.pages.length && state.projectId, "empty")
      requireData(expected === localStorage.getItem(key), "stale")
      const identity = await identify()
      if (resume) {
        requireData(expected.length <= 32768)
        const stored = JSON.parse(expected)
        requireData(stored.hash === await digest(JSON.stringify(stored.record)), "stale")
        running = recover(stored.record, identity, native)
        set(running.config)
      } else {
        if (expected && !confirm(tr("replace"))) return
        running = { ...identity, config: read(), version: 1, cursor: 0, attempts: 0, history: [], pending: false,
          used: { calls: 0, tokens: 0, cents: 0, unpriced: 0 } }
      }
      const execute = actions({ ...ui, review: page => new Promise((resolve, reject) => {
        const done = ok => {
          cancelReview = null
          review.replaceChildren()
          if (ok) resolve()
          else reject(Error("declined"))
        }
        cancelReview = () => done(false)
        review.append(el("strong", page.name), ...page.boxes.map(b => el("p", b.text)),
          button(tr("approve"), () => done(true), true), button(tr("pause"), cancelReview))
        review.scrollIntoView({ block: "nearest" })
      }) })
      engine = workflow({
        record: running, update, execute,
        current: async data => data.generation === projects.generation && expected === localStorage.getItem(key) &&
          data.fingerprint === (await identify()).fingerprint,
        usage() {
          const { calls, totalTokens, costUsd, unpricedCalls } = ui.usageLedger.snapshot().totals
          return { calls, tokens: totalTokens, cents: costUsd * 100, unpriced: unpricedCalls }
        },
        async save(record, committed) {
          requireData(projects.generation === record.generation && expected === localStorage.getItem(key), "stale")
          if (committed) record.fingerprint = (await identify()).fingerprint
          const hash = await digest(JSON.stringify(record))
          const next = JSON.stringify({ record, hash })
          requireData(expected === localStorage.getItem(key), "stale")
          localStorage.setItem(key, next)
          expected = next
        },
      })
      if (resume) update(engine.info())
      else await engine.run()
    })
  }
  initial()
  body.append(controls, meter, details, review, config)
}
