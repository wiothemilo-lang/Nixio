import { checkBudget, recipes, recipe, stages, defaults, workflow, planJobs, recover, imageBatch, optional, limits } from "./chapter-workflow.js"
import { digest, projectFingerprint, requireData, isCurrent } from "./production-data.js"
import { autoFitBox, textOverflows, makeBox } from "./canvas.js"
import { detectLetteringBubbles } from "./bubble-processing.js"
import { cleanRawPageImage } from "./raw-cleanup.js"
import { assignDialogue, openBubbleSlots, toRectangle, toCoordinates, queuePlacements, overlapScore } from "./placement.js"
import { layerLocked, pageLayers } from "./layers.js"
import { translationMemoryScope } from "./translation-memory.js"
import { recordBoxTranslation, staleBoxes } from "./incremental-translation.js"
import { linkedSeries, pageSeriesSettings } from "./series.js"
import { completeRedraw } from "./redraw.js"
import { waitForStartupFonts } from "./fonts.js"

export function workflowActions(ui) {
  const { state, projects, translation, translationMemory, exportUi, tr, ocr } = ui
  const batches = new Map()
  async function execute({ stage, page: id }, record, reserve) {
    const page = state.pages.find(p => p.id === id)
    const valid = isCurrent(state, projects, page)
    requireData(!ui.projectBusy() && (!id || page), "stale")
    const settings = pageSeriesSettings(translation.settings(), page)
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
    if (["raw", "bubbles"].includes(stage) && !batches.has(stage)) {
      batches.set(stage, imageBatch(state.pages, stage, record.config.limits, p =>
        stage === "raw" ? cleanRawPageImage(p, { strength: record.config.limits.strength / 100 }) :
          detectLetteringBubbles(p.image, settings.direction)))
    }
    if (["ocr", "redraw"].includes(stage)) {
      requireData(page.image.naturalWidth * page.image.naturalHeight * 16 <= record.config.limits.memoryMB * 1048576, "overMemory")
    }
    if (stage === "raw") {
      requireData(!page.comicLayout && !pageLayers(page).some(layerLocked), "locked")
      const { file } = await batches.get(stage).take(page)
      requireData(valid(), "stale")
      const decoded = await ui.openImage(file)
      try {
        requireData(!pageLayers(page).some(layerLocked), "locked")
        apply(() => ui.replaceScan(page, decoded))
      } finally {
        if (page.image !== decoded.image) ui.releasePageImage(decoded)
      }
    } else if (stage === "bubbles") {
      const regions = openBubbleSlots(page.boxes, await batches.get(stage).take(page))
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
            if (hit.text !== line.text) page.unplaced.push({ ...line, exchangeId: crypto.randomUUID() })
          } else {
            const box = hit || makeBox(page, toRectangle(line.box), line.text, state.defaultFont)
            Object.assign(box, { text: line.text, fill: false, ocrConfidence: line.confidence })
            if (!hit) page.boxes.push(box)
          }
        }
      })
    } else if (stage === "review") {
      await ui.review(page, valid)
      requireData(state.pages.includes(page) && projects.generation === record.generation, "stale")
    } else if (stage === "memory") {
      const { hits } = translationMemory.plan(staleBoxes(page, settings), { scope: translationMemoryScope(settings), page: page.name })
      if (hits.length) apply(() => {
        translationMemory.apply(hits)
        for (const hit of hits) recordBoxTranslation(hit.box, { source: hit.source, settings, page })
      })
    } else if (stage === "translate") {
      requireData(!locked(), "locked")
      requireData(page.boxes.some(box => box.text.trim()), "noSource")
      const done = await translation.translateChangedBoxes([page], {
        singleAttempt: true,
        checkBudget: () => checkBudget(record),
        beforeDispatch(check) {
          approve(page.name + "\n" + tr("paid"))
          return reserve(check)
        },
        modelIndex: record.modelIndex ?? 0,
        onFallback(index) { record.modelIndex = index },
      })
      requireData(done && !staleBoxes(page, settings).length, "failed")
    } else if (stage === "terms" || stage === "qa") {
      const { issues } = exportUi.lintPages([page])
      const found = issues.filter(item => stage === "qa" || /term|glossary/.test(item.type))
      if (found.length) approve(page.name + " · " + found.length + "\n" + found.slice(0, 8).map(i => [tr(i.type), i.snippet, i.suggestion].filter(Boolean).join(" · ")).join("\n"))
    } else if (stage === "redraw") {
      const boxes = page.boxes.map(box => box.text && !box.cleanup ?
        { ...box, cleanup: true, cleanupMode: record.config.steps.includes("raw") ? "content-aware" : "auto" } : box)
      requireData(!locked(), "locked")
      await completeRedraw({ ...page, boxes })
      requireData(valid(), "stale")
      if (boxes.some((b, i) => b !== page.boxes[i])) apply(() => { page.boxes = boxes })
    } else if (stage === "place") {
      const regions = page.boxes.filter(b => !b.text).map(b => ({ box: toCoordinates(b), target: b }))
      const { assigned, unplaced } = queuePlacements(page.unplaced, regions)
      if (assigned.size || (regions.length && state.queue.length)) apply(() => {
        for (const region of regions) {
          const target = region.target
          const oldId = target.id
          const line = assigned.get(region) ?? (state.queue.length ? { text: state.queue.shift() } : null)
          if (!line) continue
          assignDialogue(target, line)
          if (state.boxId === oldId) state.boxId = target.id
          if (state.selectedBoxIds.delete(oldId)) state.selectedBoxIds.add(target.id)
        }
        page.unplaced = unplaced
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
      if (warnings.length) approve(tr("preflight") + " · " + warnings.length + "\n" + warnings.slice(0, 10).map(i => i.type ? tr(i.type) : i.text).join("\n"))
    } else if (stage === "export") {
      approve(tr("export"))
      requireData(await exportUi.exportWorkflow(), "failed")
    } else requireData(false)
  }
  return { execute, drain: () => Promise.all([...batches.values()].map(batch => batch.drain())) }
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
  const numbers = Object.keys(defaults).map(key => {
    const control = field(key, defaults[key])
    control.node.min = key === "memoryMB" ? 32 : ["images", "pages"].includes(key) ? 1 : 0
    control.node.max = limits[key]
    return control
  })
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
  const rename = button(tr("rename"), () => persist(true))
  picker.node.onchange = () => {
    set(all[picker.node.value])
    rename.disabled = Number(picker.node.value) < built.length
  }
  rename.disabled = true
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
  config.append(group("row", picker.label, name.label, button(tr("save"), () => persist(false)), rename,
    button(tr("copy"), () => {
      name.node.value = name.node.value.slice(0, 54) + " (2)"
      name.node.select()
    }),
    upload(tr("load"), ".json", async file => set(recipe(JSON.parse(await file.text()), native)), 16384),
    button(tr("download"), () => save("recipe.json", read()))),
    group("grid", ...checks.map(c => c.label)), el("p", tr("limits") + (native ? "" : " " + tr("noOcr"))),
    group("grid", ...numbers.map(n => n.label)), group("row", button(tr("low"), () => {
      const low = { ...defaults, memoryMB: 160, calls: 3, tokens: 12000, cents: 50, retries: 1 }
      numbers.forEach(({ node }, i) => { node.value = low[Object.keys(defaults)[i]] })
    }), upload(tr("load") + " PNG / JPEG / PSD", "image/*,.psd", async file => {
      requireData((await ui.importPages([file])).length)
      say(tr("done"))
    }, 128 * 1048576)))
  const controls = group("row")
  const meter = el("progress")
  meter.value = 0
  meter.setAttribute("aria-label", tr("flow"))
  const details = el("p")
  const review = group("section")
  const key = "nixio.workflow.1." + state.projectId
  let engine
  let cancelReview
  let expected = localStorage.getItem(key)
  let cached
  const externalContext = () => {
    const settings = ui.translation.settings()
    return JSON.stringify([settings, linkedSeries(state.projectId, settings),
      ...["ocr-scale", "ocr-denoise", "local-ocr-language", "local-ocr-layout", "ocr-rotation", "ocr-group", "export-profile"].map(id => {
        const input = ui.byId(id)
        return input.type === "checkbox" ? input.checked : input.value
      })])
  }
  const identify = async (context = externalContext()) => {
    const valid = isCurrent(state, projects)
    const cacheKey = [projects.revision, ui.qaReview.revision, context].join(":")
    if (cached?.key === cacheKey && cached.valid()) return cached.identity
    const fingerprint = await projectFingerprint(projects.projectBlob(), state.pages, context)
    requireData(valid() && context === externalContext(), "stale")
    const identity = { project: state.projectId, generation: projects.generation, fingerprint, pages: state.pages.map(p => p.id) }
    cached = { key: cacheKey, valid, identity }
    return identity
  }
  function update(info) {
    const { state: mode, cursor, total, job, used, eta, error } = info
    config.disabled = !["done", "cancelled"].includes(mode)
    meter.max = total
    meter.value = cursor
    const page = state.pages.find(p => p.id === job?.page)
    const stats = [tr(mode), cursor + "/" + total, job && tr(job.stage), page?.name, eta && tr("eta", { n: eta }),
      used.tokens + " " + tr("tokens"), "$" + (used.cents / 100).toFixed(4), used.unpriced && "?", error && tr(["storage", "failed", "invalid", "stale", "locked", "empty", "declined", "budget", "overMemory", "incompleteCleanup", "noSource"].includes(error) ? error : "failed")].filter(Boolean)
    if (mode === "paused" && running.pending && job?.stage === "translate") stats.push(tr("interrupted"))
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
      controls.replaceChildren(button(tr("pause"), () => {
        engine.pause()
        cancelReview?.()
        say(tr("readOnly"))
      }), button(tr("cancel"), () => {
        engine.cancel()
        cancelReview?.()
        say(tr("cancelling"))
      }))
    } else {
      delete controls.dataset.running
      controls.replaceChildren()
      if (mode === "failed" || mode === "paused") {
        const choice = mode === "failed" ? "retry" : "resume"
        controls.append(button(tr(choice), () => go(choice), true))
        if (job && optional(job.stage) && error !== "storage") controls.append(button(tr("skip"), () => go("skip")))
        controls.append(button(tr("cancel"), () => guarded(() => engine.cancel())))
      } else {
        if (localStorage.getItem(key) === expected) localStorage.removeItem(key)
        expected = localStorage.getItem(key)
        initial()
      }
    }
  }
  let running
  const guarded = action => exclusive(() => navigator.locks.request(key, { ifAvailable: true }, lock => {
    requireData(lock, "busy")
    return action()
  }))
  let work
  async function run(action) {
    try { await engine.run(action) } finally { await work.drain() }
  }
  const go = action => guarded(() => run(action))
  function initial() {
    controls.replaceChildren(button(tr("start"), () => begin(false), true))
    if (expected) controls.append(button(tr("recover"), () => begin(true)))
  }
  async function begin(resume) {
    return guarded(async () => {
      requireData(state.pages.length && state.projectId, "empty")
      requireData(expected === localStorage.getItem(key), "stale")
      // Stage edits change the page snapshot, never the settings and linked series of this run.
      const context = externalContext()
      const identity = await identify(context)
      requireData(key === "nixio.workflow.1." + identity.project, "stale")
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
      work = workflowActions({ ...ui, review: (page, valid) => new Promise((resolve, reject) => {
        const edits = page.boxes.map(box => field("original", box.text, "area"))
        const locked = ui.textLayerLocked(page)
        edits.forEach(({ node }) => { node.readOnly = locked })
        const done = ok => {
          cancelReview = null
          review.replaceChildren()
          if (!ok) return reject(Error("declined"))
          if (!valid()) return reject(Error("stale"))
          if (edits.some(({ node }, i) => node.value !== page.boxes[i].text)) {
            if (ui.textLayerLocked(page)) return reject(Error("locked"))
            ui.checkpoint(undefined, { label: tr("review"), kind: "script" })
            edits.forEach(({ node }, i) => { page.boxes[i].text = node.value })
            ui.render()
          }
          resolve()
        }
        cancelReview = () => done(false)
        const image = el("img")
        image.src = page.url
        image.alt = page.name
        review.append(el("strong", page.name), group("pair", image, group("section", ...edits.map(f => f.label))),
          button(tr("approve"), () => done(true), true), button(tr("pause"), cancelReview))
        review.scrollIntoView({ block: "nearest" })
      }) })
      engine = workflow({
        record: running, update, execute: work.execute,
        current: async data => data.generation === projects.generation && expected === localStorage.getItem(key) &&
          context === externalContext() && data.fingerprint === (await identify(context)).fingerprint,
        usage() {
          const { calls, totalTokens, costUsd, unpricedCalls } = ui.usageLedger.snapshot().totals
          return { calls, tokens: totalTokens, cents: costUsd * 100, unpriced: unpricedCalls }
        },
        async save(record, committed) {
          requireData(projects.generation === record.generation && record.project === state.projectId &&
            context === externalContext() && expected === localStorage.getItem(key), "stale")
          const valid = isCurrent(state, projects)
          if (committed) {
            // A reservation can read the revision after the undo checkpoint, before data is applied.
            cached = null
            record.fingerprint = (await identify(context)).fingerprint
          }
          const hash = await digest(JSON.stringify(record))
          const next = JSON.stringify({ record, hash })
          requireData(valid() && context === externalContext() && expected === localStorage.getItem(key), "stale")
          try { localStorage.setItem(key, next) } catch { throw Error("storage") }
          expected = next
        },
      })
      if (resume) update(engine.info())
      else await run()
    })
  }
  initial()
  body.append(controls, meter, details, review, config)
}
