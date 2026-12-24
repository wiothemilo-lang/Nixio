import { orderBubbleRectangles } from "./bubble.js"

const mimeByExtension = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" }
export const imageTypes = new Set(["image/png", "image/jpeg", "image/webp"])
const imageExtensions = /\.(png|jpe?g|webp)$/i

export function imageMimeType(name = "", type = "") {
  const normalized = String(type).split(";", 1)[0].trim().toLowerCase()
  if (imageTypes.has(normalized)) return normalized
  const extension = String(name).match(imageExtensions)?.[1].toLowerCase()
  return mimeByExtension[extension] ?? null
}

export function isImageFile(file) {
  const normalized = String(file.type ?? "").split(";", 1)[0].trim().toLowerCase()
  return imageTypes.has(normalized) || (!normalized && imageExtensions.test(file.name))
}

function xmlDocument(source) {
  const doc = new DOMParser().parseFromString(source, "application/xml")
  if (doc.getElementsByTagName("parsererror").length) throw new Error("Tài liệu XML không đọc được.")
  return doc
}

function named(node, name) {
  return Array.from(node.getElementsByTagNameNS("*", name))
}

export function extractSpreadsheetText(node) {
  let output = ""
  for (const child of node.childNodes ?? []) {
    const name = child.localName
    if (!name || name === "rPh") continue
    if (name === "t") output += child.textContent ?? ""
    else output += extractSpreadsheetText(child)
  }
  return output
}

export function extractParagraphText(node) {
  let output = ""
  for (const child of node.childNodes ?? []) {
    const name = child.localName
    if (!name || name === "del" || name === "rt") continue
    if (name === "t") output += child.textContent ?? ""
    else if (name === "br" || name === "cr") output += "\n"
    else if (name === "tab") output += " "
    else output += extractParagraphText(child)
  }
  return output
}

async function zipXml(zip, pathname) {
  const entry = zip.file(pathname)
  if (!entry) throw new Error("Không tìm thấy dữ liệu trong tài liệu.")
  return xmlDocument(await entry.async("string"))
}

function columnIndex(cell) {
  const reference = cell.getAttribute("r")?.match(/^[A-Z]+/)?.[0]
  if (!reference) return null
  return [...reference].reduce((value, ch) => value * 26 + ch.charCodeAt(0) - 64, 0) - 1
}

const scriptHeadings = ["translation", "bản dịch", "thoại", "text"]
const pageHeadings = ["page", "trang", "ảnh"]

// Spreadsheet rows become script text: a recognized Translation column carries the dialogue, a
// Page column groups it under page headings, and a table without those headings is read as plain
// rows. The headings match what the CSV exporter writes, so an exported script imports back onto
// the same pages after being edited in a spreadsheet. A row is one dialogue line, so a line break
// inside a cell (a multi-line box the exporter quoted, or Alt+Enter in a spreadsheet) is read as a
// space: the script format has no way to address a second line of the same box.
const oneLine = (cell) => String(cell ?? "").replace(/\r?\n/g, " ").trim()

function pageHeading(line) {
  const heading = line.match(/^\[(.+)\]$/)?.[1].trim() ?? line
  const numbered = heading.match(/^(?:trang|page)\s+(\d+)\s*:?$/i)
  return numbered ? Number(numbered[1]) - 1 : imageExtensions.test(heading) ? heading.toLowerCase() : null
}

function literalDialogue(text) {
  return text.startsWith("\\") || pageHeading(text) !== null ? "\\" + text : text
}

function scriptFromRows(rows) {
  const headings = Array.from(rows[0] ?? [], (cell) => String(cell ?? "").trim().toLowerCase())
  const script = scriptHeadings.map(heading => headings.indexOf(heading)).find(index => index >= 0) ?? -1
  const page = headings.findIndex((cell) => pageHeadings.includes(cell))
  if (script < 0)
    return rows.map((row) => row.map(oneLine).filter(Boolean).join(" ").trim()).filter(Boolean).join("\n")
  let previousPage = ""
  return rows.slice(1).flatMap((row) => {
    const text = oneLine(row[script])
    if (!text) return []
    const dialogue = literalDialogue(text)
    const currentPage = (page >= 0 ? row[page]?.trim() : "") || previousPage
    const heading = currentPage && currentPage !== previousPage ? ( /^\d+$/.test(currentPage) ? "Trang " + currentPage : "[" + currentPage + "]") : ""
    previousPage = currentPage
    return heading ? [heading, dialogue] : [dialogue]
  }).join("\n")
}

// RFC 4180: quoted fields keep commas, quotes (written as "") and line breaks; a record ends at a
// line break outside quotes. The delimiter is read from the header row, because spreadsheet
// locales whose decimal separator is a comma export semicolon-separated files instead.
export function parseCsv(source, { delimiter, strict = false, maxRows = Infinity, maxColumns = Infinity, maxLength = Infinity } = {}) {
  const text = String(source ?? "").replace(/^\uFEFF/, "")
  const rows = []
  let row = []
  let field = ""
  let quoted = false
  let closedQuote = false
  // Whitespace typed between a closing quote and the delimiter is spreadsheet noise, not content:
  // it is held back until the next character decides whether it was part of the cell.
  let afterQuote = ""
  let separator = delimiter
  if (separator === undefined) {
    let commas = 0
    let semicolons = 0
    let inQuotes = false
    for (let index = 0; index < text.length; index++) {
      const char = text[index]
      if (char === '"') inQuotes = !inQuotes
      else if (!inQuotes && char === ",") commas++
      else if (!inQuotes && char === ";") semicolons++
      else if (!inQuotes && (char === "\n" || char === "\r")) break
    }
    separator = semicolons > commas ? ";" : ","
  }
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (field.length > maxLength || afterQuote.length > maxLength) throw Error("invalid")
    if (quoted) {
      if (char === '"') {
        // A doubled quote is a literal quote inside the field; a single one closes the field.
        if (text[index + 1] === '"') {
          field += '"'
          index++
        } else {
          quoted = false
          closedQuote = true
        }
      } else {
        field += char
      }
      continue
    }
    if (char === '"' && !field && !closedQuote && !afterQuote) {
      quoted = true
      continue
    }
    if (strict && char === '"') throw Error("invalid")
    // Text after a closing quote is not a field terminator: a hand-edited or spreadsheet-exported
    // cell such as `"x"y` must keep its tail instead of silently losing it. Whitespace is held in
    // `afterQuote` until the next character proves whether it was cell content or just padding
    // before the delimiter, which spreadsheets add and the header lookup trims.
    if (closedQuote) {
      // Only spaces and tabs can pad a cell; a line break is structure and must end the record.
      if (char === " " || char === "\t") {
        afterQuote += char
        continue
      }
      // The padding was only separation before the delimiter, so the closing quote stays syntax.
      const delimiterNext = char === separator || char === "\n" || char === "\r"
      if (strict && !delimiterNext) throw Error("invalid")
      if (!delimiterNext) {
        // The tail starts a real word: the quote and the padding are both cell content.
        field += '"' + afterQuote
      }
      afterQuote = ""
      closedQuote = false
    }
    if (char === separator) {
      if (row.length + 1 >= maxColumns) throw Error("invalid")
      row.push(field)
      field = ""
      closedQuote = false
      afterQuote = ""
      continue
    }
    if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index++
      row.push(field)
      if (rows.length >= maxRows) throw Error("invalid")
      rows.push(row)
      row = []
      field = ""
      closedQuote = false
      afterQuote = ""
      continue
    }
    field += char
  }
  // A trailing line break already closed the last record; anything left is an unterminated one.
  if ((strict && quoted) || field.length > maxLength) throw Error("invalid")
  if (field || row.length || closedQuote) {
    if (rows.length >= maxRows) throw Error("invalid")
    row.push(field)
    rows.push(row)
  }
  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ""))
}

async function spreadsheetText(zip) {
  const sheets = Object.keys(zip.files).filter((path) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(path))
  const path = sheets.sort((a, b) => a.localeCompare(b, "en", { numeric: true }))[0]
  if (!path) throw new Error("Tệp XLSX không có bảng tính.")
  const worksheet = await zipXml(zip, path)
  const strings = zip.file("xl/sharedStrings.xml")
    ? named(await zipXml(zip, "xl/sharedStrings.xml"), "si").map(extractSpreadsheetText)
    : []
  const rows = named(worksheet, "row").map((row) => {
    const values = []
    for (const cell of named(row, "c")) {
      const value = named(cell, "v")[0]?.textContent ?? ""
      const type = cell.getAttribute("t")
      values[columnIndex(cell) ?? values.length] = (type === "s" ? strings[Number(value)] : type === "inlineStr" ? extractSpreadsheetText(cell) : value) ?? ""
    }
    return values
  })
  return scriptFromRows(rows)
}

function scriptFromJson(source, direction) {
  let parsed
  try { parsed = JSON.parse(source.replace(/^\uFEFF/, "")) } catch { throw new Error("SCRIPT_JSON_INVALID") }
  if (!Array.isArray(parsed?.pages)) throw new Error("SCRIPT_JSON_INVALID")
  return parsed.pages.flatMap(page => {
    if (!Number.isSafeInteger(page?.page) || page.page < 1 || !Array.isArray(page.boxes) ||
        !page.boxes.every(box => typeof box?.text === "string") ||
        (page.unplaced !== undefined && (!Array.isArray(page.unplaced) || !page.unplaced.every(text => typeof text === "string")))) {
      throw new Error("SCRIPT_JSON_INVALID")
    }
    const boxes = page.boxes.every(box => [box.x, box.y, box.w, box.h].every(Number.isFinite))
      ? orderBubbleRectangles([...page.boxes], direction) : page.boxes
    const lines = [...boxes.map(box => box.text), ...(page.unplaced ?? [])].map(oneLine).filter(Boolean).map(literalDialogue)
    return lines.length ? [`Trang ${page.page}`, ...lines] : []
  }).join("\n")
}

export async function readDialogueFile(file, { direction = "rtl" } = {}) {
  if (file.size > 2 * 1024 * 1024) throw new Error("Tệp kịch bản vượt quá 2 MB.")
  const extension = file.name.split(".").pop()?.toLowerCase()
  if (extension === "txt") return file.text()
  if (extension === "csv") return scriptFromRows(parseCsv(await file.text()))
  if (extension === "json") return scriptFromJson(await file.text(), direction)
  if (extension !== "docx" && extension !== "xlsx") throw new Error("Chọn một tệp TXT, CSV, DOCX hoặc XLSX, hoặc chọn JSON kịch bản.")
  const { default: JSZip } = await import("jszip")
  const zip = await JSZip.loadAsync(await file.arrayBuffer())
  if (extension === "xlsx") return spreadsheetText(zip)
  return named(await zipXml(zip, "word/document.xml"), "p").map(extractParagraphText).filter(Boolean).join("\n")
}

export function groupDialogue(source) {
  const groups = [{ reference: null, lines: [] }]
  for (const line of source.split(/\r?\n/)) {
    const clean = line.trim()
    if (!clean) continue
    const reference = pageHeading(clean)
    const literal = clean.slice(1)
    if (clean.startsWith("\\") && (literal.startsWith("\\") || pageHeading(literal) !== null)) {
      groups.at(-1).lines.push(literal)
    } else if (reference !== null) {
      groups.push({ reference, lines: [] })
    } else {
      groups.at(-1).lines.push(clean)
    }
  }
  return groups.filter(({ lines }) => lines.length)
}

export function saveFile(blob, filename) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}

// Only a real file extension is dropped. A chapter title such as
// "One Piece - Chương 1.5 - Part 2" ends in a number, not an extension, and cutting at the last dot
// there lost the part that tells two chapters of the same series apart.
const knownExtension = /\.(png|jpe?g|webp|psd|json|txt|docx|xlsx|zip|khungthoai)$/i

export function filenameStem(name) {
  return name.replace(knownExtension, "").replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_").slice(0, 120) || "trang"
}

export function normalizedSearch(value) {
  return value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().replaceAll("đ", "d").trim()
}
