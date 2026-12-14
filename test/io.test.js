import assert from "node:assert/strict"
import test from "node:test"
import JSZip from "jszip"
import { DOMParser as XmlDOMParser } from "@xmldom/xmldom"
import {
  extractParagraphText,
  extractSpreadsheetText,
  groupDialogue,
  imageMimeType,
  isImageFile,
  parseCsv,
  readDialogueFile,
} from "../src/io.js"

const el = (localName, children = [], textContent = "") => ({ localName, childNodes: children, textContent })

test("imageMimeType and isImageFile normalize MIME parameters and infer from extensions", () => {
  assert.equal(imageMimeType("01.jpg", ""), "image/jpeg")
  assert.equal(imageMimeType("01.WEBP", ""), "image/webp")
  assert.equal(imageMimeType("/cdn/img?id=1", "image/png; charset=binary"), "image/png")
  assert.equal(imageMimeType("/cdn/img?id=1", "IMAGE/JPEG; charset=utf-8"), "image/jpeg")
  assert.equal(imageMimeType("notes.txt", "application/octet-stream"), null)

  assert.equal(isImageFile({ name: "01.png", type: "image/png; charset=binary" }), true)
  assert.equal(isImageFile({ name: "01.jpg", type: "" }), true)
  assert.equal(isImageFile({ name: "01.gif", type: "image/gif" }), false)
})

test("extractSpreadsheetText ignores phonetic rPh runs in shared strings", () => {
  const sharedString = el("si", [
    el("r", [el("t", [], "漢字")]),
    el("r", [el("t", [], "テスト")]),
    el("rPh", [el("t", [], "かんじ")]),
  ])
  assert.equal(extractSpreadsheetText(sharedString), "漢字テスト")
})

test("extractParagraphText preserves DOCX line breaks and tabs while skipping deletions and ruby text", () => {
  const paragraph = el("p", [
    el("r", [el("t", [], "Trang 1"), el("br"), el("t", [], "Xin"), el("tab"), el("t", [], "chào")]),
    el("del", [el("r", [el("t", [], "bỏ đi")])]),
    el("r", [el("ruby", [
      el("rt", [el("r", [el("t", [], "furigana")])]),
      el("rubyBase", [el("r", [el("t", [], "!")])]),
    ])]),
  ])
  assert.equal(extractParagraphText(paragraph), "Trang 1\nXin chào!")
})

test("groupDialogue trims whitespace inside bracketed page headings", () => {
  const groups = groupDialogue("[ Trang 2 ]\nCâu một\n[ 03.png ]\nCâu hai")
  assert.deepEqual(groups, [
    { reference: 1, lines: ["Câu một"] },
    { reference: "03.png", lines: ["Câu hai"] },
  ])
})

const xlsxFile = async (sheetXml, sharedStringsXml) => {
  const zip = new JSZip()
  zip.file("xl/worksheets/sheet1.xml", sheetXml)
  if (sharedStringsXml) zip.file("xl/sharedStrings.xml", sharedStringsXml)
  const buffer = await zip.generateAsync({ type: "arraybuffer" })
  return new File([buffer], "thoai.xlsx")
}

test("readDialogueFile imports XLSX whose header row omits an interior cell", async (t) => {
  const original = globalThis.DOMParser
  globalThis.DOMParser = XmlDOMParser
  t.after(() => {
    if (original === undefined) delete globalThis.DOMParser
    else globalThis.DOMParser = original
  })
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>
<row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>1</v></c></row>
<row r="3"><c r="A3" t="s"><v>3</v></c></row>
<row r="4"><c r="A4" t="s"><v>4</v></c><c r="C4"><v>2</v></c></row>
</sheetData></worksheet>`
  const sharedStrings = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<si><t>Bản dịch</t></si><si><t>Trang</t></si><si><t>Xin chào</t></si><si><t>Tạm biệt</t></si><si><t>Hẹn gặp</t></si>
</sst>`
  const text = await readDialogueFile(await xlsxFile(sheet, sharedStrings))
  assert.equal(text, "Trang 1\nXin chào\nTạm biệt\nTrang 2\nHẹn gặp")
})

test("readDialogueFile falls back to plain rows for headerless sparse XLSX", async (t) => {
  const original = globalThis.DOMParser
  globalThis.DOMParser = XmlDOMParser
  t.after(() => {
    if (original === undefined) delete globalThis.DOMParser
    else globalThis.DOMParser = original
  })
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>Một</t></is></c><c r="C1" t="inlineStr"><is><t>ba</t></is></c></row>
<row r="2"><c r="C2" t="inlineStr"><is><t>chỉ cột C</t></is></c></row>
</sheetData></worksheet>`
  const text = await readDialogueFile(await xlsxFile(sheet))
  assert.equal(text, "Một ba\nchỉ cột C")
})

test("parseCsv keeps quoted commas, doubled quotes and line breaks inside a field", () => {
  const csv = '\uFEFFPage,File,Box,Text\r\n1,"trang, mot",1,"Anh nói ""đi"""\r\n' +
    '1,"trang, mot",2,"Dòng một\nDòng hai"\r\n\r\n'
  assert.deepEqual(parseCsv(csv), [
    ["Page", "File", "Box", "Text"],
    ["1", "trang, mot", "1", 'Anh nói "đi"'],
    ["1", "trang, mot", "2", "Dòng một\nDòng hai"],
  ])
  // An unterminated last record and a file without a trailing break both import.
  assert.deepEqual(parseCsv("a,b\nc"), [["a", "b"], ["c"]])
  assert.deepEqual(parseCsv("a,b\n"), [["a", "b"]])
  assert.deepEqual(parseCsv(""), [])
})

test("text typed after a closing quote survives instead of vanishing", () => {
  // Spreadsheet exports and hand-edited files both carry this shape (inches, quotes in prose);
  // dropping the tail silently deleted dialogue, so the stray text stays in the field.
  assert.deepEqual(parseCsv('a\n"x"y\n'), [["a"], ['x"y']])
  assert.deepEqual(parseCsv('a\n"x" y\n'), [["a"], ['x" y']])
  assert.deepEqual(parseCsv('a\n"x""y"z\n'), [["a"], ['x"y"z']])
  assert.deepEqual(parseCsv('"a","b"\n'), [["a", "b"]], "clean quoting is unaffected")
})

test("padding between a closing quote and the delimiter is noise, not cell text", () => {
  // Spreadsheets pad a quoted cell before the comma. Treating the padding as content produced a
  // header named `Translation" `, so the import silently read the wrong column.
  assert.deepEqual(parseCsv('"Translation" ,Text\nBonjour,Hello\n'), [["Translation", "Text"], ["Bonjour", "Hello"]])
  assert.deepEqual(parseCsv('a,b\n"x" ,y\n'), [["a", "b"], ["x", "y"]])
  assert.deepEqual(parseCsv('a,b\n"x"\t,y\n'), [["a", "b"], ["x", "y"]])
  assert.deepEqual(parseCsv('a\n"x"  \n'), [["a"], ["x"]])
  // A non-whitespace tail is still content, padding included.
  assert.deepEqual(parseCsv('a\n"x"  y\n'), [["a"], ['x"  y']])
})

test("parseCsv follows the delimiter of the header row", () => {
  // A locale whose spreadsheet writes semicolons between columns.
  assert.deepEqual(parseCsv("Page;Translation\n1;Xin chào\n"), [["Page", "Translation"], ["1", "Xin chào"]])
  // A comma-separated table keeps its commas when a field merely contains a semicolon.
  assert.deepEqual(parseCsv("Page,Translation\n1,Xin; chào\n"), [["Page", "Translation"], ["1", "Xin; chào"]])
  assert.deepEqual(parseCsv("a;b,c", { delimiter: "," }), [["a;b", "c"]])
})

test("the CSV script export imports back onto the same pages with the same lines", async () => {
  const { exportDialogueScript } = await import("../src/tools.js")
  const pages = [
    { name: "01.png", boxes: [{ text: "Xin chào" }, { text: 'Anh nói "đi"' }], unplaced: ["Chưa đặt"] },
    { name: "02.png", boxes: [{ text: "Tạm biệt\nHẹn gặp" }], unplaced: [] },
  ]
  const csv = exportDialogueScript(pages, "csv")
  const file = new File([csv], "kich-ban.csv", { type: "text/csv" })
  const text = await readDialogueFile(file)
  const groups = groupDialogue(text)
  // A multi-line box text exports as one flattened line, so each box stays one dialogue line.
  assert.deepEqual(groups.map(({ reference }) => reference), [0, 1])
  assert.deepEqual(groups[0].lines, ["Xin chào", 'Anh nói "đi"'])
  assert.deepEqual(groups[1].lines, ["Tạm biệt Hẹn gặp"])

  // Column order and heading language do not matter, and a page cell may carry a file name.
  const reordered = "Bản dịch;Trang\nXin chào;02.png\nTạm biệt;02.png\n"
  assert.equal(await readDialogueFile(new File([reordered], "a.csv")), "[02.png]\nXin chào\nTạm biệt")

  // Without recognized headings the rows are read as plain lines.
  assert.equal(await readDialogueFile(new File(["Một, hai\nba\n"], "a.csv")), "Một hai\nba")

  await assert.rejects(readDialogueFile(new File(["x"], "a.doc")), /TXT, CSV, DOCX hoặc XLSX/)
})

test("filenameStem strips a real file extension and keeps dots inside a title", async () => {
  const { filenameStem } = await import("../src/io.js")

  // The repro: a chapter titled with a decimal number used to lose " - Part 2" and its own number.
  assert.equal(filenameStem("One Piece - Chương 1.5 - Part 2"), "One Piece - Chương 1.5 - Part 2")
  assert.equal(filenameStem("Chương 12.5"), "Chương 12.5")

  // Formats the app itself works with still lose their extension.
  assert.equal(filenameStem("01.png"), "01")
  assert.equal(filenameStem("trang-02.JPEG"), "trang-02")
  assert.equal(filenameStem("trang-03.psd"), "trang-03")
  assert.equal(filenameStem("page.webp"), "page")
  assert.equal(filenameStem("kich-ban.docx"), "kich-ban")
  assert.equal(filenameStem("bang-thuat-ngu.xlsx"), "bang-thuat-ngu")
  assert.equal(filenameStem("catalog.json"), "catalog")
  assert.equal(filenameStem("chapter.khungthoai"), "chapter")
  assert.equal(filenameStem("Bản dịch.zip"), "Bản dịch")

  // Reserved characters become underscores, and an empty name still yields a usable stem.
  assert.equal(filenameStem('a/b:c*d?.png'), "a_b_c_d_")
  assert.equal(filenameStem(""), "trang")
  // A name that is nothing but an extension falls back to the generic stem.
  assert.equal(filenameStem(".png"), "trang")
})
test("an imported bilingual CSV prioritizes Translation over the earlier Text column", async () => {
  const file = new File(["Page,Text,Translation\n2,Original dialogue,Trang 5\n2,Do not copy,"], "translated.csv")
  assert.deepEqual(groupDialogue(await readDialogueFile(file)), [{ reference: 1, lines: ["Trang 5"] }])
})

test("opening exported JSON uses page numbers and reading order instead of paint order", async () => {
  const file = new File([JSON.stringify({ pages: [{ page: 2, name: "duplicate.png", boxes: [
    { text: "Left", x: .1, y: .1, w: .2, h: .3 },
    { text: "Right", x: .6, y: .1, w: .2, h: .3 },
  ], unplaced: ["cover.png"] }] })], "translations.json")
  assert.deepEqual(groupDialogue(await readDialogueFile(file)), [{ reference: 1, lines: ["Right", "Left", "cover.png"] }])
  await assert.rejects(readDialogueFile(new File(["{}"], "bad.json")), /SCRIPT_JSON_INVALID/)
})
