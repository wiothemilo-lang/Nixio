/**
 * Pure turn coordinator for the agent panel (extracted from src/controllers/chat.js, swarm P1-2).
 *
 * Owns everything that answers the turn-lifecycle questions that used to be scattered through
 * the controller as the `activeController` closure variable plus inline bookkeeping:
 *
 * - "Is a turn running right now?" — `isActive()`, the single active-run signal. The session
 *   store reads it through `isTurnActive` (loadSession defers while a run is active) and every
 *   busy guard in the controller reads it instead of a closure variable.
 * - "Which run is it, and what identity was pinned at send?" — `mintRunId()` and
 *   `captureIdentity()`, which pin the frozen runIdentity shape (runId, projectId,
 *   conversationId, reviewSessionId) with conversationId read from the session store at
 *   capture time.
 * - "How does it stop?" — `acquire()` owns the one active AbortController, `stop()` aborts it
 *   (cancellation contract §7) and `isAborted()` reports the active signal for catch-path
 *   status decisions.
 * - "When does it end, exactly once?" — `beginTurn()`/`endTurn()` pair with the session store
 *   (origin pinning) and `endTurn()` settles exactly once: it ends the session turn, releases
 *   the lock and decides whether the deferred project-session sync must flush.
 * - Duplicate sends — `acquire()` refuses while a run is active (returns null); the
 *   controller's send guard reads `isActive()`.
 *
 * DOM rendering, status strings and the runAgentTurn invocation stay in the controller. This
 * module holds no DOM references, imports nothing from main.js and adds no global event bus;
 * dependencies (session store, current project id, clock) are injected as objects.
 */
export function createAgentTurn({
  getProjectId = () => null,
  getSession = () => null,
  now = () => Date.now(),
} = {}) {
  // The one active-run lock. Turns (runTurn) and AI compaction (runCompact) both hold it,
  // exactly like the controller's old activeController variable did.
  let activeController = null
  // A turn lifecycle is open between beginTurn() and endTurn(); endTurn() settles it exactly once.
  let turnOpen = false

  function isActive() {
    return Boolean(activeController)
  }

  // Duplicate-begin refusal: returns the new AbortController, or null while a run is active.
  // Callers that passed an isActive() guard earlier in the same synchronous slice always get a
  // handle; the null case is the enforced invariant, not an expected path.
  function acquire() {
    if (activeController) return null
    activeController = new AbortController()
    return activeController
  }

  // Exactly-once release. A stale or foreign handle cannot release another run's lock; calling
  // without a handle releases whatever is active (the old `activeController = null` semantics).
  function release(handle) {
    if (!activeController) return false
    if (handle !== undefined && handle !== activeController) return false
    activeController = null
    return true
  }

  // Stop propagation (cancellation contract §7): abort the active run's signal.
  // Returns false when no run is active.
  function stop() {
    if (!activeController) return false
    activeController.abort()
    return true
  }

  function isAborted() {
    return Boolean(activeController?.signal.aborted)
  }

  // Run identity minted at send: `turn_<epoch ms>` (format pinned from the controller's old
  // inline `` `turn_${Date.now()}` ``).
  function mintRunId() {
    return `turn_${now()}`
  }

  // The frozen runIdentity shape (P1-7): runId, projectId, conversationId, reviewSessionId.
  // conversationId is read from the session store at capture time, so follow-up turns of the
  // same conversation keep one id while two conversations in one project never share one.
  function captureIdentity({ runId, projectId, reviewSessionId }) {
    return {
      runId,
      projectId,
      conversationId: getSession().getConversationId(),
      reviewSessionId,
    }
  }

  // Turn lifecycle paired with the session store. beginTurn() pins the origin project for the
  // whole run (including falsy unsaved origins) and returns it, exactly like session.beginTurn().
  function beginTurn(projectId) {
    const turnProjectId = getSession().beginTurn(projectId)
    turnOpen = true
    return turnProjectId
  }

  // Settlement, exactly once: ends the session turn, releases the active-run lock and decides
  // whether the deferred project-session sync must flush — a project switch was deferred while
  // the turn was active (syncPending), or the turn's origin is not the currently open project.
  // Repeat calls are no-ops and touch neither the session store nor the lock.
  function endTurn() {
    if (!turnOpen) return { startedIn: null, shouldFlush: false }
    turnOpen = false
    const session = getSession()
    const startedIn = session.endTurn()
    release()
    const shouldFlush = session.consumeSyncPending() || startedIn !== getProjectId()
    return { startedIn, shouldFlush }
  }

  return Object.freeze({
    isActive,
    acquire,
    release,
    stop,
    isAborted,
    mintRunId,
    captureIdentity,
    beginTurn,
    endTurn,
  })
}
