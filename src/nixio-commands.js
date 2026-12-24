// Nixio's command palette catalogue. Every command drives an existing control (usually by clicking
// its button, so the button's own handler, guards and disabled state stay the single source of
// truth) or calls an existing controller function passed in by main.js.
//
// Event contracts for the IDE shell:
// - "nixio:workbench" (CustomEvent, cancelable) with detail.action one of "toggle-sidebar",
//   "toggle-bottom", "toggle-agent", "zen". The shell advertises the actions it handles as a
//   space-separated list in <html data-workbench-actions="...">. A listed action is dispatched as
//   the event; an unlisted one falls back to the legacy button when one exists (#toggle-sidebar,
//   #open-chat) and is hidden otherwise.
// - "nixio:theme" (CustomEvent, cancelable) with detail.mode "dark" | "light" | "system". A handler
//   that applies the theme calls event.preventDefault(); otherwise the palette falls back to the
//   header #toggle-theme button so main.js keeps its own theme state in sync.
// - "nixio:command-palette" (CustomEvent on document, optional detail.query) opens the palette;
//   see src/controllers/command-palette.js.

import { defineCommand } from "./command-registry.js"
import { LOCALES } from "./i18n.js"
import { THEME_STORAGE_KEY } from "./theme.js"

export const WORKBENCH_EVENT = "nixio:workbench"
export const THEME_EVENT = "nixio:theme"

const workbenchFallbacks = Object.freeze({
  "toggle-sidebar": "toggle-sidebar",
  "toggle-agent": "open-chat",
})

export function nixioCommandContext({ state, selectedPage, projectBusy, locale, document: doc = globalThis.document, location: loc = globalThis.location }) {
  return {
    hasProject: Boolean(state?.pages?.length),
    hasPage: Boolean(selectedPage?.()),
    hasSelection: Boolean(state?.boxId || state?.selectedBoxIds?.size),
    selectedPages: state?.selectedPageIds?.size ?? 0,
    view: loc?.hash === "#library" ? "library" : "editor",
    busy: Boolean(projectBusy?.()),
    theme: doc?.documentElement?.dataset?.theme ?? "light",
    locale: typeof locale === "function" ? locale() : locale,
  }
}

export function buildNixioCommands({
  byId,
  document: doc = globalThis.document,
  location: loc = globalThis.location,
  storage = globalThis.localStorage,
  matchMedia: media = globalThis.matchMedia,
  setLocale,
  openZipExport,
  selectedPage,
  openProduction = null,
  jumpToNextUnresolved = null,
  toggleCleanlinessOverlay = null,
  exportSupportBundle = null,
}) {
  const enabled = (id) => {
    const element = byId(id)
    return Boolean(element) && !element.disabled
  }
  const click = (id) => () => byId(id)?.click()

  // A command that presses an existing button: available only while that button exists and is
  // enabled, plus any extra condition the palette needs (for example "requires a page").
  const button = (id, titleKey, category, buttonId, { when = () => true, ...rest } = {}) =>
    defineCommand({
      id,
      titleKey,
      category,
      ...rest,
      when: (context) => enabled(buttonId) && when(context),
      run: click(buttonId),
    })

  const workbenchActions = () => new Set(String(doc?.documentElement?.dataset?.workbenchActions ?? "").split(/\s+/).filter(Boolean))
  const workbench = (id, titleKey, action, keywords) =>
    defineCommand({
      id,
      titleKey,
      category: "view",
      keywords,
      when: () => workbenchActions().has(action) || enabled(workbenchFallbacks[action] ?? ""),
      run: () => {
        if (workbenchActions().has(action)) {
          doc.dispatchEvent(new CustomEvent(WORKBENCH_EVENT, { detail: { action }, cancelable: true }))
          return
        }
        byId(workbenchFallbacks[action])?.click()
      },
    })

  const resolveSystemTheme = () =>
    typeof media === "function" && media("(prefers-color-scheme: dark)").matches ? "dark" : "light"

  const theme = (mode) =>
    defineCommand({
      id: `theme.${mode}`,
      titleKey: `palette.cmd.theme.${mode}`,
      category: "preferences",
      keywords: ["theme", "color", "appearance", mode],
      when: (context) => mode === "system" || context.theme !== mode,
      run: () => {
        const event = new CustomEvent(THEME_EVENT, { detail: { mode }, cancelable: true })
        doc.dispatchEvent(event)
        if (event.defaultPrevented) return
        const target = mode === "system" ? resolveSystemTheme() : mode
        // The header toggle may cycle two or three preferences, so press it until the resolved
        // theme matches; a listener that applied the theme without preventDefault needs no press.
        const toggle = byId("toggle-theme")
        for (let presses = 0; toggle && presses < 3 && doc.documentElement.dataset.theme !== target; presses += 1) {
          toggle.click()
        }
        // The legacy theme module only knows light/dark; forgetting the saved choice makes the
        // next launch follow the OS again, which is what "system" means there.
        if (mode === "system") {
          try {
            storage?.removeItem(THEME_STORAGE_KEY)
          } catch {
            // The theme still applies for this session.
          }
        }
      },
    })

  const language = (meta) =>
    defineCommand({
      id: `locale.${meta.code}`,
      titleKey: "palette.cmd.locale",
      titleParams: { label: meta.label },
      category: "preferences",
      keywords: ["language", "locale", meta.code, meta.label],
      when: (context) => typeof setLocale === "function" && context.locale !== meta.code,
      run: () => setLocale(meta.code),
    })

  const reveal = (id, view) => {
    const element = byId(id)
    if (!element) return
    if (view && workbenchActions().has(`view-${view}`)) {
      doc.dispatchEvent(new CustomEvent(WORKBENCH_EVENT, { detail: { action: `view-${view}` } }))
    }
    for (let node = element.parentElement; node; node = node.parentElement) {
      if (node.tagName === "DETAILS") node.open = true
    }
    element.scrollIntoView?.({ block: "center" })
    element.focus?.()
  }

  const hasPage = (context) => context.hasPage
  const inEditor = (context) => context.view !== "library"

  return Object.freeze([
    // File
    button("project.open", "palette.cmd.project.open", "file", "open-project", { keywords: ["open project", "khungthoai"] }),
    button("project.new", "palette.cmd.project.new", "file", "new-project", { keywords: ["new project", "create"] }),
    button("project.save", "palette.cmd.project.save", "file", "save-project", { keywords: ["save project"] }),
    button("project.templates", "palette.cmd.project.templates", "file", "open-templates", { keywords: ["templates", "preset"] }),
    button("pages.create", "comic.title", "file", "open-comic-page", { keywords: ["create comic", "blank page", "manga"] }),
    button("pages.import", "palette.cmd.pages.import", "file", "images", { keywords: ["import manga pages", "images", "upload"] }),
    button("script.import", "palette.cmd.script.import", "file", "script-file", { keywords: ["import script", "txt"] }),
    button("script.apply", "palette.cmd.script.apply", "file", "apply-script", { when: hasPage, keywords: ["apply script"] }),
    button("script.export", "palette.cmd.script.export", "file", "export-script", { keywords: ["export script"] }),
    defineCommand({
      id: "export.page",
      titleKey: "palette.cmd.export.page",
      category: "file",
      keywords: ["export current page", "zip", "png"],
      // Same ZIP dialog as "export all", narrowed to the open page like the bulk bar does.
      when: (context) => context.hasPage && !context.busy && typeof openZipExport === "function",
      run: () => {
        const page = selectedPage?.()
        if (page) openZipExport([page])
      },
    }),
    button("export.selected", "palette.cmd.export.selected", "file", "bulk-export", {
      when: (context) => context.selectedPages > 0,
      keywords: ["export selected pages"],
    }),
    button("export.all", "palette.cmd.export.all", "file", "export-all", { keywords: ["export chapter", "zip", "psd"] }),
    button("export.preflight", "palette.cmd.export.preflight", "file", "check-export", { keywords: ["preflight", "qa", "check"] }),
    defineCommand({
      id: "prod.readiness",
      titleKey: "palette.cmd.prod.readiness",
      category: "file",
      keywords: ["readiness", "health", "diagnostics", "budget", "preflight"],
      when: (context) => !context.busy && typeof openProduction === "function",
      run: () => openProduction("readiness"),
    }),
    defineCommand({
      id: "prod.lab",
      titleKey: "palette.cmd.prod.lab",
      category: "edit",
      keywords: ["lab", "lettering", "variants", "rhythm", "blueprint", "sandbox", "accessibility"],
      when: (context) => context.hasPage && !context.busy && typeof openProduction === "function",
      run: () => openProduction("lab"),
    }),
    defineCommand({
      id: "export.dryRun",
      titleKey: "palette.cmd.export.dryRun",
      category: "file",
      keywords: ["export dry run", "rehearse", "slices", "padding"],
      when: (context) => context.hasProject && !context.busy && typeof openProduction === "function",
      run: () => openProduction("readiness"),
    }),
    defineCommand({
      id: "nav.nextUnresolved",
      titleKey: "palette.cmd.nav.nextUnresolved",
      category: "view",
      keywords: ["next unresolved", "jump", "navigate", "qa", "overflow"],
      when: (context) => inEditor(context) && context.hasProject && !context.busy && typeof jumpToNextUnresolved === "function",
      run: () => jumpToNextUnresolved(),
    }),
    defineCommand({
      id: "overlay.cleanliness",
      titleKey: "palette.cmd.overlay.cleanliness",
      category: "view",
      keywords: ["cleanliness", "cleanup overlay", "spectrum", "mask"],
      when: (context) => inEditor(context) && context.hasPage && typeof toggleCleanlinessOverlay === "function",
      run: () => toggleCleanlinessOverlay(),
    }),
    defineCommand({
      id: "support.bundle",
      titleKey: "palette.cmd.support.bundle",
      category: "help",
      keywords: ["support bundle", "diagnostics", "redacted", "bug report"],
      when: () => typeof exportSupportBundle === "function",
      run: () => exportSupportBundle(),
    }),
    button("webtoon.open", "palette.cmd.webtoon", "file", "open-webtoon", { keywords: ["webtoon", "stitch", "slice", "merge", "split"] }),

    // Edit
    button("edit.undo", "palette.cmd.undo", "edit", "undo", { shortcut: "Ctrl+Z", keywords: ["undo"] }),
    button("edit.redo", "palette.cmd.redo", "edit", "redo", { shortcut: "Ctrl+Shift+Z", keywords: ["redo"] }),
    button("edit.history", "palette.cmd.history", "edit", "history-toggle", { shortcut: "Ctrl+Shift+H", keywords: ["history", "timeline"] }),
    button("edit.find", "palette.cmd.find", "edit", "open-find", { shortcut: "Ctrl+F", keywords: ["find", "replace", "search"] }),
    button("edit.styleGuide", "palette.cmd.styleGuide", "edit", "open-style-guide", { keywords: ["style guide"] }),
    button("edit.addBox", "palette.cmd.addBox", "edit", "add-box", { when: hasPage, keywords: ["add text box", "bubble"] }),
    button("edit.autofitPage", "palette.cmd.autofitPage", "edit", "autofit-page", { when: hasPage, keywords: ["autofit", "font size"] }),

    // Translation
    button("translate.page", "palette.cmd.translate.page", "translate", "translate", { when: hasPage, keywords: ["translate current page"] }),
    button("translate.boxes", "palette.cmd.translate.boxes", "translate", "translate-boxes", { when: hasPage, keywords: ["translate boxes"] }),
    button("translate.selected", "palette.cmd.translate.selected", "translate", "bulk-translate", {
      when: (context) => context.selectedPages > 0,
      keywords: ["translate selected pages"],
    }),
    button("translate.chapter", "palette.cmd.translate.chapter", "translate", "translate-all", { keywords: ["translate chapter", "all pages"] }),
    button("translate.resume", "palette.cmd.translate.resume", "translate", "resume-translation", { keywords: ["continue translation", "resume"] }),
    button("translate.stop", "palette.cmd.translate.stop", "translate", "stop-translation", { keywords: ["stop translation", "cancel"] }),
    button("ocr.run", "palette.cmd.ocr", "translate", "run-local-ocr", { when: hasPage, keywords: ["run ocr", "recognize text"] }),
    defineCommand({
      id: "translate.glossary",
      titleKey: "palette.cmd.glossary",
      category: "translate",
      keywords: ["glossary", "terminology", "terms"],
      when: (context) => inEditor(context) && Boolean(byId("translation-glossary")),
      run: () => reveal("translation-glossary", "glossary"),
    }),

    // Image
    button("image.detectBubbles", "palette.cmd.detectBubbles", "image", "detect-bubbles", { when: hasPage, keywords: ["detect speech bubbles", "scan"] }),
    button("image.tone", "tone.title", "image", "open-page-tone", { when: hasPage, keywords: ["tone", "grayscale", "monochrome"] }),
    button("image.cleanRaw", "palette.cmd.cleanRaw", "image", "clean-raw", { when: hasPage, keywords: ["clean raw image", "cleanup"] }),
    button("image.cleanChapter", "palette.cmd.cleanChapter", "image", "clean-raw-all", { keywords: ["clean whole chapter", "cleanup"] }),

    // View
    button("view.compare", "palette.cmd.compare", "view", "compare-original", { when: hasPage, shortcut: "\\", keywords: ["compare original", "before after"] }),
    button("view.splitCompare", "palette.cmd.splitCompare", "view", "split-compare", { when: hasPage, shortcut: "Shift+\\", keywords: ["split compare", "slider"] }),
    button("view.fit", "palette.cmd.fit", "view", "fit-page", { when: hasPage, keywords: ["fit to page", "actual size", "100%"] }),
    button("view.zoomIn", "palette.cmd.zoomIn", "view", "zoom-in", { when: hasPage, keywords: ["zoom in"] }),
    button("view.zoomOut", "palette.cmd.zoomOut", "view", "zoom-out", { when: hasPage, keywords: ["zoom out"] }),
    workbench("view.toggleSidebar", "palette.cmd.toggleSidebar", "toggle-sidebar", ["toggle sidebar", "explorer"]),
    workbench("view.toggleBottom", "palette.cmd.toggleBottom", "toggle-bottom", ["toggle bottom panel", "problems", "output"]),
    workbench("view.toggleAgent", "palette.cmd.toggleAgent", "toggle-agent", ["open ai agent", "assistant", "chat"]),
    workbench("view.zen", "palette.cmd.zen", "zen", ["zen mode", "distraction free", "focus"]),
    defineCommand({
      id: "view.library",
      titleKey: "palette.cmd.library",
      category: "view",
      keywords: ["chapter library"],
      when: (context) => context.view !== "library",
      run: () => { loc.hash = "library" },
    }),
    defineCommand({
      id: "view.editor",
      titleKey: "palette.cmd.editor",
      category: "view",
      keywords: ["editor"],
      when: (context) => context.view === "library",
      run: () => { loc.hash = "editor" },
    }),

    // Preferences
    theme("dark"),
    theme("light"),
    theme("system"),
    ...Object.values(LOCALES).map(language),

    // Help
    button("help.learning", "learn.center", "help", "help-learning", { keywords: ["learn", "tutorial", "getting started"] }),
    button("help.firstPage", "learn.start", "help", "help-first-page", { keywords: ["walkthrough", "first page"] }),
    button("help.practice", "learn.practice", "help", "empty-practice", { when: (context) => !context.hasPage, keywords: ["demo", "sample", "offline"] }),
    button("help.shortcuts", "palette.cmd.shortcuts", "help", "open-shortcuts", { shortcut: "?", keywords: ["keyboard shortcuts"] }),
    button("help.notifications", "palette.cmd.notifications", "help", "open-notifications", { keywords: ["notifications"] }),
    button("help.checkUpdate", "palette.cmd.checkUpdate", "help", "check-update", { keywords: ["check for updates", "version"] }),
  ])
}
