import { stripContextBlock } from "./agent-mentions.js"
import { groupTimelineTools } from "./agent-timeline.js"

/**
 * Pure transcript/streaming state for the agent panel (extracted from src/controllers/chat.js,
 * swarm P1-4).
 *
 * Owns everything that answers the transcript questions that used to be scattered through the
 * controller as inline closures over DOM fields:
 *
 * - "When does the view auto-follow the bottom?" — `createTailFollower()` holds the followingTail
 *   flag and the decisions around it: `atTail()` (within slackPx of the bottom), `syncFromScroll()`
 *   (recompute the flag from the real scroll distance, Nixio #91), `jumpToLatest()` (an explicit
 *   jump pins the tail again) vs `followTail()` (streamed output never moves a reader who scrolled
 *   away), and the jump-control visibility decision (`syncJumpControl()`).
 * - "How do streaming deltas accumulate and flush?" — `createStreamPreview()` owns the accumulated
 *   text/thought, the pending animation-frame handle, the one-flush-per-frame scheduling decision
 *   (synchronous fallback when rAF is absent), the visible-text computation (think/tool_call blocks
 *   stripped) and the clear/drop semantics. It emits render models via injected callbacks; DOM
 *   element creation stays in the controller.
 * - "What transcript operations mutate the message list?" — `planPersistedSession()` /
 *   `classifyHistoryEntry()` decide which history index a message lands at, what is appended vs
 *   replaced, and how compaction markers reroute an entry to a system-class notice;
 *   `planEditResend()` owns the edit-and-resend truncation indexing, `nextHistoryIndex()` the index
 *   a new message lands at, and `planRestoredTodos()` the standalone-block decision.
 *
 * Late deltas after Stop still accumulate and render into the transient preview on non-cancelling
 * transports, and are dropped from the final transcript on clear — the pinned F-4 behavior
 * (cancellation contract §7) is preserved exactly: this module adds no cancellation check. This
 * slice extracts; it does not fix findings.
 *
 * DOM rendering, event wiring and status strings stay in the controller. This module holds no DOM
 * references, imports nothing from main.js and adds no global event bus; dependencies (scroll
 * metrics, frame scheduler, render callbacks) are injected as objects, and the default frame
 * scheduler reads globalThis.requestAnimationFrame at call time exactly like the controller's old
 * inline functions did.
 */

// Nixio #91: the tail is followed only while the reader is still at the bottom; this slack is the
// distance in pixels that still counts as "at the bottom" (pinned from the controller's inline
// `bottomSlackPx = 40`).
export const TAIL_SLACK_PX = 40

/**
 * Tail-follow state for the message list. Injected deps:
 * - `getMetrics()` returns `{ scrollHeight, scrollTop, clientHeight }` of the scrolling element.
 * - `scrollToBottom()` performs the DOM write `scrollTop = scrollHeight`.
 * - `setJumpHidden(hidden)` performs the jump-control visibility write.
 */
export function createTailFollower({
  getMetrics = () => ({ scrollHeight: 0, scrollTop: 0, clientHeight: 0 }),
  scrollToBottom = () => {},
  setJumpHidden = () => {},
  slackPx = TAIL_SLACK_PX,
} = {}) {
  let followingTail = true

  // The reader counts as at the tail while within slackPx of the bottom (a negative distance —
  // content shorter than the viewport — counts as at the tail).
  function atTail() {
    const { scrollHeight, scrollTop, clientHeight } = getMetrics()
    return scrollHeight - scrollTop - clientHeight <= slackPx
  }

  function isFollowing() {
    return followingTail
  }

  // Jump-control visibility: the control advertises what arrived while the reader scrolled up, so
  // it is hidden exactly while the tail is being followed.
  function syncJumpControl() {
    setJumpHidden(followingTail)
  }

  // An explicit jump (button, system notice, rebuilt transcript, new turn): the newest output was
  // asked for, so the tail is pinned again.
  function jumpToLatest() {
    scrollToBottom()
    followingTail = true
    syncJumpControl()
  }

  // Streamed output never moves a reader who scrolled away from the tail. Returns whether the
  // scroll write happened.
  function followTail() {
    if (!followingTail) return false
    scrollToBottom()
    return true
  }

  // A jump reports a scroll as well, so the flag is recomputed from the real distance instead of
  // being assumed. Returns true when the follow state changed (and the jump control was re-synced).
  function syncFromScroll() {
    const tail = atTail()
    if (tail === followingTail) return false
    followingTail = tail
    syncJumpControl()
    return true
  }

  return Object.freeze({
    atTail,
    isFollowing,
    syncJumpControl,
    jumpToLatest,
    followTail,
    syncFromScroll,
  })
}

/**
 * Streaming preview state for one turn. Injected deps:
 * - `requestFrame(callback)` schedules a flush and returns a handle, or a falsy value when no
 *   frame scheduler exists (headless Node tests) — the flush then runs synchronously. Defaults to
 *   globalThis.requestAnimationFrame read at call time.
 * - `cancelFrame(handle)` cancels a pending frame. Defaults to globalThis.cancelAnimationFrame.
 * - `onFlush(model)` receives `{ thought, text }` where each slot is null when there is nothing to
 *   render for it; the controller creates/updates its DOM elements from the model.
 * - `onClear()` lets the controller remove its DOM elements when the preview is dropped.
 */
export function createStreamPreview({
  requestFrame = (callback) => (typeof globalThis.requestAnimationFrame === "function" ? globalThis.requestAnimationFrame(callback) : null),
  cancelFrame = (handle) => {
    if (typeof globalThis.cancelAnimationFrame === "function") globalThis.cancelAnimationFrame(handle)
  },
  onFlush = () => {},
  onClear = () => {},
} = {}) {
  let text = ""
  let thought = ""
  let frameHandle = 0

  // The visible slice of the accumulated text: think/tool_call blocks are stripped (their content
  // renders in the thought details and the tool rows instead) and the remainder is trimmed.
  function visibleText() {
    return text
      .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "")
      .replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/gi, "")
      .trim()
  }

  // The flush decision as a render model: a slot is null when there is nothing to render for it,
  // so the controller only creates or updates elements that have content. A text slot whose visible
  // slice is empty leaves any previously rendered bubble untouched, exactly like the inline code.
  function flush() {
    frameHandle = 0
    onFlush({
      thought: thought ? thought : null,
      text: text ? (visibleText() || null) : null,
    })
  }

  // Scheduling decision: bursty SSE deltas coalesce to one DOM write per animation frame; without
  // a frame scheduler the flush runs synchronously. A delta that arrives while a frame is pending
  // schedules nothing — the pending frame flushes the whole accumulation.
  function schedule() {
    if (frameHandle) return
    const handle = requestFrame(flush)
    if (handle) frameHandle = handle
    else flush()
  }

  // Delta accumulation: thought and text accumulate independently, and a delta carrying neither
  // schedules nothing. No cancellation check here — late deltas after Stop still accumulate and
  // render into the transient preview on non-cancelling transports (pinned F-4 behavior, contract
  // §7); the drop happens in clear() when the turn settles.
  function handleDelta(event) {
    if (event?.thought) thought += event.thought
    if (event?.text) text += event.text
    if (event?.thought || event?.text) schedule()
  }

  // The drop decision: a pending frame is cancelled, the accumulation is reset and the controller
  // removes its elements. After clear, a stale frame callback flushes an empty model (nothing is
  // re-rendered) and new deltas start a fresh accumulation.
  function clear() {
    if (frameHandle) cancelFrame(frameHandle)
    frameHandle = 0
    text = ""
    thought = ""
    onClear()
  }

  return Object.freeze({
    handleDelta,
    flush,
    clear,
    visibleText,
  })
}

/**
 * How one persisted history entry renders. Compaction markers reroute the entry to a system-class
 * notice bubble; user entries carry their history index (the edit-and-resend affordance) and their
 * text stripped of the context block; assistant entries render as markdown bubbles.
 */
export function classifyHistoryEntry(msg, index) {
  if (msg.role === "user" && !msg.compacted) {
    const { text, kinds } = stripContextBlock(msg.text)
    return { kind: "user", text, kinds, historyIndex: index }
  }
  if (msg.role === "assistant" && !msg.compacted) {
    return { kind: "assistant", text: msg.text }
  }
  return { kind: "notice", roleClass: msg.compacted ? "system" : msg.role, text: msg.text }
}

/**
 * The render plan for rebuilding the transcript from persisted history: the message list is
 * replaced (not appended to), one entry per history message in order, and the tail is pinned
 * afterwards — but only when there is anything to show (an empty history leaves the welcome empty
 * state in place and does not move the scroll).
 */
export function planPersistedSession(history) {
  const entries = history.map((msg, index) => classifyHistoryEntry(msg, index))
  return {
    replace: true,
    entries,
    pinTail: entries.length > 0,
  }
}

/**
 * The history index a new message lands at: the current end of the list.
 */
export function nextHistoryIndex(history) {
  return history.length
}

/**
 * The edit-and-resend decision. Clear conversation semantics: editing turn N truncates history at
 * N and sends the revised prompt. An empty trimmed text is a no-op and leaves history untouched.
 */
export function planEditResend(history, historyIndex, initialText) {
  const text = String(initialText ?? "").trim()
  if (!text) return { status: "empty", text: "", history }
  return { status: "ok", text, history: history.slice(0, Math.max(0, historyIndex)) }
}

/**
 * The restored-todos decision: a restored todo list has no turn to live in, so it gets a standalone
 * block — but only when the value is a non-empty array. Any previous standalone block is replaced
 * whatever the new value is.
 */
export function planRestoredTodos(todos) {
  return { replace: true, todos: Array.isArray(todos) && todos.length ? todos : null }
}

/**
 * Progress-line render model for the status row during a run (swarm P2-3 dock slice 3).
 *
 * One expandable line instead of one anonymous row per tool call: consecutive eligible read tools
 * fold into a single read count and, in the expanded body, into one cluster — the grouping itself
 * is `groupTimelineTools` from agent-timeline.js, so the progress line can never disagree with the
 * transcript timeline about what counts as a groupable read. Writes, errors and questions never
 * fold: they keep their own headline segments and their own expanded rows. Nothing here invents
 * progress — a segment exists only because a matching tool row exists, and no percentage is
 * fabricated (the harness emits no percent-complete signal).
 *
 * The read eligibility predicate mirrors `groupTimelineTools` (completed, read-only, no warnings,
 * no approval) and must stay in sync with it; it is restated here only for the headline count,
 * which totals eligible reads across runs while the expanded body clusters consecutive ones.
 *
 * Returns null when there are no tool rows yet, so the controller keeps the line hidden.
 */
export function planProgressLine(tools = []) {
  const list = (Array.isArray(tools) ? tools : []).filter((tool) => tool && typeof tool === "object")
  if (!list.length) return null
  const eligibleRead = (tool) => tool.status === "ok"
    && tool.category === "read"
    && !(tool.warnings?.length)
    && !tool.approvalRequired
  let reads = 0
  let writes = 0
  let errors = 0
  let questions = 0
  let running = null
  for (const tool of list) {
    if (eligibleRead(tool)) reads += 1
    if (tool.category === "write") writes += 1
    if (tool.status === "error" || tool.status === "denied" || tool.status === "timed_out") errors += 1
    if (tool.name === "ask_user") questions += 1
    // Parallel calls can run several tools at once; the headline names the most recent one.
    if (tool.status === "running" || tool.status === "pending") running = tool
  }
  return {
    reads,
    writes,
    errors,
    questions,
    running: running ? { id: String(running.id ?? ""), name: String(running.name ?? "") } : null,
    items: groupTimelineTools(list),
  }
}
