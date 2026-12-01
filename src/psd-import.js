// Pure PSD -> manga page reader: no DOM, so it runs in Node tests and the browser alike.
// readPsd is injected so the heavy ag-psd bundle stays a lazy import in the app.

export const psdPixelLimit = 28_000_000
export const psdBoxLimit = 400
const headerBytes = 26
const minBoxSide = 0.03

// Photoshop stores PostScript names; Nixio's built-in picker uses family names.
const familyByPostScript = {
  ArialMT: "Arial",
  TimesNewRomanPSMT: "Times New Roman",
}

export class PsdImportError extends Error {
  constructor(code) {
    super(code)
    this.name = "PsdImportError"
    this.code = code
  }
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const finite = (value, fallback) => (Number.isFinite(value) ? value : fallback)

// Checked before ag-psd runs so an oversized or unsupported file is refused without decoding it.
export function psdHeader(bytes) {
  if (!bytes || bytes.length < headerBytes) throw new PsdImportError("PSD_UNSUPPORTED")
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const signature = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
  const height = view.getUint32(14)
  const width = view.getUint32(18)
  const depth = view.getUint16(22)
  const mode = view.getUint16(24)
  // Version 2 is PSB (large document); ag-psd would read it but its pixel counts are far past the limit anyway.
  if (signature !== "8BPS" || view.getUint16(4) !== 1 || depth !== 8 || (mode !== 1 && mode !== 3) || !width || !height) {
    throw new PsdImportError("PSD_UNSUPPORTED")
  }
  if (width * height > psdPixelLimit) throw new PsdImportError("PSD_TOO_LARGE")
  return { width, height }
}

function effectsActive(effects) {
  if (!effects || effects.disabled) return false
  return Object.entries(effects).some(([key, value]) => {
    if (key === "disabled" || key === "scale" || key === "effectsOpen") return false
    if (Array.isArray(value)) return value.some((item) => item?.enabled !== false)
    return Boolean(value) && value.enabled !== false
  })
}

// Anything the straight source-over composite below cannot reproduce faithfully.
function isComplex(layer) {
  const isGroup = Array.isArray(layer.children)
  const blendOk = layer.blendMode === undefined || layer.blendMode === "normal" || (isGroup && layer.blendMode === "pass through")
  return !blendOk ||
    (isGroup && finite(layer.opacity, 1) !== 1) ||
    finite(layer.fillOpacity, 1) !== 1 ||
    Boolean(layer.clipping) ||
    Boolean(layer.adjustment) ||
    Boolean(layer.vectorMask) ||
    Boolean(layer.realMask) ||
    Boolean(layer.mask && !layer.mask.disabled) ||
    effectsActive(layer.effects)
}

// Visible layers only, depth first in PSD order (bottom to top); hidden groups hide their subtree.
function collectLayers(children, out = { text: [], raster: [], complex: false }) {
  for (const layer of children ?? []) {
    if (!layer || layer.hidden) continue
    if (layer.text) {
      out.text.push(layer)
      continue
    }
    if (isComplex(layer)) out.complex = true
    if (Array.isArray(layer.children)) collectLayers(layer.children, out)
    else if (layer.imageData?.data) out.raster.push(layer)
  }
  return out
}

function hasPixels(image, width, height) {
  return Boolean(image?.data) && image.width === width && image.height === height && image.data.length === width * height * 4
}

function toClamped(image) {
  const data = image.data instanceof Uint8ClampedArray ? image.data : Uint8ClampedArray.from(image.data)
  return { width: image.width, height: image.height, data }
}

// Group opacity is rejected as complex, so only each layer's own opacity multiplies in here.
function compositeRaster(layers, width, height) {
  const out = new Uint8ClampedArray(width * height * 4)
  // A manga page is an opaque sheet; starting from white keeps transparent PSD areas from turning black in JPEG export.
  out.fill(255)
  for (const layer of layers) {
    const { imageData } = layer
    const opacity = clamp(finite(layer.opacity, 1), 0, 1)
    const left = Math.round(finite(layer.left, 0))
    const top = Math.round(finite(layer.top, 0))
    const x0 = Math.max(0, -left)
    const y0 = Math.max(0, -top)
    const x1 = Math.min(imageData.width, width - left)
    const y1 = Math.min(imageData.height, height - top)
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const s = (y * imageData.width + x) * 4
        const alpha = imageData.data[s + 3] / 255 * opacity
        if (alpha <= 0) continue
        const d = ((y + top) * width + x + left) * 4
        for (let c = 0; c < 3; c++) out[d + c] = imageData.data[s + c] * alpha + out[d + c] * (1 - alpha)
      }
    }
  }
  return { width, height, data: out }
}

function hexColor(color) {
  if (!color || ![color.r, color.g, color.b].every(Number.isFinite)) return "#171717"
  return "#" + [color.r, color.g, color.b].map((value) => clamp(Math.round(value), 0, 255).toString(16).padStart(2, "0")).join("")
}

function fontName(name) {
  const clean = typeof name === "string" ? name.replace(/[\u0000-\u001f"\\]/g, "").trim().slice(0, 80) : ""
  return familyByPostScript[clean] ?? (clean || "Arial")
}

function alignment(justification) {
  if (justification === "left" || justification === "justify-left") return "left"
  if (justification === "right" || justification === "justify-right") return "right"
  return "center"
}

function textBox(layer, page, cleanup) {
  const { text } = layer
  // Photoshop stores a soft line break (Shift+Enter) as U+0003, which the box renderer would not break on.
  const content = String(text.text ?? "").replace(/\r\n?|\u0003/g, "\n").trim()
  if (!content) return null
  // ag-psd keeps the base style in `style`; per-run overrides (where Photoshop usually puts size and colour) win.
  const style = { ...text.style, ...text.styleRuns?.[0]?.style }
  const paragraph = { ...text.paragraphStyle, ...text.paragraphStyleRuns?.[0]?.style }
  const [a, b, , , tx = page.width / 2, ty = page.height / 2] = Array.isArray(text.transform) && text.transform.length >= 6 ? text.transform : []
  const scale = Math.hypot(finite(a, 1), finite(b, 0)) || 1
  const size = clamp(Math.round(finite(style.fontSize, 24) * scale), 8, 400)
  const rotation = Math.round(Math.atan2(finite(b, 0), finite(a, 1)) * 180 / Math.PI) || 0
  const align = alignment(paragraph.justification)
  const pad = size * 0.25

  let { left, top, right, bottom } = layer
  if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top) {
    // No pixel bounds: estimate from the anchor point, where ty is the first baseline.
    const lines = content.split("\n")
    const width = Math.max(...lines.map((line) => line.length)) * size * 0.6
    left = align === "left" ? tx : align === "right" ? tx - width : tx - width / 2
    right = left + width
    top = ty - size
    bottom = top + lines.length * size * 1.3
  }
  const x0 = clamp((left - pad) / page.width, 0, 1)
  const y0 = clamp((top - pad) / page.height, 0, 1)
  const w = Math.max(minBoxSide, clamp((right + pad) / page.width, 0, 1) - x0)
  const h = Math.max(minBoxSide, clamp((bottom + pad) / page.height, 0, 1) - y0)
  return {
    x: Math.min(x0, 1 - w),
    y: Math.min(y0, 1 - h),
    w: Math.min(w, 1),
    h: Math.min(h, 1),
    text: content,
    size,
    font: fontName(style.font?.name),
    color: hexColor(style.fillColor),
    align,
    vertical: text.orientation === "vertical",
    bold: Boolean(style.fauxBold),
    italic: Boolean(style.fauxItalic),
    rotation,
    fill: false,
    cleanup,
  }
}

export function readPsdPage(buffer, { readPsd }) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  const expected = psdHeader(bytes)
  const psd = readPsd(bytes, { useImageData: true, skipThumbnail: true })
  const width = psd.width
  const height = psd.height
  if (width !== expected.width || height !== expected.height) throw new PsdImportError("PSD_UNSUPPORTED")

  const { text, raster, complex } = collectLayers(psd.children)
  const saved = hasPixels(psd.imageData, width, height) ? toClamped(psd.imageData) : null
  const rasterReady = !complex && raster.length > 0
  let imageData
  let textBaked = false
  if (!text.length) {
    imageData = saved ?? (!complex && raster.length ? compositeRaster(raster, width, height) : null)
  } else if (rasterReady) {
    imageData = compositeRaster(raster, width, height)
  } else {
    // The saved composite already contains the text, so the editable boxes must erase it.
    imageData = saved
    textBaked = true
  }
  if (!imageData) throw new PsdImportError("PSD_NO_COMPOSITE")

  const boxes = []
  for (const layer of text) {
    if (boxes.length >= psdBoxLimit) break
    const box = textBox(layer, { width, height }, textBaked)
    if (box) boxes.push(box)
  }
  return { width, height, imageData, boxes, textBaked }
}

export function isPsdFile(file) {
  const type = String(file?.type ?? "").split(";", 1)[0].trim().toLowerCase()
  return type === "image/vnd.adobe.photoshop" || /\.psd$/i.test(String(file?.name ?? ""))
}
