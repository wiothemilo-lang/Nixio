import { psdFontName } from "./fonts.js"
import { compositedLayers, hasVisibleLayer, layersNativeFriendly, strokeVisible } from "./layers.js"
import { nativeCapabilities, runNativeTask } from "./native.js"
import { paintRedraw, redrawLayout } from "./redraw.js"
import { ensureNativeRetouch, paintRetouchStrokes, releaseRetouchLayers, waitForNativeRetouch } from "./retouch.js"
import { fitBoxFontSize } from "./tools.js"
import { textGraphemes, textMeasurer, wrapText, wrapVertical } from "./text-layout.js"
import {
  BALLOON_INK, balloonBorderWidth, balloonExtent, balloonTextScale, ellipsePoint,
  isBalloonShape, tailPoint,
} from "./balloon.js"

export const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

export function makeBox(page, rectangle, text = "Lời thoại mới", font = "Arial") {
  return {
    id: crypto.randomUUID(),
    ...rectangle,
    text,
    size: clamp(Math.round(page.image.naturalWidth * 0.033), 12, 400),
    font,
    color: "#171717",
    align: "center",
    rotation: 0,
    fill: true,
  }
}

function makeCanvas(width, height) {
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  return canvas
}

function baseCanvas(page, image = page.image) {
  const canvas = makeCanvas(image.naturalWidth, image.naturalHeight)
  canvas.getContext("2d").drawImage(image, 0, 0)
  return canvas
}

function displayText(box) {
  return box.uppercase ? box.text.toUpperCase() : box.text
}

function fontSpec(box) {
  return `${box.italic ? "italic " : ""}${box.bold ? "bold " : ""}${box.size}px "${box.font}", sans-serif`
}

export function ellipseChordWidth(innerW, innerH, lineCenterY) {
  const b = Math.max(1, innerH / 2)
  const yNorm = Math.min(0.98, Math.abs(lineCenterY) / b)
  return Math.max(1, innerW * Math.sqrt(Math.max(0.04, 1 - yNorm * yNorm)))
}

function wrapEllipse(measure, text, innerW, innerH, lineHeight) {
  const maxRows = Math.max(1, Math.min(40, Math.floor(innerH / Math.max(1, lineHeight))))
  let best = null
  for (let rows = 1; rows <= maxRows; rows++) {
    const startY = -((rows - 1) * lineHeight) / 2
    const widths = Array.from({ length: rows }, (_, i) => {
      const cy = startY + i * lineHeight
      // Check both top and bottom edges of the line band against the ellipse chord (like PhotoCraft AreaShape).
      const topW = ellipseChordWidth(innerW, innerH, cy - lineHeight * 0.35)
      const botW = ellipseChordWidth(innerW, innerH, cy + lineHeight * 0.35)
      return Math.min(topW, botW)
    })
    const lines = wrapText(measure, text, (index) => widths[Math.min(index, widths.length - 1)])
    if (lines.length <= rows) {
      const actualStartY = -((lines.length - 1) * lineHeight) / 2
      const lineWidths = lines.map((_, i) => {
        const cy = actualStartY + i * lineHeight
        return Math.min(
          ellipseChordWidth(innerW, innerH, cy - lineHeight * 0.35),
          ellipseChordWidth(innerW, innerH, cy + lineHeight * 0.35),
        )
      })
      best = { lines, lineWidths }
      break
    }
    best = { lines, lineWidths: lines.map((_, i) => widths[Math.min(i, widths.length - 1)]) }
  }
  return best ?? { lines: wrapText(measure, text, () => innerW), lineWidths: null }
}

function drawWarpedLine(context, line, centerX, centerY, spanWidth, warp, warpAmount, strokeWidth) {
  const chars = textGraphemes(line)
  if (!chars.length) return
  const widths = chars.map((ch) => context.measureText(ch).width)
  const totalW = widths.reduce((sum, w) => sum + w, 0)
  if (totalW <= 0) return

  const bend = (clamp(Number(warpAmount) || 0, -50, 50) / 100) * Math.max(24, spanWidth * 0.45)
  let cursor = -totalW / 2
  const halfSpan = Math.max(1, totalW / 2)

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]
    const cw = widths[i]
    const localX = cursor + cw / 2
    cursor += cw
    const u = clamp(localX / halfSpan, -1, 1)
    let dy = 0
    let slope = 0
    if (warp === "arc" || warp === "arcDown") {
      const sign = warp === "arcDown" ? 1 : -1
      dy = sign * bend * (1 - u * u)
      slope = sign * bend * (-2 * u) / halfSpan
    } else if (warp === "wave") {
      dy = Math.sin(u * Math.PI) * bend * 0.7
      slope = (Math.cos(u * Math.PI) * Math.PI * bend * 0.7) / halfSpan
    }
    const angle = Math.atan(slope)
    context.save()
    context.translate(centerX + localX, centerY + dy)
    context.rotate(angle)
    context.textAlign = "center"
    if (strokeWidth > 0) context.strokeText(ch, 0, 0)
    context.fillText(ch, 0, 0)
    context.restore()
  }
}

function geometry(context, box, width, height) {
  const w = box.w * width
  const h = box.h * height
  const strokePad = Math.max(0, box.strokeWidth ?? 0)
  const padding = Math.max(2, Math.min(w, h) * 0.07) + strokePad
  context.font = fontSpec(box)
  const lineSpacing = box.lineHeight ?? 1.15
  const lineHeight = box.size * lineSpacing
  const text = displayText(box)
  const angle = box.rotation * Math.PI / 180
  const cx = (box.x + box.w / 2) * width
  const cy = (box.y + box.h / 2) * height

  if (box.vertical) {
    const columns = wrapVertical(text, Math.max(box.size, h - padding * 2), lineHeight)
    const columnStep = box.size * Math.max(1, lineSpacing)
    return {
      w, h, padding, vertical: true, columns, lineHeight, columnStep, cx, cy, angle,
      lines: columns.map((column) => column.join("")),
      offsetX: 0,
      offsetY: 0,
    }
  }

  const measure = textMeasurer(context)
  const innerW = Math.max(1, w - padding * 2)
  const innerH = Math.max(1, h - padding * 2)
  // A balloon body is an ellipse (or worse, a star), so its text wraps to the ellipse chords even
  // when the box's own bubble-fit toggle is off: rect-wrapped text would spill over the curve.
  const fitsBubble = box.bubbleFit || isBalloonShape(box.fillShape)
  if (fitsBubble) {
    const scale = balloonTextScale(box.fillShape)
    const { lines, lineWidths } = wrapEllipse(measure, text, innerW * scale, innerH * scale, lineHeight)
    return {
      w, h, padding, vertical: false, lines, lineWidths, lineHeight, cx, cy, angle,
      offsetX: { left: -w / 2 + padding, center: 0, right: w / 2 - padding }[box.align],
      offsetY: -(lines.length - 1) * lineHeight / 2,
    }
  }

  const lines = wrapText(measure, text, () => innerW)
  return {
    w, h, padding, vertical: false, lines, lineWidths: null, lineHeight, cx, cy, angle,
    offsetX: { left: -w / 2 + padding, center: 0, right: w / 2 - padding }[box.align],
    offsetY: -(lines.length - 1) * lineHeight / 2,
  }
}

function balloonStroke(context, g) {
  context.strokeStyle = BALLOON_INK
  context.lineWidth = balloonBorderWidth(g.w, g.h)
  context.lineJoin = "round"
}

// A speech balloon is one path: the ellipse arc that runs the long way around from one side of
// the tail base to the other, closed through the tail tip. Filling and stroking that single path
// leaves no seam where the tail meets the body.
function drawSpeechBalloon(context, g, box) {
  const rx = Math.max(1, g.w / 2)
  const ry = Math.max(1, g.h / 2)
  const tip = tailPoint(box, g.w, g.h)
  const angle = Math.atan2(tip.y / ry, tip.x / rx)
  const spread = 0.45
  context.beginPath()
  context.ellipse(0, 0, rx, ry, 0, angle + spread, angle - spread + Math.PI * 2)
  context.lineTo(tip.x, tip.y)
  context.closePath()
  context.fill()
  balloonStroke(context, g)
  context.stroke()
}

// A thought cloud is a ring of bumps: outer points are curve controls between inner points on the
// ellipse, which reads as overlapping thought bubbles without inventing a union operation.
function drawThoughtBalloon(context, g, box) {
  const rx = Math.max(1, g.w / 2)
  const ry = Math.max(1, g.h / 2)
  const bumps = Math.round(clamp(Math.min(g.w, g.h) / 11, 10, 18))
  const outer = []
  const inner = []
  for (let i = 0; i < bumps; i++) {
    const angle = i * Math.PI * 2 / bumps
    outer.push(ellipsePoint(rx * 1.09, ry * 1.09, angle))
    inner.push(ellipsePoint(rx * 0.91, ry * 0.91, angle + Math.PI / bumps))
  }
  context.beginPath()
  context.moveTo(inner[0].x, inner[0].y)
  for (let i = 0; i < bumps; i++) {
    const next = inner[(i + 1) % bumps]
    context.quadraticCurveTo(outer[i].x, outer[i].y, next.x, next.y)
  }
  context.closePath()
  context.fill()
  balloonStroke(context, g)
  context.stroke()
  // The trail: three shrinking bubbles from the cloud edge toward the tail tip. When the tip sits
  // inside the cloud the trail hides inside it, which keeps a centred tail looking like a plain
  // thought cloud instead of drawing bubbles over the text.
  const tip = tailPoint(box, g.w, g.h)
  const angle = Math.atan2(tip.y / ry, tip.x / rx)
  const edge = ellipsePoint(rx, ry, angle)
  const trail = [{ t: 0.38, r: 0.11 }, { t: 0.64, r: 0.082 }, { t: 0.87, r: 0.058 }]
  for (const { t, r } of trail) {
    const cx = edge.x + (tip.x - edge.x) * t
    const cy = edge.y + (tip.y - edge.y) * t
    const radius = Math.min(g.w, g.h) * r
    context.beginPath()
    context.ellipse(cx, cy, Math.max(1, radius * 1.2), Math.max(1, radius), 0, 0, Math.PI * 2)
    context.fill()
    context.stroke()
  }
}

// A shout balloon is a deterministic starburst: alternating points on the ellipse and a shrunken
// inner ellipse, so every render and export of the same box draws the identical outline.
function drawShoutBalloon(context, g, box) {
  const rx = Math.max(1, g.w / 2)
  const ry = Math.max(1, g.h / 2)
  const spikes = Math.round(clamp(Math.min(g.w, g.h) / 14, 10, 18))
  context.beginPath()
  for (let i = 0; i < spikes * 2; i++) {
    const angle = i * Math.PI / spikes
    const scale = i % 2 === 0 ? 1 : 0.78
    const point = ellipsePoint(rx * scale, ry * scale, angle)
    if (i === 0) context.moveTo(point.x, point.y)
    else context.lineTo(point.x, point.y)
  }
  context.closePath()
  context.fill()
  balloonStroke(context, g)
  context.stroke()
}

function drawFillShape(context, g, box) {
  context.fillStyle = box.fillColor || "#fff"
  if (box.fillShape === "speech") {
    drawSpeechBalloon(context, g, box)
    return
  }
  if (box.fillShape === "thought") {
    drawThoughtBalloon(context, g, box)
    return
  }
  if (box.fillShape === "shout") {
    drawShoutBalloon(context, g, box)
    return
  }
  if (box.fillShape === "ellipse") {
    context.beginPath()
    context.ellipse(0, 0, Math.max(1, g.w / 2), Math.max(1, g.h / 2), 0, 0, Math.PI * 2)
    context.fill()
    return
  }
  if (box.fillShape === "rounded") {
    const radius = Math.min(g.w, g.h) * 0.16
    const x = -g.w / 2
    const y = -g.h / 2
    context.beginPath()
    context.moveTo(x + radius, y)
    context.arcTo(x + g.w, y, x + g.w, y + g.h, radius)
    context.arcTo(x + g.w, y + g.h, x, y + g.h, radius)
    context.arcTo(x, y + g.h, x, y, radius)
    context.arcTo(x, y, x + g.w, y, radius)
    context.closePath()
    context.fill()
    return
  }
  context.fillRect(-g.w / 2, -g.h / 2, g.w, g.h)
}

function drawBox(canvas, box, {
  background = true, text = true, width = canvas.width, height = canvas.height, left = 0, top = 0,
} = {}) {
  const context = canvas.getContext("2d")
  context.save()
  const g = geometry(context, box, width, height)
  context.translate(g.cx - left, g.cy - top)
  context.rotate(g.angle)
  // The background paints before the rect clip: every plain shape fits inside the rect so its
  // pixels are unchanged, but a balloon tail is drawn outside it and must survive. Text keeps the
  // old rect clip, so letterforms still cannot leave the box the user sized.
  if (background && box.fill) drawFillShape(context, g, box)
  context.beginPath()
  context.rect(-g.w / 2, -g.h / 2, g.w, g.h)
  context.clip()
  if (text) {
    const strokeWidth = Math.max(0, box.strokeWidth ?? 0)
    const shadowBlur = Math.max(0, box.shadowBlur ?? 0)
    if (strokeWidth > 0) {
      context.strokeStyle = box.strokeColor || "#ffffff"
      context.lineWidth = strokeWidth * 2
      context.lineJoin = "round"
      context.miterLimit = 2
    }
    if (shadowBlur > 0) {
      context.shadowColor = box.shadowColor || "#000000"
      context.shadowBlur = shadowBlur
      context.shadowOffsetX = 0
      context.shadowOffsetY = 0
    }
    context.fillStyle = box.color
    context.textBaseline = "middle"
    if (g.vertical) {
      context.textAlign = "center"
      const startX = (g.columns.length - 1) * g.columnStep / 2
      g.columns.forEach((column, colIndex) => {
        const x = startX - colIndex * g.columnStep
        const colHeight = (column.length - 1) * g.lineHeight
        const startY = box.align === "left"
          ? -g.h / 2 + g.padding + box.size / 2
          : box.align === "right"
            ? g.h / 2 - g.padding - box.size / 2 - colHeight
            : -colHeight / 2
        column.forEach((char, rowIndex) => {
          const y = startY + rowIndex * g.lineHeight
          if (strokeWidth > 0) context.strokeText(char, x, y)
          context.fillText(char, x, y)
        })
      })
    } else {
      const hasWarp = box.warp && box.warp !== "none" && Number(box.warpAmount || 0) !== 0
      context.textAlign = box.align
      g.lines.forEach((line, index) => {
        const y = g.offsetY + index * g.lineHeight
        if (hasWarp) {
          const lineW = g.lineWidths?.[index] ?? Math.max(1, g.w - g.padding * 2)
          const cxLine = box.align === "center"
            ? 0
            : box.align === "left"
              ? -lineW / 2 + context.measureText(line).width / 2
              : lineW / 2 - context.measureText(line).width / 2
          drawWarpedLine(context, line, cxLine, y, g.w - g.padding * 2, box.warp, box.warpAmount, strokeWidth)
        } else {
          const lineOffsetX = g.lineWidths
            ? (box.align === "center" ? 0 : box.align === "left" ? -g.lineWidths[index] / 2 : g.lineWidths[index] / 2)
            : g.offsetX
          if (strokeWidth > 0) context.strokeText(line, lineOffsetX, y)
          context.fillText(line, lineOffsetX, y)
        }
      })
    }
  }
  context.restore()
}

// The scan the page paints first: while cleanup is in effect it is the working scan, and hiding
// cleanup (by layer or by the compare master switch) shows the untouched scan the page arrived with.
export function scanSourceImage(page, { showCleanup = true } = {}) {
  return (!showCleanup || !hasVisibleLayer(page, "cleanup")) && page.originalImage ? page.originalImage : page.image
}

export function paintCleanupLayer(canvas, patches, opacity) {
  if (!patches.length || opacity <= 0) return false
  if (opacity >= 1) {
    paintRedraw(canvas, patches)
    return true
  }
  let left = Infinity, top = Infinity, right = 0, bottom = 0
  for (const { patch, left: x, top: y } of patches) {
    left = Math.min(left, x)
    top = Math.min(top, y)
    right = Math.max(right, x + patch.width)
    bottom = Math.max(bottom, y + patch.height)
  }
  const layer = makeCanvas(right - left, bottom - top)
  paintRedraw(layer, patches, { left, top })
  const context = canvas.getContext("2d")
  context.save()
  context.globalAlpha = opacity
  context.drawImage(layer, left, top)
  context.restore()
  layer.width = layer.height = 0
  return true
}

function paintTextLayer(canvas, page, opacity) {
  if (!page.boxes.length || opacity <= 0) return false
  const context = canvas.getContext("2d")
  context.save()
  context.globalAlpha = opacity
  page.boxes.forEach((box) => drawBox(canvas, box))
  context.restore()
  return true
}

// Render the lettering and working scan at preview size using the same font metrics as export.
export function drawLetteringPreview(canvas, page, maxDim, { patches = [], before = false } = {}) {
  const { naturalWidth: width, naturalHeight: height } = page.image
  const scale = Math.min(1, maxDim / Math.max(width, height))
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const context = canvas.getContext("2d")
  context.save()
  context.scale(canvas.width / width, canvas.height / height)
  context.drawImage(scanSourceImage(page, { showCleanup: !before }), 0, 0, width, height)
  const layers = before ? [] : compositedLayers(page)
  for (const { layer, opacity } of layers) {
    if (layer.kind === "cleanup") paintCleanupLayer(canvas, patches, opacity)
    if (layer.kind === "text" && opacity > 0) {
      context.save()
      context.globalAlpha = opacity
      for (const box of page.boxes) drawBox(canvas, box, { width, height })
      context.restore()
    }
  }
  context.restore()
}

function visibleRetouchStrokes(page) {
  return (page.retouchStrokes ?? []).filter(strokeVisible)
}

// Paints the stack bottom to top. `showCleanup` and `showText` stay as the master switches compare
// mode uses; per-layer visibility and opacity are applied on top of them.
function paintPage(canvas, page, patches, { showCleanup = true, showText = true, layers = compositedLayers(page) } = {}) {
  const width = page.image.naturalWidth
  const height = page.image.naturalHeight
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width
    canvas.height = height
  }
  const context = canvas.getContext("2d")
  context.clearRect(0, 0, width, height)
  context.drawImage(scanSourceImage(page, { showCleanup }), 0, 0)
  for (const { layer, opacity, strokes } of layers) {
    if (layer.kind === "cleanup") {
      if (showCleanup) paintCleanupLayer(canvas, patches, opacity)
    } else if (layer.kind === "retouch") {
      if (showCleanup) paintRetouchStrokes(canvas, page, { strokes, opacity, key: layer.id })
    } else if (showText) {
      paintTextLayer(canvas, page, opacity)
    }
  }
}

export function drawPage(canvas, page, options) {
  const layers = compositedLayers(page)
  const showCleanup = options?.showCleanup !== false
  const cleanup = showCleanup && layers.some(({ layer, opacity }) => layer.kind === "cleanup" && opacity > 0)
  const strokes = showCleanup ? layers.flatMap(({ opacity, strokes }) => opacity > 0 ? strokes : []) : []
  if (!strokes.length) releaseRetouchLayers()
  const redraw = cleanup ? redrawLayout(page) : null
  const native = strokes.length ? ensureNativeRetouch(page, strokes) : null
  paintPage(canvas, page, redraw?.patches ?? [], { ...options, layers })
  // Callers repaint once this settles, which is when a missing native retouch patch arrives.
  return native && redraw?.pending ? Promise.all([redraw.pending, native]) : native ?? redraw?.pending ?? null
}

function hexToRgb(hex) {
  const [r, g, b] = (hex || "#000000").slice(1).match(/../g).map((value) => parseInt(value, 16))
  return { r, g, b }
}

function croppedLayer({ width, height }, box, options) {
  const angle = box.rotation * Math.PI / 180
  const pad = Math.ceil((box.strokeWidth ?? 0) + (box.shadowBlur ?? 0) * 1.5)
  // A balloon tail paints outside the box rect, so the crop follows the balloon extent (rotated
  // with the box) rather than the rect: cropping to the rect would silently cut the tail off the
  // exported PSD layer. Plain shapes keep the exact rectangle extents they always had.
  let halfWidth
  let halfHeight
  if (isBalloonShape(box.fillShape)) {
    const w = box.w * width
    const h = box.h * height
    const extent = balloonExtent(box, w, h)
    const corners = [
      [extent.minX, extent.minY], [extent.maxX, extent.minY],
      [extent.minX, extent.maxY], [extent.maxX, extent.maxY],
    ]
    const cos = Math.cos(angle)
    const sin = Math.sin(angle)
    halfWidth = Math.max(...corners.map(([x, y]) => Math.abs(x * cos - y * sin))) + pad + Math.ceil(balloonBorderWidth(w, h)) + 1
    halfHeight = Math.max(...corners.map(([x, y]) => Math.abs(x * sin + y * cos))) + pad + Math.ceil(balloonBorderWidth(w, h)) + 1
  } else {
    halfWidth = (Math.abs(Math.cos(angle)) * box.w * width + Math.abs(Math.sin(angle)) * box.h * height) / 2 + pad
    halfHeight = (Math.abs(Math.sin(angle)) * box.w * width + Math.abs(Math.cos(angle)) * box.h * height) / 2 + pad
  }
  const cx = (box.x + box.w / 2) * width
  const cy = (box.y + box.h / 2) * height
  const left = Math.max(0, Math.floor(cx - halfWidth))
  const top = Math.max(0, Math.floor(cy - halfHeight))
  const right = Math.min(width, Math.ceil(cx + halfWidth))
  const bottom = Math.min(height, Math.ceil(cy + halfHeight))
  const crop = makeCanvas(Math.max(1, right - left), Math.max(1, bottom - top))
  drawBox(crop, box, { width, height, left, top, ...options })
  return { canvas: crop, left, top }
}

export function psdTextLayer(canvas, box) {
  const g = geometry(canvas.getContext("2d"), box, canvas.width, canvas.height)
  const cos = Math.cos(g.angle)
  const sin = Math.sin(g.angle)
  const localX = g.vertical ? (g.columns.length - 1) * g.columnStep / 2 : g.offsetX
  const localY = g.vertical ? -g.h / 2 + g.padding : g.offsetY + box.size * 0.34
  const effects = {}
  const strokeWidth = Math.max(0, box.strokeWidth ?? 0)
  if (strokeWidth > 0) {
    effects.stroke = [{
      enabled: true,
      present: true,
      size: { units: "Pixels", value: strokeWidth },
      position: "outside",
      fillType: "color",
      color: hexToRgb(box.strokeColor || "#ffffff"),
      opacity: 1,
    }]
  }
  const shadowBlur = Math.max(0, box.shadowBlur ?? 0)
  if (shadowBlur > 0) {
    effects.dropShadow = [{
      enabled: true,
      present: true,
      size: { units: "Pixels", value: shadowBlur },
      distance: { units: "Pixels", value: 0 },
      angle: 90,
      color: hexToRgb(box.shadowColor || "#000000"),
      opacity: 1,
    }]
  }
  return {
    name: box.text.split(/\r?\n/)[0].slice(0, 72),
    text: {
      text: g.vertical ? g.columns.map((column) => column.join("")).join("\n") : g.lines.join("\n"),
      ...(box.vertical && { orientation: "vertical" }),
      transform: [cos, sin, -sin, cos, g.cx + localX * cos - localY * sin, g.cy + localX * sin + localY * cos],
      style: {
        font: { name: psdFontName(box.font) },
        fontSize: box.size,
        leading: g.lineHeight,
        fauxBold: Boolean(box.bold),
        fauxItalic: Boolean(box.italic),
        fillColor: hexToRgb(box.color),
      },
      paragraphStyle: { justification: box.align },
    },
    ...(Object.keys(effects).length && { effects }),
  }
}

// The cleanup and retouch layers over transparency, in stack order, for the PSD layer tree.
function paintEffects(canvas, page, patches) {
  for (const { layer, opacity, strokes } of compositedLayers(page)) {
    if (layer.kind === "cleanup") paintCleanupLayer(canvas, patches, opacity)
    else if (layer.kind === "retouch") paintRetouchStrokes(canvas, page, { strokes, opacity, key: layer.id })
  }
}

// Returns null when the stack needs an order or an opacity the native compositor cannot express, so
// the caller falls back to the renderer instead of exporting something the user did not see.
export async function nativePageLayers(page) {
  if (!layersNativeFriendly(page)) return null
  const redraw = redrawLayout(page, { cancellable: false })
  await Promise.all([redraw.pending, waitForNativeRetouch(page)])
  const base = baseCanvas(page, scanSourceImage(page))
  const text = makeCanvas(base.width, base.height)
  if (hasVisibleLayer(page, "text")) page.boxes.forEach((box) => drawBox(text, box))
  const read = (canvas) => canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data
  const retouchStrokes = hasVisibleLayer(page, "retouch") ? visibleRetouchStrokes(page) : []
  let patches = []
  if (retouchStrokes.length) {
    // One full-size patch keeps the painted layers in the order the stack shows them.
    const effects = makeCanvas(base.width, base.height)
    paintEffects(effects, page, redraw.patches)
    patches = [{ patch: effects, left: 0, top: 0 }]
  } else if (hasVisibleLayer(page, "cleanup")) {
    patches = [...redraw.patches]
  }
  if (patches.reduce((sum, { patch }) => sum + patch.width * patch.height, 0) > base.width * base.height) {
    const merged = makeCanvas(base.width, base.height)
    paintRedraw(merged, patches)
    patches = [{ patch: merged, left: 0, top: 0 }]
  }
  const parts = [read(base), read(text), ...patches.map(({ patch }) => read(patch))]
  const data = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) { data.set(part, offset); offset += part.length }
  return {
    options: { width: base.width, height: base.height, patches: patches.map(({ patch, left, top }) => ({
      left, top, width: patch.width, height: patch.height,
    })) },
    data,
  }
}

export async function exportPage(page, format) {
  if (format === "png" && globalThis.khungThoaiDesktop?.native) {
    if (await nativeCapabilities()) {
      const layers = await nativePageLayers(page)
      if (layers) {
        const response = await runNativeTask("png", layers.options, layers.data)
        return new Blob([response.data], { type: "image/png" })
      }
    }
  }
  const redraw = redrawLayout(page, { cancellable: false })
  await Promise.all([redraw.pending, waitForNativeRetouch(page)])
  const composite = makeCanvas(page.image.naturalWidth, page.image.naturalHeight)
  paintPage(composite, page, redraw.patches)
  if (format === "png") {
    const result = await new Promise((resolve) => composite.toBlob(resolve, "image/png"))
    if (!result) throw new Error("Không thể tạo ảnh PNG.")
    return result
  }
  const { writePsd } = await import("ag-psd")
  const base = baseCanvas(page, scanSourceImage(page))
  const children = [{ name: "Ảnh gốc", canvas: base }]
  // Hidden layers are simply absent from the file, so the exported layer tree matches the canvas.
  if (hasVisibleLayer(page, "cleanup") || (hasVisibleLayer(page, "retouch") && visibleRetouchStrokes(page).length)) {
    const cleaned = makeCanvas(base.width, base.height)
    paintEffects(cleaned, page, redraw.patches)
    children.push({ name: "Nền đã xóa chữ", canvas: cleaned })
  }
  // The composite paints every box at the text layer's opacity (paintTextLayer sets globalAlpha
  // per draw), so each PSD text layer carries that opacity itself. Group-level opacity would
  // composite overlapping boxes differently than the canvas does, and the effects layer already
  // has its opacity baked into its pixels, so it must not get a second one here.
  const text = compositedLayers(page).find(({ layer }) => layer.kind === "text")
  const textOpacity = text?.opacity ?? 1
  const dialogue = []
  for (const box of text ? page.boxes : []) {
    const title = box.text.split(/\r?\n/)[0].slice(0, 72)
    if (format === "raster") {
      children.push({ name: title, opacity: textOpacity, ...croppedLayer(base, box) })
      continue
    }
    if (box.fill) {
      dialogue.push({ name: "Nền / " + title, opacity: textOpacity, ...croppedLayer(base, box, { text: false }) })
    }
    dialogue.push({ ...psdTextLayer(composite, box), opacity: textOpacity, ...croppedLayer(base, box, { background: false }) })
  }
  if (dialogue.length) children.push({ name: "Thoại", opened: true, children: dialogue })
  const psd = writePsd({ width: base.width, height: base.height, canvas: composite, children }, { invalidateTextLayers: format === "psd" })
  return new Blob([psd], { type: "image/vnd.adobe.photoshop" })
}

let sharedMeasureContext = null
function measureContext() {
  if (!sharedMeasureContext) sharedMeasureContext = document.createElement("canvas").getContext("2d")
  return sharedMeasureContext
}

// Clears the cached 2D context after a custom or bundled FontFace loads so overflow checks and
// auto-fit re-measure with the real glyph metrics instead of stale fallback widths.
let overflowCache = new WeakMap()
export function resetMeasureContext() {
  overflowCache = new WeakMap()
  sharedMeasureContext = null
}

export function textOverflows(page, box, context = measureContext()) {
  if (context !== sharedMeasureContext) return measureOverflow(page, box, context)
  const key = JSON.stringify([page.image.naturalWidth, page.image.naturalHeight, box.w, box.h,
    box.text, box.size, box.font, box.bold, box.italic, box.uppercase, box.lineHeight, box.vertical,
    box.bubbleFit, box.fillShape, box.strokeWidth])
  const cached = overflowCache.get(box)
  if (cached?.key === key) return cached.value
  const value = measureOverflow(page, box, context)
  overflowCache.set(box, { key, value })
  return value
}

function measureOverflow(page, box, context) {
  const g = geometry(context, box, page.image.naturalWidth, page.image.naturalHeight)
  if (g.vertical) {
    const maxColHeight = Math.max(...g.columns.map((column) => column.length)) * g.lineHeight
    return g.columns.length * g.columnStep > g.w - g.padding * 2 + .01 || maxColHeight > g.h - g.padding * 2 + .01
  }
  return g.lines.length * g.lineHeight > g.h - g.padding * 2 ||
    g.lines.some((line, index) => {
      const limit = g.lineWidths?.[index] ?? (g.w - g.padding * 2)
      return context.measureText(line).width > limit + .01
    })
}

export function autoFitBox(page, box, bounds) {
  const context = measureContext()
  return fitBoxFontSize(page, box, (currentPage, candidate) => textOverflows(currentPage, candidate, context), bounds)
}
