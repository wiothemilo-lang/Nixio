import { orderBubbleRectangles } from "./bubble.js"
import { clamp, drawLetteringPreview } from "./canvas.js"
import { layerLocked, layerOpacity, layerVisible, pageLayers } from "./layers.js"
import { toRectangle } from "./placement.js"
import { pageShiftLimits } from "./tools.js"
import { truncateSafe } from "./web-search.js"

const pageIndex = { type: "integer", description: "Số trang từ 1. Mặc định trang đang mở." }
const coordinate = { type: "number", minimum: 0, maximum: 1 }
const unitPoint = (...values) => values.every(value => Number.isFinite(value) && value >= 0 && value <= 1)
const textLayer = page => pageLayers(page).find(layer => layer.kind === "text")
const layoutBoxLimit = 24
const queuedDialogueLimit = 12

function letteringRectangle({ x, y, w, h }) {
  if (!unitPoint(x, y, w, h) || w < .03 || h < .03 || x + w > 1 + 1e-9 || y + h > 1 + 1e-9) {
    throw new Error("INVALID_LETTERING_RECTANGLE")
  }
  // Round the edges together at the same precision the review stores, so a box at the edge
  // stays inside the page even when both its offset and width land between grid points.
  return toRectangle([x, y, x + w, y + h].map(value => Math.round(value * 1000)))
}

function visibleTextLayer(page) {
  const layer = textLayer(page)
  return layer && layerVisible(layer) && layerOpacity(layer) > 0 ? layer : null
}

function findCanvasBox(page, x, y, aspect) {
  if (!visibleTextLayer(page)) return null
  return page.boxes.findLast(box => {
    const angle = (box.rotation ?? 0) * Math.PI / 180
    const dx = (x - box.x - box.w / 2) * aspect
    const dy = y - box.y - box.h / 2
    const localX = dx * Math.cos(angle) + dy * Math.sin(angle)
    const localY = dy * Math.cos(angle) - dx * Math.sin(angle)
    return Math.abs(localX) <= box.w * aspect / 2 && Math.abs(localY) <= box.h / 2
  }) ?? null
}

function dragAxis(start, delta, min, max) {
  // Review stores geometry to three decimals. Round inside the allowed interval so applying
  // the proposal cannot push a box off the page by rounding up at an edge.
  if (!delta) return start
  const low = Math.ceil((start + min) * 1000 - 1e-9)
  const high = Math.floor((start + max) * 1000 + 1e-9)
  return low <= high ? clamp(Math.round((start + delta) * 1000), low, high) / 1000 : start
}

export function canvasAndLayoutTools({ resolvePage, direction, makeBox, autoFitBox, textOverflows, draft }) {
  function pageTarget(index) {
    if (index != null && (!Number.isSafeInteger(index) || index < 1)) throw new Error("INVALID_PAGE_INDEX")
    const resolved = resolvePage(index)
    if (!resolved.page) throw new Error("CANVAS_PAGE_UNAVAILABLE")
    return resolved
  }

  function target(index) {
    const resolved = pageTarget(index)
    const image = resolved.page.image
    if (!image?.naturalWidth || !image.naturalHeight) throw new Error("CANVAS_PAGE_UNAVAILABLE")
    return { ...resolved, aspect: image.naturalWidth / image.naturalHeight }
  }

  function requireDraft(page, visible = false) {
    if (!draft) throw new Error("CANVAS_REVIEW_REQUIRED")
    const layer = visible ? visibleTextLayer(page) : textLayer(page)
    if (!layer || layerLocked(layer)) throw new Error("CANVAS_TEXT_LAYER_UNAVAILABLE")
  }

  return [
    {
      name: "list_dialogue_order",
      category: "read",
      group: "layout",
      isConcurrencySafe: true,
      description: "Đọc thứ tự thoại gợi ý theo vị trí, hướng đọc dự án và hình học panel nếu trang có bố cục truyện. Kết quả phân trang 24 khung/lần. Không đổi thứ tự lưu hoặc thứ tự lớp.",
      parameters: {
        type: "object",
        properties: { pageIndex, offset: { type: "integer", minimum: 0 } },
        additionalProperties: false,
      },
      async run({ pageIndex, offset = 0 }) {
        const { page, index } = target(pageIndex)
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("INVALID_DIALOGUE_OFFSET")
        const readingDirection = direction() === "ltr" ? "ltr" : "rtl"
        const ordered = orderBubbleRectangles([...page.boxes], readingDirection)
        const boxes = ordered.slice(offset, offset + layoutBoxLimit).map(({ id, text, x, y, w, h }, i) => ({
          order: offset + i + 1, id, text: String(text ?? "").slice(0, 240), x, y, w, h,
        }))
        const layout = page.comicLayout
        const panels = layout?.panels.map(({ x, y, width, height }, i) => ({
          index: i + 1, x: x / layout.width, y: y / layout.height, w: width / layout.width, h: height / layout.height,
        })) ?? []
        return {
          summary: `Trang ${index + 1} · ${boxes.length} khung`,
          data: { pageIndex: index + 1, direction: readingDirection, panels, boxes, nextOffset: offset + boxes.length < ordered.length ? offset + boxes.length : null },
        }
      },
    },
    {
      name: "fit_dialogue_boxes",
      category: "write",
      sandbox: { dom: true },
      description: "Đề xuất thu nhỏ chữ chỉ ở các khung thoại đang tràn trong danh sách, tối đa 24. Giữ cỡ đang vừa, bỏ qua khung không thể vừa ở cỡ tối thiểu (mặc định 12 px) và báo lại. Không đổi nội dung hoặc hình học.",
      parameters: {
        type: "object",
        properties: { pageIndex, boxIds: { type: "array", items: { type: "string" } }, minSize: { type: "integer", minimum: 8, maximum: 400 } },
        required: ["boxIds"],
        additionalProperties: false,
      },
      async run({ pageIndex, boxIds, minSize = 12 }) {
        const { page, index } = target(pageIndex)
        requireDraft(page)
        if (!Array.isArray(boxIds) || !boxIds.length || boxIds.length > layoutBoxLimit ||
            !boxIds.every(id => typeof id === "string" && id) ||
            !Number.isInteger(minSize) || minSize < 8 || minSize > 400) throw new Error("INVALID_DIALOGUE_FIT_OPTIONS")
        const boxes = [...new Set(boxIds)].map(id => page.boxes.find(box => box.id === id))
        if (boxes.some(box => !box)) throw new Error("DIALOGUE_BOX_NOT_FOUND_ON_PAGE")
        const changes = [], needsReview = []
        for (const box of boxes) {
          if (!box.text?.trim() || !textOverflows(page, box)) continue
          const size = Math.min(box.size, autoFitBox(page, box))
          if (size < minSize || size >= box.size || textOverflows(page, { ...box, size })) {
            needsReview.push(box.id)
            continue
          }
          changes.push({ id: box.id, from: box.size, to: size })
          box.size = size
        }
        return {
          summary: `Trang ${index + 1} · ${changes.length} khung chỉnh cỡ, ${needsReview.length} khung cần xem lại`,
          data: { pageIndex: index + 1, changes, needsReview },
        }
      },
    },
    {
      name: "inspect_canvas",
      category: "read",
      sandbox: { dom: true },
      isConcurrencySafe: true,
      description: "Computer use trong Nixio: xem ảnh trang với dàn chữ hiện tại hoặc bản nháp. Trả ảnh thu nhỏ và, nếu có x/y (0..1), ID khung trên cùng tại điểm đó. Ảnh gồm scan đang dùng và lớp chữ, không vẽ nét cọ hoặc bản vá xóa chữ.",
      parameters: {
        type: "object",
        properties: { pageIndex, x: coordinate, y: coordinate },
        additionalProperties: false,
      },
      async run({ pageIndex, x, y }) {
        const { page, index, aspect } = target(pageIndex)
        const point = x !== undefined || y !== undefined
        if (point && !unitPoint(x, y)) throw new Error("INVALID_CANVAS_POINT")
        const hit = point ? findCanvasBox(page, x, y, aspect) : null
        const canvas = document.createElement("canvas")
        drawLetteringPreview(canvas, page, 1024)
        const encoded = canvas.toDataURL("image/jpeg", .82)
        if (!encoded.startsWith("data:image/jpeg;base64,")) throw new Error("CANVAS_CAPTURE_FAILED")
        return {
          summary: `Ảnh xem trước dàn chữ trang ${index + 1}`,
          data: { pageIndex: index + 1, width: canvas.width, height: canvas.height, ...(point && { hitBoxId: hit?.id ?? null }) },
          attachment: { mimeType: "image/jpeg", base64: encoded.split(",", 2)[1] },
        }
      },
    },
    {
      name: "canvas_drag_box",
      category: "write",
      group: "layout",
      forceManualReview: true,
      sandbox: { dom: true },
      description: "Computer use trong canvas Nixio: dùng inspect_canvas để xác nhận ID khung ở điểm bắt đầu, sau đó đề xuất kéo khung tới điểm kết thúc bằng tọa độ 0..1. Chỉ chạy trên bản nháp; giữ khung trong trang và giữ nguyên vùng xóa chữ đã cố định.",
      parameters: {
        type: "object",
        properties: { pageIndex, boxId: { type: "string" }, fromX: coordinate, fromY: coordinate, toX: coordinate, toY: coordinate },
        required: ["boxId", "fromX", "fromY", "toX", "toY"],
        additionalProperties: false,
      },
      async run({ pageIndex, boxId, fromX, fromY, toX, toY }) {
        const { page, index, aspect } = target(pageIndex)
        requireDraft(page, true)
        if (!unitPoint(fromX, fromY, toX, toY)) throw new Error("INVALID_CANVAS_POINT")
        const box = findCanvasBox(page, fromX, fromY, aspect)
        if (!box || box.id !== boxId) throw new Error("CANVAS_BOX_CHANGED")
        if (box.cleanup && !box.cleanupRect && !box.originalBox) throw new Error("CANVAS_CLEANUP_ANCHOR_REQUIRED")
        const limits = pageShiftLimits(box, { rotation: box.rotation, aspect })
        box.x = dragAxis(box.x, toX - fromX, limits.minDx, limits.maxDx)
        box.y = dragAxis(box.y, toY - fromY, limits.minDy, limits.maxDy)
        return {
          summary: `Đề xuất kéo khung trên trang ${index + 1}`,
          data: { pageIndex: index + 1, id: box.id, x: box.x, y: box.y },
        }
      },
    },
    {
      name: "list_unplaced_dialogue",
      category: "read",
      group: "translation",
      isConcurrencySafe: true,
      description: "Đọc các câu trong hàng Chưa đặt của một trang, tối đa 12 câu mỗi lượt. Trả ID, lời thoại, câu nguồn và tọa độ nguồn x/y/w/h (0..1) nếu có. Dùng ID khi gọi place_unplaced_dialogue.",
      parameters: {
        type: "object",
        properties: { pageIndex, offset: { type: "integer", minimum: 0 } },
        additionalProperties: false,
      },
      async run({ pageIndex, offset = 0 }) {
        const { page, index } = pageTarget(pageIndex)
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("INVALID_DIALOGUE_OFFSET")
        const queue = page.unplaced ?? []
        const lines = queue.slice(offset, offset + queuedDialogueLimit).map(({ id, text, source, box }) => ({
          id, text: truncateSafe(text, 500), source: source == null ? null : truncateSafe(source, 500),
          sourceRectangle: box ? toRectangle(box) : null,
        }))
        const end = offset + lines.length
        return {
          summary: `Trang ${index + 1} · ${lines.length}/${queue.length} câu chưa đặt`,
          data: { pageIndex: index + 1, lines, total: queue.length, nextOffset: end < queue.length ? end : null },
        }
      },
    },
    {
      name: "place_unplaced_dialogue",
      category: "write",
      group: "lettering",
      forceManualReview: true,
      sandbox: { dom: true },
      description: "Đề xuất dàn tối đa 12 câu Chưa đặt lên một trang. Dùng list_unplaced_dialogue lấy ID và inspect_canvas kiểm tra vị trí. Mỗi câu trở thành một khung tại hình chữ nhật x/y/w/h (0..1), chỉ rời hàng chờ khi người dùng duyệt. Câu dài được khớp cỡ chữ tối thiểu 12 px hoặc đánh dấu cần xem lại.",
      parameters: {
        type: "object",
        properties: {
          pageIndex,
          placements: {
            type: "array", minItems: 1, maxItems: queuedDialogueLimit,
            items: {
              type: "object",
              properties: { lineId: { type: "string" }, x: coordinate, y: coordinate, w: coordinate, h: coordinate },
              required: ["lineId", "x", "y", "w", "h"],
              additionalProperties: false,
            },
          },
        },
        required: ["placements"],
        additionalProperties: false,
      },
      async run({ pageIndex, placements }) {
        const { page, index } = target(pageIndex)
        requireDraft(page, true)
        if (!Array.isArray(placements) || !placements.length || placements.length > queuedDialogueLimit) {
          throw new Error("INVALID_LETTERING_BATCH")
        }
        const queue = page.unplaced ?? []
        const used = new Set()
        const boxes = placements.map(placement => {
          if (typeof placement?.lineId !== "string" || !placement.lineId || used.has(placement.lineId)) throw new Error("INVALID_LETTERING_LINE_ID")
          const rectangle = letteringRectangle(placement)
          const matches = queue.filter(line => line.id === placement.lineId)
          if (matches.length !== 1 || !matches[0].text?.trim()) throw new Error("LETTERING_LINE_UNAVAILABLE")
          const line = matches[0]
          used.add(line.id)
          const box = makeBox(page, rectangle, line.text)
          if (line.box) box.originalBox = toRectangle(line.box)
          if (textOverflows(page, box)) box.size = Math.min(box.size, Math.max(12, autoFitBox(page, box)))
          // Draft-only link lets review transfer the matching queue entry and add this box together.
          return { ...box, queuedDialogue: line }
        })
        const needsReview = boxes.filter(box => textOverflows(page, box)).map(box => box.id)
        page.boxes.push(...boxes)
        page.unplaced = queue.filter(line => !used.has(line.id))
        return {
          summary: `Trang ${index + 1} · ${boxes.length} câu đề xuất đặt, ${needsReview.length} khung cần xem lại`,
          data: { pageIndex: index + 1, placements: boxes.map(box => ({ lineId: box.queuedDialogue.id, boxId: box.id })), needsReview },
          modelText: needsReview.length ? `Khung còn tràn ở cỡ tối thiểu: ${needsReview.join(", ")}.` : "",
        }
      },
    },
  ]
}
