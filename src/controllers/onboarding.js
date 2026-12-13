import { createOnboardingProgress } from "../onboarding-progress.js"

const goalPaths = {
  translate: "practice-first", letter: "cleanup", ocr: "ocr",
  comic: "advanced", agent: "agent", explore: "workspace",
}

export function setupOnboarding({
  byId, state, t, locale, projects, selectedPage, selectedBox, openImage, releaseImage,
  status, executeCommand, textOverflows,
}) {
  const progress = createOnboardingProgress()
  const center = byId("learning-center")
  const search = byId("learning-search")
  const category = byId("learning-category")
  const list = byId("learning-list")
  let content
  let walkthrough
  let active
  let sampleBoxId
  let launchToken = 0
  let centerOrigin

  const hide = (id, hidden) => { byId(id).hidden = hidden }
  const button = (label, run) => {
    const element = document.createElement("button")
    element.type = "button"
    element.className = "button"
    element.textContent = label
    element.addEventListener("click", run)
    return element
  }
  const snapshot = () => ({ page: selectedPage(), box: selectedBox(), practice: state.practiceMode })

  function sync() {
    const saved = progress.get()
    hide("empty-resume-learning", !saved.current)
    hide("learning-resume", !saved.current)
    hide("practice-bar", !state.practiceMode)
    const page = selectedPage()
    hide("undo-learning-tip", !saved.tips || saved.dismissed.includes("first-page")
      || Boolean(saved.current) || !page || page.boxes.length > 0 || state.practiceMode || saved.level === "skip")
    walkthrough?.refresh()
  }

  async function localContent() {
    const { loadLearningContent } = await import("../learning-content.js")
    return loadLearningContent(locale())
  }

  function onProgress({ tutorialId, stepId, status: result }) {
    active = result === "active" ? tutorialId : null
    if (result === "completed") {
      progress.set({ current: null, completed: [...new Set([...progress.get().completed, tutorialId])] })
      status(t("learn.completed"))
    } else {
      progress.set({ current: result === "skipped" ? null : { path: tutorialId, step: stepId } })
    }
    sync()
  }

  function resolveTarget(id) {
    const target = byId(id === "add-box" && state.placing ? "stage" : id)
    return target?.closest("dialog:not([open])") ? null : target
  }

  function definition(path) {
    return {
      id: path.id,
      steps: path.steps.map((step) => {
        const { id, event, requires, command, target, title, description } = step
        const practice = id === "open-practice"
        return {
          id, title, description, target: target === "properties-pane" && event === "png-exported" ? "export-current-png" : target,
          fallback: step.fallback ?? content.fallback,
          required: requires ? (s) => Boolean(s[requires]) : undefined,
          complete: event ? (action) => action === event : undefined,
          satisfied: practice ? (s) => s.practice : undefined,
          prepare: practice || command ? {
            labelKey: practice ? "learn.practice" : "learn.openControl",
            run: practice ? startPractice : () => {
              if (!executeCommand(command)) throw new Error("Learning command unavailable")
            },
          } : undefined,
        }
      }),
    }
  }

  async function start(pathId = "practice-first", { resume = false, origin = document.activeElement } = {}) {
    const token = ++launchToken
    const [localized, { createWalkthrough }] = await Promise.all([localContent(), import("./walkthrough.js"), import("../walkthrough.css")])
    if (token !== launchToken) return
    content = localized
    const path = content.path(pathId)
    if (!path) return
    if (!walkthrough) walkthrough = createWalkthrough({
      t, resolveTarget, getState: snapshot, onProgress,
    })
    let stepId = resume ? progress.get().current?.step : undefined
    if (pathId === "practice-first") {
      if (!state.practiceMode) stepId = "open-practice"
      else if (!stepId || stepId === "open-practice") stepId = path.steps[1]?.id
    } else if (pathId === "first-page" && selectedPage() && !stepId) {
      stepId = "create-box"
    }
    if (center.open) {
      origin = centerOrigin
      center.close()
    }
    walkthrough.start(definition(path), { stepId, returnFocus: origin })
  }

  function resume() {
    const saved = progress.get().current
    if (saved) return start(saved.path, { resume: true })
  }

  const createPages = async () => {
    const { createPracticePages } = await import("../practice-fixture.js")
    return createPracticePages({ openImage, releaseImage })
  }

  async function startPractice() {
    if (state.practiceMode) return true
    return projects.practice.start(createPages)
  }

  function projectSwitched(reason) {
    if (reason === "practice" || reason === "practice-reset") {
      sampleBoxId = selectedPage()?.boxes[1]?.id
      if (reason === "practice" && active === "practice-first") walkthrough.record("practice-loaded")
      else if (active) walkthrough.pause()
      if (reason === "practice-reset" && progress.get().current?.path === "practice-first") {
        progress.set({ current: { path: "practice-first", step: "practice-box" } })
      }
    } else if (active) {
      walkthrough.pause()
    }
    if (!state.practiceMode) sampleBoxId = undefined
    sync()
  }

  function record(event) {
    if (!active) return
    walkthrough.record(event)
    if (sampleBoxId && ["text-entered", "typography-changed", "layout-changed", "qa-complete"].includes(event)) {
      const page = state.pages[0]
      const box = page?.boxes.find((item) => item.id === sampleBoxId)
      if (box && !textOverflows(page, box)) walkthrough.record("overflow-fixed")
    }
  }

  function chooseArticle(id) {
    progress.set({ article: id })
    renderCenter()
    byId("learning-article").focus({ preventScroll: true })
  }

  function renderCenter() {
    if (!center.open || !content) return
    const saved = progress.get()
    const article = content.article(saved.article) ?? content.article("first-five-minutes")
    const query = search.value.trim()
    const filter = category.value
    const recommendation = goalPaths[saved.goal]
    list.replaceChildren()
    const paths = content.paths.filter((path) =>
      (!filter || filter === "walkthroughs" || path.category === filter) &&
      (!query || content.matches(`${path.title} ${path.summary}`, query)))
    const ordered = recommendation ? [...paths].sort((a, b) =>
      Number(b.id === recommendation) - Number(a.id === recommendation)) : paths
    for (const path of ordered) {
      const title = button(path.title, () => start(path.id))
      title.className = "learning-link"
      const caption = document.createElement("small")
      caption.textContent = [path.difficultyLabel, t("learn.minutes", { count: path.minutes }),
        saved.completed.includes(path.id) ? t("learn.done") : ""].filter(Boolean).join(" · ")
      title.append(caption)
      list.append(title)
    }
    for (const item of content.search(query, filter)) {
      const link = button(item.title, () => chooseArticle(item.id))
      link.className = "learning-link"
      if (article?.id === item.id) link.setAttribute("aria-current", "true")
      list.append(link)
    }
    if (!list.childElementCount) list.textContent = t("learn.noResults")
    const region = byId("learning-article")
    region.replaceChildren()
    const heading = document.createElement("h3")
    heading.textContent = article?.title ?? t("learn.choose")
    region.append(heading)
    if (!article) return
    for (const paragraph of article.body) {
      const p = document.createElement("p")
      p.textContent = paragraph
      region.append(p)
    }
    const actions = document.createElement("div")
    actions.className = "learning-article-actions"
    if (article.id === "agent-permissions") actions.append(button(t("learn.start"), run(() => start("agent"))))
    if (article.id === "practice-offline") actions.append(button(t("learn.practice"), async () => {
      if (await startPractice()) center.close()
    }))
    for (const action of article.actions) actions.append(button(action.title, () => {
      center.close()
      if (action.command) executeCommand(action.command)
      else byId(action.target)?.click()
    }))
    for (const related of article.related) actions.append(button(content.article(related).title, () => chooseArticle(related)))
    region.append(actions)
  }

  function fillCategories() {
    const filter = category.value
    category.replaceChildren(new Option(t("learn.all"), ""), ...content.categories.map(({ title, id }) => new Option(title, id)))
    category.value = filter
  }

  async function open(article) {
    const token = ++launchToken
    const origin = document.activeElement
    const localized = await localContent()
    if (token !== launchToken) return
    content = localized
    if (article) progress.set({ article })
    if (!center.open) {
      walkthrough?.pause()
      centerOrigin = origin
      center.showModal()
    }
    fillCategories()
    byId("learning-goal").value = progress.get().goal ?? ""
    byId("learning-level").value = progress.get().level ?? ""
    byId("learning-tips").checked = progress.get().tips
    renderCenter()
    if (article) byId("learning-article").focus()
    else search.focus()
  }

  function renderLocale() {
    if (!center.open && !active) return
    const id = active
    if (id) return run(() => start(id, { resume: true, origin: null }))()
    if (center.open) return run(() => open())()
  }

  const run = (action) => () => Promise.resolve().then(action).catch(() => status(t("learn.failed"), true))
  for (const id of ["empty-learning", "help-learning"]) byId(id).onclick = run(() => open())
  byId("chat-learning").onclick = run(() => open("agent-permissions"))
  byId("empty-start-learning").onclick = run(() =>
    (progress.get().level === "skip" ? open() : start(progress.get().level === "experienced" ? "workspace" : "practice-first")))
  byId("empty-practice").onclick = run(startPractice)
  byId("help-first-page").onclick = run(() => start(selectedPage() && !state.practiceMode ? "first-page" : "practice-first"))
  for (const id of ["empty-resume-learning", "learning-resume"]) byId(id).onclick = run(resume)
  byId("practice-reset").onclick = run(() => projects.practice.reset(createPages))
  byId("practice-exit").onclick = run(() => projects.practice.exit())
  byId("practice-save-copy").onclick = run(() => projects.save())
  byId("learning-close").onclick = () => center.close()
  search.oninput = renderCenter
  category.onchange = renderCenter
  byId("learning-reset").onclick = () => {
    ++launchToken
    walkthrough?.skip()
    progress.set({ current: null, completed: [], dismissed: [], article: null, goal: null, level: null, tips: true })
    byId("learning-tips").checked = true
    byId("learning-goal").value = byId("learning-level").value = ""
    sync()
    renderCenter()
  }
  byId("learning-goal").onchange = ({ target }) => { progress.set({ goal: target.value }); renderCenter() }
  byId("learning-level").onchange = ({ target }) => { progress.set({ level: target.value }) }
  byId("learning-tips").onchange = ({ target }) => { progress.set({ tips: target.checked }); sync() }
  byId("dismiss-learning-tip").onclick = () => {
    progress.set({ dismissed: [...progress.get().dismissed, "first-page"] })
    sync()
  }
  byId("context-learning").onclick = run(() => open("first-five-minutes"))
  center.addEventListener("close", () => {
    if (!active && centerOrigin?.isConnected) centerOrigin.focus()
  })
  sync()
  return { record, sync, projectSwitched, renderLocale, isActive: () => Boolean(active) }
}
