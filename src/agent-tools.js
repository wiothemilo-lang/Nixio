import { canvasAndLayoutTools } from "./agent-canvas-tools.js"
import { specializedMangaTools } from "./agent-manga-tools.js"
import { nextGenAgentTools } from "./agent-nextgen-tools.js"
import { webTools } from "./agent-web-tools.js"
import { editorTools } from "./agent-editor-tools.js"
import { letteringTools, boxArrangementTools } from "./agent-lettering-tools.js"
import { qaTools } from "./agent-qa-tools.js"
import { detectImageBubbles } from "./bubble-processing.js"
import { TOOL_APPROVAL_REJECTED, TOOL_APPROVAL_UNAVAILABLE } from "./agent-pipeline.js"
import { autoFitBox as defaultAutoFitBox, clamp, makeBox as defaultMakeBox, textOverflows as defaultTextOverflows } from "./canvas.js"
import { changeKey, changeWithinScope, clonePagesForDraft, describeChange, diffGlossaryChange, diffPages, isRejectedChange } from "./agent-review.js"
import { applyPageTone } from "./page-tone.js"
import { parseTerminologyGraph } from "./terminology-graph.js"
import { normalizeFontName } from "./fonts.js"
import { normalizeStyleGuide } from "./style-guide.js"
import { createToolRegistry } from "./tool-registry.js"
import { createSpillStore, recallDefaultLimit, recallMaxLimit, recallOutputToolName, recallSpilledOutput } from "./tool-spill.js"
import { fetchWebPage as defaultFetchWebPage, searchWeb as defaultSearchWeb, truncateSafe } from "./web-search.js"

// A zigzag through a rectangle with rows one brush apart, so a single stroke covers the whole area.
// `brushX`/`brushY` are the brush width in each axis's normalized units. Returns null when the region
// is invalid or would need more than `regionPointLimit` points: a truncated path would silently leave
// the bottom of the region untouched.
export const regionPointLimit = 200

export function regionPath(region, brushX, brushY) {
  const { x, y, w, h } = region ?? {}
  if (![x, y, w, h, brushX, brushY].every(Number.isFinite) || w <= 0 || h <= 0 || brushX <= 0 || brushY <= 0 ||
      x < 0 || y < 0 || x + w > 1.0001 || y + h > 1.0001) return null
  const left = Math.min(x + w, x + brushX / 2)
  const right = Math.max(x, x + w - brushX / 2)
  const first = y + Math.min(h, brushY) / 2
  const last = y + h - Math.min(h, brushY) / 2
  // Rows at most 0.7 brush apart, spread evenly so the last one sits on the bottom edge.
  const rows = Math.max(1, Math.ceil((last - first) / (brushY * .7) - 1e-9) + 1)
  if (rows * 2 > regionPointLimit) return null
  const clampUnit = (value) => Math.min(1, Math.max(0, value))
  return Array.from({ length: rows }, (_, index) => rows === 1 ? y + h / 2 : first + index * (last - first) / (rows - 1)).flatMap((row, index) => {
    const ends = index % 2 ? [right, left] : [left, right]
    return ends.map((end) => ({ x: clampUnit(end), y: clampUnit(row) }))
  })
}

const TODO_STATUSES = new Set(["pending", "in_progress", "completed"])

function validateTodoList(raw) {
  if (!Array.isArray(raw)) throw new Error("Tham số todos phải là một mảng.")
  const todos = []
  const seen = new Set()
  let activeCount = 0
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    const content = String(item?.content || "").trim()
    const status = String(item?.status || "").trim()
    if (!content) throw new Error(`todos[${i}].content không được rỗng.`)
    if (!TODO_STATUSES.has(status)) {
      throw new Error(`todos[${i}].status phải thuộc pending | in_progress | completed.`)
    }
    if (seen.has(content)) throw new Error(`todos[${i}].content bị trùng lặp: "${content}".`)
    seen.add(content)
    if (status === "in_progress") activeCount++
    todos.push({ content: content.slice(0, 160), status })
  }
  if (activeCount > 1) {
    throw new Error(`Chỉ được giữ tối đa 1 mục in_progress tại một thời điểm (nhận ${activeCount}).`)
  }
  return todos
}

function firstMarkdownHeading(markdown) {
  for (const line of String(markdown || "").split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line.trim())
    if (match) return match[1]
  }
  return null
}

function resolvePage(state, selectedPage, pageIndex) {
  if (Number.isInteger(pageIndex)) {
    const idx = pageIndex - 1
    return { page: idx >= 0 && idx < state.pages.length ? state.pages[idx] : null, index: idx }
  }
  const current = selectedPage()
  const index = current ? state.pages.indexOf(current) : -1
  return { page: current ?? null, index }
}

// A page-scoped read still reports project-wide page numbers. The offset is where the filtered
// slice starts in the project, so a finding from a scoped lint never claims to be on page 1, and
// an out-of-range page is an error instead of an empty scan dressed up as an empty project.
function resolveTargetPages(state, selectedPage, pageIndex) {
  if (!Number.isInteger(pageIndex)) return { pages: state.pages, offset: 0 }
  const { page } = resolvePage(state, selectedPage, pageIndex)
  if (!page) throw new Error(`Không tồn tại trang số ${pageIndex}.`)
  return { pages: [page], offset: state.pages.indexOf(page) }
}

// alignBoxes/distributeBoxes ignore the ids they cannot find and report "nothing to do", which the
// tools then read back to the model as a success. An id naming no box is the model's mistake, so it
// has to be said out loud instead of silently aligning whatever subset happened to exist.
function resolveBoxIds(page, rawIds) {
  const ids = [...new Set((Array.isArray(rawIds) ? rawIds : []).map(String))]
  const missing = ids.filter((id) => !page.boxes.some((box) => box.id === id))
  if (missing.length) {
    throw new Error(`Không tìm thấy khung ${missing.join(", ")} trên trang "${page.name}".`)
  }
  return ids
}

function defaultCapturePageImage(page, { box = null, maxDim = 768, tone } = {}) {
  const img = page?.image
  const natW = img?.naturalWidth ?? 0
  const natH = img?.naturalHeight ?? 0
  if (!natW || !natH || typeof document === "undefined") {
    throw new Error("Không thể chụp ảnh trang hiện tại trong môi trường này.")
  }
  let sx = 0
  let sy = 0
  let sw = natW
  let sh = natH
  let cropped = false
  if (box) {
    const padX = Math.max(0.14, box.w * 0.6)
    const padY = Math.max(0.14, box.h * 0.6)
    const x0 = clamp(box.x - padX, 0, 1)
    const y0 = clamp(box.y - padY, 0, 1)
    const x1 = clamp(box.x + box.w + padX, 0, 1)
    const y1 = clamp(box.y + box.h + padY, 0, 1)
    sx = Math.floor(x0 * natW)
    sy = Math.floor(y0 * natH)
    sw = Math.max(16, Math.ceil((x1 - x0) * natW))
    sh = Math.max(16, Math.ceil((y1 - y0) * natH))
    cropped = true
  }
  const scale = Math.min(1, clamp(Number(maxDim) || 768, 384, 1280) / Math.max(sw, sh))
  const width = Math.max(16, Math.round(sw * scale))
  const height = Math.max(16, Math.round(sh * scale))
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext("2d")
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, width, height)
  if (tone) {
    const pixels = ctx.getImageData(0, 0, width, height)
    applyPageTone(pixels.data, tone.mode, tone)
    ctx.putImageData(pixels, 0, 0)
  }
  const dataUrl = canvas.toDataURL("image/jpeg", 0.82)
  const comma = dataUrl.indexOf(",")
  if (comma < 0) throw new Error("Không thể mã hóa ảnh trang để AI xem.")
  return {
    mimeType: "image/jpeg",
    base64: dataUrl.slice(comma + 1),
    width,
    height,
    cropped,
  }
}

export function createAgentTools({
  state,
  byId: liveById,
  selectedPage: liveSelectedPage,
  selectedIndex = () => -1,
  selectPage,
  checkpoint: liveCheckpoint,
  render: liveRender,
  commitLiveForm: liveCommitLiveForm,
  readTranslationSettings,
  registerFontName,
  readEditorHistory = null,
  // Desktop OCR through the panel's native pipeline, and the review card's token-checked undo.
  runOcr = null,
  undoLastAiApply = null,
  qaReview = null,
  translationMemory = null,
  renderFontOptions: liveRenderFontOptions,
  onTodosChange,
  onPlanSubmit,
  onAskUser,
  onApproveTool,
  searchConfig = () => ({ provider: "auto", searchUrl: "", searchApiKey: "" }),
  searchWebFn = defaultSearchWeb,
  fetchWebPageFn = defaultFetchWebPage,
  makeBoxFn = defaultMakeBox,
  autoFitBoxFn = defaultAutoFitBox,
  textOverflowsFn = defaultTextOverflows,
  capturePageImageFn = defaultCapturePageImage,
  detectBubblesFn = detectImageBubbles,
  getProjectRevision = () => 0,
  getQueueSnapshot = null,
  getProjectHealth = null,
  inspectImportSession = null,
  inspectHandoffSession = null,
  getResourceBudget = null,
  getContinuityBoard = null,
  getVoiceCards = () => [],
  getRecipeTimeline = null,
  getAvailableCapabilities = () => [],
  pixelCache = null,
  // Extra descriptors (a project catalogue, a future desktop-bridged tool) join the built-in ones
  // before registration, so they are validated and dispatched on the same terms.
  extraTools = [],
}) {
  // Spilled tool output lives with this tools object, so one chat session never reads another's.
  const spillStore = createSpillStore()
  const proposalStore = new Map()
  const stagedProposals = new Map()
  // Spilled tool output belongs to the project it was read from: the ids are sequential, so
  // without this a later project could recall the previous project's dialogue by guessing one.
  const liveActivity = state
  let spillProjectId = state.projectId ?? null
  let currentTodos = []
  let currentPlan = null
  let reviewSession = null
  let reviewRejections = []
  // Edit mode's write boundary (agent-mentions `resolveMentionScope`); null means unrestricted.
  let reviewScope = null
  let reviewProjectId = null
  let reviewContext = null
  const liveContext = {
    state, byId: liveById, selectedPage: liveSelectedPage, selectedIndex, selectPage,
    checkpoint: liveCheckpoint, render: liveRender, commitLiveForm: liveCommitLiveForm,
    readTranslationSettings, registerFontName, renderFontOptions: liveRenderFontOptions,
  }

  // Handlers close over their own dependencies, never a temporarily swapped live state. Domain factories
  // receive the active context explicitly; tools touching turn todos/plans, page view or session spill stay inline.
  const createCatalog = ({
    state, byId, selectedPage, selectedIndex, selectPage, checkpoint = () => {}, render = () => {}, commitLiveForm = () => {},
    readTranslationSettings, registerFontName, renderFontOptions, draft = false,
  }) => [
    ...webTools({
      searchConfig,
      searchWebFn,
      fetchWebPageFn,
    }),
    ...editorTools({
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
    }),
    ...letteringTools({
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
    }),
    {
      name: "todo_write",
      category: "meta",
      timeoutMs: 5000,
      description:
        "Ghi hoặc cập nhật toàn bộ danh sách việc cần làm cho tác vụ nhiều bước (bỏ qua nếu chỉ có 1-2 bước đơn giản). Giữ đúng 1 mục `in_progress` khi đang làm và đánh dấu `completed` ngay khi xong.",
      parameters: {
        type: "object",
        properties: {
          todos: {
            type: "array",
            description: "Toàn bộ danh sách công việc mới (thay thế danh sách trước đó).",
            items: {
              type: "object",
              properties: {
                content: { type: "string", description: "Mô tả ngắn gọn từng bước." },
                status: {
                  type: "string",
                  enum: ["pending", "in_progress", "completed"],
                  description: "pending | in_progress | completed",
                },
              },
              required: ["content", "status"],
            },
          },
        },
        required: ["todos"],
      },
      async run(args) {
        const todos = validateTodoList(args?.todos)
        currentTodos = todos
        onTodosChange?.(todos)
        const count = (st) => todos.filter((t) => t.status === st).length
        const counts = {
          pending: count("pending"),
          inProgress: count("in_progress"),
          completed: count("completed"),
        }
        return {
          summary: `Danh sách bước: ${counts.completed}/${todos.length} xong (${counts.inProgress} đang làm)`,
          data: { todos, counts },
          modelText: `Đã cập nhật danh sách công việc: ${counts.pending} chờ, ${counts.inProgress} đang làm, ${counts.completed} xong.`,
        }
      },
    },
    {
      name: "submit_plan",
      category: "plan",
      timeoutMs: 5000,
      description:
        "Chỉ dùng khi Chế độ Kế hoạch (Plan Mode) đang bật. Trình bày bản kế hoạch Markdown hoàn chỉnh (bắt đầu bằng tiêu đề `# ...`) để người dùng duyệt trước khi bấm Thực thi kế hoạch.",
      parameters: {
        type: "object",
        properties: {
          plan: {
            type: "string",
            description: "Bản kế hoạch đầy đủ dạng Markdown, bắt đầu bằng tiêu đề `# Tên kế hoạch`.",
          },
        },
        required: ["plan"],
      },
      async run(args) {
        const planText = String(args?.plan || "").trim()
        if (!/^#\s+\S/.test(planText)) {
          throw new Error("Kế hoạch phải bắt đầu bằng tiêu đề Markdown `# ...` và không được rỗng.")
        }
        const title = firstMarkdownHeading(planText) || "Kế hoạch biên tập"
        currentPlan = { title, markdown: planText, createdAt: Date.now() }
        onPlanSubmit?.(currentPlan)
        return {
          summary: `Đã lập kế hoạch: ${title}`,
          data: { title, markdown: planText },
          modelText: `Đã gửi kế hoạch "${title}" cho người dùng duyệt. Dừng chỉnh sửa và chờ người dùng bấm "Thực thi kế hoạch" hoặc góp ý thêm.`,
        }
      },
    },
    ...qaTools({
      state,
      selectedPage,
      readTranslationSettings,
      textOverflowsFn,
      resolveTargetPages,
    }),
    {
      name: "inspect_page_image",
      category: "read",
      sandbox: { dom: true },
      isConcurrencySafe: true,
      timeoutMs: 12000,
      description:
        "Xem trực tiếp hình ảnh trang truyện hiện tại (hoặc ảnh cắt phóng to xung quanh một khung thoại cụ thể) để quan sát biểu cảm nhân vật, bối cảnh, đại từ xưng hô hoặc kiểm tra chữ có đè lên nét vẽ không. Dùng toneMode để thử Curves hoặc Posterize trên ảnh đính kèm mà không thay đổi trang. So sánh với một lượt không có toneMode trước khi gợi ý thông số.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", description: "Số trang (1-based). Mặc định trang đang mở." },
          boxId: { type: "string", description: "Mã khung thoại (tùy chọn) để cắt phóng to xung quanh bong bóng thoại và nhân vật đang nói." },
          maxDim: { type: "integer", description: "Cạnh lớn nhất (px, 384–1280, mặc định 768)." },
          toneMode: { type: "string", enum: ["curves", "posterize"], description: "Hiệu ứng chỉ áp dụng trên ảnh xem trước." },
          curveShadows: { type: "number", minimum: 0, maximum: 255, description: "Curves: đầu ra của mức 64, mặc định 64." },
          curveMidtones: { type: "number", minimum: 0, maximum: 255, description: "Curves: đầu ra của mức 128, mặc định 128." },
          curveHighlights: { type: "number", minimum: 0, maximum: 255, description: "Curves: đầu ra của mức 192, mặc định 192." },
          posterizeLevels: { type: "integer", minimum: 2, maximum: 255, description: "Posterize: số bậc mỗi kênh, mặc định 4." },
        },
      },
      async run(args) {
        const { page, index } = resolvePage(state, selectedPage, args?.pageIndex)
        if (!page) throw new Error("Không tìm thấy trang để xem ảnh.")
        const box = args?.boxId ? page.boxes.find((b) => b.id === args.boxId) : null
        if (args?.boxId && !box) throw new Error(`Không tìm thấy khung "${args.boxId}" trên trang ${index + 1}.`)
        const { toneMode, curveShadows, curveMidtones, curveHighlights, posterizeLevels } = args ?? {}
        const tone = toneMode === "curves" ? { mode: toneMode, curveShadows, curveMidtones, curveHighlights }
          : toneMode === "posterize" ? { mode: toneMode, posterizeLevels } : null
        if (toneMode != null && !tone) throw new Error("Invalid preview tone mode")
        const captured = await capturePageImageFn(page, { box, maxDim: args?.maxDim, ...(tone && { tone }) })
        return {
          summary: box
            ? `Đã đính kèm ảnh cắt quanh khung "${box.id}" (trang ${index + 1}, ${captured.width}×${captured.height})`
            : `Đã đính kèm ảnh trang ${index + 1} (${captured.width}×${captured.height})`,
          data: {
            pageIndex: index + 1,
            pageName: page.name,
            boxId: box?.id ?? null,
            cropped: Boolean(captured.cropped),
            ...(tone && { tone }),
            width: captured.width,
            height: captured.height,
          },
          attachment: {
            mimeType: captured.mimeType,
            base64: captured.base64,
          },
        }
      },
    },
    {
      name: "navigate_page",
      category: "read",
      sandbox: { dom: true },
      timeoutMs: 5000,
      description: "Chuyển trình biên tập sang trang chỉ định (1-based) để người dùng theo dõi trực tiếp.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", description: "Số thứ tự trang cần mở (1-based)." },
        },
        required: ["pageIndex"],
      },
      async run(args) {
        const { page, index } = resolvePage(state, selectedPage, args?.pageIndex)
        if (!page) throw new Error(`Không tồn tại trang số ${args?.pageIndex}.`)
        if (selectPage) selectPage(page)
        else {
          state.pageId = page.id
          state.boxId = null
          state.selectedBoxIds?.clear()
          render()
        }
        return {
          summary: `Đã chuyển sang trang ${index + 1} (${page.name})`,
          data: { pageIndex: index + 1, pageName: page.name, boxCount: page.boxes.length },
        }
      },
    },
    ...boxArrangementTools({
      state,
      selectedPage,
      commitLiveForm,
      checkpoint,
      render,
      resolvePage,
      resolveBoxIds,
    }),
    {
      name: "ask_user",
      category: "interaction",
      sandbox: { host: ["askUser"] },
      timeoutMs: 0,
      description:
        "Đặt một câu hỏi trắc nghiệm ngắn cho người dùng ngay trong khung chat khi cần xác nhận cách dịch tên riêng, xưng hô hoặc phương án biên tập trước khi tiếp tục.",
      parameters: {
        type: "object",
        properties: {
          header: { type: "string", description: "Tiêu đề ngắn (vd: 'Chọn cách xưng hô')." },
          question: { type: "string", description: "Câu hỏi cụ thể cần người dùng chọn." },
          options: {
            type: "array",
            description: "Danh sách 2-4 lựa chọn gợi ý (đặt lựa chọn khuyên dùng đầu tiên).",
            items: {
              type: "object",
              properties: {
                label: { type: "string", description: "Nhãn ngắn của lựa chọn." },
                description: { type: "string", description: "Giải thích ngắn 1 câu." },
              },
              required: ["label"],
            },
          },
          allowCustom: { type: "boolean", description: "Cho phép người dùng gõ câu trả lời khác (mặc định true)." },
        },
        required: ["question"],
      },
      async run(args, { signal }) {
        const question = String(args?.question || "").trim()
        if (!question) throw new Error("Câu hỏi không được để trống.")
        if (!onAskUser) {
          throw new Error("Giao diện hiện không hỗ trợ thẻ hỏi tương tác; hãy hỏi người dùng trực tiếp trong tin nhắn.")
        }
        const options = Array.isArray(args?.options)
          ? args.options
            .filter((o) => o && typeof o.label === "string" && o.label.trim())
            .slice(0, 5)
            .map((o) => ({ label: o.label.trim().slice(0, 120), description: String(o.description || "").trim().slice(0, 200) }))
          : []
        const reply = await onAskUser({
          header: String(args?.header || "Cần bạn chọn").trim().slice(0, 80),
          question,
          options,
          allowCustom: args?.allowCustom !== false,
          signal,
        })
        if (!reply || reply.cancelled) {
          return {
            summary: "Người dùng đã bỏ qua câu hỏi",
            data: { cancelled: true },
            modelText: "Người dùng đã hủy thẻ hỏi để tự trả lời; hãy dừng chỉnh sửa và chờ chỉ dẫn thêm.",
          }
        }
        return {
          summary: `Người dùng chọn: ${reply.answer}`,
          data: { answer: reply.answer, custom: Boolean(reply.custom) },
          modelText: `Người dùng đã trả lời: ${reply.answer}`,
        }
      },
    },
    {
      // Project-scoped counterparts to DeepSeek Harness' glob and bounded read operations.
      name: "list_chapter_pages",
      category: "read",
      isConcurrencySafe: true,
      description: "Tìm các trang theo tên hoặc các trang còn lời thoại Chưa đặt. Danh sách phân trang và giữ số trang gốc.",
      parameters: {
        type: "object",
        properties: {
          nameContains: { type: "string", description: "Một phần tên tệp, không phân biệt hoa thường." },
          hasUnplaced: { type: "boolean", description: "Nếu true, chỉ đọc các trang còn lời thoại Chưa đặt." },
          offset: { type: "integer", description: "Số kết quả khớp đã đọc (mặc định 0)." },
        },
        additionalProperties: false,
      },
      async run({ nameContains, hasUnplaced, offset }) {
        const query = String(nameContains ?? "").toLowerCase().trim()
        const matches = state.pages.flatMap((page, index) => {
          const unplacedCount = page.unplaced?.length ?? 0
          if (!page.name.toLowerCase().includes(query) || (hasUnplaced && !unplacedCount)) return []
          return [{ pageIndex: index + 1, name: page.name, boxCount: page.boxes.length, unplacedCount }]
        })
        const start = clamp(offset ?? 0, 0, matches.length)
        const pages = matches.slice(start, start + 12)
        const end = start + pages.length
        return {
          summary: `Đã đọc ${pages.length}/${matches.length} trang khớp`,
          data: { pages, total: matches.length, nextOffset: end < matches.length ? end : null },
        }
      },
    },
    {
      name: "read_script_excerpt",
      category: "read",
      isConcurrencySafe: true,
      description: "Đọc một đoạn lời thoại đã đặt theo thứ tự khung. Trả văn bản hiện tại và câu nguồn nếu đã lưu từ lượt dịch.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", description: "Số trang (1-based). Bỏ trống để đọc trang đang mở." },
          offset: { type: "integer", description: "Số khung đã đọc (mặc định 0)." },
        },
        additionalProperties: false,
      },
      async run({ pageIndex, offset }) {
        const { page, index } = resolvePage(state, selectedPage, pageIndex)
        if (!page) throw new Error("Không tìm thấy trang cần đọc.")
        const start = clamp(offset ?? 0, 0, page.boxes.length)
        const lines = page.boxes.slice(start, start + 12).map((box, i) => ({
          index: start + i + 1,
          boxId: box.id,
          text: truncateSafe(box.text, 500),
          source: box.translationStamp ? truncateSafe(box.translationStamp.source, 500) : null,
        }))
        const end = start + lines.length
        return {
          summary: `Trang ${index + 1}: đã đọc ${lines.length}/${page.boxes.length} khung`,
          data: { pageIndex: index + 1, lines, total: page.boxes.length, nextOffset: end < page.boxes.length ? end : null },
        }
      },
    },
    {
      // Like DeepSeek Harness' literal edit, this changes only one uniquely matched excerpt.
      name: "replace_box_text_exact",
      category: "write",
      sandbox: { dom: true },
      description: "Thay đúng một đoạn văn bản khớp trong một khung. Từ chối nếu đoạn đã đổi hoặc xuất hiện nhiều lần.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", description: "Số trang (1-based)." },
          boxId: { type: "string", description: "ID của khung trên trang." },
          oldText: { type: "string", description: "Đoạn cũ cần khớp chính xác, bao gồm dấu và khoảng trắng." },
          newText: { type: "string", description: "Đoạn thay thế. Dùng chuỗi rỗng để xóa đoạn khớp." },
        },
        required: ["pageIndex", "boxId", "oldText", "newText"],
        additionalProperties: false,
      },
      async run({ pageIndex, boxId, oldText, newText }) {
        if (!oldText.length) throw new Error("Đoạn cũ không được rỗng.")
        commitLiveForm()
        const { page } = resolvePage(state, selectedPage, pageIndex)
        const box = page?.boxes.find((candidate) => candidate.id === boxId)
        if (!box) throw new Error("Không tìm thấy khung trên trang đã chọn.")
        const at = box.text.indexOf(oldText)
        if (at < 0) throw new Error("Đoạn cũ không còn khớp. Hãy đọc lại khung.")
        if (box.text.indexOf(oldText, at + 1) >= 0) throw new Error("Đoạn cũ xuất hiện nhiều lần. Hãy thêm ngữ cảnh.")
        if (oldText !== newText) {
          checkpoint()
          box.text = box.text.slice(0, at) + newText + box.text.slice(at + oldText.length)
          render()
        }
        return {
          summary: oldText === newText ? "Đoạn văn bản giữ nguyên" : "Đã thay một đoạn trong khung",
          data: { pageIndex, boxId, text: box.text },
        }
      },
    },
    {
      name: recallOutputToolName,
      category: "read",
      isConcurrencySafe: true,
      timeoutMs: 4000,
      description:
        "Read back part of an earlier tool result that was cut short and marked '[output spilled: id=...]'. Pass that id and an offset to page through the omitted text.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "The spill id from the notice, such as out_1." },
          offset: { type: "integer", description: "Character offset to start reading from (default 0)." },
          limit: { type: "integer", description: `Characters to return (1-${recallMaxLimit}, default ${recallDefaultLimit}).` },
        },
        required: ["id"],
      },
      async run(args) {
        const page = recallSpilledOutput(spillStore, args)
        if (!page) {
          throw new Error(`No spilled output with id "${String(args?.id ?? "")}"; it may have been evicted.`)
        }
        const footer = page.nextOffset === null
          ? "[end of output]"
          : `[more available: call ${recallOutputToolName} with id=${args.id} offset=${page.nextOffset}]`
        return {
          summary: `Đã đọc lại ${page.text.length}/${page.totalChars} ký tự của ${args.id}`,
          data: { id: args.id, offset: page.offset, nextOffset: page.nextOffset, totalChars: page.totalChars },
          modelText: `${page.text}\n${footer}`,
        }
      },
    },
    ...canvasAndLayoutTools({
      resolvePage: (index) => resolvePage(state, selectedPage, index),
      direction: () => readTranslationSettings?.()?.direction,
      makeBox: (page, rect, text) => makeBoxFn(page, rect, text, state.defaultFont),
      autoFitBox: autoFitBoxFn,
      textOverflows: textOverflowsFn,
      draft,
    }),
    ...specializedMangaTools({
      state,
      selectedPage,
      resolvePage: (index) => resolvePage(state, selectedPage, index),
      resolveTargetPages: (index) => resolveTargetPages(state, selectedPage, index),
      readTranslationSettings,
      commitLiveForm,
      checkpoint,
      render,
      normalizeFontName,
      registerFontName,
      renderFontOptions,
      makeBox: (page, rect, text) => makeBoxFn(page, rect, text, state.defaultFont),
      autoFitBox: autoFitBoxFn,
      textOverflows: textOverflowsFn,
      qaReview,
      translationMemory,
      getProjectRevision,
      pixelCache,
      getReviewState: () => ({
        active: Boolean(reviewSession),
        changes: reviewSession?.changes ?? [],
        baselinePages: reviewContext?.baselinePages ?? null,
        workingPages: reviewContext?.working?.state?.pages ?? null,
      }),
      draft,
    }),
    ...nextGenAgentTools({
      state,
      selectedPage,
      resolvePage: (index) => resolvePage(state, selectedPage, index),
      readTranslationSettings,
      qaReview,
      textOverflows: textOverflowsFn,
      draft,
      getProjectRevision,
      getQueueSnapshot,
      getProjectHealth,
      inspectImportSession,
      inspectHandoffSession,
      getResourceBudget,
      getContinuityBoard,
      getVoiceCards,
      getRecipeTimeline,
      getAvailableCapabilities,
      proposalStore,
      stagedProposals,
    }),
  ]

  // The catalog above is the whole of what this module knows about a tool; permissions, timeouts and
  // dispatch belong to the registry, which validates every entry as it is registered.
  const registry = createToolRegistry(
    [...createCatalog(liveContext), ...(Array.isArray(extraTools) ? extraTools : [])],
    { host: { askUser: Boolean(onAskUser), ocr: typeof runOcr === "function", undoReview: typeof undoLastAiApply === "function" } },
  )

  function projectChanged() {
    return Boolean(reviewSession) && reviewProjectId != null && reviewProjectId !== state.projectId
  }

  function assertReview(context) {
    if (projectChanged() || context !== reviewContext || context.session !== reviewSession) {
      throw new Error("AGENT_REVIEW_PROJECT_CHANGED")
    }
  }

  function workingContext(source, settings, glossary) {
    const workingState = {
      ...source,
      pages: clonePagesForDraft(source.pages),
      queue: structuredClone(source.queue ?? []),
      presets: structuredClone(source.presets ?? []),
      selectedBoxIds: new Set(source.selectedBoxIds ?? []),
    }
    const field = glossary === null ? null : { value: glossary, dispatchEvent() {} }
    const selectedPage = () => workingState.pages.find((page) => page.id === workingState.pageId) ?? null
    const readSettings = () => ({ ...settings, ...(field && { glossary: field.value }) })
    const context = {
      state: workingState,
      field,
      readSettings,
      selectedPage,
      selectedIndex: () => workingState.pages.indexOf(selectedPage()),
    }
    context.tools = new Map(createCatalog({
      ...context,
      draft: true,
      byId: (id) => id === "translation-glossary" ? field : null,
      readTranslationSettings: readSettings,
      selectPage: (page) => {
        workingState.pageId = page.id
        workingState.boxId = null
        workingState.selectedBoxIds.clear()
        if (!projectChanged()) {
          const livePage = state.pages.find((item) => item.id === page.id)
          if (livePage) selectPage?.(livePage)
        }
      },
    }).map((tool) => [tool.name, tool]))
    return context
  }

  function getReviewContext() {
    if (reviewContext) return reviewContext
    if (projectChanged()) throw new Error("AGENT_REVIEW_PROJECT_CHANGED")
    liveCommitLiveForm?.()
    if (projectChanged()) throw new Error("AGENT_REVIEW_PROJECT_CHANGED")
    const settings = structuredClone(readTranslationSettings?.() ?? {})
    const field = liveById("translation-glossary")
    const glossary = field ? String(field.value ?? "") : null
    const source = {
      pages: state.pages, queue: state.queue, presets: state.presets,
      projectId: reviewProjectId,
      pageId: liveSelectedPage?.()?.id ?? state.pageId ?? null,
      boxId: state.boxId, selectedBoxIds: state.selectedBoxIds,
      defaultFont: state.defaultFont, layerId: state.layerId,
    }
    const working = workingContext(source, settings, glossary)
    reviewContext = {
      session: reviewSession,
      settings,
      baselinePages: clonePagesForDraft(working.state.pages),
      baselineGlossary: glossary,
      working,
      proposals: [],
      writes: Promise.resolve(),
    }
    return reviewContext
  }

  function getRuntimeSnapshot() {
    if (projectChanged()) return { projectId: reviewProjectId, unavailable: true, reason: "AGENT_REVIEW_PROJECT_CHANGED" }
    const context = reviewSession ? getReviewContext().working : liveContext
    const { state, selectedPage, selectedIndex } = context
    const readTranslationSettings = context.readSettings ?? liveContext.readTranslationSettings
    const settings = readTranslationSettings?.() ?? {}
    const current = selectedPage?.() ?? null
    const currentIdx = selectedIndex?.() ?? -1
    let overflowCount = 0
    if (current) {
      for (const box of current.boxes) {
        try {
          if (textOverflowsFn(current, box)) overflowCount++
        } catch {
          // Ignore measurement errors in headless test environments.
        }
      }
    }
    // Directives belong to a term, so the count the model sees is terms, not text lines.
    const glossaryCount = parseTerminologyGraph(settings.glossary ?? "").terms.length
    return {
      pageCount: state.pages.length,
      currentPageIndex: currentIdx >= 0 ? currentIdx + 1 : null,
      currentPageName: current?.name ?? null,
      currentPageSize: current?.image?.naturalWidth
        ? `${current.image.naturalWidth}×${current.image.naturalHeight}px`
        : "",
      boxCount: current?.boxes.length ?? 0,
      overflowCount,
      unplacedCount: current?.unplaced?.length ?? 0,
      queueCount: state.queue?.length ?? 0,
      glossaryCount,
      presetNames: (state.presets ?? []).map((p) => p.name),
      notesPreview: String(settings.notes || "").replace(/\s+/g, " ").trim().slice(0, 160),
      styleGuideActive: Boolean(normalizeStyleGuide(settings.styleGuide)),
    }
  }

  // Each successful tool advances a private draft; failed or out-of-scope writes discard it.
  async function runStagedReview(tool, args, { signal, callId = "" } = {}, context) {
    assertReview(context)
    if (!context.working.tools.has(tool.name)) throw new Error("AGENT_REVIEW_TOOL_NOT_ISOLATED")
    const working = workingContext(context.working.state, context.settings, context.working.field?.value ?? null)
    const outcome = await working.tools.get(tool.name).run(args ?? {}, { signal })
    assertReview(context)
    if (signal?.aborted) throw new Error("AGENT_REVIEW_CANCELLED")
    const proposed = diffPages(context.baselinePages, working.state.pages, { toolName: tool.name, toolCallId: callId })
    const glossaryChange = working.field ? diffGlossaryChange(context.baselineGlossary, working.field.value, { toolName: tool.name, toolCallId: callId }) : null
    if (glossaryChange) proposed.push(glossaryChange)
    const outside = proposed.filter((change) => !changeWithinScope(reviewScope, change))
    if (outside.length) {
      const sample = outside.slice(0, 3).map((change) => describeChange(change)).join("; ")
      throw new Error(`Chế độ Sửa (Edit): ${outside.length} thay đổi nằm ngoài phạm vi người dùng đã chọn nên không được đề xuất (${sample}). Chỉ sửa đúng đối tượng trong edit_scope.`)
    }
    const previous = new Map(context.proposals.map((change) => [changeKey(change), change]))
    const changes = proposed.filter((change) => {
      const before = previous.get(changeKey(change))
      return !before || JSON.stringify(before.after) !== JSON.stringify(change.after)
    })
    for (const change of changes) change.blocked = isRejectedChange(reviewRejections, change)
    const keys = new Set(proposed.map(changeKey))
    const rows = context.session.changes
    for (let index = rows.length - 1; index >= 0; index--) {
      if (rows[index].status !== "applied" && !keys.has(changeKey(rows[index]))) rows.splice(index, 1)
    }
    context.session.add(changes)
    context.proposals = proposed
    context.working = working
    if (outcome?.data?.idempotenceKey && outcome?.data?.proposalId) {
      stagedProposals.set(outcome.data.proposalId, {
        key: outcome.data.idempotenceKey,
        restore: Array.isArray(outcome._stagedRestore) ? outcome._stagedRestore : [],
      })
    }

    if (!changes.length) {
      return {
        summary: outcome?.summary ?? "Không có thay đổi nào",
        data: { ...(outcome?.data ?? {}), staged: true, changes: [] },
      }
    }

    const blocked = changes.filter((change) => change.blocked)
    const fresh = changes.filter((change) => !change.blocked)
    const lines = [`Đã đề xuất ${changes.length} thay đổi và CHƯA áp dụng gì:`]
    for (const change of changes.slice(0, 8)) lines.push(`- ${describeChange(change)}`)
    if (outcome?.modelText) lines.push(outcome.modelText)
    if (blocked.length) {
      lines.push(`${blocked.length} thay đổi trùng với thay đổi người dùng đã từ chối trước đây; chỉ được áp dụng nếu người dùng chọn lại.`)
    }
    lines.push("Người dùng sẽ tự chọn từng thay đổi để áp dụng, nên đừng coi chúng là đã xong.")
    return {
      summary: fresh.length
        ? `Đã đề xuất ${changes.length} thay đổi, chờ duyệt`
        : `Bỏ qua ${blocked.length} thay đổi đã bị từ chối trước đó`,
      data: { staged: true, proposed: outcome?.data, blocked: blocked.length, changes },
      modelText: lines.join("\n"),
    }
  }

  return {
    spillStore,
    definitions(flags = {}) {
      return registry.definitions(flags)
    },
    inspect(flags = {}) {
      return registry.inspect(flags)
    },
    names() {
      return registry.names()
    },
    isConcurrencySafe(name) {
      return registry.isConcurrencySafe(name)
    },
    categoryOf(name) {
      return registry.categoryOf(name)
    },
    timeoutMs(name) {
      return registry.timeoutMs(name)
    },
    outputBudgetOf(name) {
      return registry.outputBudgetOf(name)
    },
    requiresApproval(name, args) {
      return registry.requiresApproval(name, args)
    },
    forceManualReviewOf(name) {
      return registry.forceManualReviewOf(name)
    },
    sandboxOf(name) {
      return registry.sandboxOf(name)
    },
    parametersOf(name) {
      return registry.parametersOf(name)
    },
    needsApproval(name, args, { confirmBulkEdits = false, forceWriteApproval = false } = {}) {
      const tool = registry.get(name)
      if (!tool) return false
      // Direct writes (undo_last_ai_apply) always require human approval so the pipeline disables
      // its short timeout while waiting for the user and records approvalRequired accurately.
      if (tool.direct) return true
      // Once the model has read untrusted web content in this turn, every mutation needs a
      // human decision (prompt-injection containment), not just the bulk/destructive ones.
      if (forceWriteApproval && tool.category === "write") return true
      return Boolean(confirmBulkEdits && tool.requiresApproval?.(args) === true)
    },
    getRuntimeSnapshot,
    getTodos() {
      return currentTodos
    },
    setTodos(todos) {
      currentTodos = Array.isArray(todos) ? todos : []
      onTodosChange?.(currentTodos)
    },
    getPlan() {
      return currentPlan
    },
    resetTurnState() {
      currentTodos = []
      currentPlan = null
      stagedProposals.clear()
    },
    // Opens the review window for one turn. Until endReview() every write tool stages its effect
    // instead of applying it; `rejections` is the project's memory of refused changes. `scope`
    // (Edit mode) rejects any staged write whose difference leaves the user's chosen targets; it
    // only exists alongside a session, because the check runs on the staged difference.
    beginReview(session, { rejections = [], scope = null } = {}) {
      reviewSession = session ?? null
      reviewProjectId = reviewSession ? reviewSession.projectId ?? state.projectId ?? null : null
      reviewContext = null
      reviewRejections = Array.isArray(rejections) ? rejections : []
      reviewScope = reviewSession && scope && typeof scope === "object" ? scope : null
      stagedProposals.clear()
      return Boolean(reviewSession)
    },
    endReview() {
      reviewSession = null
      reviewProjectId = null
      reviewContext = null
      reviewRejections = []
      reviewScope = null
      stagedProposals.clear()
    },
    isReviewing() {
      return Boolean(reviewSession)
    },
    async execute(name, args, { allowEdits = true, allowWebSearch = true, planMode = false, disabledTools = null, confirmBulkEdits = false, forceWriteApproval = false, signal, callId = "" } = {}) {
      if (projectChanged()) return { ok: false, error: "AGENT_REVIEW_PROJECT_CHANGED" }
      const projectId = state.projectId ?? null
      if (spillProjectId !== projectId) {
        spillStore.clear()
        proposalStore.clear()
        stagedProposals.clear()
        spillProjectId = projectId
      }
      const activeReview = reviewSession
      const flags = { allowEdits, allowWebSearch, planMode, disabledTools }
      const tool = registry.get(name)
      if (!tool) return { ok: false, error: `Công cụ không tồn tại: ${name}` }
      if (!registry.isAvailable(tool, flags)) return registry.denial(tool, flags)
      const approvalRequired = tool.direct
        || (forceWriteApproval && tool.category === "write")
        || Boolean(confirmBulkEdits && tool.requiresApproval?.(args) === true)
      if (approvalRequired) {
        // Fail closed: never mutate without a real approver when approval is required.
        if (!onApproveTool) {
          return {
            ok: false,
            category: tool.category,
            code: TOOL_APPROVAL_UNAVAILABLE,
            error: `Cần người dùng phê duyệt thao tác "${name}" nhưng giao diện hiện không hỗ trợ hộp thoại duyệt.`,
          }
        }
        const decision = await onApproveTool({ name, args, signal })
        if (projectChanged() || activeReview !== reviewSession) return { ok: false, error: "AGENT_REVIEW_PROJECT_CHANGED" }
        if (!decision?.approved) {
          return {
            ok: false,
            category: tool.category,
            code: TOOL_APPROVAL_REJECTED,
            error: decision?.reason
              ? `Người dùng từ chối thao tác "${name}": ${decision.reason}`
              : `Người dùng đã từ chối thực thi thao tác "${name}".`,
          }
        }
      }
      if (projectChanged() || activeReview !== reviewSession) return { ok: false, error: "AGENT_REVIEW_PROJECT_CHANGED" }
      const context = reviewSession ? getReviewContext() : null
      const result = await registry.dispatch(name, args, {
        flags,
        signal,
        ...(context && {
          run: (entry, validated, meta) => {
            if (entry.category === "write" && !entry.direct) {
              const run = () => runStagedReview(entry, validated, { ...meta, callId }, context)
              const pending = context.writes.then(run)
              context.writes = pending.catch(() => {})
              return pending
            }
            const handler = entry.direct ? entry : context.working.tools.get(entry.name) ?? entry
            return handler.run(validated, meta)
          },
        }),
      })
      if (context && (projectChanged() || context !== reviewContext)) {
        return { ok: false, error: "AGENT_REVIEW_PROJECT_CHANGED" }
      }
      return result
    },
  }
}
