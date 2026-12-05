import { imageTypes } from "./io.js"

export const comicPanelLimit = 12
export const comicArtworkLimit = 16 * 1024 * 1024
const comicPageArtworkLimit = 64 * 1024 * 1024
const inRange = (n, min, max) => Number.isFinite(n) && n >= min && n <= max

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

export function cloneComicLayout(layout) {
  return { ...layout, panels: layout.panels.map(panel => ({ ...panel })) }
}

// Projects pass metadata here, and the dialog passes Files. Both share the same limits.
export function normalizeComicLayout(layout) {
  const { width, height, panels } = layout ?? {}
  if (!Object.values(layouts).some(([w, h]) => w === width && h === height) ||
      !Array.isArray(panels) || panels.length > comicPanelLimit) throw new Error("Invalid comic layout.")
  let bytes = 0
  const clean = panels.map(panel => {
    const { x, y, width: w, height: h, panX = .5, panY = .5, zoom = 1, artwork } = panel ?? {}
    if (![x, y, w, h].every(Number.isInteger) || x < 0 || y < 0 || w < 20 || h < 20 ||
        x + w > width || y + h > height || !inRange(panX, 0, 1) || !inRange(panY, 0, 1) ||
        !inRange(zoom, 1, 4)) throw new Error("Invalid comic panel.")
    if (artwork !== undefined) {
      if (!artwork || typeof artwork.name !== "string" || !artwork.name || artwork.name.length > 255 ||
          !imageTypes.has(artwork.type) || !Number.isSafeInteger(artwork.size) ||
          artwork.size <= 0 || artwork.size > comicArtworkLimit) throw new Error("Invalid panel artwork.")
      bytes += artwork.size
    }
    return { x, y, width: w, height: h, panX, panY, zoom, ...(artwork && { artwork }) }
  })
  if (bytes > comicPageArtworkLimit) throw new Error("Comic artwork exceeds page limit.")
  return { width, height, panels: clean }
}

export function comicArtworkRect(panel, image) {
  const { x, y, width, height, zoom = 1, panX = .5, panY = .5 } = panel
  const scale = Math.max(width / image.width, height / image.height) * zoom
  const w = image.width * scale, h = image.height * scale
  return [x - (w - width) * panX, y - (h - height) * panY, w, h]
}

export function drawComicPage(canvas, template, maximumEdge = Infinity, artwork = []) {
  const { width, height, panels } = typeof template === "string" ? comicPageLayout(template) : template
  const scale = Math.min(1, maximumEdge / Math.max(width, height))
  canvas.width = Math.round(width * scale)
  canvas.height = Math.round(height * scale)
  const context = canvas.getContext("2d")
  context.scale(canvas.width / width, canvas.height / height)
  context.fillStyle = "#ffffff"
  context.fillRect(0, 0, width, height)
  context.strokeStyle = "#171717"
  context.lineWidth = 6
  panels.forEach((panel, index) => drawComicPanel(context, panel, artwork[index]))
}

export function drawComicPanel(context, panel, image) {
  const { x, y, width, height } = panel
  context.fillRect(x, y, width, height)
  if (image) {
    context.save()
    context.beginPath()
    context.rect(x, y, width, height)
    context.clip()
    context.drawImage(image, ...comicArtworkRect(panel, image))
    context.restore()
  }
  context.strokeRect(x, y, width, height)
}
