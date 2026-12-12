// Safe, pure-DOM Markdown renderer for AI Agent messages.
// Never uses innerHTML; only allows https:// hyperlinks so untrusted tool/web text cannot inject HTML.

function safeHref(raw) {
  const trimmed = String(raw || "").trim()
  if (!/^https:\/\/[^\s<>()]+$/i.test(trimmed)) return ""
  return trimmed
}

function appendInline(container, text) {
  const source = String(text ?? "")
  // Order matters: inline code, markdown link, bold, italic, bare https URL.
  const pattern = /`([^`\n]+)`|\[([^\]\n]+)\]\((https:\/\/[^\s<>()]+)\)|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|(https:\/\/[^\s<>()]+)/g
  let lastIndex = 0
  let match
  while ((match = pattern.exec(source)) !== null) {
    if (match.index > lastIndex) {
      container.append(document.createTextNode(source.slice(lastIndex, match.index)))
    }
    if (match[1] !== undefined) {
      const code = document.createElement("code")
      code.className = "agent-inline-code"
      code.textContent = match[1]
      container.append(code)
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const href = safeHref(match[3])
      if (href) {
        const link = document.createElement("a")
        link.href = href
        link.target = "_blank"
        link.rel = "noopener noreferrer"
        link.textContent = match[2]
        container.append(link)
      } else {
        container.append(document.createTextNode(match[0]))
      }
    } else if (match[4] !== undefined) {
      const strong = document.createElement("strong")
      strong.textContent = match[4]
      container.append(strong)
    } else if (match[5] !== undefined) {
      const em = document.createElement("em")
      em.textContent = match[5]
      container.append(em)
    } else if (match[6] !== undefined) {
      const rawUrl = match[6].replace(/[.,;:!?)\]]+$/, "")
      const trailing = match[6].slice(rawUrl.length)
      const href = safeHref(rawUrl)
      if (href) {
        const link = document.createElement("a")
        link.href = href
        link.target = "_blank"
        link.rel = "noopener noreferrer"
        link.textContent = rawUrl
        container.append(link)
        if (trailing) container.append(document.createTextNode(trailing))
      } else {
        container.append(document.createTextNode(match[6]))
      }
    }
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < source.length) {
    container.append(document.createTextNode(source.slice(lastIndex)))
  }
}

function splitTableCells(line) {
  let body = line.trim()
  if (body.startsWith("|")) body = body.slice(1)
  if (body.endsWith("|")) body = body.slice(0, -1)
  return body.split("|").map((cell) => cell.trim())
}

function isTableSeparator(line) {
  const cells = splitTableCells(line)
  return cells.length >= 2 && cells.every((cell) => /^:?-{3,}:?$/.test(cell))
}

function buildCodeBlock(lang, codeText, { t, onCopyCode } = {}) {
  const wrap = document.createElement("div")
  wrap.className = "agent-code-block"

  const header = document.createElement("div")
  header.className = "agent-code-header"
  const langEl = document.createElement("span")
  langEl.className = "agent-code-lang"
  langEl.textContent = lang || "text"

  const copyBtn = document.createElement("button")
  copyBtn.type = "button"
  copyBtn.className = "agent-code-copy"
  copyBtn.textContent = t ? t("agent.msg.copyCode") : "Sao chép"
  copyBtn.addEventListener("click", async () => {
    let copied = false
    try {
      if (onCopyCode) copied = Boolean(await onCopyCode(codeText))
      else if (globalThis.navigator?.clipboard?.writeText) {
        await globalThis.navigator.clipboard.writeText(codeText)
        copied = true
      }
    } catch {
      copied = false
    }
    if (copied) {
      copyBtn.textContent = t ? t("agent.msg.copied") : "Đã chép"
      setTimeout(() => {
        copyBtn.textContent = t ? t("agent.msg.copyCode") : "Sao chép"
      }, 1600)
    }
  })

  header.append(langEl, copyBtn)
  const pre = document.createElement("pre")
  const code = document.createElement("code")
  code.textContent = codeText
  pre.append(code)
  wrap.append(header, pre)
  return wrap
}

/**
 * Renders Markdown safely into `container` using pure DOM elements.
 * Supports headings, paragraphs, unordered/ordered lists, blockquotes, tables, horizontal rules,
 * fenced code blocks with copy buttons, inline code/bold/italic, and safe https:// links.
 */
export function renderMarkdownInto(container, text, { t = null, onCopyCode = null } = {}) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n")
  let i = 0
  let paragraphLines = []

  const flushParagraph = () => {
    if (!paragraphLines.length) return
    const p = document.createElement("p")
    p.className = "agent-md-p"
    paragraphLines.forEach((line, idx) => {
      if (idx > 0) p.append(document.createElement("br"))
      appendInline(p, line)
    })
    container.append(p)
    paragraphLines = []
  }

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    // Fenced code block
    const fence = /^```([a-zA-Z0-9_+-]*)\s*$/.exec(trimmed)
    if (fence) {
      flushParagraph()
      const lang = fence[1] || ""
      const codeLines = []
      i++
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      container.append(buildCodeBlock(lang, codeLines.join("\n"), { t, onCopyCode }))
      continue
    }

    // Blank line
    if (!trimmed) {
      flushParagraph()
      i++
      continue
    }

    // Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushParagraph()
      const hr = document.createElement("hr")
      hr.className = "agent-md-hr"
      container.append(hr)
      i++
      continue
    }

    // Heading (# .. ###)
    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed)
    if (heading) {
      flushParagraph()
      const level = Math.min(5, heading[1].length + 2)
      const h = document.createElement(`h${level}`)
      h.className = "agent-md-h"
      appendInline(h, heading[2].trim())
      container.append(h)
      i++
      continue
    }

    // Markdown table (header line + separator line)
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flushParagraph()
      const headers = splitTableCells(line)
      i += 2
      const wrap = document.createElement("div")
      wrap.className = "agent-md-table-wrap"
      const table = document.createElement("table")
      table.className = "agent-md-table"
      const thead = document.createElement("thead")
      const headRow = document.createElement("tr")
      for (const cell of headers) {
        const th = document.createElement("th")
        appendInline(th, cell)
        headRow.append(th)
      }
      thead.append(headRow)
      table.append(thead)
      const tbody = document.createElement("tbody")
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        const rowCells = splitTableCells(lines[i])
        const tr = document.createElement("tr")
        for (let c = 0; c < headers.length; c++) {
          const td = document.createElement("td")
          appendInline(td, rowCells[c] ?? "")
          tr.append(td)
        }
        tbody.append(tr)
        i++
      }
      table.append(tbody)
      wrap.append(table)
      container.append(wrap)
      continue
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      flushParagraph()
      const quote = document.createElement("blockquote")
      quote.className = "agent-md-quote"
      const quoteLines = []
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""))
        i++
      }
      quoteLines.forEach((ql, idx) => {
        if (idx > 0) quote.append(document.createElement("br"))
        appendInline(quote, ql)
      })
      container.append(quote)
      continue
    }

    // Unordered list
    if (/^[-*•]\s+/.test(trimmed)) {
      flushParagraph()
      const ul = document.createElement("ul")
      ul.className = "agent-md-list"
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        const li = document.createElement("li")
        appendInline(li, lines[i].trim().replace(/^[-*•]\s+/, ""))
        ul.append(li)
        i++
      }
      container.append(ul)
      continue
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      flushParagraph()
      const ol = document.createElement("ol")
      ol.className = "agent-md-list"
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        const li = document.createElement("li")
        appendInline(li, lines[i].trim().replace(/^\d+\.\s+/, ""))
        ol.append(li)
        i++
      }
      container.append(ol)
      continue
    }

    paragraphLines.push(line)
    i++
  }

  flushParagraph()
}
