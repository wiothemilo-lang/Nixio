const frameInset = 12
const spotlightPadding = 4
const clippedOverflow = new Set(["auto", "scroll", "overlay", "hidden", "clip"])
const focusables = "button, a[href], input, select, textarea, summary, [contenteditable], [tabindex]"

function intersects(a, b) {
  return Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
    * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
}

function viewportRect(doc, win) {
  const viewport = win.visualViewport
  const left = viewport?.offsetLeft ?? 0
  const top = viewport?.offsetTop ?? 0
  const width = viewport?.width ?? (doc.documentElement.clientWidth || win.innerWidth)
  const height = viewport?.height ?? (doc.documentElement.clientHeight || win.innerHeight)
  return { left, top, right: left + width, bottom: top + height, width, height }
}

function visibleTarget(target, doc, win, viewport) {
  if (!target?.isConnected || target.closest('[hidden], [inert], [aria-hidden="true"]')
    || !target.getClientRects().length || win.getComputedStyle(target).visibility !== "visible") return null
  const bounds = target.getBoundingClientRect()
  if (!(bounds.width && bounds.height)) return null
  const clip = { ...viewport }
  for (let ancestor = target.parentElement; ancestor && ancestor !== doc.body; ancestor = ancestor.parentElement) {
    const { overflowX, overflowY } = win.getComputedStyle(ancestor)
    if (!clippedOverflow.has(overflowX) && !clippedOverflow.has(overflowY)) continue
    const rect = ancestor.getBoundingClientRect()
    if (clippedOverflow.has(overflowX)) {
      const left = rect.left + ancestor.clientLeft
      clip.left = Math.max(clip.left, left)
      clip.right = Math.min(clip.right, left + ancestor.clientWidth)
    }
    if (clippedOverflow.has(overflowY)) {
      const top = rect.top + ancestor.clientTop
      clip.top = Math.max(clip.top, top)
      clip.bottom = Math.min(clip.bottom, top + ancestor.clientHeight)
    }
  }
  const visible = {
    left: Math.max(bounds.left, clip.left),
    top: Math.max(bounds.top, clip.top),
    right: Math.min(bounds.right, clip.right),
    bottom: Math.min(bounds.bottom, clip.bottom),
  }
  return {
    bounds,
    rect: intersects(bounds, clip) > 0 ? visible : null,
    clipped: bounds.left < clip.left || bounds.top < clip.top || bounds.right > clip.right || bounds.bottom > clip.bottom,
  }
}

function spotlightRect(rect, viewport) {
  return {
    left: Math.max(viewport.left, rect.left - spotlightPadding),
    top: Math.max(viewport.top, rect.top - spotlightPadding),
    right: Math.min(viewport.right, rect.right + spotlightPadding),
    bottom: Math.min(viewport.bottom, rect.bottom + spotlightPadding),
  }
}

function positionPanel(anchor, panel, viewport) {
  const { width, height } = panel
  const minX = viewport.left + frameInset
  const minY = viewport.top + frameInset
  const maxX = Math.max(minX, viewport.right - width - frameInset)
  const maxY = Math.max(minY, viewport.bottom - height - frameInset)
  if (!anchor) return { left: maxX, top: maxY }
  const centerX = (anchor.left + anchor.right - width) / 2
  const centerY = (anchor.top + anchor.bottom - height) / 2
  const placements = [
    [centerX, anchor.bottom + frameInset],
    [anchor.right + frameInset, centerY],
    [anchor.left - width - frameInset, centerY],
    [centerX, anchor.top - height - frameInset],
    [minX, maxY], [maxX, maxY], [minX, minY], [maxX, minY],
  ]
  let best
  let bestOverlap = Infinity
  for (const [x, y] of placements) {
    const left = Math.max(minX, Math.min(maxX, x))
    const top = Math.max(minY, Math.min(maxY, y))
    const overlap = intersects(anchor, { left, top, right: left + width, bottom: top + height })
    if (!overlap) return { left, top }
    if (overlap < bestOverlap) {
      best = { left, top }
      bestOverlap = overlap
    }
  }
  return best
}

function text(element, value) {
  if (element.textContent !== value) element.textContent = value
}

function focusTarget(target) {
  const candidates = target.matches(focusables) ? [target] : target.querySelectorAll(focusables)
  for (const element of candidates) {
    if (!element.matches(":disabled") && !element.closest('[hidden], [inert], [aria-hidden="true"]')
      && element.getClientRects().length) return element
  }
}

export function createWalkthrough({
  t, resolveTarget = () => null, getState = () => undefined, onProgress = () => {},
  document: doc = globalThis.document, window: win = doc.defaultView,
}) {
  let tutorial
  let index = 0
  let status
  let view
  let origin
  let frame
  let observer
  let observedTarget
  let scrolledTarget
  let positionedTarget
  let checkFocus = false
  let pending
  let prepareFailed = false
  const witnessed = new Set()

  const current = () => tutorial?.steps[index]
  const label = (item, field) => item[`${field}Key`] ? t(item[`${field}Key`]) : item[field] ?? ""
  const ready = (step, state) => !step.required || Boolean(step.required(state))
  const canAdvance = (step, state) => !step.complete
    || (ready(step, state) && (step.satisfied?.(state)
      || (witnessed.has(step.id) && (!step.validate || step.validate(state)))))

  function report() {
    onProgress({ tutorialId: tutorial.id, stepId: current().id, status })
  }

  function render() {
    if (!view) return
    const step = current()
    const title = label(step, "title")
    const progress = t("walkthrough.progress", { current: index + 1, total: tutorial.steps.length })
    view.panel.setAttribute("aria-label", `${t("walkthrough.label")}: ${title}`)
    text(view.title, title)
    text(view.description, label(step, "description"))
    text(view.progress, progress)
    text(view.announcement, `${progress} — ${title}`)
    text(view.previous, t("walkthrough.previous"))
    text(view.next, t(index === tutorial.steps.length - 1 ? "walkthrough.finish" : "walkthrough.next"))
    text(view.pause, t("walkthrough.pause"))
    text(view.skip, t("walkthrough.skip"))
    text(view.restart, t("walkthrough.restart"))
    text(view.focus, t("walkthrough.focusTarget"))
    view.previous.disabled = index === 0
    view.next.disabled = !canAdvance(step, getState())
    view.prepare.hidden = !step.prepare
    view.prepare.disabled = Boolean(pending)
    if (step.prepare) text(view.prepare, label(step.prepare, "label"))
    view.error.hidden = !prepareFailed
    if (prepareFailed) text(view.error, t("walkthrough.prepareFailed"))
    view.illustration.hidden = !step.illustration
    if (step.illustration) {
      if (view.illustration.getAttribute("src") !== step.illustration.src) {
        view.illustration.setAttribute("src", step.illustration.src)
      }
      view.illustration.alt = label(step.illustration, "alt")
    } else {
      view.illustration.removeAttribute("src")
    }
  }

  function layout() {
    frame = undefined
    if (!view) return
    const state = getState()
    const step = current()
    const viewport = viewportRect(doc, win)
    const candidate = !ready(step, state) ? null : typeof step.target === "function"
      ? step.target(state) : step.target ? resolveTarget(step.target, state) : null
    if (candidate !== observedTarget) {
      if (observedTarget) observer?.unobserve(observedTarget)
      observedTarget = candidate
      if (candidate) observer?.observe(candidate)
      scrolledTarget = null
    }
    let geometry = visibleTarget(candidate, doc, win, viewport)
    if (geometry && scrolledTarget !== candidate) {
      scrolledTarget = candidate
      if (geometry.clipped) {
        candidate.scrollIntoView?.({ block: "nearest", inline: "nearest", behavior: "instant" })
        geometry = visibleTarget(candidate, doc, win, viewport)
      }
    }
    const anchor = geometry?.rect ? spotlightRect(geometry.rect, viewport) : null
    const nextTarget = anchor ? candidate : null
    if (checkFocus || nextTarget !== positionedTarget) view.focus.hidden = !nextTarget || !focusTarget(nextTarget)
    positionedTarget = nextTarget
    checkFocus = false
    view.spotlight.hidden = !anchor
    view.fallback.hidden = Boolean(anchor) || (!step.target && ready(step, state))
    if (!view.fallback.hidden) text(view.fallback, label(step, "fallback") || t("walkthrough.unavailable"))
    view.panel.style.maxWidth = `${Math.max(0, viewport.width - 2 * frameInset)}px`
    view.panel.style.maxHeight = `${Math.max(0, viewport.height - 2 * frameInset)}px`
    const { left, top } = positionPanel(anchor, view.panel.getBoundingClientRect(), viewport)
    Object.assign(view.panel.style, { left: `${left}px`, top: `${top}px` })
    view.panel.dataset.positioned = ""
    if (anchor) {
      Object.assign(view.spotlight.style, {
        left: `${anchor.left}px`,
        top: `${anchor.top}px`,
        width: `${anchor.right - anchor.left}px`,
        height: `${anchor.bottom - anchor.top}px`,
      })
    }
  }

  function scheduleLayout() {
    if (view && frame === undefined) frame = win.requestAnimationFrame(layout)
  }

  function refresh(definition) {
    if (definition?.id && definition.id === tutorial?.id) {
      const matchingIndex = definition.steps?.findIndex((step) => step.id === current().id) ?? -1
      if (matchingIndex >= 0) {
        tutorial = definition
        index = matchingIndex
      }
    }
    checkFocus = true
    render()
    scheduleLayout()
  }

  async function prepare() {
    const action = current()?.prepare
    if (!view || !action || pending) return
    const request = {}
    pending = request
    prepareFailed = false
    refresh()
    try {
      await action.run(getState())
    } catch {
      if (pending === request) prepareFailed = true
    } finally {
      if (pending === request) {
        pending = undefined
        refresh()
      }
    }
  }

  function focusHighlighted() {
    if (positionedTarget) focusTarget(positionedTarget)?.focus()
  }

  function panelKeydown(event) {
    event.stopPropagation()
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const action = event.key === "ArrowLeft" ? previous : event.key === "ArrowRight" ? next
      : event.key === "Escape" ? pause : null
    if (!action) return
    event.preventDefault()
    if (!event.repeat) action()
  }

  function workspaceKeydown(event) {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || doc.querySelector("dialog[open]")) return
    event.preventDefault()
    pause()
  }

  function mount() {
    const create = (tag, className) => {
      const node = doc.createElement(tag)
      if (className) node.className = className
      return node
    }
    const button = (action) => {
      const node = create("button")
      node.type = "button"
      node.addEventListener("click", action)
      return node
    }
    const root = create("div", "walkthrough")
    const spotlight = create("div", "walkthrough-spotlight")
    spotlight.hidden = true
    spotlight.setAttribute("aria-hidden", "true")
    const panel = create("section", "walkthrough-panel")
    panel.tabIndex = -1
    panel.addEventListener("keydown", panelKeydown)
    const progress = create("p", "walkthrough-progress")
    progress.setAttribute("aria-hidden", "true")
    const announcement = create("span", "sr-only")
    announcement.setAttribute("role", "status")
    announcement.setAttribute("aria-atomic", "true")
    const title = create("h2")
    const description = create("p")
    const illustration = create("img", "walkthrough-illustration")
    const fallback = create("p", "walkthrough-fallback")
    fallback.hidden = true
    const error = create("p", "walkthrough-error")
    error.setAttribute("role", "status")
    const extras = create("div", "walkthrough-actions")
    const prepareButton = button(prepare)
    const focus = button(focusHighlighted)
    focus.hidden = true
    extras.append(prepareButton, focus)
    const navigation = create("div", "walkthrough-actions")
    const previousButton = button(previous)
    const nextButton = button(next)
    nextButton.className = "walkthrough-primary"
    navigation.append(previousButton, nextButton)
    const session = create("div", "walkthrough-actions walkthrough-session")
    const pauseButton = button(pause)
    const restartButton = button(restart)
    const skipButton = button(skip)
    session.append(pauseButton, restartButton, skipButton)
    panel.append(announcement, progress, title, description, illustration, fallback, error, extras, navigation, session)
    root.append(spotlight, panel)
    doc.body.append(root)
    view = {
      root, spotlight, panel, progress, announcement, title, description, illustration, fallback, error, focus,
      prepare: prepareButton, previous: previousButton, next: nextButton, pause: pauseButton, restart: restartButton,
      skip: skipButton,
    }
    if (win.ResizeObserver) {
      observer = new win.ResizeObserver(scheduleLayout)
      observer.observe(panel)
    }
    win.addEventListener("resize", scheduleLayout)
    win.addEventListener("scroll", scheduleLayout, true)
    win.addEventListener("keydown", workspaceKeydown)
    win.visualViewport?.addEventListener("resize", scheduleLayout)
    win.visualViewport?.addEventListener("scroll", scheduleLayout)
  }

  function unmount() {
    if (!view) return
    const active = doc.activeElement
    const restoreFocus = view.panel.contains(active) || active === doc.body || active === doc.documentElement
    win.removeEventListener("resize", scheduleLayout)
    win.removeEventListener("scroll", scheduleLayout, true)
    win.removeEventListener("keydown", workspaceKeydown)
    win.visualViewport?.removeEventListener("resize", scheduleLayout)
    win.visualViewport?.removeEventListener("scroll", scheduleLayout)
    if (frame !== undefined) win.cancelAnimationFrame(frame)
    frame = undefined
    observer?.disconnect()
    observer = observedTarget = scrolledTarget = positionedTarget = pending = undefined
    view.root.remove()
    view = undefined
    if (restoreFocus && origin?.isConnected && origin.getClientRects().length) origin.focus({ preventScroll: true })
    origin = undefined
    prepareFailed = false
  }

  function activate(returnFocus) {
    if (!view) {
      origin = returnFocus ?? doc.activeElement
      mount()
    } else if (returnFocus) {
      origin = returnFocus
    }
    status = "active"
    refresh()
    view.panel.focus({ preventScroll: true })
    report()
  }

  function start(definition, { stepId, returnFocus } = {}) {
    if (!definition?.id || !Array.isArray(definition.steps) || !definition.steps.length) return false
    tutorial = definition
    index = Math.max(0, definition.steps.findIndex((step) => step.id === stepId))
    witnessed.clear()
    pending = scrolledTarget = undefined
    prepareFailed = false
    activate(returnFocus)
    return true
  }

  function updateStep(newIndex) {
    const keepPanelFocus = view.panel.contains(doc.activeElement)
    index = newIndex
    pending = scrolledTarget = undefined
    prepareFailed = false
    refresh()
    // Finishing an action must not pull focus out of the workspace.
    if (keepPanelFocus) view.panel.focus({ preventScroll: true })
    report()
    return true
  }

  function dismiss(newStatus) {
    if (status !== "active") return false
    status = newStatus
    unmount()
    report()
    return true
  }

  function previous() {
    return status === "active" && index > 0 ? updateStep(index - 1) : false
  }

  function advance() {
    return index + 1 < tutorial.steps.length ? updateStep(index + 1) : dismiss("completed")
  }

  function next() {
    return status === "active" && canAdvance(current(), getState()) ? advance() : false
  }

  function pause() {
    return dismiss("paused")
  }

  function skip() {
    return dismiss("skipped")
  }

  function resume(options = {}) {
    if (status !== "paused") return false
    activate(options.returnFocus)
    return true
  }

  function restart(options = {}) {
    return tutorial ? start(tutorial, options) : false
  }

  function record(event) {
    if (status !== "active") return false
    const step = current()
    const state = getState()
    if (step.complete && ready(step, state) && step.complete(event, state)
      && (!step.validate || step.validate(state))) {
      witnessed.add(step.id)
      return advance()
    }
    refresh()
    return false
  }

  function destroy() {
    unmount()
    witnessed.clear()
    tutorial = status = undefined
  }

  return Object.freeze({ start, previous, next, pause, skip, resume, restart, record, refresh, destroy })
}
