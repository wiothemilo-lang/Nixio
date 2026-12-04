// A grapheme is one visible unit, including combining marks and joined emoji.
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })

export const textGraphemes = (text) => Array.from(segmenter.segment(text), ({ segment }) => segment)

// Measurements belong to one layout and font, so a later font load cannot reuse stale widths.
export function textMeasurer(context) {
  const widths = new Map()
  return (text) => {
    if (!widths.has(text)) widths.set(text, context.measureText(text).width)
    return widths.get(text)
  }
}

export function wrapText(measure, text, widthAt) {
  const lines = []
  for (const paragraph of text.split(/\r\n|[\n\r]/)) {
    let line = ""
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = line ? line + " " + word : word
      if (line && measure(candidate) > widthAt(lines.length)) {
        lines.push(line)
        line = ""
      }
      if (measure(word) > widthAt(lines.length)) {
        for (const character of textGraphemes(word)) {
          if (line && measure(line + character) > widthAt(lines.length)) {
            lines.push(line)
            line = ""
          }
          line += character
        }
      } else {
        line = line ? line + " " + word : word
      }
    }
    lines.push(line)
  }
  return lines
}

export function wrapVertical(text, maxHeight, step) {
  const perColumn = Math.max(1, Math.floor(maxHeight / Math.max(1, step)))
  const columns = []
  for (const paragraph of text.split(/\r\n|[\n\r]/)) {
    const characters = textGraphemes(paragraph.trim())
    if (!characters.length) columns.push([""])
    for (let index = 0; index < characters.length; index += perColumn) {
      columns.push(characters.slice(index, index + perColumn))
    }
  }
  return columns
}
