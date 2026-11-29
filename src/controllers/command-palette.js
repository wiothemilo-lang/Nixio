import { createRecentCommands, isCommandAvailable, rankCommands } from "../command-registry.js"

export const COMMAND_PALETTE_EVENT = "nixio:command-palette"

function detectMac() {
  const platform = globalThis.navigator?.userAgentData?.platform ?? globalThis.navigator?.platform ?? ""
  return /mac|iphone|ipad/i.test(platform)
}

export function formatShortcut(shortcut, isMac = false) {
  if (!shortcut) return ""
  return isMac ? shortcut.replace(/\bCtrl\b/g, "⌘").replace(/\bAlt\b/g, "⌥").replace(/\bShift\b/g, "⇧") : shortcut
}

// The palette is the single keyboard entry point to every command. It builds its own <dialog> so
// the markup it depends on cannot drift from index.html, and it never owns command logic: commands
// come in as descriptors and run against the live app through their own run().
export function setupCommandPalette({
  document: doc = globalThis.document,
  t,
  storage = globalThis.localStorage,
  getContext = () => ({}),
  commands = [],
  isMac = detectMac(),
  onError = (error) => console.error("Command palette: command failed", error),
}) {
  const recent = createRecentCommands(storage)
  const dialog = doc.createElement("dialog")
  dialog.id = "command-palette"
  dialog.className = "command-palette"

  const input = doc.createElement("input")
  input.id = "command-palette-input"
  input.className = "command-palette-input"
  input.type = "text"
  input.setAttribute("role", "combobox")
  input.setAttribute("aria-autocomplete", "list")
  input.setAttribute("aria-expanded", "true")
  input.setAttribute("aria-controls", "command-palette-list")
  input.setAttribute("autocomplete", "off")
  input.setAttribute("spellcheck", "false")

  const list = doc.createElement("ul")
  list.id = "command-palette-list"
  list.className = "command-palette-list"
  list.setAttribute("role", "listbox")

  const empty = doc.createElement("p")
  empty.className = "command-palette-empty"
  empty.hidden = true

  const hint = doc.createElement("p")
  hint.className = "command-palette-hint"

  dialog.append(input, list, empty, hint)
  doc.body.append(dialog)

  let results = []
  let active = 0
  let returnFocus = null

  function context() {
    try {
      return getContext() ?? {}
    } catch (error) {
      onError(error)
      return {}
    }
  }

  function categoryLabel(result, query) {
    if (result.recent && !query) return t("palette.category.recent")
    return t(`palette.category.${result.command.category}`)
  }

  function highlighted(title, indices) {
    const marks = new Set(indices)
    const nodes = []
    let run = ""
    let runMarked = false
    const flush = () => {
      if (!run) return
      if (runMarked) {
        const mark = doc.createElement("mark")
        mark.textContent = run
        nodes.push(mark)
      } else {
        nodes.push(doc.createTextNode(run))
      }
      run = ""
    }
    for (let index = 0; index < title.length; index += 1) {
      const marked = marks.has(index)
      if (marked !== runMarked) {
        flush()
        runMarked = marked
      }
      run += title[index]
    }
    flush()
    return nodes
  }

  function optionId(index) {
    return `command-palette-option-${index}`
  }

  function syncActive(scroll = true) {
    for (let index = 0; index < list.children.length; index += 1) {
      list.children[index].setAttribute("aria-selected", String(index === active))
    }
    if (!results.length) {
      input.removeAttribute("aria-activedescendant")
      return
    }
    input.setAttribute("aria-activedescendant", optionId(active))
    if (scroll) list.children[active]?.scrollIntoView?.({ block: "nearest" })
  }

  function render() {
    const query = input.value.trim()
    results = rankCommands(commands, { query, context: context(), t, recent: recent.list() })
    active = Math.min(active, Math.max(0, results.length - 1))
    list.replaceChildren(...results.map((result, index) => {
      const option = doc.createElement("li")
      option.id = optionId(index)
      option.className = "command-palette-option"
      option.setAttribute("role", "option")
      option.dataset.commandId = result.command.id
      option.dataset.index = String(index)
      const title = doc.createElement("span")
      title.className = "command-palette-title"
      title.append(...highlighted(result.title, result.indices))
      const category = doc.createElement("span")
      category.className = "command-palette-category"
      category.textContent = categoryLabel(result, query)
      option.append(title, category)
      if (result.command.shortcut) {
        const kbd = doc.createElement("kbd")
        kbd.className = "command-palette-kbd"
        kbd.textContent = formatShortcut(result.command.shortcut, isMac)
        option.append(kbd)
      }
      return option
    }))
    empty.hidden = results.length > 0
    empty.textContent = results.length ? "" : t("palette.empty")
    input.setAttribute("aria-expanded", String(results.length > 0))
    syncActive()
  }

  function relabel() {
    dialog.setAttribute("aria-label", t("palette.label"))
    input.setAttribute("aria-label", t("palette.label"))
    input.placeholder = t("palette.placeholder")
    list.setAttribute("aria-label", t("palette.results"))
    hint.textContent = t("palette.hint")
  }

  function otherDialogOpen() {
    const open = doc.querySelector("dialog[open]")
    return Boolean(open) && open !== dialog
  }

  function open(query = "") {
    if (dialog.open) {
      input.focus()
      return true
    }
    if (otherDialogOpen()) return false
    returnFocus = doc.activeElement ?? null
    relabel()
    input.value = query
    active = 0
    render()
    dialog.showModal()
    input.focus()
    return true
  }

  // Focus returns synchronously, before the command runs, so a command that opens its own dialog
  // keeps focus there instead of losing it to the element the palette was opened from.
  function close() {
    if (!dialog.open) return
    dialog.close()
    const target = returnFocus
    returnFocus = null
    if (target && target !== doc.body && typeof target.focus === "function") target.focus()
  }

  function runAt(index) {
    const result = results[index]
    if (!result) return false
    close()
    const { command } = result
    // State can change between render and Enter (a translation finishing, a page closing).
    if (!isCommandAvailable(command, context())) return false
    recent.record(command.id)
    try {
      const outcome = command.run(context())
      if (outcome && typeof outcome.catch === "function") outcome.catch(onError)
    } catch (error) {
      onError(error)
      return false
    }
    return true
  }

  function move(next) {
    if (!results.length) return
    active = (next + results.length) % results.length
    syncActive()
  }

  input.addEventListener("input", () => {
    active = 0
    render()
  })

  input.addEventListener("keydown", (event) => {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault()
        move(active + 1)
        break
      case "ArrowUp":
        event.preventDefault()
        move(active - 1)
        break
      case "Home":
        event.preventDefault()
        move(0)
        break
      case "End":
        event.preventDefault()
        move(results.length - 1)
        break
      case "Enter":
        event.preventDefault()
        if (!event.isComposing) runAt(active)
        break
      case "Escape":
        // Stop here so document-level Escape handlers (chat, notifications) leave their panels open.
        event.preventDefault()
        event.stopPropagation()
        close()
        break
      case "Tab":
        // The input is the only focus stop; the options are reached through aria-activedescendant.
        event.preventDefault()
        break
      default:
        break
    }
  })

  function optionFrom(event) {
    return event.target?.closest?.("[role=\"option\"]") ?? null
  }

  list.addEventListener("mousemove", (event) => {
    const option = optionFrom(event)
    const index = Number(option?.dataset.index)
    if (!option || !Number.isInteger(index) || index === active) return
    active = index
    syncActive(false)
  })

  list.addEventListener("mousedown", (event) => {
    // Keep focus in the combobox so the click does not blur it before running.
    event.preventDefault()
  })

  list.addEventListener("click", (event) => {
    const option = optionFrom(event)
    const index = Number(option?.dataset.index)
    if (option && Number.isInteger(index)) runAt(index)
  })

  dialog.addEventListener("cancel", (event) => {
    event.preventDefault()
    close()
  })

  // A click on the backdrop lands on the dialog element itself.
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) close()
  })

  doc.addEventListener("keydown", (event) => {
    const paletteChord = (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey
      && (event.code === "KeyP" || event.key?.toLowerCase() === "p")
    const helpKey = event.key === "F1" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
    if (!paletteChord && !helpKey) return
    if (dialog.open) {
      event.preventDefault()
      close()
      return
    }
    // Another modal owns the keyboard; leave the chord alone rather than stacking dialogs.
    if (otherDialogOpen()) return
    event.preventDefault()
    open()
  })

  doc.addEventListener(COMMAND_PALETTE_EVENT, (event) => {
    open(typeof event?.detail?.query === "string" ? event.detail.query : "")
  })

  return Object.freeze({
    open,
    close,
    get isOpen() {
      return Boolean(dialog.open)
    },
    refresh: () => {
      relabel()
      if (dialog.open) render()
    },
    get results() {
      return results.map(({ command, title, indices, recent: isRecent }) => ({ id: command.id, title, indices, recent: isRecent }))
    },
    get activeIndex() {
      return active
    },
  })
}
