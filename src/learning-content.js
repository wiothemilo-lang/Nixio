const freeze = Object.freeze

export const defaultLearningPath = "first-page"

export const learningEvents = freeze([
  "page-loaded", "box-created", "text-entered", "typography-changed",
  "layout-changed", "project-saved", "qa-complete", "png-exported", "practice-loaded", "overflow-fixed",
])

// Commands are optional user actions, not automatic preparation.
// Targets are DOM IDs.
const step = (id, target, options = {}) => freeze({ id, target, ...options })
const path = (id, minutes, difficulty, category, steps) =>
  freeze({ id, minutes, difficulty, category, steps: freeze(steps) })

export const learningPaths = freeze([
  path("workspace", 3, "beginner", "quick-start", [
    step("workspace-overview", "editor"),
    step("activity-bar", "activity-bar"),
    step("canvas-navigation", "fit-page", { requires: "page" }),
    step("pan-canvas", "stage", { requires: "page" }),
    step("panels", "primary-sidebar", { command: "view.toggleSidebar" }),
    step("command-palette", "menubar"),
    step("shortcuts", "menu-help-trigger", { command: "help.shortcuts" }),
  ]),
  path(defaultLearningPath, 5, "beginner", "quick-start", [
    step("import-page", "empty-add-images", { event: "page-loaded", command: "pages.import" }),
    step("create-box", "add-box", { event: "box-created", command: "edit.addBox", requires: "page" }),
    step("enter-text", "box-text", { event: "text-entered", requires: "box" }),
    step("set-size", "box-size", { event: "typography-changed", requires: "box" }),
    step("move-box", "stage", { event: "layout-changed", requires: "box" }),
    step("save-project", "menu-file-trigger", { event: "project-saved", command: "project.save", requires: "page" }),
    step("run-qa", "check-export", { event: "qa-complete", command: "export.preflight", requires: "page" }),
    step("export-png", "export-current-png", { event: "png-exported", requires: "page" }),
  ]),
  path("practice-first", 5, "beginner", "practice", [
    step("open-practice", "empty-practice", { event: "practice-loaded" }),
    step("practice-box", "add-box", { event: "box-created", command: "edit.addBox", requires: "page" }),
    step("practice-text", "box-text", { event: "text-entered", requires: "box" }),
    step("practice-type", "box-size", { event: "typography-changed", requires: "box" }),
    step("practice-qa", "check-export", { event: "qa-complete", command: "export.preflight", requires: "page" }),
    step("fix-overflow", "autofit-box", { event: "overflow-fixed", requires: "page" }),
    step("practice-png", "export-current-png", { event: "png-exported", requires: "page" }),
  ]),
  path("ocr", 7, "intermediate", "ocr-translation", [
    step("ocr-overview", "view-translate-title"),
    step("ocr-language", "local-ocr-language", { requires: "page" }),
    step("ocr-run", "run-local-ocr", { command: "ocr.run", requires: "page" }),
    step("ocr-review", "ocr-review", { requires: "page" }),
    step("translation-provider", "open-settings"),
    step("machine-translate", "translate", { requires: "page" }),
  ]),
  path("cleanup", 6, "intermediate", "editing", [
    step("source-image", "compare-original", { requires: "page" }),
    step("retouch", "tool-rail", { requires: "page" }),
    step("mask", "box-cleanup", { requires: "box" }),
    step("clean-raw", "clean-raw", { requires: "page" }),
    step("before-after", "split-compare", { requires: "page" }),
    step("history", "undo", { requires: "page" }),
  ]),
  path("agent", 8, "intermediate", "ai-agent", [
    step("open-agent", "status-ai", { command: "view.toggleAgent" }),
    step("agent-provider", "open-settings"),
    step("agent-model", "chat-model-picker-btn"),
    step("agent-effort", "chat-composer-effort"),
    step("agent-modes", "chat-mode"),
    step("agent-context", "chat-input"),
    step("agent-review", "chat-messages"),
    step("agent-stop", "chat-stop"),
  ]),
  path("chapter", 8, "intermediate", "ocr-translation", [
    step("import-chapter", "page-count", { command: "pages.import" }),
    step("navigate-pages", "pages", { requires: "page" }),
    step("dialogue-order", "boxes", { requires: "page" }),
    step("translation-memory", "translation-memory-status", { requires: "page" }),
    step("glossary", "translation-glossary", { command: "translate.glossary" }),
    step("style-guide", "open-style-guide", { command: "edit.styleGuide" }),
    step("chapter-qa", "check-export", { command: "export.preflight", requires: "page" }),
    step("chapter-export", "menu-file-trigger", { command: "export.all", requires: "page" }),
  ]),
  path("advanced", 8, "advanced", "editing", [
    step("comic-layout", "menu-file-trigger", { command: "pages.create" }),
    step("layers", "layers-panel", { requires: "page" }),
    step("custom-fonts", "box-font", { requires: "box" }),
    step("advanced-type", "box-geometry", { requires: "box" }),
    step("export-presets", "export-profile", { requires: "page" }),
    step("recovery", "view-explorer-title"),
  ]),
])

export const learningCategories = freeze([
  "quick-start", "walkthroughs", "practice", "editing", "ocr-translation",
  "ai-agent", "shortcuts", "troubleshooting", "whats-new",
])

const action = (id, route) => freeze({ id, ...route })
const actions = freeze({
  import: action("import", { command: "pages.import" }),
  open: action("open", { command: "project.open" }),
  comic: action("comic", { command: "pages.create" }),
  fit: action("fit", { command: "view.fit" }),
  compare: action("compare", { command: "view.compare" }),
  glossary: action("glossary", { command: "translate.glossary" }),
  styleGuide: action("style-guide", { command: "edit.styleGuide" }),
  qa: action("qa", { command: "export.preflight" }),
  agent: action("agent", { command: "view.toggleAgent" }),
  settings: action("settings", { target: "open-settings" }),
  shortcuts: action("shortcuts", { command: "help.shortcuts" }),
  notifications: action("notifications", { command: "help.notifications" }),
  updates: action("updates", { command: "help.checkUpdate" }),
})
const article = (id, category, related, links = []) =>
  freeze({ id, category, related: freeze(related), actions: freeze(links.map((link) => actions[link])) })

export const learningArticles = freeze([
  article("first-five-minutes", "quick-start", ["practice-offline", "qa-and-export"], ["import", "open"]),
  article("how-walkthroughs-work", "walkthroughs", ["first-five-minutes", "keyboard-and-panels"], ["shortcuts"]),
  article("practice-offline", "practice", ["first-five-minutes", "original-and-retouch"]),
  article("original-and-retouch", "editing", ["qa-and-export", "layout-and-fonts"], ["compare"]),
  article("layout-and-fonts", "editing", ["original-and-retouch", "qa-and-export"], ["comic", "fit"]),
  article("ocr-and-translation", "ocr-translation", ["provider-troubleshooting", "chapter-consistency"], ["settings"]),
  article("chapter-consistency", "ocr-translation", ["ocr-and-translation", "qa-and-export"], ["glossary", "styleGuide", "qa"]),
  article("agent-permissions", "ai-agent", ["agent-context-and-privacy", "provider-troubleshooting"], ["agent", "settings"]),
  article("agent-context-and-privacy", "ai-agent", ["agent-permissions", "provider-troubleshooting"], ["agent"]),
  article("keyboard-and-panels", "shortcuts", ["how-walkthroughs-work", "layout-and-fonts"], ["shortcuts", "fit"]),
  article("qa-and-export", "troubleshooting", ["first-five-minutes", "provider-troubleshooting"], ["qa", "notifications"]),
  article("provider-troubleshooting", "troubleshooting", ["ocr-and-translation", "agent-permissions"], ["settings", "notifications"]),
  article("what-is-new", "whats-new", ["how-walkthroughs-work", "practice-offline"], ["updates"]),
])

// Keep locale data separate from walkthrough definitions.
const loadLocale = freeze({
  vi: () => import("../locales/learn-vi.js"),
  en: () => import("../locales/learn-en.js"),
  ja: () => import("../locales/learn-ja.js"),
})

export function normalizeLearningSearch(value) {
  return String(value ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .replace(/đ/g, "d")
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
    .trim()
}

export async function loadLearningContent(locale = "vi") {
  const baseLocale = String(locale).toLowerCase().split(/[-_]/, 1)[0]
  const { learningStrings: strings } = await (
    Object.hasOwn(loadLocale, baseLocale) ? loadLocale[baseLocale]() : loadLocale.vi()
  )
  const categories = learningCategories.map((id) => ({ id, title: strings.categories[id] }))
  const paths = learningPaths.map((entry) => ({
    ...entry,
    ...strings.paths[entry.id],
    difficultyLabel: strings.difficulties[entry.difficulty],
    steps: entry.steps.map((item) => ({ ...item, ...strings.steps[item.id] })),
  }))
  const articles = learningArticles.map((entry) => ({
    ...entry,
    ...strings.articles[entry.id],
    actions: entry.actions.map((link) => ({ ...link, title: strings.actions[link.id] })),
  }))
  const stepsById = new Map(paths.flatMap((entry) => entry.steps.map((item) => [item.id, item])))
  const category = (id) => categories.find((entry) => entry.id === id)
  const searchIndex = articles.map((entry) => normalizeLearningSearch([
    entry.title, entry.summary, entry.body, entry.keywords, category(entry.category).title,
  ].flat().join(" ")))

  return {
    defaultPath: defaultLearningPath,
    categories,
    paths,
    articles,
    fallback: strings.fallback,
    category,
    path: (id) => paths.find((entry) => entry.id === id),
    step: (id) => stepsById.get(id),
    article: (id) => articles.find((entry) => entry.id === id),
    matches(text, query) {
      const normalized = normalizeLearningSearch(text)
      return normalizeLearningSearch(query).split(" ").filter(Boolean).every((term) => normalized.includes(term))
    },
    search(query, categoryId) {
      const terms = normalizeLearningSearch(query).split(" ").filter(Boolean)
      return articles.filter((entry, index) =>
        (!categoryId || entry.category === categoryId) &&
        terms.every((term) => searchIndex[index].includes(term)),
      )
    },
  }
}
