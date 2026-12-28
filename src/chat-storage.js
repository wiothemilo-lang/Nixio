// Per-project chat session persistence (inspired by DeepSeek Harness `session-persistence`).

import { stripContextBlock } from "./agent-mentions.js"
import { normalizeTurnRecord } from "./agent-replay.js"

const SESSIONS_KEY = "khung-thoai-chat-sessions"
const TURN_RECORDS_KEY = "khung-thoai-chat-turn-records"
const MAX_PROJECTS = 12
const MAX_MESSAGES = 24
// A turn record is already capped field by field; this is the second wall, so eight long turns cannot
// push the origin out of quota and silently lose the chat session next to them.
const MAX_TURN_RECORDS = 8
const MAX_TURN_RECORD_CHARS = 512 * 1024
// Version of the chat session and archive records written by this build. Unversioned records are
// treated as pre-P1-7 legacy records and migrated on read; fields stay additive for rollback.
export const CHAT_SESSION_VERSION = 1

export function createConversationId(projectId) {
  const scope = projectId ? String(projectId) : "unsaved"
  const key = globalThis.crypto?.randomUUID?.()
    ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `conv_${scope}_${key}`
}

function cleanConversationId(value) {
  return typeof value === "string" && value.trim() ? value : null
}

function legacyProjectConversationId(projectId) {
  return `conv_${projectId}`
}

function legacyArchiveConversationId(projectId, archiveId) {
  return `conv_${projectId}_${archiveId}`
}

function readAll(storage = globalThis.localStorage, key = SESSIONS_KEY) {
  try {
    const parsed = JSON.parse(storage?.getItem(key) || "null")
    if (!parsed || typeof parsed !== "object") return {}
    return parsed
  } catch {
    return {}
  }
}

function writeAll(map, storage = globalThis.localStorage, key = SESSIONS_KEY) {
  try {
    // Keep only the most recently updated MAX_PROJECTS entries.
    const entries = Object.entries(map)
      .sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0))
      .slice(0, MAX_PROJECTS)
    storage?.setItem(key, JSON.stringify(Object.fromEntries(entries)))
    return true
  } catch {
    // Storage can be full or blocked in private browsing. The caller is told the write did not
    // land instead of believing the transcript was saved.
    return false
  }
}

const MAX_TODOS = 20
const cleanHistory = (history) => (Array.isArray(history) ? history : [])
  .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.text === "string" && m.text.trim())
  .slice(-MAX_MESSAGES)
  .map((m) => ({ role: m.role, text: m.text.slice(0, 6000), ...(m.compacted && { compacted: true }) }))
const cleanTodos = (todos) => (Array.isArray(todos) ? todos : [])
  .filter((t) => t && typeof t.content === "string" && ["pending", "in_progress", "completed"].includes(t.status))
  .slice(0, MAX_TODOS)

export function loadProjectChatSession(projectId, storage = globalThis.localStorage) {
  if (!projectId) return { history: [], todos: [] }
  const all = readAll(storage)
  const entry = all[projectId]
  if (!entry || typeof entry !== "object") return { history: [], todos: [] }
  // Load applies the same caps as save: a hand-made or corrupt record cannot blow the session up.
  return {
    version: CHAT_SESSION_VERSION,
    conversationId: cleanConversationId(entry.conversationId) ?? legacyProjectConversationId(projectId),
    history: cleanHistory(entry.history),
    todos: cleanTodos(entry.todos),
    updatedAt: entry.updatedAt || 0,
  }
}

export function saveProjectChatSession(projectId, { history = [], todos = [], conversationId = null } = {}, storage = globalThis.localStorage) {
  if (!projectId) return false
  const all = readAll(storage)
  const kept = cleanHistory(history)
  const keptTodos = cleanTodos(todos)
  if (!kept.length && !keptTodos.length) {
    delete all[projectId]
  } else {
    all[projectId] = {
      version: CHAT_SESSION_VERSION,
      conversationId: cleanConversationId(conversationId) ?? legacyProjectConversationId(projectId),
      history: kept,
      todos: keptTodos,
      updatedAt: Date.now(),
    }
  }
  return writeAll(all, storage)
}

export function clearProjectChatSession(projectId, storage = globalThis.localStorage) {
  if (!projectId) return
  const all = readAll(storage)
  if (projectId in all) {
    delete all[projectId]
    writeAll(all, storage)
  }
}

/**
 * Store one turn transcript next to the chat session. The record was redacted and capped while it was
 * being collected; it is normalized again here so a record that arrives from elsewhere cannot smuggle
 * a key or an oversized field into project storage.
 */
export function saveProjectTurnRecord(projectId, record, storage = globalThis.localStorage) {
  if (!projectId || !record) return false
  const clean = normalizeTurnRecord(record)
  if (!clean.id) return false
  const all = readAll(storage, TURN_RECORDS_KEY)
  const entry = all[projectId] && typeof all[projectId] === "object" ? all[projectId] : {}
  const previous = Array.isArray(entry.records) ? entry.records : []
  const candidates = [clean, ...previous.filter((item) => item?.id !== clean.id)]
  const kept = []
  let used = 0
  for (const item of candidates) {
    let size = 0
    try {
      size = JSON.stringify(item).length
    } catch {
      continue
    }
    if (size > MAX_TURN_RECORD_CHARS) continue
    if (kept.length >= MAX_TURN_RECORDS) break
    // A record that no longer fits the byte budget is skipped, not the end of the list: breaking
    // here would hide every older transcript behind one large record.
    if (kept.length && used + size > MAX_TURN_RECORD_CHARS) continue
    kept.push(item)
    used += size
  }
  if (!kept.length) return false
  all[projectId] = { records: kept, updatedAt: Date.now() }
  return writeAll(all, storage, TURN_RECORDS_KEY)
}

export function loadProjectTurnRecords(projectId, storage = globalThis.localStorage) {
  if (!projectId) return []
  const entry = readAll(storage, TURN_RECORDS_KEY)[projectId]
  if (!entry || !Array.isArray(entry.records)) return []
  const records = []
  for (const item of entry.records.slice(0, MAX_TURN_RECORDS)) {
    try {
      records.push(normalizeTurnRecord(item))
    } catch {
      // One unreadable record must not hide the rest of the history.
    }
  }
  return records
}

export function findProjectTurnRecord(projectId, id, storage = globalThis.localStorage) {
  const records = loadProjectTurnRecords(projectId, storage)
  const wanted = String(id || "latest").trim()
  if (!wanted || wanted === "latest") return records[0] ?? null
  return records.find((record) => record.id === wanted) ?? null
}

export function clearProjectTurnRecords(projectId, storage = globalThis.localStorage) {
  if (!projectId) return
  const all = readAll(storage, TURN_RECORDS_KEY)
  if (projectId in all) {
    delete all[projectId]
    writeAll(all, storage, TURN_RECORDS_KEY)
  }
}

// Earlier conversations of a project. "New conversation" moves the open transcript here instead of
// deleting it, so the history menu can bring it back; each project keeps only its newest few.
const ARCHIVE_KEY = "khung-thoai-chat-archive"
const MAX_ARCHIVED = 8

function cleanHistoryList(history) {
  return (Array.isArray(history) ? history : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.text === "string" && m.text.trim())
    .slice(-MAX_MESSAGES)
    .map((m) => ({ role: m.role, text: m.text.slice(0, 6000), ...(m.compacted && { compacted: true }) }))
}

function conversationTitle(history) {
  const first = history.find((m) => m.role === "user" && !m.compacted)?.text ?? history[0]?.text ?? ""
  const typed = stripContextBlock(first).text.replace(/\s+/g, " ").trim()
  return typed.length > 60 ? `${typed.slice(0, 60)}…` : typed
}

export function archiveProjectConversation(projectId, history = [], storage = globalThis.localStorage, { now = Date.now(), conversationId = null } = {}) {
  if (!projectId) return null
  const clean = cleanHistoryList(history)
  if (!clean.length) return null
  const all = readAll(storage, ARCHIVE_KEY)
  const previous = Array.isArray(all[projectId]?.conversations) ? all[projectId].conversations : []
  const id = `conv-${now.toString(36)}-${previous.length}`
  const entry = {
    version: CHAT_SESSION_VERSION,
    id,
    conversationId: cleanConversationId(conversationId) ?? legacyArchiveConversationId(projectId, id),
    title: conversationTitle(clean),
    history: clean,
    updatedAt: now,
  }
  all[projectId] = { conversations: [entry, ...previous].slice(0, MAX_ARCHIVED), updatedAt: now }
  writeAll(all, storage, ARCHIVE_KEY)
  return entry.id
}

export function listProjectConversations(projectId, storage = globalThis.localStorage) {
  if (!projectId) return []
  const list = readAll(storage, ARCHIVE_KEY)[projectId]?.conversations
  if (!Array.isArray(list)) return []
  return list
    .filter((item) => item && typeof item.id === "string" && Array.isArray(item.history))
    .map((item) => ({
      id: item.id,
      conversationId: cleanConversationId(item.conversationId) ?? legacyArchiveConversationId(projectId, item.id),
      title: String(item.title ?? ""),
      updatedAt: Number(item.updatedAt) || 0,
      count: cleanHistoryList(item.history).length,
    }))
}

/**
 * Removes one archived conversation so it can become the open one. Defaults to returning its
 * history array for legacy callers; `{ withMeta: true }` also returns its conversationId/version.
 */
export function takeProjectConversation(projectId, id, storage = globalThis.localStorage, { withMeta = false } = {}) {
  if (!projectId || !id) return null
  const all = readAll(storage, ARCHIVE_KEY)
  const list = Array.isArray(all[projectId]?.conversations) ? all[projectId].conversations : []
  const found = list.find((item) => item?.id === id)
  if (!found) return null
  const rest = list.filter((item) => item !== found)
  if (rest.length) all[projectId] = { conversations: rest, updatedAt: Date.now() }
  else delete all[projectId]
  writeAll(all, storage, ARCHIVE_KEY)
  const history = cleanHistoryList(found.history)
  if (!withMeta) return history
  return {
    version: CHAT_SESSION_VERSION,
    conversationId: cleanConversationId(found.conversationId) ?? legacyArchiveConversationId(projectId, found.id),
    history,
  }
}

// Changes the user rejected. Kept apart from the chat session so clearing the transcript does not
// forget a refusal, and so the review card can flag an identical proposal instead of re-applying it.
const REJECTIONS_KEY = "khung-thoai-ai-rejections"
const MAX_REJECTIONS = 120

function readRejections(storage = globalThis.localStorage) {
  try {
    const parsed = JSON.parse(storage?.getItem(REJECTIONS_KEY) || "null")
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

function cleanRejection(entry) {
  if (!entry || typeof entry !== "object") return null
  if (typeof entry.key !== "string" || !entry.key) return null
  if (typeof entry.value !== "string") return null
  return {
    key: entry.key,
    value: entry.value,
    pageId: String(entry.pageId ?? ""),
    boxId: String(entry.boxId ?? ""),
    field: String(entry.field ?? ""),
    kind: String(entry.kind ?? ""),
    at: Number.isFinite(entry.at) ? entry.at : 0,
  }
}

export function loadProjectRejections(projectId, storage = globalThis.localStorage) {
  if (!projectId) return []
  const entry = readRejections(storage)[projectId]
  return Array.isArray(entry) ? entry.map(cleanRejection).filter(Boolean).slice(-MAX_REJECTIONS) : []
}

export function saveProjectRejections(projectId, entries = [], storage = globalThis.localStorage) {
  if (!projectId) return false
  const all = readRejections(storage)
  const clean = (entries ?? []).map(cleanRejection).filter(Boolean).slice(-MAX_REJECTIONS)
  if (!clean.length) delete all[projectId]
  else all[projectId] = clean
  try {
    storage?.setItem(REJECTIONS_KEY, JSON.stringify(all))
  } catch {
    return false
  }
  return true
}
