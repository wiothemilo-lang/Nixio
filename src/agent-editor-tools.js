import { seriesContext } from "./series.js"
import { clamp } from "./canvas.js"
import { cleanupRectangle } from "./cleanup.js"
import {
  addLayer,
  addStroke,
  cleanLayerName,
  ensurePageLayers,
  layerLimit,
  layerLocked,
  layerNameLimit,
  layerOpacity,
  layerVisible,
  moveLayer,
  pageLayers,
  removeLayer,
  setLayerLocked,
  strokeLayer,
  strokeTarget,
  strokeVisible,
} from "./layers.js"
import { overlapScore, toCoordinates, toRectangle } from "./placement.js"
import { validateRetouchStroke } from "./retouch.js"
import { truncateSafe } from "./web-search.js"

// Editor document, layer and retouch descriptors close over the catalog's active context (live or draft),
// while host hooks (OCR, review undo) and outer callbacks are injected explicitly by createCatalog.
export function editorTools({
  state,
  selectedPage,
  selectedIndex,
  commitLiveForm,
  checkpoint,
  render,
  readTranslationSettings,
  draft,
  liveActivity,
  qaReview,
  readEditorHistory,
  detectBubblesFn,
  autoFitBoxFn,
  textOverflowsFn,
  runOcr,
  undoLastAiApply,
  resolvePage,
  regionPath,
  regionPointLimit,
}) {
  return [
    {
      name: "get_project_state",
      category: "read",
      isConcurrencySafe: true,
      timeoutMs: 8000,
      description: "Xem tổng quan dự án hiện tại: số trang, tên các trang, trang đang mở, ngôn ngữ dịch, ghi chú và bảng thuật ngữ.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async run(args, { signal } = {}) {
        signal?.throwIfAborted()
        if (Object.keys(args).length) return { ok: false, code: "BAD_ARGS", error: "get_project_state takes no parameters" }
        const settings = readTranslationSettings?.() ?? {}
        const currentIdx = selectedIndex()
        const data = {
          production: {
            seriesReference: seriesContext(state.projectId, selectedPage?.(), settings),
            reviewedFindings: qaReview?.size || 0,
            activeTranslation: Boolean(liveActivity.translating),
            exporting: Boolean(liveActivity.exporting),
          },
          pageCount: state.pages.length,
          currentPageIndex: currentIdx >= 0 ? currentIdx + 1 : null,
          currentPageName: currentIdx >= 0 ? state.pages[currentIdx].name : null,
          pages: state.pages.map((p, i) => ({
            pageIndex: i + 1,
            name: p.name,
            boxCount: p.boxes.length,
            unplacedCount: p.unplaced?.length ?? 0,
            translationState: p.translationJob?.state ?? "none",
          })),
          queueCount: state.queue.length,
          sourceLanguage: settings.source ?? "",
          targetLanguage: settings.target ?? "",
          direction: settings.direction ?? "rtl",
          notes: settings.notes ?? "",
          glossary: settings.glossary ?? "",
        }
        return {
          summary: `${data.pageCount} trang, đang mở trang ${data.currentPageIndex ?? "—"}`,
          data,
        }
      },
    },
    {
      name: "inspect_editor_state",
      category: "read",
      isConcurrencySafe: true,
      description: "Read bounded canvas, selection, layer, cleanup-mask and retouch metadata. No pixels, files or native handles. A layer with locked: true refuses paint, restyle, reorder and deletion until update_layer unlocks it.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", description: "1-based page number; defaults to the active page." },
        },
        additionalProperties: false,
      },
      async run(args) {
        if (args?.pageIndex !== undefined && (!Number.isInteger(args.pageIndex) || args.pageIndex < 1)) {
          throw new Error("INVALID_EDITOR_PAGE")
        }
        if (Object.keys(args ?? {}).some((key) => key !== "pageIndex")) throw new Error("INVALID_EDITOR_ARGUMENT")
        const { page, index } = resolvePage(state, selectedPage, args?.pageIndex)
        if (!page) throw new Error("EDITOR_PAGE_UNAVAILABLE")
        const region = ({ x, y, w, h }) => ({ x, y, w, h })
        const selectedIds = new Set(state.selectedBoxIds ?? [])
        if (state.boxId) selectedIds.add(state.boxId)
        const selected = page.id === selectedPage()?.id ? page.boxes.filter((box) => selectedIds.has(box.id)) : []
        const cleanup = page.boxes.filter((box) => box.cleanup || box.cleanupStrokes?.length)
        const strokes = page.retouchStrokes ?? []
        const counts = { paint: 0, clone: 0, inpaint: 0, erase: 0 }
        const byLayer = new Map()
        for (const stroke of strokes) {
          if (Object.hasOwn(counts, stroke.mode)) counts[stroke.mode]++
          const id = strokeLayer(page, stroke)?.id
          byLayer.set(id, (byLayer.get(id) ?? 0) + 1)
        }
        const layers = pageLayers(page).slice(0, layerLimit).map((layer, position) => ({
          id: layer.id,
          kind: layer.kind,
          name: truncateSafe(layer.name, 80),
          position: position + 1,
          visible: layerVisible(layer),
          opacity: layerOpacity(layer),
          locked: layerLocked(layer),
          active: layer.id === state.layerId,
          retouchCount: byLayer.get(layer.id) ?? 0,
        }))
        return {
          summary: `Page ${index + 1}: ${layers.length} layers, ${selected.length} selected boxes, ${strokes.length} retouch strokes`,
          data: {
            pageId: page.id,
            pageIndex: index + 1,
            dimensions: { width: page.image?.naturalWidth ?? 0, height: page.image?.naturalHeight ?? 0 },
            originalAvailable: Boolean(page.originalFile && page.originalImage),
            layerLockingSupported: true,
            layers,
            selection: {
              total: selected.length,
              truncated: selected.length > 12,
              boxes: selected.slice(0, 12).map((box) => ({ id: box.id, region: region(box) })),
            },
            cleanup: {
              enabledBoxes: page.boxes.filter((box) => box.cleanup).length,
              total: cleanup.length,
              truncated: cleanup.length > 12,
              boxes: cleanup.slice(0, 12).map((box) => ({
                boxId: box.id,
                enabled: Boolean(box.cleanup),
                mode: box.cleanupMode ?? "auto",
                region: region(cleanupRectangle(box)),
                maskStrokeCount: box.cleanupStrokes?.length ?? 0,
                wandStrokeCount: box.cleanupStrokes?.filter((stroke) => stroke.wand).length ?? 0,
                expandPx: box.cleanupExpand ?? 0,
                featherPx: box.cleanupFeather ?? 0,
              })),
            },
            retouch: { total: strokes.length, visible: strokes.filter(strokeVisible).length, byMode: counts },
          },
        }
      },
    },
    {
      name: "update_layer",
      category: "write",
      sandbox: { dom: true },
      description: "Chỉnh một lớp của trang (ẩn/hiện, độ đục, tên, thứ tự, khóa) theo layerId lấy từ inspect_editor_state. Thứ tự tính từ dưới lên: lớp trên cùng che các lớp dưới. Không tạo hay xóa lớp. Một lớp đã khóa (locked: true) từ chối mọi thay đổi khác cho đến khi được mở khóa bằng locked: false.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", description: "Số trang (1-based). Mặc định trang đang mở." },
          layerId: { type: "string", description: "ID lớp, ví dụ layer-cleanup, layer-retouch, layer-text." },
          visible: { type: "boolean", description: "Hiện (true) hoặc ẩn (false) lớp." },
          opacity: { type: "number", description: "Độ đục 0..1 (1 là đục hoàn toàn)." },
          name: { type: "string", description: `Tên mới (tối đa ${layerNameLimit} ký tự).` },
          move: { type: "string", enum: ["up", "down", "top", "bottom"], description: "Đưa lớp lên/xuống một bậc hoặc lên trên cùng/xuống dưới cùng." },
          locked: { type: "boolean", description: "Khóa (true) hoặc mở khóa (false) lớp. Lớp đã khóa không vẽ vào, không đổi thuộc tính và không xóa được." },
        },
        required: ["layerId"],
        additionalProperties: false,
      },
      async run(args) {
        const { page, index } = resolvePage(state, selectedPage, args?.pageIndex)
        if (!page) throw new Error("Chưa có trang nào để chỉnh lớp.")
        const id = String(args?.layerId ?? "")
        if (!pageLayers(page).some((layer) => layer.id === id)) {
          throw new Error(`Không tìm thấy lớp "${id}" trên trang ${index + 1}. Gọi inspect_editor_state để lấy layerId.`)
        }
        if (args?.locked === undefined && args?.visible === undefined && args?.opacity === undefined && !args?.name && !args?.move) {
          throw new Error("Cần ít nhất một thay đổi: visible, opacity, name, move hoặc locked.")
        }
        // A locked layer refuses everything but being unlocked, the same as in the layer panel.
        if (layerLocked(pageLayers(page).find((layer) => layer.id === id)) && args?.locked !== false) {
          throw new Error(`Lớp "${id}" trên trang ${index + 1} đã khóa. Mở khóa bằng locked: false trước khi đổi thuộc tính khác.`)
        }
        const name = cleanLayerName(args?.name)
        if (typeof args?.name === "string" && !name) throw new Error("Tên lớp không được rỗng.")
        if (args?.opacity !== undefined && !Number.isFinite(args.opacity)) throw new Error("opacity phải là số từ 0 đến 1.")
        // A swap moves both ends, so every layer on the move path must be unlocked — a locked
        // layer keeps its position no matter which path moves its neighbor. Validate the whole
        // path before writing anything so a refused move leaves the stack untouched.
        const stack = pageLayers(page)
        const from = stack.findIndex((item) => item.id === id)
        const to = { up: from + 1, down: from - 1, top: stack.length - 1, bottom: 0 }[args.move] ?? from
        const target = clamp(to, 0, stack.length - 1)
        const step = Math.sign(target - from)
        for (let i = from + step; step !== 0 && i !== target + step; i += step) {
          if (layerLocked(stack[i])) {
            throw new Error(`Lớp "${stack[i].name}" trên trang ${index + 1} đã khóa. Lớp đang khóa giữ nguyên vị trí nên không thể di chuyển qua nó.`)
          }
        }
        commitLiveForm?.()
        checkpoint()
        const layers = ensurePageLayers(page)
        const layer = layers.find((item) => item.id === id)
        if (typeof args.locked === "boolean") setLayerLocked(layer, args.locked)
        if (typeof args.visible === "boolean") layer.visible = args.visible
        if (args.opacity !== undefined) layer.opacity = clamp(args.opacity, 0, 1)
        if (name) layer.name = name
        for (let i = from; i !== target; i += step) moveLayer(page, id, step)
        render()
        return {
          summary: `Trang ${index + 1}: lớp "${layer.name}" ${layerVisible(layer) ? "hiện" : "ẩn"}, độ đục ${Math.round(layerOpacity(layer) * 100)}%, vị trí ${target + 1}/${layers.length}`,
          data: {
            pageIndex: index + 1, id: layer.id, name: layer.name, visible: layerVisible(layer),
            opacity: layerOpacity(layer), locked: layerLocked(layer), position: target + 1, layerCount: layers.length,
          },
        }
      },
    },
    {
      name: "read_edit_history",
      category: "read",
      isConcurrencySafe: true,
      description: "Đọc các thao tác gần nhất trong lịch sử Hoàn tác (nhãn, loại, thời điểm, đã áp dụng hay đang ở nhánh Làm lại). Chỉ đọc: agent không tự hoàn tác; người dùng dùng nút Hoàn tác của từng thẻ duyệt.",
      parameters: {
        type: "object",
        properties: {
          limit: { type: "integer", description: "Số dòng gần nhất (1-20, mặc định 10)." },
        },
        additionalProperties: false,
      },
      async run(args) {
        if (typeof readEditorHistory !== "function") throw new Error("Lịch sử chỉnh sửa không khả dụng trong môi trường này.")
        const limit = clamp(Number.isInteger(args?.limit) ? args.limit : 10, 1, 20)
        const rows = (readEditorHistory() ?? []).slice(-limit).map((row) => ({
          label: truncateSafe(String(row?.label ?? ""), 120),
          kind: String(row?.kind ?? ""),
          at: Number.isFinite(row?.at) ? new Date(row.at).toISOString() : null,
          applied: row?.applied !== false,
        }))
        const applied = rows.filter((row) => row.applied).length
        return {
          summary: `Lịch sử: ${rows.length} thao tác gần nhất (${applied} đã áp dụng, ${rows.length - applied} có thể Làm lại)`,
          data: { entries: rows },
        }
      },
    },
    {
      name: "detect_bubbles",
      category: "read",
      group: "layout",
      isConcurrencySafe: true,
      sandbox: { dom: true },
      timeoutMs: 30000,
      description: "Detect speech balloon regions on a page without changing it. Uses the editor's C# detector on Desktop and its Web fallback. Returns normalized coordinates and overlapping box IDs in reading order. Inspect the image to confirm candidates, then propose create_box/update_box through review; detection does not recognize text.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", minimum: 1 },
          direction: { type: "string", enum: ["rtl", "ltr"] },
        },
        additionalProperties: false,
      },
      async run(args) {
        const { page, index } = resolvePage(state, selectedPage, args?.pageIndex)
        if (!page?.image) throw new Error("No page available for bubble detection.")
        if (args?.direction !== undefined && !["ltr", "rtl"].includes(args.direction)) throw new Error("direction must be ltr or rtl.")
        const projectId = state.projectId
        const image = page.image
        const direction = args?.direction ?? (readTranslationSettings?.().direction === "ltr" ? "ltr" : "rtl")
        let rectangles
        try {
          rectangles = await detectBubblesFn(image, { direction })
        } catch {
          throw new Error("Bubble detection failed.")
        }
        if (state.projectId !== projectId || state.pages[index] !== page || page.image !== image) {
          throw new Error("Page changed during bubble detection; run the tool again.")
        }
        const regions = rectangles.slice(0, 24).map(({ x, y, w, h }) => ({
          region: { x, y, w, h },
          overlapsBoxIds: page.boxes.filter((box) => overlapScore(toCoordinates(box), toCoordinates({ x, y, w, h })) > .5)
            .slice(0, 20).map((box) => box.id),
        }))
        return {
          summary: `Page ${index + 1}: ${regions.length} bubble candidates`,
          data: { pageIndex: index + 1, direction, regions },
        }
      },
    },
    {
      name: "inspect_text_layout",
      category: "read",
      group: "layout",
      isConcurrencySafe: true,
      sandbox: { dom: true },
      description: "Inspect dialogue layout without changing font sizes. Reports empty text, overflow and suggested fitting sizes for overflowing boxes using the same Canvas engine as preview/export. Use update_box or autofit_page to propose reviewed edits. Returns at most 60 boxes per call; offset continues the page.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", minimum: 1 },
          offset: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      },
      async run(args) {
        const { page, index } = resolvePage(state, selectedPage, args?.pageIndex)
        if (!page?.image) throw new Error("No page available for layout inspection.")
        const offset = args?.offset ?? 0
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("offset must be a non-negative safe integer.")
        const boxes = page.boxes.slice(offset, offset + 60).map((box) => {
          const empty = !String(box.text ?? "").trim()
          const overflow = !empty && textOverflowsFn(page, box)
          const suggestedSize = overflow ? autoFitBoxFn(page, box) : box.size
          return {
            id: box.id, size: box.size, empty, overflow, suggestedSize,
            fitsAtSuggestedSize: !empty && (!overflow || !textOverflowsFn(page, { ...box, size: suggestedSize })),
          }
        })
        const nextOffset = offset + boxes.length < page.boxes.length ? offset + boxes.length : null
        return {
          summary: `Page ${index + 1}: inspected ${boxes.length} dialogue boxes`,
          data: { pageIndex: index + 1, total: page.boxes.length, offset, nextOffset, boxes },
        }
      },
    },
    {
      name: "run_ocr",
      category: "read",
      sandbox: { dom: true, host: ["ocr"] },
      timeoutMs: 90000,
      description: "Nhận dạng chữ gốc trên trang bằng OCR cục bộ (Tesseract trong worker C# của bản Desktop), dùng đúng cấu hình ở bảng OCR. Trả về các vùng chữ (tọa độ 0..1), độ tin cậy và khung thoại đang chồng lên nếu có. Chỉ đọc: muốn đặt chữ lên trang thì dùng create_box hoặc update_box để người dùng duyệt.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", description: "Số trang (1-based). Mặc định trang đang mở." },
          boxId: { type: "string", description: "Chỉ đọc vùng của khung này (tùy chọn)." },
          region: {
            type: "object",
            description: "Chỉ đọc vùng chữ nhật chuẩn hóa 0..1 (tùy chọn, không dùng cùng boxId).",
            properties: { x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" } },
            required: ["x", "y", "w", "h"],
          },
          language: { type: "string", description: "Mã ngôn ngữ Tesseract đã cài, ví dụ jpn, jpn_vert, eng. Mặc định theo bảng OCR." },
          layout: { type: "string", enum: ["sparse", "block", "vertical", "auto"], description: "sparse: chữ rải rác; block: một khối; vertical: chữ dọc Nhật; auto: tự động toàn trang." },
        },
        additionalProperties: false,
      },
      async run(args) {
        const { page, index } = resolvePage(state, selectedPage, args?.pageIndex)
        if (!page?.image) throw new Error("Chưa có trang nào để nhận dạng chữ.")
        if (args?.boxId && args?.region) throw new Error("Chỉ dùng một trong boxId hoặc region.")
        let region = null
        if (args?.boxId) {
          const box = page.boxes.find((item) => item.id === args.boxId)
          if (!box) throw new Error(`Không tìm thấy khung ${args.boxId} trên trang ${index + 1}.`)
          const { x, y, w, h } = cleanupRectangle(box)
          region = { x, y, w, h }
        } else if (args?.region) {
          const { x, y, w, h } = args.region
          if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || w < .01 || h < .01 || x + w > 1.0001 || y + h > 1.0001) {
            throw new Error("region phải nằm trong 0..1 và rộng/cao tối thiểu 0.01.")
          }
          region = { x, y, w, h }
        }
        const psm = { sparse: 11, block: 6, vertical: 5, auto: 3 }[args?.layout] ?? null
        let result
        try {
          result = await runOcr({ page, region, language: typeof args?.language === "string" ? args.language : "", psm })
        } catch (error) {
          const reason = {
            OCR_UNAVAILABLE: "OCR cục bộ chỉ có trên bản Desktop khi worker C# và ngôn ngữ Tesseract sẵn sàng.",
            OCR_LANGUAGE_UNAVAILABLE: "Ngôn ngữ OCR này chưa được cài trên máy.",
            OCR_BUSY: "Dự án đang bận với tác vụ khác; thử lại sau.",
          }[error?.message]
          throw new Error(reason ?? "OCR cục bộ thất bại.")
        }
        const lines = (result?.lines ?? []).filter((line) => String(line?.text ?? "").trim())
        const rows = lines.slice(0, 60).map((line) => {
          const overlapping = page.boxes.find((box) => overlapScore(toCoordinates(box), line.box) > .5)
          return {
            text: truncateSafe(String(line.text).trim(), 500),
            region: toRectangle(line.box),
            ...(Number.isFinite(line.confidence) && { confidence: Math.round(line.confidence) }),
            ...(overlapping && { overlapsBoxId: overlapping.id }),
          }
        })
        return {
          summary: `Trang ${index + 1}: OCR (${result?.language ?? ""}) đọc được ${lines.length} vùng chữ`,
          data: { pageIndex: index + 1, language: result?.language ?? "", total: lines.length, truncated: lines.length > rows.length, lines: rows },
        }
      },
    },
    {
      name: "add_retouch_stroke",
      category: "write",
      sandbox: { dom: true },
      description: "Đề xuất một nét retouch trên lớp vẽ tay bằng chính cọ của Nixio: inpaint vá nền (PatchMatch trên Desktop), paint tô màu, erase tẩy nét retouch bên dưới, clone sao chép nền lệch offsetX/offsetY. Truyền points cho đường nét hoặc region để phủ kín một hình chữ nhật. Người dùng xem trước và duyệt trước khi áp dụng.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", description: "Số trang (1-based). Mặc định trang đang mở." },
          mode: { type: "string", enum: ["inpaint", "paint", "erase", "clone"] },
          points: {
            type: "array",
            description: "Các điểm của nét, tọa độ chuẩn hóa 0..1 (tối đa 200).",
            items: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"] },
          },
          region: {
            type: "object",
            description: "Phủ kín hình chữ nhật chuẩn hóa 0..1 thay cho points.",
            properties: { x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" } },
            required: ["x", "y", "w", "h"],
          },
          sizePx: { type: "number", description: "Cỡ cọ theo pixel ảnh (2..400, mặc định 24)." },
          color: { type: "string", description: "Màu #rrggbb, bắt buộc với paint." },
          opacity: { type: "number", description: "Độ đục 0.05..1." },
          offsetX: { type: "number", description: "Clone: độ lệch nguồn theo chiều ngang (-1..1)." },
          offsetY: { type: "number", description: "Clone: độ lệch nguồn theo chiều dọc (-1..1)." },
          seamless: { type: "boolean", description: "Clone: hòa màu Poisson." },
          layerId: { type: "string", description: "Lớp retouch đích; mặc định lớp retouch đầu tiên." },
        },
        required: ["mode"],
        additionalProperties: false,
      },
      async run(args) {
        const { page, index } = resolvePage(state, selectedPage, args?.pageIndex)
        const width = page?.image?.naturalWidth ?? 0
        const height = page?.image?.naturalHeight ?? 0
        if (!width || !height) throw new Error("Chưa có trang nào để vẽ.")
        const minDim = Math.min(width, height)
        const size = clamp(Number.isFinite(args?.sizePx) ? args.sizePx : 24, 2, 400) / minDim
        const points = args?.region ? regionPath(args.region, size * minDim / width, size * minDim / height) : args?.points
        if (args?.region && !points) {
          throw new Error(`region phải nằm trong 0..1 và không quá cao so với cỡ cọ (tối đa ${regionPointLimit / 2} lượt quét); tăng sizePx hoặc chia vùng thành nhiều nét.`)
        }
        if (!Array.isArray(points) || !points.length || points.length > regionPointLimit) {
          throw new Error(`Cần points (1..${regionPointLimit} điểm) hoặc region hợp lệ trong 0..1.`)
        }
        const stroke = validateRetouchStroke({
          mode: args.mode, size, points,
          ...(args.color !== undefined && { color: args.color }),
          ...(args.opacity !== undefined && { opacity: args.opacity }),
          ...(args.offsetX !== undefined && { offsetX: args.offsetX }),
          ...(args.offsetY !== undefined && { offsetY: args.offsetY }),
          ...(args.seamless !== undefined && { seamless: args.seamless }),
        })
        if (!stroke) throw new Error("Nét không hợp lệ: kiểm tra tọa độ 0..1, color #rrggbb cho paint, offsetX/offsetY -1..1 cho clone, opacity 0.05..1.")
        if (args.layerId !== undefined && !pageLayers(page).some((layer) => layer.id === args.layerId && layer.kind === "retouch")) {
          throw new Error(`Không có lớp retouch "${args.layerId}" trên trang ${index + 1}.`)
        }
        // A locked brush layer keeps its strokes; the gesture in the editor refuses the same way.
        if (layerLocked(strokeTarget(page, args.layerId))) {
          throw new Error(`Lớp retouch "${strokeTarget(page, args.layerId).name}" trên trang ${index + 1} đã khóa. Mở khóa bằng update_layer hoặc chọn lớp khác.`)
        }
        commitLiveForm?.()
        checkpoint()
        // The review diff finds a staged stroke by this id; a direct (unreviewed) call never adds it.
        if (draft) stroke.proposalId = `stroke-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`
        if (!addStroke(page, stroke, args.layerId)) throw new Error(`Ngăn xếp lớp đã đủ ${layerLimit} lớp nên không thể thêm lớp vẽ tay.`)
        render()
        return {
          summary: `Trang ${index + 1}: nét ${stroke.mode} ${stroke.points.length} điểm, cỡ ${Math.round(size * minDim)}px trên lớp ${stroke.layerId}`,
          data: { pageIndex: index + 1, mode: stroke.mode, points: stroke.points.length, sizePx: Math.round(size * minDim), layerId: stroke.layerId },
        }
      },
    },
    {
      name: "add_layer",
      category: "write",
      sandbox: { dom: true },
      description: `Đề xuất thêm một lớp mới (retouch cho nét vẽ tay, cleanup, text) vào trang, tối đa ${layerLimit} lớp. Mặc định lớp retouch nằm ngay dưới lớp chữ. Trả về layerId để dùng với add_retouch_stroke.`,
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", description: "Số trang (1-based). Mặc định trang đang mở." },
          kind: { type: "string", enum: ["retouch", "cleanup", "text"] },
          name: { type: "string", description: `Tên lớp (tối đa ${layerNameLimit} ký tự).` },
          position: { type: "integer", description: "Vị trí tính từ dưới lên (1-based). Mặc định: retouch ngay dưới lớp chữ, loại khác trên cùng." },
        },
        required: ["kind"],
        additionalProperties: false,
      },
      async run(args) {
        const { page, index } = resolvePage(state, selectedPage, args?.pageIndex)
        if (!page) throw new Error("Chưa có trang nào để thêm lớp.")
        const layers = pageLayers(page)
        if (layers.length >= layerLimit) throw new Error(`Trang ${index + 1} đã đủ ${layerLimit} lớp.`)
        // A cleanup or text layer paints every cleanup patch or every box on the page, so a second
        // one would paint that content twice; it can only be added back when the page has none.
        if (args?.kind !== "retouch" && layers.some((layer) => layer.kind === args?.kind)) {
          throw new Error(`Trang ${index + 1} đã có lớp ${args.kind}; dùng update_layer để chỉnh lớp đó.`)
        }
        const textIndex = layers.findIndex((layer) => layer.kind === "text")
        const at = Number.isInteger(args?.position)
          ? clamp(args.position - 1, 0, layers.length)
          : args?.kind === "retouch" && textIndex >= 0 ? textIndex : layers.length
        commitLiveForm?.()
        checkpoint()
        const layer = addLayer(page, args.kind, { name: typeof args?.name === "string" ? args.name : undefined, index: at })
        if (!layer) throw new Error("Không thể thêm lớp.")
        render()
        return {
          summary: `Trang ${index + 1}: thêm lớp "${layer.name}" (${layer.kind}) ở vị trí ${at + 1}`,
          data: { pageIndex: index + 1, layerId: layer.id, kind: layer.kind, name: layer.name, position: at + 1 },
        }
      },
    },
    {
      name: "remove_layer",
      category: "write",
      sandbox: { dom: true },
      requiresApproval: () => true,
      description: "Đề xuất xóa một lớp khỏi trang. Xóa lớp retouch sẽ xóa mọi nét vẽ thuộc lớp đó; trang luôn giữ ít nhất một lớp. Người dùng phải xác nhận khi áp dụng.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", description: "Số trang (1-based). Mặc định trang đang mở." },
          layerId: { type: "string" },
        },
        required: ["layerId"],
        additionalProperties: false,
      },
      async run(args) {
        const { page, index } = resolvePage(state, selectedPage, args?.pageIndex)
        if (!page) throw new Error("Chưa có trang nào để xóa lớp.")
        const layers = pageLayers(page)
        const layer = layers.find((item) => item.id === args?.layerId)
        if (!layer) throw new Error(`Không tìm thấy lớp "${args?.layerId}" trên trang ${index + 1}.`)
        if (layers.length <= 1) throw new Error("Không thể xóa lớp cuối cùng của trang.")
        if (layerLocked(layer)) throw new Error(`Lớp "${layer.name}" trên trang ${index + 1} đã khóa. Mở khóa bằng update_layer trước khi xóa.`)
        commitLiveForm?.()
        checkpoint()
        removeLayer(page, layer.id)
        render()
        return {
          summary: `Trang ${index + 1}: xóa lớp "${layer.name}"`,
          data: { pageIndex: index + 1, layerId: layer.id, remaining: ensurePageLayers(page).length },
        }
      },
    },
    {
      name: "undo_last_ai_apply",
      category: "write",
      direct: true,
      sandbox: { host: ["undoReview"] },
      description: "Hoàn tác lượt áp dụng thay đổi AI gần nhất mà người dùng đã duyệt. Luôn hỏi người dùng xác nhận trước; từ chối nếu sau lượt đó đã có chỉnh sửa khác, để không hoàn tác nhầm công việc mới.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async run() {
        const outcome = undoLastAiApply()
        if (!outcome?.ok) {
          throw new Error({
            NOTHING_TO_UNDO: "Không có lượt áp dụng thay đổi AI nào để hoàn tác.",
            UNDO_REFUSED: "Không thể hoàn tác: sau lượt áp dụng đó đã có chỉnh sửa khác hoặc dự án đang bận.",
          }[outcome?.reason] ?? "Không thể hoàn tác lượt áp dụng AI.")
        }
        return { summary: `Đã hoàn tác lượt áp dụng ${outcome.count} thay đổi AI`, data: { undone: outcome.count } }
      },
    },
  ]
}
