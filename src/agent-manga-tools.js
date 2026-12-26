// Specialized manga editing & inspection tools (P0 + P1).
//
// Every tool here reuses Nixio's existing pure modules (fonts, linter, style-guide, qa-review,
// translation-memory, tools, canvas, placement, layers, cleanup, agent-review) without duplicating
// core algorithms or inventing placeholder responses.

import { orderBubbleRectangles } from "./bubble.js"
import { BALLOON_SHAPES, BALLOON_TAIL_DEFAULTS, hasBalloonTail, isBalloonShape } from "./balloon.js"
import { clamp, drawLetteringPreview, drawPage } from "./canvas.js"
import { cleanupRectangle } from "./cleanup.js"
import { allFonts, auditPagesFonts, fontStatus } from "./fonts.js"
import { inspectFontCompatibility, rehearseFontSubstitution } from "./font-rehearsal.js"
import { computeQaPixelMetricsAsync } from "./image-processing.js"
import { layerLocked, layerVisible, pageLayers } from "./layers.js"
import { lintChapter } from "./linter.js"
import { overlapScore, toCoordinates, toRectangle } from "./placement.js"
import { cleanupExpandLimit, cleanupFeatherLimit } from "./project.js"
import { buildQaBoard, filterQaFindings, mergeQaRuns } from "./qa-review.js"
import { changeCategory, describeChange, diffPages, groupChangesByPage, reviewNeedsConfirmation } from "./agent-review.js"
import { lintStyleGuide } from "./style-guide.js"
import { visibleExtents } from "./tools.js"
import { searchTranslationMemory, translationMemoryScope } from "./translation-memory.js"
import { truncateSafe } from "./web-search.js"

const BATCH_UPDATE_LIMIT = 24
const MERGE_BOX_LIMIT = 8
const SPLIT_SEGMENT_LIMIT = 6
const REGION_MIN_DIM = 256
const REGION_MAX_DIM = 1280
const REGION_MAX_PIXELS = 1280 * 1280
const QA_RESULT_LIMIT = 60
const COLLISION_RESULT_LIMIT = 60
const UNPLACED_EDIT_LIMIT = 20

const pageIndexSchema = { type: "integer", minimum: 1, description: "Số trang (1-based). Mặc định trang đang mở." }
const unitCoord = { type: "number", minimum: 0, maximum: 1 }
const hexColor = /^#[0-9a-f]{6}$/i

const boxPatchProperties = {
  text: { type: "string", description: "Nội dung lời thoại mới." },
  size: { type: "number", minimum: 8, maximum: 400, description: "Cỡ chữ (8-400)." },
  font: { type: "string", description: "Tên font chữ." },
  color: { type: "string", description: "Màu chữ dạng #rrggbb." },
  align: { type: "string", enum: ["left", "center", "right"] },
  rotation: { type: "number", minimum: -180, maximum: 180, description: "Góc xoay khung (-180..180)." },
  bold: { type: "boolean" },
  italic: { type: "boolean" },
  uppercase: { type: "boolean" },
  vertical: { type: "boolean" },
  bubbleFit: { type: "boolean" },
  warp: { type: "string", enum: ["none", "arc", "arcDown", "wave"] },
  warpAmount: { type: "number", minimum: -50, maximum: 50 },
  lineHeight: { type: "number", minimum: 0.8, maximum: 2.2 },
  strokeWidth: { type: "number", minimum: 0, maximum: 24 },
  strokeColor: { type: "string" },
  shadowBlur: { type: "number", minimum: 0, maximum: 24 },
  shadowColor: { type: "string" },
  fill: { type: "boolean" },
  fillShape: { type: "string", enum: ["rect", "ellipse", "rounded", ...BALLOON_SHAPES] },
  fillColor: { type: "string" },
  tailX: { type: "number", minimum: -300, maximum: 300 },
  tailY: { type: "number", minimum: -300, maximum: 300 },
  cleanup: { type: "boolean" },
  cleanupMode: { type: "string", enum: ["auto", "content-aware"] },
  cleanupExpand: { type: "integer", minimum: -cleanupExpandLimit, maximum: cleanupExpandLimit },
  cleanupFeather: { type: "integer", minimum: 0, maximum: cleanupFeatherLimit },
}

const textLayerOf = (page) => pageLayers(page).find((layer) => layer.kind === "text")

function ensureTextLayerUnlocked(page) {
  const layer = textLayerOf(page)
  if (!layer || layerLocked(layer)) {
    throw new Error("Lớp chữ của trang đang bị khóa hoặc không tồn tại; hãy mở khóa lớp chữ trước.")
  }
  return layer
}

function roundRect(rect) {
  return toRectangle([rect.x, rect.y, rect.x + rect.w, rect.y + rect.h].map((v) => Math.round(v * 1000)))
}

function validateNormalizedRect(rect, label = "rect") {
  const { x, y, w, h } = rect ?? {}
  if (![x, y, w, h].every((v) => Number.isFinite(v))) throw new Error(`Tọa độ ${label} không hợp lệ.`)
  if (x < 0 || y < 0 || w < 0.03 || h < 0.03 || x + w > 1 + 1e-6 || y + h > 1 + 1e-6) {
    throw new Error(`Khung ${label} vượt biên trang hoặc nhỏ hơn ngưỡng tối thiểu (0.03).`)
  }
  return roundRect({ x, y, w, h })
}

function rotatedBoundsOf(box, aspect) {
  const ratio = Number.isFinite(aspect) && aspect > 0 ? aspect : 1
  const [extentX, extentY] = visibleExtents(box.w, box.h, box.rotation ?? 0, ratio)
  const halfW = extentX / ratio
  const halfH = extentY
  const cx = box.x + box.w / 2
  const cy = box.y + box.h / 2
  return {
    left: Math.round((cx - halfW) * 1000) / 1000,
    top: Math.round((cy - halfH) * 1000) / 1000,
    right: Math.round((cx + halfW) * 1000) / 1000,
    bottom: Math.round((cy + halfH) * 1000) / 1000,
  }
}

function rectIntersectionArea(a, b) {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
  return ix * iy
}

function encodeCanvasJpeg(canvas, quality = 0.84) {
  const dataUrl = canvas.toDataURL("image/jpeg", quality)
  const base64 = dataUrl.split(",")[1] || ""
  if (!base64) throw new Error("Không thể mã hóa ảnh xem trước JPEG.")
  return { mimeType: "image/jpeg", base64, width: canvas.width, height: canvas.height }
}

function renderSourceCanvas(page, source, { drawPageFn = drawPage, maxDim = 1024 } = {}) {
  const img = source === "original" ? page.originalImage : page.image
  if (!img?.naturalWidth || !img?.naturalHeight) {
    if (source === "original") throw new Error("Trang hiện không còn ảnh gốc trước xử lý trong phiên này.")
    throw new Error("Ảnh trang chưa sẵn sàng.")
  }
  if (source === "original") {
    const canvas = document.createElement("canvas")
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    canvas.getContext("2d").drawImage(img, 0, 0)
    return canvas
  }
  if (source === "draft") {
    const canvas = document.createElement("canvas")
    drawPageFn(canvas, page)
    return canvas
  }
  // "current" renders scan + lettering at bounded dimensions when full drawPage isn't needed, or full drawPage.
  const canvas = document.createElement("canvas")
  try {
    drawPageFn(canvas, page)
  } catch {
    drawLetteringPreview(canvas, page, maxDim)
  }
  return canvas
}

function cropCanvasRegion(sourceCanvas, rect, maxDim) {
  const sx = Math.max(0, Math.floor(rect.x * sourceCanvas.width))
  const sy = Math.max(0, Math.floor(rect.y * sourceCanvas.height))
  const sw = Math.max(1, Math.min(sourceCanvas.width - sx, Math.ceil(rect.w * sourceCanvas.width)))
  const sh = Math.max(1, Math.min(sourceCanvas.height - sy, Math.ceil(rect.h * sourceCanvas.height)))
  const dimScale = Math.min(1, maxDim / Math.max(sw, sh))
  const pixelScale = Math.min(1, Math.sqrt(REGION_MAX_PIXELS / Math.max(1, sw * sh)))
  const scale = Math.min(dimScale, pixelScale)
  const out = document.createElement("canvas")
  out.width = Math.max(1, Math.round(sw * scale))
  out.height = Math.max(1, Math.round(sh * scale))
  out.getContext("2d").drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, out.width, out.height)
  return { canvas: out, sourcePixels: { x: sx, y: sy, width: sw, height: sh } }
}

function applyBoxPatch(box, patch, { draft, normalizeFontName, registerFontName, renderFontOptions }) {
  for (const field of ["color", "strokeColor", "shadowColor", "fillColor"]) {
    if (patch[field] !== undefined && patch[field] !== null && !hexColor.test(String(patch[field]))) {
      throw new Error(`"${field}" phải là màu dạng #rrggbb (nhận "${String(patch[field]).slice(0, 24)}").`)
    }
  }
  if (typeof patch.text === "string") {
    if (!patch.text.trim()) throw new Error("Nội dung text không được để trống.")
    box.text = patch.text.trim()
  }
  if (Number.isFinite(patch.size)) box.size = clamp(Math.round(patch.size), 8, 400)
  if (Number.isFinite(patch.rotation)) box.rotation = clamp(Math.round(patch.rotation), -180, 180)
  if (typeof patch.font === "string" && patch.font.trim()) {
    const clean = draft
      ? normalizeFontName(patch.font)
      : registerFontName?.(patch.font) ?? normalizeFontName(patch.font)
    if (clean) {
      box.font = clean
      renderFontOptions?.()
    }
  }
  if (typeof patch.color === "string" && hexColor.test(patch.color)) box.color = patch.color
  if (["left", "center", "right"].includes(patch.align)) box.align = patch.align
  if (typeof patch.bold === "boolean") box.bold = patch.bold
  if (typeof patch.italic === "boolean") box.italic = patch.italic
  if (typeof patch.uppercase === "boolean") box.uppercase = patch.uppercase
  if (typeof patch.vertical === "boolean") box.vertical = patch.vertical
  if (typeof patch.bubbleFit === "boolean") box.bubbleFit = patch.bubbleFit
  if (["none", "arc", "arcDown", "wave"].includes(patch.warp)) box.warp = patch.warp
  if (Number.isFinite(patch.warpAmount)) box.warpAmount = clamp(Math.round(patch.warpAmount), -50, 50)
  if (Number.isFinite(patch.lineHeight)) box.lineHeight = clamp(patch.lineHeight, 0.8, 2.2)
  if (Number.isFinite(patch.strokeWidth)) box.strokeWidth = clamp(patch.strokeWidth, 0, 24)
  if (typeof patch.strokeColor === "string" && hexColor.test(patch.strokeColor)) box.strokeColor = patch.strokeColor
  if (Number.isFinite(patch.shadowBlur)) box.shadowBlur = clamp(patch.shadowBlur, 0, 24)
  if (typeof patch.shadowColor === "string" && hexColor.test(patch.shadowColor)) box.shadowColor = patch.shadowColor
  if (typeof patch.fill === "boolean") box.fill = patch.fill
  if (["rect", "ellipse", "rounded", ...BALLOON_SHAPES].includes(patch.fillShape)) {
    box.fillShape = patch.fillShape
    if (isBalloonShape(patch.fillShape) && patch.fill !== false) box.fill = true
    if (hasBalloonTail(patch.fillShape) && patch.tailX === undefined && patch.tailY === undefined) {
      Object.assign(box, BALLOON_TAIL_DEFAULTS[patch.fillShape])
    }
  }
  if (typeof patch.fillColor === "string" && hexColor.test(patch.fillColor)) box.fillColor = patch.fillColor
  if (Number.isFinite(patch.tailX)) box.tailX = clamp(Math.round(patch.tailX), -300, 300)
  if (Number.isFinite(patch.tailY)) box.tailY = clamp(Math.round(patch.tailY), -300, 300)
  if (typeof patch.cleanup === "boolean") box.cleanup = patch.cleanup
  if (patch.cleanupMode === "content-aware") {
    box.cleanup = true
    box.cleanupMode = "content-aware"
    if (!box.cleanupRect) {
      const { x, y, w, h } = cleanupRectangle(box)
      box.cleanupRect = { x, y, w, h }
    }
  } else if (patch.cleanupMode === "auto") {
    delete box.cleanupMode
  }
  if (Number.isFinite(patch.cleanupExpand)) {
    const expand = clamp(Math.round(patch.cleanupExpand), -cleanupExpandLimit, cleanupExpandLimit)
    if (expand) box.cleanupExpand = expand
    else delete box.cleanupExpand
  }
  if (Number.isFinite(patch.cleanupFeather)) {
    const feather = clamp(Math.round(patch.cleanupFeather), 0, cleanupFeatherLimit)
    if (feather) box.cleanupFeather = feather
    else delete box.cleanupFeather
  }
}

export function measureMaskBorderContrast(canvas, rect) {
  try {
    const ctx = canvas.getContext("2d")
    const x = Math.max(1, Math.floor(rect.x * canvas.width))
    const y = Math.max(1, Math.floor(rect.y * canvas.height))
    const w = Math.max(2, Math.min(canvas.width - x - 1, Math.ceil(rect.w * canvas.width)))
    const h = Math.max(2, Math.min(canvas.height - y - 1, Math.ceil(rect.h * canvas.height)))
    const pad = 3
    const sx = Math.max(0, x - pad)
    const sy = Math.max(0, y - pad)
    const sw = Math.min(canvas.width - sx, w + pad * 2)
    const sh = Math.min(canvas.height - sy, h + pad * 2)
    const data = ctx.getImageData(sx, sy, sw, sh)?.data
    if (!data?.length) return null
    let insideSum = 0
    let insideSq = 0
    let insideN = 0
    let ringSum = 0
    let ringN = 0
    const step = Math.max(1, Math.floor(Math.max(sw, sh) / 64))
    for (let py = 0; py < sh; py += step) {
      for (let px = 0; px < sw; px += step) {
        const idx = (py * sw + px) * 4
        const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2]
        const gx = sx + px
        const gy = sy + py
        const inside = gx >= x && gx < x + w && gy >= y && gy < y + h
        if (inside) {
          insideSum += lum
          insideSq += lum * lum
          insideN++
        } else {
          ringSum += lum
          ringN++
        }
      }
    }
    if (!insideN || !ringN) return null
    const insideMean = insideSum / insideN
    const ringMean = ringSum / ringN
    const variance = Math.max(0, insideSq / insideN - insideMean * insideMean)
    return {
      borderDelta: Math.round(Math.abs(insideMean - ringMean) * 10) / 10,
      interiorStdDev: Math.round(Math.sqrt(variance) * 10) / 10,
    }
  } catch {
    return null
  }
}

export function specializedMangaTools({
  state,
  selectedPage,
  resolvePage,
  resolveTargetPages,
  readTranslationSettings,
  commitLiveForm,
  checkpoint,
  render,
  normalizeFontName,
  registerFontName,
  renderFontOptions,
  makeBox,
  autoFitBox,
  textOverflows,
  qaReview,
  translationMemory,
  pixelCache = null,
  getProjectRevision = () => 0,
  getReviewState,
  draft = false,
  drawPageFn = drawPage,
}) {
  function findBox(boxId, pageIndex) {
    const resolved = resolvePage(pageIndex)
    const page = resolved.page?.boxes?.some((b) => b.id === boxId)
      ? resolved.page
      : state.pages.find((p) => p.boxes?.some((b) => b.id === boxId))
    if (!page) return { page: null, box: null, pageIndex: 0 }
    return {
      page,
      box: page.boxes.find((b) => b.id === boxId) ?? null,
      pageIndex: state.pages.indexOf(page) + 1,
    }
  }

  return [
    // --- P0.1: batch_update_boxes ---
    {
      name: "batch_update_boxes",
      title: "Cập nhật hàng loạt khung thoại",
      category: "write",
      group: "lettering",
      sandbox: { dom: true },
      requiresApproval: (args) => Array.isArray(args?.updates) && args.updates.length > 5,
      description:
        `Cập nhật đồng loạt nhiều khung thoại (tối đa ${BATCH_UPDATE_LIMIT} khung/lượt) với kết quả từng mục. Dùng atomic=true để hủy cả lô nếu có bất kỳ khung nào lỗi.`,
      parameters: {
        type: "object",
        properties: {
          updates: {
            type: "array",
            minItems: 1,
            maxItems: BATCH_UPDATE_LIMIT,
            description: `Danh sách cập nhật (1-${BATCH_UPDATE_LIMIT} mục). Mỗi mục gồm boxId, pageIndex (tùy chọn) và các trường kiểu chữ/nội dung/xóa chữ.`,
            items: {
              type: "object",
              properties: {
                boxId: { type: "string" },
                pageIndex: pageIndexSchema,
                ...boxPatchProperties,
              },
              required: ["boxId"],
              additionalProperties: false,
            },
          },
          atomic: {
            type: "boolean",
            description: "Mặc định true: nếu có mục lỗi, hủy toàn bộ lô thay vì cập nhật dở dang.",
          },
        },
        required: ["updates"],
        additionalProperties: false,
      },
      async run(args) {
        const items = Array.isArray(args?.updates) ? args.updates : []
        if (!items.length) throw new Error("Danh sách updates phải có ít nhất 1 khung.")
        if (items.length > BATCH_UPDATE_LIMIT) throw new Error(`Tối đa ${BATCH_UPDATE_LIMIT} khung mỗi lượt batch_update_boxes.`)
        const atomic = args?.atomic !== false

        // Validate targets and layer locks upfront so atomic runs leave zero partial mutations.
        const resolved = []
        const outcomes = []
        const seenErrors = []
        for (let i = 0; i < items.length; i++) {
          const item = items[i]
          const { boxId, pageIndex, ...patch } = item
          const found = findBox(boxId, pageIndex)
          if (!found.box) {
            const err = `Không tìm thấy khung "${boxId}".`
            seenErrors.push({ index: i, boxId, error: err })
            outcomes.push({ index: i, boxId, ok: false, error: err })
            continue
          }
          const layer = textLayerOf(found.page)
          if (!layer || layerLocked(layer)) {
            const err = `Lớp chữ ở trang ${found.pageIndex} đang bị khóa.`
            seenErrors.push({ index: i, boxId, error: err })
            outcomes.push({ index: i, boxId, ok: false, error: err })
            continue
          }
          try {
            const probe = { ...found.box }
            applyBoxPatch(probe, patch, { draft: true, normalizeFontName })
          } catch (error) {
            const err = error?.message || String(error)
            seenErrors.push({ index: i, boxId, error: err })
            outcomes.push({ index: i, boxId, ok: false, error: err })
            continue
          }
          resolved.push({ index: i, ...found, patch })
          outcomes.push({ index: i, boxId, pageIndex: found.pageIndex, ok: true })
        }

        if (atomic && seenErrors.length) {
          throw new Error(`Hủy toàn bộ lô (${seenErrors.length}/${items.length} mục lỗi): ${seenErrors.slice(0, 3).map((e) => `${e.boxId}: ${e.error}`).join("; ")}`)
        }
        if (!resolved.length) {
          throw new Error(`Không có mục hợp lệ nào để cập nhật: ${seenErrors.slice(0, 3).map((e) => e.error).join("; ")}`)
        }

        commitLiveForm?.()
        checkpoint()
        for (const entry of resolved) {
          applyBoxPatch(entry.box, entry.patch, { draft, normalizeFontName, registerFontName, renderFontOptions })
        }
        render()
        return {
          summary: seenErrors.length
            ? `Đã cập nhật ${resolved.length}/${items.length} khung (${seenErrors.length} lỗi)`
            : `Đã cập nhật đồng loạt ${resolved.length} khung`,
          data: { updated: resolved.length, failed: seenErrors.length, outcomes },
        }
      },
    },

    // --- P0.2: resize_box ---
    {
      name: "resize_box",
      title: "Đổi kích thước khung thoại",
      category: "write",
      group: "layout",
      sandbox: { dom: true },
      description:
        "Đổi kích thước (và tùy chọn vị trí) của một khung thoại theo tọa độ chuẩn hóa 0..1. Tự kiểm tra biên trang, góc xoay, lớp chữ khóa và vùng xóa nền gắn với khung.",
      parameters: {
        type: "object",
        properties: {
          boxId: { type: "string", description: "ID khung cần đổi kích thước." },
          pageIndex: pageIndexSchema,
          x: unitCoord,
          y: unitCoord,
          w: { type: "number", minimum: 0.03, maximum: 1, description: "Chiều rộng mới (0.03..1)." },
          h: { type: "number", minimum: 0.03, maximum: 1, description: "Chiều cao mới (0.03..1)." },
          autoFit: { type: "boolean", description: "Tự khớp lại cỡ chữ nếu chữ bị tràn sau khi đổi kích thước." },
        },
        required: ["boxId", "w", "h"],
        additionalProperties: false,
      },
      async run(args) {
        const { page, box, pageIndex } = findBox(args.boxId, args.pageIndex)
        if (!page || !box) throw new Error("Không tìm thấy khung thoại với ID: " + args.boxId)
        ensureTextLayerUnlocked(page)
        if (box.cleanup && !box.cleanupRect && !box.originalBox) {
          // Freeze the original cleanup region before resizing so background cover does not drift.
          const { x, y, w, h } = cleanupRectangle(box)
          box.cleanupRect = { x, y, w, h }
        }
        const nextRect = validateNormalizedRect({
          x: args.x ?? box.x,
          y: args.y ?? box.y,
          w: args.w,
          h: args.h,
        }, "box")
        const aspect = page.image?.naturalWidth && page.image?.naturalHeight
          ? page.image.naturalWidth / page.image.naturalHeight
          : 1
        const bounds = rotatedBoundsOf({ ...box, ...nextRect }, aspect)
        if (bounds.left < -0.005 || bounds.top < -0.005 || bounds.right > 1.005 || bounds.bottom > 1.005) {
          throw new Error(`Khung xoay ${box.rotation ?? 0}° sau khi đổi kích thước sẽ vượt khỏi biên trang.`)
        }
        commitLiveForm?.()
        checkpoint()
        box.x = nextRect.x
        box.y = nextRect.y
        box.w = nextRect.w
        box.h = nextRect.h
        if (args.autoFit && textOverflows?.(page, box)) {
          const fitted = autoFitBox?.(page, box)
          if (Number.isFinite(fitted)) box.size = clamp(Math.round(fitted), 8, 400)
        }
        render()
        let overflow = false
        try { overflow = Boolean(textOverflows?.(page, box)) } catch {}
        return {
          summary: `Đã đổi kích thước khung "${box.text.slice(0, 32)}" (Tr.${pageIndex})`,
          data: {
            id: box.id,
            pageIndex,
            rect: { x: box.x, y: box.y, w: box.w, h: box.h },
            size: box.size,
            overflow,
          },
        }
      },
    },

    // --- P0.3: inspect_region ---
    {
      name: "inspect_region",
      title: "Soi vùng cắt trên trang",
      category: "read",
      group: "inspect",
      isConcurrencySafe: true,
      sandbox: { dom: true },
      description:
        "Cắt và xem chi tiết một vùng bất kỳ theo tọa độ chuẩn hóa (x, y, w, h) trên trang hiện tại hoặc trang chỉ định. Hỗ trợ nguồn ảnh current (đang dựng), original (scan gốc trước xử lý nếu còn) hoặc draft (bản đề xuất).",
      parameters: {
        type: "object",
        properties: {
          pageIndex: pageIndexSchema,
          x: unitCoord,
          y: unitCoord,
          w: { type: "number", minimum: 0.03, maximum: 1 },
          h: { type: "number", minimum: 0.03, maximum: 1 },
          source: { type: "string", enum: ["current", "original", "draft"], description: "Nguồn ảnh cần cắt (mặc định current)." },
          maxDim: { type: "integer", minimum: REGION_MIN_DIM, maximum: REGION_MAX_DIM, description: "Cạnh lớn nhất px (256..1280, mặc định 768)." },
        },
        required: ["x", "y", "w", "h"],
        additionalProperties: false,
      },
      async run(args) {
        const { page, index } = resolvePage(args.pageIndex)
        if (!page) throw new Error("Không tìm thấy trang để soi vùng.")
        const pageIndex = index + 1
        const rect = validateNormalizedRect(args, "region")
        const source = args.source ?? "current"
        const maxDim = clamp(Math.round(Number(args.maxDim) || 768), REGION_MIN_DIM, REGION_MAX_DIM)
        const fullCanvas = renderSourceCanvas(page, source, { drawPageFn, maxDim })
        try {
          const { canvas, sourcePixels } = cropCanvasRegion(fullCanvas, rect, maxDim)
          const attachment = encodeCanvasJpeg(canvas)
          canvas.width = canvas.height = 0
          return {
            summary: `Đã chụp vùng (${rect.x}, ${rect.y}, ${rect.w}×${rect.h}) nguồn ${source} · Tr.${pageIndex}`,
            data: { pageIndex, pageName: page.name, source, rect, sourcePixels, width: attachment.width, height: attachment.height },
            attachment: { mimeType: attachment.mimeType, base64: attachment.base64 },
          }
        } finally {
          fullCanvas.width = fullCanvas.height = 0
        }
      },
    },

    // --- P0.4: detect_layout_collisions ---
    {
      name: "detect_layout_collisions",
      title: "Phát hiện chồng lấn bố cục",
      category: "read",
      group: "layout",
      isConcurrencySafe: true,
      description:
        "Phát hiện khung thoại chồng đè nhau, khung xoay tràn biên trang, khung cắt qua ranh giới panel (nếu trang có bố cục khung truyện) và khung bị tràn chữ. Trả về mã trang/khung ổn định kèm giải thích.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: pageIndexSchema,
          minOverlap: { type: "number", minimum: 0.01, maximum: 1, description: "Ngưỡng tỉ lệ chồng lấn tối thiểu (mặc định 0.05)." },
        },
        additionalProperties: false,
      },
      async run(args) {
        const { pages: targetPages } = resolveTargetPages(args?.pageIndex)
        if (!targetPages.length) return { summary: "Chưa có trang nào để kiểm tra bố cục.", data: { total: 0, findings: [] } }
        const minOverlap = Number.isFinite(args?.minOverlap) ? clamp(args.minOverlap, 0.01, 1) : 0.05
        const findings = []
        for (const page of targetPages) {
          const pIndex = state.pages.indexOf(page) + 1
          const aspect = page.image?.naturalWidth && page.image?.naturalHeight
            ? page.image.naturalWidth / page.image.naturalHeight
            : 1
          const boxes = page.boxes ?? []
          // Pairwise overlap check
          for (let i = 0; i < boxes.length; i++) {
            const a = boxes[i]
            const aCoords = toCoordinates(a)
            for (let j = i + 1; j < boxes.length; j++) {
              const b = boxes[j]
              const iou = overlapScore(aCoords, toCoordinates(b))
              const inter = rectIntersectionArea(a, b)
              const minArea = Math.max(1e-6, Math.min(a.w * a.h, b.w * b.h))
              const coverRatio = Math.round((inter / minArea) * 1000) / 1000
              if (coverRatio >= minOverlap || iou >= minOverlap) {
                findings.push({
                  kind: "box_overlap",
                  severity: coverRatio >= 0.25 ? "warning" : "info",
                  pageIndex: pIndex,
                  pageId: page.id,
                  pageName: page.name,
                  boxId: a.id,
                  otherBoxId: b.id,
                  overlapRatio: coverRatio,
                  iou: Math.round(iou * 1000) / 1000,
                  explanation: `Khung "${truncateSafe(a.text, 24)}" và "${truncateSafe(b.text, 24)}" chồng lấn ${Math.round(coverRatio * 100)}%.`,
                })
              }
            }
            // Out-of-bounds rotated check
            const bounds = rotatedBoundsOf(a, aspect)
            if (bounds.left < -0.002 || bounds.top < -0.002 || bounds.right > 1.002 || bounds.bottom > 1.002) {
              findings.push({
                kind: "out_of_bounds",
                severity: "warning",
                pageIndex: pIndex,
                pageId: page.id,
                pageName: page.name,
                boxId: a.id,
                bounds,
                explanation: `Khung "${truncateSafe(a.text, 28)}" (xoay ${a.rotation ?? 0}°) chạm hoặc tràn ra ngoài biên trang.`,
              })
            }
            // Panel gutter crossing check (for comic-layout pages)
            const panels = page.comicLayout?.panels ?? []
            if (panels.length > 1) {
              const touched = panels.filter((panel) => {
                const pRect = {
                  x: panel.x / (page.comicLayout.width || 1),
                  y: panel.y / (page.comicLayout.height || 1),
                  w: panel.w / (page.comicLayout.width || 1),
                  h: panel.h / (page.comicLayout.height || 1),
                }
                return rectIntersectionArea(a, pRect) > 1e-4
              })
              if (touched.length > 1) {
                findings.push({
                  kind: "panel_gutter_crossing",
                  severity: "info",
                  pageIndex: pIndex,
                  pageId: page.id,
                  pageName: page.name,
                  boxId: a.id,
                  panelIds: touched.map((panel) => panel.id),
                  explanation: `Khung "${truncateSafe(a.text, 28)}" cắt ngang qua ${touched.length} khung truyện (panel).`,
                })
              }
            }
          }
        }
        return {
          summary: findings.length
            ? `Phát hiện ${findings.length} vấn đề bố cục trên ${targetPages.length} trang`
            : `Không có chồng lấn hay tràn biên bố cục trên ${targetPages.length} trang`,
          data: {
            checkedPages: targetPages.length,
            total: findings.length,
            truncated: findings.length > COLLISION_RESULT_LIMIT,
            findings: findings.slice(0, COLLISION_RESULT_LIMIT),
          },
        }
      },
    },

    // --- P0.5 / H-T07: inspect_fonts ---
    {
      name: "inspect_fonts",
      title: "Kiểm tra trạng thái font & tương thích glyph",
      category: "read",
      group: "qa",
      isConcurrencySafe: true,
      description:
        "Kiểm tra tình trạng nạp font, độ phủ dấu tiếng Việt/CJK/emoji, nguy cơ font dự phòng và tùy chọn thử thay thế font cục bộ không phá hủy (chỉ dùng danh mục cục bộ, không tải font ngoài và không lộ đường dẫn tệp).",
      parameters: {
        type: "object",
        properties: {
          pageIndex: pageIndexSchema,
          onlyVisibleText: { type: "boolean", description: "Chỉ kiểm tra các trang đang bật lớp chữ (mặc định false)." },
          includeGlyphDiagnostics: { type: "boolean", description: "Kèm phân tích dấu tiếng Việt/CJK/emoji và giấy phép font (mặc định false)." },
          rehearseFromFont: { type: "string", maxLength: 80, description: "Font nguồn cần thử thay thế (tùy chọn)." },
          rehearseToFont: { type: "string", maxLength: 80, description: "Font đích thuộc danh mục cục bộ để thử thay thế (tùy chọn)." },
        },
        additionalProperties: false,
      },
      async run(args) {
        const { pages: targetPages } = resolveTargetPages(args?.pageIndex)
        const audit = auditPagesFonts(targetPages, { onlyVisibleText: Boolean(args?.onlyVisibleText) })
        const mapEntry = (entry) => ({
          family: entry.family,
          state: entry.status.state,
          source: entry.status.source,
          fallback: entry.status.fallback,
          pageCount: entry.pageCount,
          boxCount: entry.boxCount,
          pages: entry.pages.map((p) => ({
            pageIndex: state.pages.indexOf(p.page) + 1 || p.pageIndex,
            pageName: p.pageName,
            boxCount: p.boxes.length,
            firstBoxId: p.boxes[0]?.id ?? null,
          })),
        })
        const availableFonts = allFonts().map((family) => ({
          family,
          state: fontStatus(family).state,
          source: fontStatus(family).source,
        }))
        const visibleTargetPages = args?.onlyVisibleText
          ? targetPages.filter((p) => {
              const textLayers = pageLayers(p).filter((l) => l.kind === "text")
              return !textLayers.length || textLayers.some((l) => layerVisible(l))
            })
          : targetPages
        const rawGlyphReport = args?.includeGlyphDiagnostics
          ? inspectFontCompatibility(visibleTargetPages, {
              catalogueFonts: allFonts(),
            })
          : null
        const glyphReport = rawGlyphReport
          ? {
              ...rawGlyphReport,
              findings: (rawGlyphReport.findings ?? []).map((f) => {
                const realIdx = state.pages.findIndex((p) => p.id === f.pageId)
                return realIdx >= 0 ? { ...f, pageIndex: realIdx + 1 } : f
              }),
            }
          : null
        const rawRehearsal = args?.rehearseFromFont && args?.rehearseToFont
          ? rehearseFontSubstitution(visibleTargetPages, {
              fromFont: args.rehearseFromFont,
              toFont: args.rehearseToFont,
              overflowFn: textOverflows,
              catalogueFonts: allFonts(),
            })
          : null
        const rehearsal = rawRehearsal?.ok
          ? {
              ...rawRehearsal,
              impactedTruncated: rawRehearsal.impacted.length > 60,
              impacted: rawRehearsal.impacted.slice(0, 60).map((item) => {
                const realIdx = state.pages.findIndex((p) => p.id === item.pageId)
                return { ...item, pageIndex: realIdx >= 0 ? realIdx + 1 : item.pageIndex }
              }),
            }
          : rawRehearsal
        return {
          summary: audit.fallback.length
            ? `Phát hiện ${audit.fallback.length} font thiếu/lỗi (đang dùng font dự phòng)`
            : audit.loading.length
              ? `Đang tải ${audit.loading.length} font`
              : `Đã kiểm tra ${audit.entries.length} font đang dùng — không có font thiếu`,
          data: {
            checkedPages: targetPages.length,
            pending: audit.pending,
            fallbackCount: audit.fallback.length,
            loadingCount: audit.loading.length,
            unverifiedCount: audit.unverified.length,
            loadedCount: audit.loaded.length,
            fallback: audit.fallback.map(mapEntry),
            loading: audit.loading.map(mapEntry),
            unverified: audit.unverified.map(mapEntry),
            loaded: audit.loaded.map(mapEntry),
            availableFonts,
            ...(glyphReport && { glyphFindings: glyphReport.findings.slice(0, 60), localCandidates: glyphReport.localCandidates }),
            ...(rehearsal && { rehearsal }),
          },
        }
      },
    },

    // --- P0.6: inspect_qa_findings ---
    {
      name: "inspect_qa_findings",
      title: "Đọc bảng rà soát QA",
      category: "read",
      group: "qa",
      isConcurrencySafe: true,
      description:
        "Đọc danh sách lỗi QA hợp nhất (thuật ngữ, sót chữ gốc, dấu câu, hướng dẫn phong cách) kèm trạng thái duyệt hiện có (open/accepted/ignored/fixed/false-positive) và tọa độ trang thật trong chương.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: pageIndexSchema,
          state: { type: "string", enum: ["all", "open", "accepted", "ignored", "fixed", "false-positive"] },
          severity: { type: "string", enum: ["all", "error", "warning", "info"] },
          type: { type: "string" },
          blockingOnly: { type: "boolean", description: "Chỉ lấy các cảnh báo còn mở đang chặn xuất." },
        },
        additionalProperties: false,
      },
      async run(args) {
        const { pages: targetPages } = resolveTargetPages(args?.pageIndex)
        if (!targetPages.length) return { summary: "Chưa có trang nào để rà QA.", data: { total: 0, counts: {}, findings: [] } }
        const settings = readTranslationSettings?.() ?? {}
        const qa = mergeQaRuns([
          lintChapter(targetPages, {
            chapterPages: state.pages,
            glossaryText: settings.glossary ?? "",
            sourceLanguage: settings.source ?? "Japanese",
            targetLanguage: settings.target ?? "Vietnamese",
            maxIssues: 200,
          }),
          lintStyleGuide(targetPages, settings.styleGuide, {
            chapterPages: state.pages,
            maxIssues: 200,
          }),
        ])
        const board = buildQaBoard(qa, qaReview?.review?.())
        let findings = filterQaFindings(board.findings, {
          state: args?.blockingOnly ? "open" : (args?.state ?? "all"),
          severity: args?.blockingOnly ? "warning" : (args?.severity ?? "all"),
          type: args?.type ?? "all",
        })
        const truncated = findings.length > QA_RESULT_LIMIT
        findings = findings.slice(0, QA_RESULT_LIMIT).map((item) => ({
          id: item.id,
          type: item.type,
          severity: item.severity,
          state: item.state,
          note: item.note,
          pageIndex: item.pageIndex,
          pageName: item.pageName,
          boxIndex: item.boxIndex,
          boxId: item.boxId,
          message: item.message,
          ...(item.suggestion ? { suggestion: item.suggestion } : {}),
        }))
        return {
          summary: `QA: ${board.counts.total} mục (${board.counts.open} chờ xử lý, ${board.counts.blocking} chặn xuất) · trả về ${findings.length}`,
          data: {
            checkedPages: targetPages.length,
            counts: board.counts,
            truncated,
            findings,
          },
        }
      },
    },

    // --- P0.7: list_style_presets ---
    {
      name: "list_style_presets",
      title: "Liệt kê mẫu dàn chữ",
      category: "read",
      group: "lettering",
      isConcurrencySafe: true,
      description:
        "Liệt kê toàn bộ mẫu dàn chữ (style presets) đang có trong dự án kèm thông số font, cỡ chữ, màu, viền, đổ bóng và hình nền để dùng đúng tên trước khi gọi apply_style_preset.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      async run() {
        const presets = (state.presets ?? []).map((preset) => ({
          name: preset.name,
          style: { ...(preset.style ?? {}) },
        }))
        return {
          summary: presets.length
            ? `Có ${presets.length} mẫu dàn chữ: ${presets.slice(0, 6).map((p) => p.name).join(", ")}`
            : "Chưa có mẫu dàn chữ nào.",
          data: { total: presets.length, presets },
        }
      },
    },

    // --- P1.8: merge_boxes ---
    {
      name: "merge_boxes",
      title: "Gộp nhiều khung thoại",
      category: "write",
      group: "layout",
      sandbox: { dom: true },
      requiresApproval: () => true,
      description:
        `Gộp 2–${MERGE_BOX_LIMIT} khung thoại trên cùng một trang thành một khung duy nhất, tự gộp khung bao chuẩn hóa theo thứ tự đọc hoặc thứ tự chỉ định và giữ nguyên kiểu chữ của khung chính.`,
      parameters: {
        type: "object",
        properties: {
          boxIds: {
            type: "array",
            minItems: 2,
            maxItems: MERGE_BOX_LIMIT,
            items: { type: "string" },
            description: "Danh sách ID các khung cần gộp (tối thiểu 2 khung trên cùng một trang).",
          },
          pageIndex: pageIndexSchema,
          order: { type: "string", enum: ["reading", "explicit"], description: "Thứ tự ghép lời thoại: reading (theo hướng đọc) hoặc explicit (theo thứ tự boxIds)." },
          separator: { type: "string", maxLength: 8, description: "Ký tự ngăn cách giữa các đoạn (mặc định xuống dòng \\n)." },
          styleSource: { type: "string", enum: ["first", "primary"], description: "Giữ kiểu chữ của khung đầu sau sắp xếp (first) hay boxIds[0] (primary)." },
        },
        required: ["boxIds"],
        additionalProperties: false,
      },
      async run(args) {
        const ids = [...new Set(args.boxIds)]
        if (ids.length < 2) throw new Error("Cần ít nhất 2 boxId khác nhau để gộp.")
        const firstFound = findBox(ids[0], args.pageIndex)
        if (!firstFound.page) throw new Error("Không tìm thấy khung đầu tiên: " + ids[0])
        const page = firstFound.page
        ensureTextLayerUnlocked(page)
        const targets = ids.map((id) => {
          const found = page.boxes.find((b) => b.id === id)
          if (!found) throw new Error(`Khung "${id}" không thuộc cùng trang ${firstFound.pageIndex}.`)
          return found
        })
        const ordered = args.order === "explicit"
          ? targets
          : orderBubbleRectangles(
              targets.map((box) => ({ box, rect: toCoordinates(box) })),
              readTranslationSettings?.()?.direction,
            ).map((item) => item.box)
        const primary = args.styleSource === "primary" ? targets[0] : ordered[0]
        const sep = args.separator !== undefined ? String(args.separator) : "\n"
        const combinedText = ordered.map((b) => String(b.text ?? "").trim()).filter(Boolean).join(sep)
        if (!combinedText) throw new Error("Không thể gộp các khung đều trống nội dung.")

        const minX = Math.min(...ordered.map((b) => b.x))
        const minY = Math.min(...ordered.map((b) => b.y))
        const maxX = Math.max(...ordered.map((b) => b.x + b.w))
        const maxY = Math.max(...ordered.map((b) => b.y + b.h))
        const union = validateNormalizedRect({ x: minX, y: minY, w: maxX - minX, h: maxY - minY }, "merged")

        commitLiveForm?.()
        checkpoint()
        primary.text = combinedText
        primary.x = union.x
        primary.y = union.y
        primary.w = union.w
        primary.h = union.h
        const removeIds = new Set(ordered.filter((b) => b.id !== primary.id).map((b) => b.id))
        page.boxes = page.boxes.filter((b) => !removeIds.has(b.id))
        render()
        return {
          summary: `Đã gộp ${ordered.length} khung thành "${truncateSafe(primary.text, 36)}" (Tr.${firstFound.pageIndex})`,
          data: { keptBoxId: primary.id, removedBoxIds: [...removeIds], pageIndex: firstFound.pageIndex, rect: union, text: primary.text },
        }
      },
    },

    // --- P1.9: split_box ---
    {
      name: "split_box",
      title: "Tách một khung thoại",
      category: "write",
      group: "layout",
      sandbox: { dom: true },
      description:
        `Tách một khung thoại thành 2–${SPLIT_SEGMENT_LIMIT} khung theo danh sách đoạn văn bản chỉ định (chia đều dọc/ngang hoặc theo tọa độ từng đoạn) và giữ nguyên kiểu chữ + nguồn dịch nếu có.`,
      parameters: {
        type: "object",
        properties: {
          boxId: { type: "string" },
          pageIndex: pageIndexSchema,
          segments: {
            type: "array",
            minItems: 2,
            maxItems: SPLIT_SEGMENT_LIMIT,
            items: {
              type: "object",
              properties: {
                text: { type: "string", minLength: 1 },
                x: unitCoord,
                y: unitCoord,
                w: { type: "number", minimum: 0.03, maximum: 1 },
                h: { type: "number", minimum: 0.03, maximum: 1 },
              },
              required: ["text"],
              additionalProperties: false,
            },
          },
          axis: { type: "string", enum: ["vertical", "horizontal"], description: "Hướng chia đều nếu không truyền tọa độ riêng (mặc định vertical)." },
        },
        required: ["boxId", "segments"],
        additionalProperties: false,
      },
      async run(args) {
        const { page, box, pageIndex } = findBox(args.boxId, args.pageIndex)
        if (!page || !box) throw new Error("Không tìm thấy khung thoại với ID: " + args.boxId)
        ensureTextLayerUnlocked(page)
        const segments = args.segments.map((seg) => ({ ...seg, text: String(seg.text ?? "").trim() }))
        if (segments.some((seg) => !seg.text)) throw new Error("Mọi đoạn tách phải có nội dung chữ.")
        const axis = args.axis === "horizontal" ? "horizontal" : "vertical"
        const n = segments.length
        const rects = segments.map((seg, i) => {
          if ([seg.x, seg.y, seg.w, seg.h].every((v) => v !== undefined)) {
            return validateNormalizedRect(seg, `segment[${i}]`)
          }
          if (axis === "horizontal") {
            const w = box.w / n
            return validateNormalizedRect({ x: box.x + i * w, y: box.y, w, h: box.h }, `segment[${i}]`)
          }
          const h = box.h / n
          return validateNormalizedRect({ x: box.x, y: box.y + i * h, w: box.w, h }, `segment[${i}]`)
        })

        commitLiveForm?.()
        checkpoint()
        const createdIds = []
        box.text = segments[0].text
        box.x = rects[0].x
        box.y = rects[0].y
        box.w = rects[0].w
        box.h = rects[0].h
        for (let i = 1; i < n; i++) {
          const clone = {
            ...structuredClone(box),
            id: crypto.randomUUID(),
            ...rects[i],
            text: segments[i].text,
          }
          delete clone.cleanupRect
          delete clone.originalBox
          page.boxes.push(clone)
          createdIds.push(clone.id)
        }
        render()
        return {
          summary: `Đã tách khung thành ${n} khung trên Tr.${pageIndex}`,
          data: { primaryBoxId: box.id, createdBoxIds: createdIds, pageIndex, totalBoxes: n },
        }
      },
    },

    // --- P1.10: search_translation_memory ---
    {
      name: "search_translation_memory",
      title: "Tra bộ nhớ dịch",
      category: "read",
      group: "translation",
      isConcurrencySafe: true,
      description:
        "Tìm kiếm trong Bộ nhớ dịch (Translation Memory) của dự án theo văn bản nguồn hoặc đích. Trả về kết quả giới hạn kèm loại khớp thật (exact/near/substring) và trạng thái đã duyệt.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Chuỗi cần tra cứu (bỏ trống để liệt kê các cặp gần nhất)." },
          reviewedOnly: { type: "boolean", description: "Chỉ trả các cặp đã được người dùng duyệt." },
          allScopes: { type: "boolean", description: "Tìm xuyên mọi cặp ngôn ngữ/phiên bản glossary (mặc định chỉ phạm vi hiện tại)." },
          limit: { type: "integer", minimum: 1, maximum: 20, description: "Số kết quả tối đa (1-20, mặc định 12)." },
        },
        additionalProperties: false,
      },
      async run(args) {
        const memory = translationMemory?.memory?.() ?? { version: 1, entries: [] }
        const settings = readTranslationSettings?.() ?? {}
        const scope = translationMemoryScope({
          sourceLanguage: settings.source ?? "Japanese",
          targetLanguage: settings.target ?? "Vietnamese",
          glossary: settings.glossary ?? "",
        })
        const result = searchTranslationMemory(memory, {
          query: args?.query ?? "",
          scope,
          reviewedOnly: Boolean(args?.reviewedOnly),
          allScopes: Boolean(args?.allScopes),
          limit: args?.limit ?? 12,
        })
        return {
          summary: `Bộ nhớ dịch: khớp ${result.results.length}/${result.totalMatched} (tổng kho ${result.totalStored})`,
          data: result,
        }
      },
    },

    // --- P1.11: update_unplaced_dialogue ---
    {
      name: "update_unplaced_dialogue",
      title: "Sửa lời thoại chờ đặt",
      category: "write",
      group: "translation",
      sandbox: { dom: true },
      forceManualReview: true,
      description:
        `Chỉnh sửa nội dung các dòng lời thoại đang nằm trong hàng chờ Chưa đặt theo lineId ổn định (tối đa ${UNPLACED_EDIT_LIMIT} dòng/lượt), giữ nguyên nguồn gốc và thứ tự.`,
      parameters: {
        type: "object",
        properties: {
          pageIndex: pageIndexSchema,
          updates: {
            type: "array",
            minItems: 1,
            maxItems: UNPLACED_EDIT_LIMIT,
            items: {
              type: "object",
              properties: {
                lineId: { type: "string", minLength: 1 },
                text: { type: "string", minLength: 1 },
              },
              required: ["lineId", "text"],
              additionalProperties: false,
            },
          },
        },
        required: ["updates"],
        additionalProperties: false,
      },
      async run(args) {
        const { page, index } = resolvePage(args?.pageIndex)
        if (!page) throw new Error("Không tìm thấy trang chứa hàng chờ lời thoại.")
        const pageIndex = index + 1
        const queue = page.unplaced ?? []
        const seen = new Set()
        const resolved = []
        for (const item of args.updates) {
          if (seen.has(item.lineId)) throw new Error(`Trùng lineId "${item.lineId}" trong cùng yêu cầu.`)
          seen.add(item.lineId)
          const idx = queue.findIndex((line) => line?.id === item.lineId)
          if (idx < 0) throw new Error(`Không tìm thấy dòng chờ đặt với lineId "${item.lineId}" ở trang ${pageIndex}.`)
          const nextText = String(item.text ?? "").trim()
          if (!nextText) throw new Error(`Nội dung mới của "${item.lineId}" không được rỗng.`)
          resolved.push({ idx, lineId: item.lineId, before: queue[idx].text, after: nextText })
        }
        commitLiveForm?.()
        checkpoint()
        for (const entry of resolved) {
          queue[entry.idx] = { ...queue[entry.idx], text: entry.after }
        }
        render()
        return {
          summary: `Đã cập nhật ${resolved.length} dòng lời thoại chờ đặt trên Tr.${pageIndex}`,
          data: { pageIndex, updated: resolved.length, items: resolved.map(({ lineId, before, after }) => ({ lineId, before, after })) },
        }
      },
    },

    // --- P1.12: compare_page_versions ---
    {
      name: "compare_page_versions",
      title: "So sánh phiên bản trang",
      category: "read",
      group: "inspect",
      isConcurrencySafe: true,
      sandbox: { dom: true },
      description:
        "So sánh trạng thái trang giữa bản gốc trước xử lý (original), bản hiện tại (current) và bản đề xuất đang duyệt (draft). Trả về khác biệt có cấu trúc và tùy chọn ảnh so sánh ghép đôi.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: pageIndexSchema,
          left: { type: "string", enum: ["original", "current"], description: "Bản bên trái (mặc định current)." },
          right: { type: "string", enum: ["current", "draft"], description: "Bản bên phải (mặc định draft)." },
          includeImage: { type: "boolean", description: "Đính kèm ảnh ghép cạnh nhau để quan sát trực quan (mặc định false)." },
          maxDim: { type: "integer", minimum: REGION_MIN_DIM, maximum: REGION_MAX_DIM },
        },
        additionalProperties: false,
      },
      async run(args) {
        const { page, index } = resolvePage(args?.pageIndex)
        if (!page) throw new Error("Không tìm thấy trang để so sánh.")
        const pageIndex = index + 1
        const leftKind = args?.left ?? "current"
        const rightKind = args?.right ?? "draft"
        const review = getReviewState?.()
        const baselinePage = review?.baselinePages?.find((p) => p.id === page.id) ?? page
        const draftPage = review?.workingPages?.find((p) => p.id === page.id) ?? page
        const originalAvailable = Boolean(page.originalImage?.naturalWidth)
        if (leftKind === "original" && !originalAvailable) {
          throw new Error("Trang hiện không có ảnh gốc (originalImage) trong phiên này để so sánh.")
        }
        const stagedDiffs = diffPages([baselinePage], [draftPage])
        const byCategory = {}
        for (const change of stagedDiffs) {
          const cat = changeCategory(change)
          byCategory[cat] = (byCategory[cat] ?? 0) + 1
        }
        const data = {
          pageIndex,
          pageName: page.name,
          left: leftKind,
          right: rightKind,
          originalAvailable,
          stagedChangeCount: stagedDiffs.length,
          byCategory,
          changes: stagedDiffs.slice(0, 20).map((change) => describeChange(change)),
        }
        if (!args?.includeImage) {
          return {
            summary: `So sánh ${leftKind} ↔ ${rightKind} (Tr.${pageIndex}): ${stagedDiffs.length} thay đổi đang chờ duyệt`,
            data,
          }
        }
        const maxDim = clamp(Math.round(Number(args?.maxDim) || 1024), REGION_MIN_DIM, REGION_MAX_DIM)
        const leftCanvas = renderSourceCanvas(leftKind === "original" ? page : baselinePage, leftKind, { drawPageFn, maxDim: Math.floor(maxDim / 2) })
        const rightCanvas = renderSourceCanvas(rightKind === "draft" ? draftPage : baselinePage, rightKind, { drawPageFn, maxDim: Math.floor(maxDim / 2) })
        try {
          const gap = 8
          const halfMax = Math.max(128, Math.floor((maxDim - gap) / 2))
          const scale = Math.min(1, halfMax / Math.max(leftCanvas.width, rightCanvas.width, 1), maxDim / Math.max(leftCanvas.height, rightCanvas.height, 1))
          const w = Math.max(1, Math.round(leftCanvas.width * scale))
          const h = Math.max(1, Math.round(leftCanvas.height * scale))
          const combined = document.createElement("canvas")
          combined.width = w * 2 + gap
          combined.height = h
          const ctx = combined.getContext("2d")
          ctx.drawImage(leftCanvas, 0, 0, w, h)
          ctx.drawImage(rightCanvas, w + gap, 0, w, h)
          const attachment = encodeCanvasJpeg(combined)
          combined.width = combined.height = 0
          return {
            summary: `Ảnh so sánh ${leftKind} ↔ ${rightKind} (Tr.${pageIndex}) · ${stagedDiffs.length} thay đổi`,
            data: { ...data, width: attachment.width, height: attachment.height },
            attachment: { mimeType: attachment.mimeType, base64: attachment.base64 },
          }
        } finally {
          leftCanvas.width = leftCanvas.height = 0
          rightCanvas.width = rightCanvas.height = 0
        }
      },
    },

    // --- P1.13: inspect_cleanup_quality ---
    {
      name: "inspect_cleanup_quality",
      title: "Kiểm tra chất lượng xóa chữ",
      category: "read",
      group: "cleanup",
      isConcurrencySafe: true,
      sandbox: { dom: true },
      description:
        "Rà vùng xóa chữ (cleanup) và nét retouch trên trang: báo khung bật xóa chữ nhưng chưa cố định vùng mẫu, vùng xóa bị chồng khung khác, chênh lệch sáng biên và độ lệch chuẩn nội vùng (chỉ số hình học/tín hiệu thực tế, không giả lập độ chính xác OCR).",
      parameters: {
        type: "object",
        properties: {
          pageIndex: pageIndexSchema,
          includePreview: { type: "boolean", description: "Đính kèm ảnh lớp nền đã xóa chữ (ẩn lớp chữ) để quan sát tàn dư chữ gốc." },
        },
        additionalProperties: false,
      },
      async run(args) {
        const { page, index } = resolvePage(args?.pageIndex)
        if (!page) throw new Error("Không tìm thấy trang để kiểm tra vùng xóa chữ.")
        const pageIndex = index + 1
        const allCleanupBoxes = (page.boxes ?? []).filter((box) => box.cleanup)
        const cleanupBoxes = allCleanupBoxes.slice(0, 256)
        const truncatedCleanupCount = Math.max(0, allCleanupBoxes.length - cleanupBoxes.length)
        const retouchStrokes = (page.retouchStrokes ?? []).filter((stroke) => stroke?.hidden !== true)
        const findings = []
        let cleanupCanvas = null
        if (page.image?.naturalWidth && page.image?.naturalHeight && typeof document !== "undefined") {
          try {
            cleanupCanvas = document.createElement("canvas")
            await drawPageFn(cleanupCanvas, page, { showCleanup: true, showText: false })
          } catch {
            cleanupCanvas = null
          }
        }
        try {
          let batchMetricsById = null
          let incompleteCleanup = truncatedCleanupCount > 0
          if (cleanupCanvas && cleanupBoxes.length) {
            try {
              const imageData = cleanupCanvas.getContext("2d").getImageData(0, 0, cleanupCanvas.width, cleanupCanvas.height)
              const rois = cleanupBoxes.map((b) => {
                const r = b.cleanupRect ?? cleanupRectangle(b)
                return { id: b.id, x: r.x, y: r.y, w: r.w, h: r.h, space: "normalized" }
              })
              const cacheDescriptor = pixelCache
                ? {
                    projectId: state.projectId ?? "",
                    pageId: page.id,
                    revision: getProjectRevision(),
                    kind: "qa",
                    paramsHash: `${cleanupCanvas.width}x${cleanupCanvas.height}:${rois.map((r) => `${r.id}:${r.x.toFixed(3)},${r.y.toFixed(3)},${r.w.toFixed(3)},${r.h.toFixed(3)}`).join("|")}`,
                  }
                : null
              let qa = cacheDescriptor ? pixelCache.get(cacheDescriptor) : null
              if (!qa) {
                qa = await computeQaPixelMetricsAsync(imageData.data, cleanupCanvas.width, cleanupCanvas.height, rois)
                if (cacheDescriptor) pixelCache.set(cacheDescriptor, qa, rois.length * 192)
              }
              batchMetricsById = new Map(qa.metrics.map((m) => [m.id, m]))
              incompleteCleanup = incompleteCleanup || qa.aggregate.incompleteRois > 0
            } catch {
              incompleteCleanup = true
            }
          } else if (cleanupBoxes.length) {
            incompleteCleanup = true
          }
          for (const box of cleanupBoxes) {
            const rect = box.cleanupRect ?? cleanupRectangle(box)
            const notes = []
            let severity = "info"
            if (!box.cleanupRect && !box.originalBox) {
              notes.push("Chưa cố định vùng mẫu cleanupRect/originalBox (dịch chuyển khung có thể làm lệch vùng xóa).")
              severity = "warning"
            }
            const overlapping = (page.boxes ?? []).filter((other) => other.id !== box.id && rectIntersectionArea(rect, other) > 1e-4)
            if (overlapping.length) {
              notes.push(`Vùng xóa chữ chạm vào ${overlapping.length} khung thoại khác.`)
              severity = "warning"
            }
            const batchMetric = batchMetricsById?.get(box.id) ?? null
            const signal = batchMetric
              ? {
                  borderDelta: batchMetric.borderDelta,
                  interiorStdDev: batchMetric.interiorStdDev,
                  edgeResidual: batchMetric.edgeResidual,
                  tonalMismatch: batchMetric.tonalMismatch,
                  screentoneScore: batchMetric.screentoneScore,
                  confidence: batchMetric.confidence,
                  incomplete: batchMetric.incomplete,
                  seamFlag: Boolean(batchMetric.seamFlag),
                  residueFlag: Boolean(batchMetric.residueFlag),
                }
              : cleanupCanvas ? measureMaskBorderContrast(cleanupCanvas, rect) : null
            if (signal && (signal.seamFlag || signal.borderDelta >= 28)) {
              notes.push(`Chênh sáng biên vùng xóa cao (${signal.borderDelta}) — nên kiểm tra vết nối hoặc tăng feather.`)
              severity = "warning"
            }
            if (signal && (signal.residueFlag || signal.interiorStdDev >= 36)) {
              notes.push(`Độ biến thiên sáng trong vùng xóa cao (σ=${signal.interiorStdDev}) — có thể còn nét gốc hoặc nền phức tạp cần inpaint.`)
              severity = "warning"
            }
            if (notes.length || signal) {
              findings.push({
                boxId: box.id,
                textPreview: truncateSafe(box.text, 28),
                mode: box.cleanupMode ?? "auto",
                featherPx: box.cleanupFeather ?? 0,
                expandPx: box.cleanupExpand ?? 0,
                anchored: Boolean(box.cleanupRect || box.originalBox),
                severity,
                ...(signal && { signal }),
                notes,
              })
            }
          }
          const warnCount = findings.filter((f) => f.severity === "warning").length
          const data = {
            pageIndex,
            pageName: page.name,
            cleanupBoxCount: allCleanupBoxes.length,
            truncatedCleanupCount,
            retouchStrokeCount: retouchStrokes.length,
            warningCount: warnCount,
            incompleteCleanup,
            findings,
          }
          if (args?.includePreview && cleanupCanvas) {
            const scale = Math.min(1, 1024 / Math.max(cleanupCanvas.width, cleanupCanvas.height, 1))
            const out = document.createElement("canvas")
            out.width = Math.max(1, Math.round(cleanupCanvas.width * scale))
            out.height = Math.max(1, Math.round(cleanupCanvas.height * scale))
            out.getContext("2d").drawImage(cleanupCanvas, 0, 0, out.width, out.height)
            const attachment = encodeCanvasJpeg(out)
            out.width = out.height = 0
            return {
              summary: `Xóa chữ Tr.${pageIndex}: ${cleanupBoxes.length} vùng xóa, ${retouchStrokes.length} nét retouch, ${warnCount} lưu ý`,
              data,
              attachment: { mimeType: attachment.mimeType, base64: attachment.base64 },
            }
          }
          return {
            summary: `Xóa chữ Tr.${pageIndex}: ${cleanupBoxes.length} vùng xóa, ${retouchStrokes.length} nét retouch, ${warnCount} lưu ý`,
            data,
          }
        } finally {
          if (cleanupCanvas) cleanupCanvas.width = cleanupCanvas.height = 0
        }
      },
    },

    // --- P1.14: preview_changes ---
    {
      name: "preview_changes",
      title: "Xem trước thay đổi đang đề xuất",
      category: "read",
      group: "inspect",
      isConcurrencySafe: true,
      sandbox: { dom: true },
      description:
        "Kiểm tra danh sách thay đổi đang dàn dựng trong phiên duyệt (gom theo trang và danh mục, kèm cờ xung đột/cần xác nhận) và tùy chọn ảnh dựng trước của trang mà không ghi vào dự án thật.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: pageIndexSchema,
          includeImage: { type: "boolean", description: "Đính kèm ảnh xem trước bản đề xuất của trang (mặc định false)." },
        },
        additionalProperties: false,
      },
      async run(args) {
        const review = getReviewState?.()
        const changes = review?.changes ?? []
        const hasPageIndex = args?.pageIndex !== undefined && args?.pageIndex !== null
        const target = hasPageIndex ? resolvePage(args.pageIndex) : null
        // An explicit pageIndex that resolves to no page must not silently fall back to
        // returning every staged change (wrong-page data); fail like the sibling tools do.
        // Explicit null/undefined check so pageIndex: 0 cannot slip through truthiness.
        if (hasPageIndex && !target?.page) throw new Error("Không tìm thấy trang để xem trước thay đổi.")
        const filtered = target?.page
          ? changes.filter((change) => change.pageId === target.page.id)
          : changes
        const byPage = groupChangesByPage(filtered).map((group) => ({
          key: group.key,
          pageIndex: group.pageIndex,
          pageName: group.pageName,
          count: group.changes.length,
          items: group.changes.slice(0, 15).map((change) => ({
            id: change.id,
            kind: change.kind,
            category: changeCategory(change),
            status: change.status,
            blocked: Boolean(change.blocked),
            description: describeChange(change),
          })),
        }))
        const byCategory = {}
        for (const change of filtered) {
          const cat = changeCategory(change)
          byCategory[cat] = (byCategory[cat] ?? 0) + 1
        }
        const confirmation = reviewNeedsConfirmation(filtered)
        const data = {
          activeReview: Boolean(review?.active),
          totalChanges: filtered.length,
          needsConfirmation: confirmation.required,
          byCategory,
          groups: byPage,
        }
        if (!args?.includeImage) {
          return {
            summary: filtered.length
              ? `Đang có ${filtered.length} thay đổi chờ duyệt (${byPage.length} nhóm)`
              : "Hiện chưa có thay đổi nào đang chờ duyệt.",
            data,
          }
        }
        const previewPage = target?.page ?? selectedPage?.() ?? state.pages[0]
        if (!previewPage) throw new Error("Không có trang nào để dựng ảnh xem trước.")
        const draftPage = review?.workingPages?.find((p) => p.id === previewPage.id) ?? previewPage
        const fullCanvas = renderSourceCanvas(draftPage, "draft", { drawPageFn, maxDim: 1024 })
        try {
          const scale = Math.min(1, 1024 / Math.max(fullCanvas.width, fullCanvas.height, 1))
          const out = document.createElement("canvas")
          out.width = Math.max(1, Math.round(fullCanvas.width * scale))
          out.height = Math.max(1, Math.round(fullCanvas.height * scale))
          out.getContext("2d").drawImage(fullCanvas, 0, 0, out.width, out.height)
          const attachment = encodeCanvasJpeg(out)
          out.width = out.height = 0
          return {
            summary: `Xem trước bản đề xuất Tr.${state.pages.indexOf(previewPage) + 1} · ${filtered.length} thay đổi`,
            data: { ...data, width: attachment.width, height: attachment.height },
            attachment: { mimeType: attachment.mimeType, base64: attachment.base64 },
          }
        } finally {
          fullCanvas.width = fullCanvas.height = 0
        }
      },
    },
  ]
}
