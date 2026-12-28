import {
  archiveProjectConversation,
  clearProjectChatSession,
  createConversationId,
  listProjectConversations,
  loadProjectChatSession,
  loadProjectRejections,
  saveProjectChatSession,
  saveProjectRejections,
  takeProjectConversation,
} from "./chat-storage.js"
import { clearRejections, recordRejections } from "./agent-review.js"

const defaultStorage = {
  archiveProjectConversation,
  clearProjectChatSession,
  listProjectConversations,
  loadProjectChatSession,
  loadProjectRejections,
  saveProjectChatSession,
  saveProjectRejections,
  takeProjectConversation,
}

/**
 * Pure session store for the agent panel: owns the open transcript, rejection memory, deferred-sync
 * flag and the project a running turn belongs to. DOM rendering, status strings and menu visibility
 * stay in the controller so switching or flushing sessions can be reasoned about without a DOM.
 */
export function createAgentSession({
  getProjectId = () => null,
  isTurnActive = () => false,
  storage,
} = {}) {
  const store = { ...defaultStorage, ...storage }
  let history = []
  // Rejection memory is keyed by projectId so a late decision for one project never merges into
  // whichever project's rejections loadSession most recently placed in memory (F-10).
  const rejectionLogs = new Map()
  let activeProjectId = getProjectId()
  let syncPending = false
  let turnProjectId = null
  // turnProjectId alone cannot tell an unsaved (falsy) turn origin apart from no active turn.
  let turnActive = false
  let conversationId = createConversationId(getProjectId())

  // While a turn is active its origin is exact, including falsy projectIds: falling back to the
  // current project would persist an unsaved project's run into whichever project the user opened.
  const resolveTurnProject = () => (turnActive ? turnProjectId : getProjectId())

  function getHistory() {
    return history
  }

  function setHistory(next) {
    history = next
  }

  function getRejectionLog() {
    return rejectionLogs.get(activeProjectId) ?? []
  }

  function setRejectionLog(next) {
    rejectionLogs.set(activeProjectId, next)
  }

  function getTurnProjectId() {
    return turnProjectId
  }

  function getConversationId() {
    return conversationId
  }

  function beginTurn(projectId = getProjectId()) {
    turnProjectId = projectId
    turnActive = true
    return turnProjectId
  }

  function endTurn() {
    const startedIn = turnProjectId
    turnProjectId = null
    turnActive = false
    return startedIn
  }

  function markSyncPending() {
    syncPending = true
  }

  function consumeSyncPending() {
    const pending = syncPending
    syncPending = false
    return pending
  }

  function saveSession(projectId, fields = {}) {
    if (projectId) return store.saveProjectChatSession(projectId, { ...fields, conversationId: fields.conversationId ?? conversationId })
    return false
  }

  function saveTurnSession(fields) {
    return saveSession(resolveTurnProject(), fields)
  }

  // Returns null while a turn is active: adopting another project's transcript mid-turn would mix
  // histories on screen, so the switch is marked pending and applied after the turn flushes.
  function loadSession(projectId = getProjectId()) {
    if (isTurnActive()) {
      markSyncPending()
      return null
    }
    syncPending = false
    const saved = store.loadProjectChatSession(projectId)
    history = saved.history
    activeProjectId = projectId
    rejectionLogs.set(projectId, store.loadProjectRejections(projectId))
    conversationId = saved.conversationId || createConversationId(projectId)
    return saved
  }

  function archiveCurrent(projectId = getProjectId()) {
    if (projectId && history.length) {
      return store.archiveProjectConversation(projectId, history, undefined, { conversationId })
    }
    return null
  }

  function listConversations(projectId = getProjectId()) {
    return store.listProjectConversations(projectId)
  }

  // Take before archiving: removing the target from the archive first keeps its entry id and slot
  // stable when the current transcript is appended to the archive afterwards.
  function restoreConversation(id, projectId = getProjectId()) {
    const taken = store.takeProjectConversation(projectId, id, undefined, { withMeta: true })
    // Storage fakes from older callers return a bare history array; normalize both shapes.
    const restored = Array.isArray(taken) ? taken : taken?.history
    if (!restored) return null
    const restoredConversationId = (Array.isArray(taken) ? null : taken.conversationId) || createConversationId(projectId)
    if (history.length) store.archiveProjectConversation(projectId, history, undefined, { conversationId })
    history = restored
    conversationId = restoredConversationId
    store.saveProjectChatSession(projectId, { history, todos: [], conversationId })
    return restored
  }

  function clearSession(projectId = getProjectId()) {
    if (projectId && history.length) {
      store.archiveProjectConversation(projectId, history, undefined, { conversationId })
    }
    history = []
    conversationId = createConversationId(projectId)
    if (projectId) store.clearProjectChatSession(projectId)
  }

  function recordDecisions(applied = [], rejected = [], projectId) {
    // After endTurn, resolveTurnProject() falls back to the currently open project. Review callbacks
    // pass their pinned origin explicitly so post-turn decisions never land in another project, and
    // an explicit falsy origin stays memory-only instead of falling through to getProjectId().
    const targetProjectId = projectId === undefined ? resolveTurnProject() : projectId
    if (!applied.length && !rejected.length) return
    // Load the target's own stored log on a cache miss; falsy origins stay memory-only and never
    // read or write project rejection storage. The open project's visible log is left untouched
    // unless it is itself the target.
    let log = rejectionLogs.get(targetProjectId)
    if (log === undefined) log = targetProjectId ? store.loadProjectRejections(targetProjectId) : []
    if (rejected.length) log = recordRejections(log, rejected)
    if (applied.length) log = clearRejections(log, applied)
    rejectionLogs.set(targetProjectId, log)
    if (targetProjectId) store.saveProjectRejections(targetProjectId, log)
  }

  return Object.freeze({
    getHistory,
    setHistory,
    getRejectionLog,
    setRejectionLog,
    getTurnProjectId,
    getConversationId,
    beginTurn,
    endTurn,
    resolveTurnProject,
    markSyncPending,
    consumeSyncPending,
    loadSession,
    saveSession,
    saveTurnSession,
    archiveCurrent,
    restoreConversation,
    clearSession,
    listConversations,
    recordDecisions,
  })
}
