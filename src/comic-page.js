// A bounded set of page sizes keeps generated pages inside the normal import and export limits.
const layouts = Object.freeze({
  blank: [1200, 1800, 0, 0],
  two: [1200, 1800, 2, 1],
  four: [1200, 1800, 2, 2],
  webtoon: [800, 2400, 3, 1],
})

export function comicPageLayout(template) {
  const [width, height, rows, columns] = Object.hasOwn(layouts, template) ? layouts[template] : layouts.blank
  const margin = 0.05 * width
  const gap = 0.025 * width
  const panels = []
  if (rows && columns) {
    const panelWidth = (width - 2 * margin - (columns - 1) * gap) / columns
    const panelHeight = (height - 2 * margin - (rows - 1) * gap) / rows
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        panels.push({
          x: margin + column * (panelWidth + gap),
          y: margin + row * (panelHeight + gap),
          width: panelWidth, height: panelHeight,
        })
      }
    }
  }
  return { width, height, panels }
}

export function drawComicPage(canvas, template, maximumEdge = Infinity) {
  const { width, height, panels } = comicPageLayout(template)
  const scale = Math.min(1, maximumEdge / Math.max(width, height))
  canvas.width = Math.round(width * scale)
  canvas.height = Math.round(height * scale)
  const context = canvas.getContext("2d")
  context.scale(canvas.width / width, canvas.height / height)
  context.fillStyle = "#ffffff"
  context.fillRect(0, 0, width, height)
  context.strokeStyle = "#171717"
  context.lineWidth = 6
  for (const panel of panels) context.strokeRect(panel.x, panel.y, panel.width, panel.height)
}
