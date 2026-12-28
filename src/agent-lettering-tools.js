import { clamp } from "./canvas.js"
import { cleanupRectangle } from "./cleanup.js"
import { cleanupExpandLimit, cleanupFeatherLimit } from "./project.js"
import {
  findTerm,
  formatTerminologyGraph,
  glossaryStatusText,
  mergeTerminology,
  parseTerminologyGraph,
  resolveTerms,
  termSummary,
} from "./terminology-graph.js"
import { normalizeFontName } from "./fonts.js"
import { BALLOON_SHAPES, BALLOON_TAIL_DEFAULTS, hasBalloonTail, isBalloonShape } from "./balloon.js"
import { alignBoxes, distributeBoxes, findMatches, replaceMatches } from "./tools.js"
import { PRESET_RESET_DEFAULTS } from "./presets.js"

const hexColor = /^#[\da-f]{6}$/i

// Dialogue box and terminology descriptors close over the active catalog context so staged review
// edits a draft state/glossary rather than mutating the live project.
export function letteringTools({
  state,
  byId,
  selectedPage,
  selectPage,
  commitLiveForm,
  checkpoint,
  render,
  readTranslationSettings,
  registerFontName,
  renderFontOptions,
  draft,
  textOverflowsFn,
  autoFitBoxFn,
  makeBoxFn,
  resolvePage,
}) {
  return [
    {
      name: "list_boxes",
      category: "read",
      sandbox: { dom: true },
      isConcurrencySafe: true,
      timeoutMs: 8000,
      description: "Liệt kê tất cả khung thoại trên trang hiện tại (hoặc trang chỉ định theo số thứ tự 1-based), kèm cờ tràn khung (overflow).",
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", description: "Số trang (1-based). Bỏ trống để lấy trang đang mở." },
        },
      },
      async run(args) {
        const { page, index } = resolvePage(state, selectedPage, args?.pageIndex)
        if (!page) throw new Error("Không tìm thấy trang cần đọc.")
        const boxes = page.boxes.map((box, i) => {
          let overflow = false
          try {
            overflow = Boolean(textOverflowsFn(page, box))
          } catch {
            overflow = false
          }
          return {
            index: i + 1,
            id: box.id,
            text: box.text,
            x: Number(box.x.toFixed(3)),
            y: Number(box.y.toFixed(3)),
            w: Number(box.w.toFixed(3)),
            h: Number(box.h.toFixed(3)),
            size: box.size,
            font: box.font,
            color: box.color,
            align: box.align,
            overflow,
          }
        })
        const overflowCount = boxes.filter((b) => b.overflow).length
        return {
          summary: `Trang ${index + 1} (${page.name}): ${boxes.length} khung${overflowCount ? `, ${overflowCount} tràn chữ` : ""}`,
          data: { pageIndex: index + 1, pageName: page.name, boxes, unplaced: (page.unplaced ?? []).map((u) => u.text) },
        }
      },
    },
    {
      name: "search_chapter_text",
      category: "read",
      isConcurrencySafe: true,
      timeoutMs: 8000,
      description: "Tìm kiếm từ hoặc cụm từ trong lời thoại toàn bộ chương.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Chuỗi cần tìm." },
          caseSensitive: { type: "boolean", description: "Phân biệt hoa/thường." },
          wholeWord: { type: "boolean", description: "Khớp nguyên từ." },
          includeUnplaced: { type: "boolean", description: "Bao gồm câu chưa đặt." },
        },
        required: ["query"],
      },
      async run(args) {
        const matches = findMatches(state.pages, String(args?.query || ""), {
          caseSensitive: Boolean(args?.caseSensitive),
          wholeWord: Boolean(args?.wholeWord),
          includeUnplaced: Boolean(args?.includeUnplaced),
        })
        return {
          summary: `Tìm thấy ${matches.length} khung khớp "${args?.query}"`,
          // findMatches indexes the pages array; every tool the model sees speaks 1-based page
          // numbers, so a match is reported the same way navigate_page and list_boxes do.
          data: { matches: matches.slice(0, 40).map((match) => ({ ...match, pageIndex: match.pageIndex + 1 })) },
        }
      },
    },
    {
      name: "update_box",
      category: "write",
      sandbox: { dom: true },
      description: "Cập nhật nội dung hoặc kiểu chữ của một khung thoại cụ thể theo boxId (tự động tạo mốc Hoàn tác).",
      parameters: {
        type: "object",
        properties: {
          boxId: { type: "string", description: "ID của khung cần sửa (lấy từ list_boxes)." },
          pageIndex: { type: "integer", description: "Số trang (1-based). Bỏ trống để tìm trên trang đang mở." },
          text: { type: "string", description: "Nội dung lời thoại mới." },
          size: { type: "number", description: "Cỡ chữ (8-400)." },
          font: { type: "string", description: "Tên font chữ." },
          color: { type: "string", description: "Màu chữ dạng #rrggbb." },
          align: { type: "string", enum: ["left", "center", "right"] },
          rotation: { type: "number", description: "Góc xoay khung theo độ (-180..180)." },
          bold: { type: "boolean" },
          italic: { type: "boolean" },
          uppercase: { type: "boolean" },
          vertical: { type: "boolean" },
          bubbleFit: { type: "boolean", description: "Bật dàn chữ ôm theo đường cong bong bóng bầu dục." },
          warp: { type: "string", enum: ["none", "arc", "arcDown", "wave"], description: "Kiểu uốn chữ SFX." },
          warpAmount: { type: "number", description: "Độ cong uốn chữ (-50..50)." },
          lineHeight: { type: "number", description: "Giãn dòng (0.8-2.2)." },
          strokeWidth: { type: "number", description: "Độ dày viền chữ (0-24)." },
          strokeColor: { type: "string", description: "Màu viền chữ dạng #rrggbb." },
          shadowBlur: { type: "number", description: "Độ mờ bóng chữ (0-24)." },
          shadowColor: { type: "string", description: "Màu bóng chữ dạng #rrggbb." },
          fill: { type: "boolean" },
          fillShape: { type: "string", enum: ["rect", "ellipse", "rounded", ...BALLOON_SHAPES], description: "Hình nền: rect/ellipse/rounded hoặc bong bóng speech/thought/shout." },
          fillColor: { type: "string", description: "Màu nền khung dạng #rrggbb." },
          tailX: { type: "number", description: "Đuôi bong bóng ngang: phần trăm bề rộng khung từ tâm (-300..300), chỉ dùng với speech/thought." },
          tailY: { type: "number", description: "Đuôi bong bóng dọc: phần trăm chiều cao khung từ tâm (-300..300), chỉ dùng với speech/thought." },
          cleanup: { type: "boolean" },
          cleanupMode: {
            type: "string",
            enum: ["auto", "content-aware"],
            description: "Cách xóa chữ gốc: auto tô nền bong bóng; content-aware vá nền tranh bằng inpainting PatchMatch (dùng cho chữ đè lên nét vẽ). Bật content-aware sẽ tự bật cleanup.",
          },
          cleanupExpand: { type: "integer", description: `Nới (+) hoặc thu (-) vùng xóa chữ theo pixel (-${cleanupExpandLimit}..${cleanupExpandLimit}).` },
          cleanupFeather: { type: "integer", description: `Làm mềm mép vùng xóa theo pixel (0..${cleanupFeatherLimit}).` },
        },
        required: ["boxId"],
        // A field the tool does not know is refused instead of being dropped without a word, so
        // the model hears why its edit changed nothing.
        additionalProperties: false,
      },
      async run(args) {
        // A misspelled or unknown argument is refused before anything is edited: dropping it
        // without a word let the tool report success for an edit that never happened.
        for (const field of ["color", "strokeColor", "shadowColor", "fillColor"]) {
          if (args?.[field] !== undefined && args[field] !== null && !hexColor.test(String(args[field]))) {
            throw new Error(`"${field}" phải là màu dạng #rrggbb (ví dụ #1a2b3c), nhận được "${String(args[field]).slice(0, 24)}".`)
          }
        }
        const { page } = resolvePage(state, selectedPage, args?.pageIndex)
        // The current page is always truthy, so the lookup has to fall back when the id is not on
        // it: a box the model just created (or read) may live on another page of the chapter.
        const targetPage = page?.boxes.some((b) => b.id === args?.boxId)
          ? page
          : state.pages.find((p) => p.boxes.some((b) => b.id === args?.boxId))
        const box = targetPage?.boxes.find((b) => b.id === args?.boxId)
        if (!box) throw new Error("Không tìm thấy khung thoại với ID: " + args?.boxId)

        commitLiveForm?.()
        checkpoint()
        if (typeof args.text === "string" && args.text.trim()) box.text = args.text.trim()
        if (Number.isFinite(args.size)) box.size = clamp(Math.round(args.size), 8, 400)
        if (Number.isFinite(args.rotation)) box.rotation = clamp(Math.round(args.rotation), -180, 180)
        if (typeof args.font === "string" && args.font.trim()) {
          // A staged box is not in the project yet, so the review must not teach the font picker a
          // family the user could still reject; the render that places the box registers it.
          const clean = draft ? normalizeFontName(args.font) : registerFontName?.(args.font) ?? normalizeFontName(args.font)
          if (clean) {
            box.font = clean
            renderFontOptions?.()
          }
        }
        if (typeof args.color === "string" && hexColor.test(args.color)) box.color = args.color
        if (["left", "center", "right"].includes(args.align)) box.align = args.align
        if (typeof args.bold === "boolean") box.bold = args.bold
        if (typeof args.italic === "boolean") box.italic = args.italic
        if (typeof args.uppercase === "boolean") box.uppercase = args.uppercase
        if (typeof args.vertical === "boolean") box.vertical = args.vertical
        if (typeof args.bubbleFit === "boolean") box.bubbleFit = args.bubbleFit
        if (["none", "arc", "arcDown", "wave"].includes(args.warp)) box.warp = args.warp
        if (Number.isFinite(args.warpAmount)) box.warpAmount = clamp(Math.round(args.warpAmount), -50, 50)
        if (Number.isFinite(args.lineHeight)) box.lineHeight = clamp(args.lineHeight, .8, 2.2)
        if (Number.isFinite(args.strokeWidth)) box.strokeWidth = clamp(args.strokeWidth, 0, 24)
        if (typeof args.strokeColor === "string" && hexColor.test(args.strokeColor)) box.strokeColor = args.strokeColor
        if (Number.isFinite(args.shadowBlur)) box.shadowBlur = clamp(args.shadowBlur, 0, 24)
        if (typeof args.shadowColor === "string" && hexColor.test(args.shadowColor)) box.shadowColor = args.shadowColor
        if (typeof args.fill === "boolean") box.fill = args.fill
        if (["rect", "ellipse", "rounded", ...BALLOON_SHAPES].includes(args.fillShape)) {
          box.fillShape = args.fillShape
          // A balloon shape is its background, like the editor: choosing one turns the fill on
          // unless the caller explicitly turned it off in the same call.
          if (isBalloonShape(args.fillShape) && args.fill !== false) box.fill = true
          if (hasBalloonTail(args.fillShape) && args.tailX === undefined && args.tailY === undefined) {
            Object.assign(box, BALLOON_TAIL_DEFAULTS[args.fillShape])
          }
        }
        if (typeof args.fillColor === "string" && hexColor.test(args.fillColor)) box.fillColor = args.fillColor
        if (Number.isFinite(args.tailX)) box.tailX = clamp(Math.round(args.tailX), -300, 300)
        if (Number.isFinite(args.tailY)) box.tailY = clamp(Math.round(args.tailY), -300, 300)
        if (typeof args.cleanup === "boolean") box.cleanup = args.cleanup
        if (args.cleanupMode === "content-aware") {
          box.cleanup = true
          box.cleanupMode = "content-aware"
          // Same freeze as the editor's cleanup-mode control, so a staged preview matches the apply.
          if (!box.cleanupRect) {
            const { x, y, w, h } = cleanupRectangle(box)
            box.cleanupRect = { x, y, w, h }
          }
        } else if (args.cleanupMode === "auto") {
          delete box.cleanupMode
        }
        if (Number.isFinite(args.cleanupExpand)) {
          const expand = clamp(Math.round(args.cleanupExpand), -cleanupExpandLimit, cleanupExpandLimit)
          if (expand) box.cleanupExpand = expand
          else delete box.cleanupExpand
        }
        if (Number.isFinite(args.cleanupFeather)) {
          const feather = clamp(Math.round(args.cleanupFeather), 0, cleanupFeatherLimit)
          if (feather) box.cleanupFeather = feather
          else delete box.cleanupFeather
        }
        render()
        return {
          summary: `Đã cập nhật khung "${box.text.slice(0, 40)}"`,
          data: { id: box.id, text: box.text, size: box.size },
        }
      },
    },
    {
      name: "create_box",
      category: "write",
      sandbox: { dom: true },
      description: "Tạo một khung thoại mới trên trang hiện tại (tọa độ chuẩn hóa 0..1).",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "Nội dung lời thoại." },
          x: { type: "number", description: "Tọa độ trái (0..0.97)." },
          y: { type: "number", description: "Tọa độ trên (0..0.97)." },
          w: { type: "number", description: "Chiều rộng (0.03..1)." },
          h: { type: "number", description: "Chiều cao (0.03..1)." },
          pageIndex: { type: "integer", description: "Số trang (1-based). Mặc định trang đang mở." },
          fill: { type: "boolean", description: "Bật nền khung." },
          cleanup: { type: "boolean", description: "Bật xóa chữ gốc trong khung." },
        },
        required: ["text"],
        additionalProperties: false,
      },
      async run(args) {
        const { page } = resolvePage(state, selectedPage, args?.pageIndex)
        if (!page) throw new Error("Chưa có trang nào đang mở để tạo khung.")
        const text = String(args?.text || "").trim()
        if (!text) throw new Error("Nội dung khung không được rỗng.")
        const w = clamp(Number.isFinite(args?.w) ? args.w : .34, .03, 1)
        const h = clamp(Number.isFinite(args?.h) ? args.h : .16, .03, 1)
        const x = clamp(Number.isFinite(args?.x) ? args.x : .33, 0, Math.max(0, 1 - w))
        const y = clamp(Number.isFinite(args?.y) ? args.y : .42, 0, Math.max(0, 1 - h))
        commitLiveForm?.()
        checkpoint()
        const box = makeBoxFn(page, { x, y, w, h }, text, state.defaultFont)
        if (typeof args?.fill === "boolean") box.fill = args.fill
        if (typeof args?.cleanup === "boolean") box.cleanup = args.cleanup
        page.boxes.push(box)
        // The box lands on the page the model named, so the editor follows it there: selecting an
        // id that lives on a page nobody is looking at leaves the user staring at an unchanged
        // page and the model chasing a box it cannot reach. A pending review keeps the live view
        // alone, because none of its boxes are in the project yet.
        if (!draft && page.id !== state.pageId) {
          if (selectPage) selectPage(page)
          else state.pageId = page.id
        }
        state.boxId = box.id
        state.selectedBoxIds?.clear()
        state.selectedBoxIds?.add(box.id)
        render()
        const pageIndex = state.pages.indexOf(page) + 1
        return {
          summary: `Đã tạo khung mới "${text.slice(0, 40)}" trên trang ${pageIndex} (${page.name})`,
          data: { id: box.id, x, y, w, h, text, pageIndex, pageName: page.name },
        }
      },
    },
    {
      name: "delete_box",
      category: "write",
      sandbox: { dom: true },
      requiresApproval: () => true,
      description: "Xóa một khung thoại theo boxId.",
      parameters: {
        type: "object",
        properties: {
          boxId: { type: "string", description: "ID của khung cần xóa." },
          pageIndex: { type: "integer", description: "Số trang (1-based). Mặc định tìm trên trang đang mở." },
        },
        required: ["boxId"],
      },
      async run(args) {
        const { page } = resolvePage(state, selectedPage, args?.pageIndex)
        const targetPage = page?.boxes.some((b) => b.id === args?.boxId)
          ? page
          : state.pages.find((p) => p.boxes.some((b) => b.id === args?.boxId))
        if (!targetPage) {
          throw new Error("Không tìm thấy khung cần xóa.")
        }
        commitLiveForm?.()
        checkpoint()
        const removed = targetPage.boxes.find((box) => box.id === args.boxId)
        if (draft && removed.queuedDialogue) targetPage.unplaced.push(removed.queuedDialogue)
        targetPage.boxes = targetPage.boxes.filter((b) => b.id !== args.boxId)
        if (state.boxId === args.boxId) state.boxId = null
        state.selectedBoxIds?.delete(args.boxId)
        render()
        return { summary: `Đã xóa khung ${args.boxId}`, data: { deleted: args.boxId } }
      },
    },
    {
      name: "replace_chapter_text",
      category: "write",
      sandbox: { dom: true },
      requiresApproval: () => true,
      description: "Tìm và thay thế hàng loạt lời thoại trên toàn chương (ví dụ sửa tên nhân vật hoặc cách xưng hô).",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Từ/cụm cần tìm." },
          replacement: { type: "string", description: "Nội dung thay thế." },
          caseSensitive: { type: "boolean" },
          wholeWord: { type: "boolean" },
          includeUnplaced: { type: "boolean" },
        },
        required: ["query", "replacement"],
      },
      async run(args) {
        const query = String(args?.query || "")
        if (!query) throw new Error("Từ khóa cần thay không được trống.")
        commitLiveForm?.()
        const opts = {
          caseSensitive: Boolean(args?.caseSensitive),
          wholeWord: Boolean(args?.wholeWord),
          includeUnplaced: Boolean(args?.includeUnplaced),
        }
        // Only boxes are part of the review: a change to an unplaced line could not be shown,
        // accepted or undone row by row, so those lines are counted and left for the user instead
        // of being edited and then silently dropped by the apply step.
        const unplacedMatches = findMatches(state.pages, query, { ...opts, includeUnplaced: true })
          .filter((match) => match.isUnplaced).length
        const preview = findMatches(state.pages, query, { ...opts, includeUnplaced: false })
        if (!preview.length) {
          return unplacedMatches
            ? {
              summary: `${unplacedMatches} dòng khớp chỉ nằm trong hàng chờ "Chưa đặt"; đặt các dòng này lên trang rồi mới thay thế được.`,
              data: { replacedItems: 0, replacedOccurrences: 0, skippedEmpty: 0, unplacedMatches },
            }
            : { summary: `Không có khung nào chứa "${query}"`, data: { replacedItems: 0, replacedOccurrences: 0, skippedEmpty: 0, unplacedMatches: 0 } }
        }
        checkpoint()
        const result = replaceMatches(state.pages, query, String(args?.replacement ?? ""), { ...opts, includeUnplaced: false })
        render()
        return {
          summary: `Đã thay ${result.replacedOccurrences} vị trí trong ${result.replacedItems} khung` +
            (unplacedMatches ? `; ${unplacedMatches} dòng trong hàng chờ "Chưa đặt" không đổi, hãy đặt chúng lên trang trước` : ""),
          data: { ...result, unplacedMatches },
        }
      },
    },
    {
      name: "query_terminology",
      category: "read",
      isConcurrencySafe: true,
      timeoutMs: 8000,
      description:
        "Tra Bảng thuật ngữ: nhập một dòng thoại để biết thuật ngữ nào áp dụng theo thứ tự ổn định (kèm lý do), hoặc một tên/thuật ngữ để xem alias, biến thể, dạng ưu tiên/dạng bị cấm, dạng từ và quan hệ (broader/narrower/related/conflict).",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "Dòng thoại hoặc văn bản cần tra thuật ngữ áp dụng." },
          term: { type: "string", description: "Tên gốc, tên dịch hoặc alias cần xem chi tiết." },
          limit: { type: "integer", description: "Số kết quả tối đa (1-40, mặc định 20)." },
        },
      },
      async run(args) {
        const settings = readTranslationSettings?.() ?? {}
        const graph = parseTerminologyGraph(settings.glossary ?? "")
        if (args?.term) {
          const term = findTerm(graph, args.term)
          if (!term) {
            return {
              summary: `Không có thuật ngữ nào khớp "${String(args.term).trim()}"`,
              data: { total: graph.terms.length, term: null },
            }
          }
          const summary = term.translate
            ? `"${term.source}" → "${term.target}"${term.forbidden.length ? ` · cấm: ${term.forbidden.join(", ")}` : ""}`
            : `"${term.source}" giữ nguyên, không dịch`
          return { summary, data: { total: graph.terms.length, term: termSummary(term, graph) } }
        }
        const text = String(args?.text ?? "")
        if (!text.trim()) {
          return {
            summary: glossaryStatusText(graph),
            data: {
              total: graph.terms.length,
              terms: graph.terms.map((term) => termSummary(term, graph)),
            },
          }
        }
        const limit = clamp(Math.round(Number(args?.limit) || 20), 1, 40)
        const matched = resolveTerms(graph, text, {
          sourceLanguage: settings.source ?? "",
          targetLanguage: settings.target ?? "",
          limit,
        })
        return {
          summary: matched.length
            ? `Áp dụng ${matched.length} thuật ngữ cho dòng này: ${matched.map((hit) => `"${hit.target}"`).join(", ")}`
            : `Dòng này không khớp thuật ngữ nào trong ${graph.terms.length} mục`,
          data: { total: graph.terms.length, matched },
        }
      },
    },
    {
      name: "update_glossary",
      category: "write",
      group: "translation",
      sandbox: { dom: true },
      requiresApproval: (args) => args?.mode === "replace",
      description:
        "Thêm hoặc cập nhật thuật ngữ / tên nhân vật trong Bảng thuật ngữ của dự án. Mỗi mục là dòng 'nguồn = dịch', có thể kèm chỉ thị thuộc đồ thị: @alias, @variant, @pos, @keep, @prefer, @forbid, @broader, @narrower, @related, @conflict.",
      parameters: {
        type: "object",
        properties: {
          entries: {
            type: "array",
            items: { type: "string" },
            description:
              "Danh sách mục, ví dụ ['五条悟 = Gojo Satoru', '先生 = Thầy\\n@pos honorific\\n@keep']. Mục trùng nguồn hoặc trùng alias được gộp vào mục đã có.",
          },
          mode: { type: "string", enum: ["append", "replace"], description: "append (mặc định) để thêm/gộp, replace để thay mới toàn bộ." },
        },
        required: ["entries"],
      },
      async run(args) {
        const field = byId("translation-glossary")
        if (!field) throw new Error("Không tìm thấy trường Bảng thuật ngữ.")
        const rawEntries = Array.isArray(args?.entries) ? args.entries : []
        const cleaned = rawEntries.filter((entry) => typeof entry === "string" ? entry.trim() : entry && typeof entry === "object")
        if (!cleaned.length) throw new Error("Danh sách thuật ngữ rỗng.")
        commitLiveForm?.()
        checkpoint()
        const mode = args?.mode === "replace" ? "replace" : "append"
        const base = mode === "replace" ? { terms: [], problems: [] } : parseTerminologyGraph(field.value)
        const merged = mergeTerminology(base, cleaned)
        if (!merged.graph.terms.length) throw new Error("Danh sách thuật ngữ rỗng.")
        field.value = formatTerminologyGraph(merged.graph)
        field.dispatchEvent?.(new Event("input"))
        render()
        return {
          summary: `Đã cập nhật Bảng thuật ngữ (${merged.added.length + merged.updated.length} mục, tổng ${merged.graph.terms.length} mục)`,
          data: {
            totalEntries: merged.graph.terms.length,
            added: merged.added,
            updated: merged.updated,
          },
        }
      },
    },
    {
      name: "autofit_page",
      category: "write",
      sandbox: { dom: true },
      description: "Tự động chọn cỡ chữ lớn nhất không bị tràn khung cho tất cả các khung trên trang hiện tại (hoặc pageIndex).",
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", description: "Số trang (1-based). Mặc định trang đang mở." },
        },
      },
      async run(args) {
        const { page, index } = resolvePage(state, selectedPage, args?.pageIndex)
        if (!page) throw new Error("Không tìm thấy trang cần khớp cỡ.")
        if (!page.boxes.length) return { summary: "Trang không có khung chữ nào.", data: { updated: 0 } }
        commitLiveForm?.()
        checkpoint()
        const changes = []
        for (const box of page.boxes) {
          const prev = box.size
          const next = autoFitBoxFn(page, box)
          if (next !== prev) {
            box.size = next
            changes.push({ id: box.id, from: prev, to: next })
          }
        }
        render()
        return {
          summary: `Đã tự khớp cỡ chữ cho ${changes.length}/${page.boxes.length} khung trên trang ${index + 1}`,
          data: { pageIndex: index + 1, updated: changes.length, changes },
        }
      },
    },
  ]
}

// Spatial arrangement and preset application share box-id resolution and preset reset semantics.
export function boxArrangementTools({ state, selectedPage, commitLiveForm, checkpoint, render, resolvePage, resolveBoxIds }) {
  return [
    {
      name: "align_boxes",
      category: "write",
      sandbox: { dom: true },
      description: "Căn thẳng hàng từ 2 khung thoại trở lên theo mép hoặc trục giữa.",
      parameters: {
        type: "object",
        properties: {
          boxIds: { type: "array", items: { type: "string" }, description: "Danh sách ID các khung cần căn (≥ 2)." },
          alignment: {
            type: "string",
            enum: ["left", "centerX", "right", "top", "centerY", "bottom"],
            description: "Kiểu căn hàng.",
          },
          pageIndex: { type: "integer", description: "Số trang (1-based). Mặc định trang đang mở." },
        },
        required: ["boxIds", "alignment"],
      },
      async run(args) {
        const { page, index } = resolvePage(state, selectedPage, args?.pageIndex)
        if (!page) throw new Error("Không tìm thấy trang cần căn khung.")
        const ids = resolveBoxIds(page, args?.boxIds)
        if (ids.length < 2) throw new Error("Cần ít nhất 2 boxId để căn hàng.")
        commitLiveForm?.()
        checkpoint()
        const changed = alignBoxes(page.boxes, ids, args.alignment)
        render()
        return {
          summary: changed
            ? `Đã căn hàng (${args.alignment}) cho ${ids.length} khung trên trang ${index + 1}`
            : "Các khung đã thẳng hàng sẵn.",
          data: { pageIndex: index + 1, changed, alignment: args.alignment, count: ids.length },
        }
      },
    },
    {
      name: "distribute_boxes",
      category: "write",
      sandbox: { dom: true },
      description: "Chia đều khoảng cách ngang hoặc dọc cho từ 3 khung thoại trở lên.",
      parameters: {
        type: "object",
        properties: {
          boxIds: { type: "array", items: { type: "string" }, description: "Danh sách ID các khung (≥ 3)." },
          axis: { type: "string", enum: ["horizontal", "vertical"], description: "Trục chia đều." },
          pageIndex: { type: "integer", description: "Số trang (1-based). Mặc định trang đang mở." },
        },
        required: ["boxIds", "axis"],
      },
      async run(args) {
        const { page, index } = resolvePage(state, selectedPage, args?.pageIndex)
        if (!page) throw new Error("Không tìm thấy trang cần chia đều.")
        const ids = resolveBoxIds(page, args?.boxIds)
        if (ids.length < 3) throw new Error("Cần ít nhất 3 boxId để chia đều khoảng cách.")
        commitLiveForm?.()
        checkpoint()
        const changed = distributeBoxes(page.boxes, ids, args.axis)
        render()
        return {
          summary: changed
            ? `Đã chia đều (${args.axis}) cho ${ids.length} khung trên trang ${index + 1}`
            : "Khoảng cách giữa các khung đã đều sẵn.",
          data: { pageIndex: index + 1, changed, axis: args.axis, count: ids.length },
        }
      },
    },
    {
      name: "apply_style_preset",
      category: "write",
      sandbox: { dom: true },
      requiresApproval: (args) => args?.scope === "chapter",
      description: "Áp dụng một Mẫu dàn chữ (Style Preset) đã lưu trong dự án lên khung, cả trang hoặc cả chương.",
      parameters: {
        type: "object",
        properties: {
          presetName: { type: "string", description: "Tên mẫu dàn chữ đã lưu." },
          scope: { type: "string", enum: ["box", "page", "chapter"], description: "Phạm vi áp dụng (mặc định page)." },
          boxId: { type: "string", description: "ID khung khi scope='box'." },
          pageIndex: { type: "integer", description: "Số trang (1-based) khi scope='page' hoặc 'box'." },
        },
        required: ["presetName"],
      },
      async run(args) {
        const name = String(args?.presetName || "").trim().toLowerCase()
        const preset = (state.presets ?? []).find((p) => p.name.toLowerCase() === name)
        if (!preset) {
          const available = (state.presets ?? []).map((p) => p.name).join(", ")
          throw new Error(available ? `Không tìm thấy mẫu "${args?.presetName}". Mẫu hiện có: ${available}` : "Dự án chưa có mẫu dàn chữ nào.")
        }
        const scope = ["box", "page", "chapter"].includes(args?.scope) ? args.scope : "page"
        let boxes = []
        if (scope === "chapter") {
          boxes = state.pages.flatMap((p) => p.boxes)
        } else {
          const { page } = resolvePage(state, selectedPage, args?.pageIndex)
          if (!page) throw new Error("Không tìm thấy trang để áp dụng mẫu.")
          boxes = scope === "box"
            ? page.boxes.filter((b) => b.id === (args?.boxId || state.boxId))
            : page.boxes
        }
        if (!boxes.length) throw new Error("Không có khung thoại nào trong phạm vi áp dụng.")
        commitLiveForm?.()
        checkpoint()
        boxes.forEach((box) => Object.assign(box, PRESET_RESET_DEFAULTS, preset.style))
        render()
        return {
          summary: `Đã áp dụng mẫu "${preset.name}" cho ${boxes.length} khung (${scope})`,
          data: { presetName: preset.name, scope, updated: boxes.length },
        }
      },
    },
  ]
}
