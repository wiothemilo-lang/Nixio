import { getSkill, loadSkillPrefs, resolveSkillPrompt, saveSkillPrefs } from "./agent-skills.js"
import { selectedUnavailableModel } from "./model-config.js"
import { supportsReasoningEffort } from "./reasoning-effort.js"

/**
 * Pure composer/picker state for the agent panel (extracted from src/controllers/chat.js, swarm P1-3).
 *
 * Owns everything that answers the composer state questions that used to be scattered through the
 * controller as inline closures over DOM fields and localStorage:
 *
 * - "Which mode is active and how does it persist?" — `getMode()`/`setMode()` hold the current mode
 *   (frozen mode contract §5) and persist it under `khung-thoai-agent-mode`; `agentModes` and
 *   `agentModeOptions` are the frozen mode vocabulary and its harness options.
 * - "What search/web configuration is persisted?" — `loadSearchConfig()`/`saveSearchConfig()` own the
 *   `khung-thoai-search-config` record (byte-compatible shape `{ provider, searchUrl }`),
 *   `searchFieldVisibility()` decides which config fields a provider shows, and
 *   `searchConfigForRequest()` assembles the trimmed request shape.
 * - "Which skill is selected and how do skill prefs persist?" — `skillPrefs()`/`persistSkillPrefs()`
 *   own the skill pref record (via agent-skills), `activeSkill()` and `readSkillPrompt()` resolve the
 *   effective skill and prompt with the `|| "default"` normalization in one place.
 * - "Which model is selected, and how do model-list prefs persist?" — `recentModels()`/
 *   `favoriteModels()`/`recordRecentModel()`/`toggleFavoriteModel()` own the recents and favorites
 *   lists (dedup, most-recent-first order, caps) under their `khung-thoai-agent-*-models` keys.
 * - "Is the selected model unavailable/blocked?" — `modelFieldId()` maps a provider to its model
 *   field id and `blockedModel()` reports the blocked model id for a select-like field.
 * - "What effort applies and is it supported?" — `resolveComposerEffort()` decides the effective
 *   model, whether reasoning effort is supported for it, and which effort value applies.
 * - "What are the effective agent settings?" — `assembleAgentSettings()` builds the settings object
 *   a run sends, attaching on-screen keys only when no OS vault holds them.
 *
 * DOM rendering, event wiring and status strings stay in the controller. This module holds no DOM
 * references, imports nothing from main.js and adds no global event bus; storage is injected (and
 * falls back to `globalThis.localStorage` read at call time, exactly like the controller's old
 * inline functions did). Every storage key and value shape is byte-compatible with the previous
 * inline implementation — old saved values keep reading identically.
 */

export const agentModes = Object.freeze(["ask", "edit", "agent", "plan"])

/**
 * Empty-state suggestion plan (swarm P2-3 dock slice 3): at most three suggestions that depend on
 * the real selection, or a single guidance pointer when the composer cannot act yet.
 *
 * - No model selectable anywhere (`modelCount` 0) → "settings": lead to Agent settings, because no
 *   paid call can leave without a listed model.
 * - No page open → "openPage": guide to open a page; nothing context-dependent can be suggested.
 * - Otherwise up to three fill-the-composer suggestions: the selected frames first ("Shorten N
 *   lines" — only when a selection exists), then the page-level checks. Choosing one fills the
 *   request into the composer so the user can edit before sending; nothing here sends.
 *
 * Pure: catalogue keys and params only — the controller translates and renders. Key strings are
 * returned as-is so a missing catalogue entry is detectable by the caller (t() falls back to the
 * key itself until the orchestrator commits the strings).
 */
export function planEmptySuggestions({ hasPage = false, selectedCount = 0, modelCount = 0 } = {}) {
  if (!(modelCount > 0)) return { guidance: "settings", suggestions: [] }
  if (!hasPage) return { guidance: "openPage", suggestions: [] }
  const suggestions = []
  if (selectedCount > 0) {
    suggestions.push({
      id: "shorten",
      labelKey: "agent.suggest.shortenSelected",
      promptKey: "agent.suggest.shortenSelectedPrompt",
      params: { count: selectedCount },
    })
  }
  suggestions.push({ id: "glossary", labelKey: "agent.suggest.glossary", promptKey: "agent.suggest.glossaryPrompt", params: {} })
  suggestions.push({ id: "overflow", labelKey: "learn.promptOverflow", promptKey: "learn.promptOverflow", params: {} })
  if (!(selectedCount > 0)) {
    suggestions.push({ id: "untranslated", labelKey: "learn.promptUntranslated", promptKey: "learn.promptUntranslated", params: {} })
  }
  return { guidance: null, suggestions: suggestions.slice(0, 3) }
}

/**
 * Harness options of each composer mode. Ask is read-only, Edit may write but only inside the
 * scope its context chips resolve to, Agent runs the full multi-step tool loop, and Plan surveys
 * read-only and proposes a plan that needs approval before anything executes.
 */
export function agentModeOptions(mode) {
  switch (mode) {
    case "ask":
      return { allowEdits: false, planMode: false, scoped: false }
    case "edit":
      return { allowEdits: true, planMode: false, scoped: true }
    case "plan":
      return { allowEdits: false, planMode: true, scoped: false }
    default:
      return { allowEdits: true, planMode: false, scoped: false }
  }
}

export const MODE_STORAGE_KEY = "khung-thoai-agent-mode"
export const SEARCH_CONFIG_STORAGE_KEY = "khung-thoai-search-config"
export const RECENT_MODELS_STORAGE_KEY = "khung-thoai-agent-recent-models"
export const FAVORITE_MODELS_STORAGE_KEY = "khung-thoai-agent-favorite-models"

const SEARCH_PROVIDERS = ["auto", "tavily", "searxng"]
// List writes cap at 12 entries; the recents list additionally keeps only the latest 6.
const MODEL_LIST_CAP = 12
const RECENT_MODELS_CAP = 6

export function createAgentComposer({ storage } = {}) {
  // Injected storage wins; otherwise read globalThis.localStorage at call time, exactly like the
  // controller's old inline functions did (tests may swap the global between calls).
  const store = () => storage ?? globalThis.localStorage

  // ---- Mode (frozen contract §5) ----------------------------------------------------------------

  function loadMode() {
    try {
      const saved = store()?.getItem(MODE_STORAGE_KEY)
      return agentModes.includes(saved) ? saved : "agent"
    } catch {
      return "agent"
    }
  }

  function saveMode(mode) {
    try {
      store()?.setItem(MODE_STORAGE_KEY, mode)
    } catch {
      // Ignore storage access errors.
    }
  }

  let mode = loadMode()

  function getMode() {
    return mode
  }

  // Normalizes an arbitrary requested mode onto the frozen vocabulary, persists when asked, and
  // returns the effective mode. The controller applies the DOM radio state from the return value.
  function setMode(next, { persist = true } = {}) {
    mode = agentModes.includes(next) ? next : "agent"
    if (persist) saveMode(mode)
    return mode
  }

  // ---- Search/web configuration -------------------------------------------------------------------

  // Returns the persisted record with each field validated independently (provider must be a known
  // search provider, searchUrl must be a string), or null when nothing readable is stored. Legacy
  // records with extra fields (e.g. a searchApiKey written by credential migration) read cleanly.
  function loadSearchConfig() {
    try {
      const saved = JSON.parse(store()?.getItem(SEARCH_CONFIG_STORAGE_KEY) || "null")
      if (!saved || typeof saved !== "object") return null
      return {
        provider: SEARCH_PROVIDERS.includes(saved.provider) ? saved.provider : null,
        searchUrl: typeof saved.searchUrl === "string" ? saved.searchUrl : null,
      }
    } catch {
      return null
    }
  }

  // Byte-compatible write: exactly `{ provider, searchUrl }`, provider first, no extra fields.
  function saveSearchConfig({ provider, searchUrl }) {
    try {
      store()?.setItem(SEARCH_CONFIG_STORAGE_KEY, JSON.stringify({ provider, searchUrl }))
    } catch {
      // Ignore storage access errors.
    }
  }

  // Which config fields the composer shows for a provider: the URL field only for searxng, the key
  // field only for tavily.
  function searchFieldVisibility(provider) {
    return { urlField: provider === "searxng", keyField: provider === "tavily" }
  }

  // The request shape the harness receives: provider as-is, URL and key trimmed.
  function searchConfigForRequest({ provider, searchUrl, searchApiKey }) {
    return {
      provider,
      searchUrl: String(searchUrl ?? "").trim(),
      searchApiKey: String(searchApiKey ?? "").trim(),
    }
  }

  // ---- Skill selection and prefs -------------------------------------------------------------------

  function skillPrefs() {
    return loadSkillPrefs(store())
  }

  // Persists the raw field values through agent-skills (which validates the skill id and trims/caps
  // the custom instructions) and returns the cleaned record that was written.
  function persistSkillPrefs({ skillId, customInstructions }) {
    return saveSkillPrefs({ skillId, customInstructions }, store())
  }

  // The effective skill for a raw field value: falsy or unknown ids resolve to the default skill.
  function activeSkill(skillId) {
    return getSkill(skillId || "default")
  }

  function readSkillPrompt({ skillId, customInstructions } = {}) {
    return resolveSkillPrompt(skillId || "default", customInstructions || "")
  }

  // ---- Model list prefs: recents and favorites ------------------------------------------------------

  function loadModelListPref(key) {
    try {
      const parsed = JSON.parse(store()?.getItem(key) || "[]")
      return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string" && item.trim()) : []
    } catch {
      return []
    }
  }

  function saveModelListPref(key, list) {
    try {
      store()?.setItem(key, JSON.stringify(list.slice(0, MODEL_LIST_CAP)))
    } catch {
      // Ignore storage quota errors.
    }
  }

  function recentModels() {
    return loadModelListPref(RECENT_MODELS_STORAGE_KEY)
  }

  function favoriteModels() {
    return loadModelListPref(FAVORITE_MODELS_STORAGE_KEY)
  }

  // Most-recent-first with dedup: re-using a model moves it to the front; the list keeps the
  // latest 6. Falsy values are no-ops.
  function recordRecentModel(value) {
    if (!value) return
    const next = [value, ...recentModels().filter((item) => item !== value)].slice(0, RECENT_MODELS_CAP)
    saveModelListPref(RECENT_MODELS_STORAGE_KEY, next)
  }

  // Toggles membership, newest first. Falsy values are no-ops.
  function toggleFavoriteModel(value) {
    if (!value) return
    const current = favoriteModels()
    const next = current.includes(value) ? current.filter((item) => item !== value) : [value, ...current]
    saveModelListPref(FAVORITE_MODELS_STORAGE_KEY, next)
  }

  // ---- Blocked model --------------------------------------------------------------------------------

  // Which settings field holds the model id for a provider (null when the provider has none).
  function modelFieldId(provider) {
    switch (provider) {
      case "gemini": return "gemini-model"
      case "anthropic": return "anthropic-model"
      case "chatgpt": return "chatgpt-model"
      default: return null
    }
  }

  // The blocked model id for a select-like field (options + value), or null when the selection is a
  // listed model. The controller reports it; no paid call may leave with it.
  function blockedModel(select) {
    return selectedUnavailableModel(select)
  }

  // ---- Effort ----------------------------------------------------------------------------------------

  // The composer effort decision, pure: which raw model applies (openai reads settings.llmModel,
  // other providers read their settings field, both fall back to the picker value), how an
  // empty/"auto" raw model resolves through the provider default, whether reasoning effort is
  // supported for the resolved model, and the effort value to apply when it is.
  // `resolveDefaultModel` is lazy: it is only called when the raw model is empty or "auto".
  function resolveComposerEffort({ providerId, settings, fieldValue, selectValue, resolveDefaultModel, currentEffort }) {
    const rawModel = providerId === "openai"
      ? (settings?.llmModel || selectValue || "")
      : (fieldValue || selectValue || "")
    let resolvedModel = rawModel
    if (!rawModel || rawModel === "auto") {
      // A newly selected custom provider may be incomplete while the picker is rendering.
      try {
        resolvedModel = resolveDefaultModel?.() ?? rawModel
      } catch {
        return { rawModel, resolvedModel, supported: false, effort: null }
      }
    }
    const supported = supportsReasoningEffort(providerId, resolvedModel)
    return {
      rawModel,
      resolvedModel,
      supported,
      effort: supported ? (currentEffort || "") : null,
    }
  }

  // ---- Effective agent settings ----------------------------------------------------------------------

  // The settings object a run sends: the translation settings plus the effort, and — only when no OS
  // vault holds the credentials — the on-screen keys. `readOnScreenKeys` is lazy so the password
  // fields are never read into a request when the desktop vault attaches them in main.
  function assembleAgentSettings({ translationSettings, effort, credentialsInMain, readOnScreenKeys }) {
    const base = { ...translationSettings, effort }
    if (credentialsInMain) return base
    const keys = readOnScreenKeys?.() ?? {}
    return { ...base, key: keys.key, apiKey: keys.apiKey }
  }

  return Object.freeze({
    getMode,
    setMode,
    loadSearchConfig,
    saveSearchConfig,
    searchFieldVisibility,
    searchConfigForRequest,
    skillPrefs,
    persistSkillPrefs,
    activeSkill,
    readSkillPrompt,
    recentModels,
    favoriteModels,
    recordRecentModel,
    toggleFavoriteModel,
    modelFieldId,
    blockedModel,
    resolveComposerEffort,
    assembleAgentSettings,
  })
}
