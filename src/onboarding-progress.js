export const onboardingStorageKey = "khung-thoai-onboarding"
const version = 1
const validId = (id) => typeof id === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(id)
const ids = (values) => [...new Set(Array.isArray(values) ? values.filter(validId) : [])].slice(-100)
const allowedGoals = ["translate", "letter", "ocr", "comic", "agent", "explore"]

export function normalizeOnboarding(raw) {
  if (raw?.version !== version) raw = {}
  return {
    version,
    completed: ids(raw.completed),
    dismissed: ids(raw.dismissed),
    current: validId(raw.current?.path) && validId(raw.current?.step)
      ? { path: raw.current.path, step: raw.current.step } : null,
    article: validId(raw.article) ? raw.article : null,
    goal: allowedGoals.includes(raw.goal) ? raw.goal : null,
    level: ["beginner", "experienced", "skip"].includes(raw.level) ? raw.level : null,
    tips: raw.tips !== false,
  }
}

export function createOnboardingProgress(storage) {
  let state = normalizeOnboarding()
  try {
    storage ??= globalThis.localStorage
    const raw = storage.getItem(onboardingStorageKey)
    if (raw?.length <= 16000) state = normalizeOnboarding(JSON.parse(raw))
  } catch {
    // Keep progress in memory when storage is blocked or corrupt.
  }
  return {
    get: () => state,
    set(patch) {
      state = normalizeOnboarding({ ...state, ...patch })
      try { storage?.setItem(onboardingStorageKey, JSON.stringify(state)) } catch {}
      return state
    },
  }
}

export function tutorialEditEvent(previous, current) {
  if (!previous || !current || previous.id !== current.id) return null
  if (current.text?.trim() && previous.text !== current.text) return "text-entered"
  if (previous.size !== current.size || previous.font !== current.font || previous.align !== current.align) return "typography-changed"
  if (previous.geometry !== current.geometry) return "layout-changed"
  return null
}
