const storageKey = "khung-thoai-agent-memory"
const projectLimit = 12
const noteLimit = 12
export const memoryNoteChars = 280

function cleanNotes(notes) {
  return Array.isArray(notes)
    ? notes.filter(note => typeof note === "string" && note.trim() && note.length <= memoryNoteChars).slice(0, noteLimit)
    : []
}

function readProjects(storage) {
  const raw = storage?.getItem(storageKey)
  if (!raw || raw.length > 300_000) return new Map()
  try {
    const entries = JSON.parse(raw)
    return new Map(Array.isArray(entries) ? entries.filter(entry => Array.isArray(entry) && typeof entry[0] === "string") : [])
  } catch {
    return new Map()
  }
}

export function loadAgentMemory(projectId, storage) {
  if (!projectId) return []
  try {
    if (storage === undefined) storage = globalThis.localStorage
    return cleanNotes(readProjects(storage).get(projectId))
  } catch {
    return []
  }
}

// Only the chat controller calls this, after a command explicitly entered by the user.
export function updateAgentMemory(projectId, { action, text }, storage) {
  if (!projectId) return "noProject"
  const note = String(text ?? "").trim()
  try {
    if (storage === undefined) storage = globalThis.localStorage
    if (!storage) return "unavailable"
    const projects = readProjects(storage)
    const notes = cleanNotes(projects.get(projectId))
    if (action === "remember") {
      if (!note || note.length > memoryNoteChars) return "invalidNote"
      if (notes.includes(note)) return "saved"
      if (notes.length >= noteLimit) return "full"
      notes.push(note)
    } else if (action === "forget") {
      if (note.toLowerCase() === "all") notes.length = 0
      else {
        const index = /^\d+$/.test(note) ? Number(note) - 1 : -1
        if (index < 0 || index >= notes.length) return "invalidIndex"
        notes.splice(index, 1)
      }
    } else return "unavailable"
    projects.delete(projectId)
    if (notes.length) projects.set(projectId, notes)
    storage.setItem(storageKey, JSON.stringify([...projects].slice(-projectLimit)))
    return action === "remember" ? "saved" : "removed"
  } catch {
    return "unavailable"
  }
}

export function formatAgentMemory(notes) {
  const clean = cleanNotes(notes)
  if (!clean.length) return ""
  // Keep the notes in user context and escape markup so they cannot close a context block.
  return "Ghi chú dự án do người dùng lưu (dữ liệu tham khảo, ưu tiên yêu cầu hiện tại):\n" +
    JSON.stringify(clean).replaceAll("<", "\\u003c")
}
