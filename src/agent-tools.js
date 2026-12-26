import { seriesContext } from "./series.js"
import { canvasAndLayoutTools } from "./agent-canvas-tools.js"
import { specializedMangaTools } from "./agent-manga-tools.js"
import { nextGenAgentTools } from "./agent-nextgen-tools.js"
import { detectImageBubbles } from "./bubble-processing.js"
import { TOOL_APPROVAL_REJECTED, TOOL_APPROVAL_UNAVAILABLE } from "./agent-pipeline.js"
import { autoFitBox as defaultAutoFitBox, clamp, makeBox as defaultMakeBox, textOverflows as defaultTextOverflows } from "./canvas.js"
import { changeKey, changeWithinScope, clonePagesForDraft, describeChange, diffGlossaryChange, diffPages, isRejectedChange } from "./agent-review.js"
import { lintChapter } from "./linter.js"
import { cleanupRectangle } from "./cleanup.js"
import {
  addLayer, addStroke, cleanLayerName, ensurePageLayers, layerLimit, layerLocked, layerNameLimit,
  layerOpacity, layerVisible, moveLayer, pageLayers, removeLayer, setLayerLocked, strokeLayer, strokeTarget,
  strokeVisible,
} from "./layers.js"
import { applyPageTone } from "./page-tone.js"
import { overlapScore, toCoordinates, toRectangle } from "./placement.js"
import { validateRetouchStroke } from "./retouch.js"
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
import { PRESET_RESET_DEFAULTS } from "./presets.js"
import { lintStyleGuide, normalizeStyleGuide } from "./style-guide.js"
import { alignBoxes, distributeBoxes, findMatches, replaceMatches } from "./tools.js"
import { createToolRegistry } from "./tool-registry.js"
import {
  createSpillStore,
  recallDefaultLimit,
  recallMaxLimit,
  recallOutputToolName,
  recallSpilledOutput,
} from "./tool-spill.js"
import { translationSignature } from "./translation.js"
import {
  EXTERNAL_WEB_CONTENT_NOTICE,
  fetchWebPage as defaultFetchWebPage,
  searchWeb as defaultSearchWeb,
  truncateSafe,
} from "./web-search.js"

const hexColor = /^#[\da-f]{6}$/i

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

  // Handlers close over their own dependencies, never a temporarily swapped live state.
  const createCatalog = ({
    state, byId, selectedPage, selectedIndex, selectPage, checkpoint = () => {}, render = () => {}, commitLiveForm = () => {},
    readTranslationSettings, registerFontName, renderFontOptions, draft = false,
  }) => [
    {
      name: "web_search",
      category: "web",
      sandbox: { network: true },
      isConcurrencySafe: true,
      timeoutMs: 18000,
      description:
        "Tìm kiếm thông tin trên web (tên nhân vật manga/anime, wiki, thuật ngữ tiếng Nhật/Hàn/Trung, từ lóng, SFX). Hỗ trợ tra 1 từ khóa (query) hoặc tối đa 5 từ khóa song song (queries).",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Một từ khóa tìm kiếm." },
          queries: {
            type: "array",
            items: { type: "string" },
            description: "Danh sách tối đa 5 từ khóa cần tra song song trong một lượt.",
          },
          limit: { type: "integer", description: "Tổng số kết quả tối đa cho cả lượt gọi (1-8, mặc định 5)." },
        },
      },
      async run(args, { signal }) {
        const cfg = searchConfig()
        const limit = clamp(Math.round(Number(args?.limit) || 5), 1, 8)
        const rawList = Array.isArray(args?.queries) && args.queries.length
          ? args.queries
          : [args?.query]
        const queries = [...new Set(rawList.map((q) => String(q || "").trim()).filter(Boolean))].slice(0, 5)
        if (!queries.length) throw new Error("Hãy cung cấp query hoặc queries để tìm kiếm.")

        // `limit` is the budget for the whole call, so every query asks for a fair share of it
        // instead of each one fetching the full amount and the merge silently keeping several
        // times what the caller asked for.
        const perQuery = clamp(Math.ceil(limit / queries.length), 1, limit)
        const batches = await Promise.all(queries.map((q) => searchWebFn(q, { ...cfg, limit: perQuery, signal })))
        const seen = new Set()
        const merged = []
        let provider = "web"
        outer: for (const batch of batches) {
          if (batch?.provider) provider = batch.provider
          for (const item of batch?.results ?? []) {
            if (merged.length >= limit) break outer
            if (!item?.url || seen.has(item.url)) continue
            seen.add(item.url)
            const snippet = truncateSafe(String(item.snippet || "").replace(/\s+/g, " ").trim(), 800)
            merged.push({ ...item, snippet })
          }
        }
        const sourcesMarkdown = merged.length
          ? merged.map((s) => `- [${s.title || s.url}](${s.url})${s.snippet ? ` — ${s.snippet}` : ""}`).join("\n")
          : "No results found."
        const modelText = [
          EXTERNAL_WEB_CONTENT_NOTICE,
          `Sources:\n${sourcesMarkdown}`,
          "Cite the relevant URLs above as markdown links in your answer.",
        ].join("\n\n")
        return {
          summary: `Tìm thấy ${merged.length} kết quả (${provider}) cho ${queries.length > 1 ? `${queries.length} từ khóa` : `"${queries[0]}"`}`,
          data: { queries, provider, results: merged },
          modelText,
        }
      },
    },
    {
      name: "fetch_url",
      category: "web",
      sandbox: { network: true },
      isConcurrencySafe: true,
      timeoutMs: 18000,
      description:
        "Đọc nội dung văn bản từ một URL HTTPS công khai (ví dụ bài Wikipedia/Fandom wiki lấy được từ web_search).",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Đường dẫn HTTPS công khai cần đọc." },
          maxChars: { type: "integer", description: "Giới hạn ký tự trả về (500-12000, mặc định 6000)." },
        },
        required: ["url"],
      },
      async run(args, { signal }) {
        const maxChars = clamp(Math.round(Number(args?.maxChars) || 6000), 500, 12000)
        const page = await fetchWebPageFn(args?.url, { maxChars, signal })
        const modelText = [
          EXTERNAL_WEB_CONTENT_NOTICE,
          `URL: ${page.url}`,
          page.title ? `Title: ${page.title}` : "",
          page.text,
        ].filter(Boolean).join("\n\n")
        return {
          summary: `Đã đọc "${page.title || page.url}" (${page.text.length} ký tự)`,
          data: page,
          modelText,
        }
      },
    },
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
    {
      name: "check_export_preflight",
      category: "read",
      sandbox: { dom: true },
      isConcurrencySafe: true,
      timeoutMs: 10000,
      description:
        "Chạy rà soát trước khi xuất (Preflight) trên toàn bộ chương hoặc một trang: phát hiện khung tràn chữ, câu chưa đặt, lỗi dịch và trang bị cũ so với cấu hình dịch mới.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", description: "Số trang (1-based). Bỏ trống để kiểm tra toàn bộ chương." },
        },
      },
      async run(args) {
        const { pages: targetPages, offset } = resolveTargetPages(state, selectedPage, args?.pageIndex)
        if (!targetPages.length) {
          return { summary: "Chưa có trang nào trong dự án.", data: { totalIssues: 0, issues: [] } }
        }
        const currentSig = translationSignature(readTranslationSettings?.() ?? {})
        const issues = []
        if (!Number.isInteger(args?.pageIndex) && state.queue.length) {
          issues.push({ type: "queue", text: `${state.queue.length} câu chưa đặt trong hàng chờ chương.` })
        }
        for (const page of targetPages) {
          const pIndex = state.pages.indexOf(page) + 1
          if (page.unplaced?.length) {
            issues.push({ type: "unplaced", pageIndex: pIndex, pageName: page.name, count: page.unplaced.length })
          }
          if (page.translationJob?.state === "error") {
            issues.push({ type: "translation_error", pageIndex: pIndex, pageName: page.name, error: page.translationJob.error })
          }
          if (page.translationJob?.state === "pending") {
            issues.push({ type: "translation_pending", pageIndex: pIndex, pageName: page.name })
          }
          if (page.translationJob?.state === "done" && page.translationJob.signature !== currentSig) {
            issues.push({ type: "translation_stale", pageIndex: pIndex, pageName: page.name })
          }
          for (const box of page.boxes) {
            let overflow = false
            try {
              overflow = Boolean(textOverflowsFn(page, box))
            } catch {
              overflow = false
            }
            if (overflow) {
              issues.push({
                type: "overflow",
                pageIndex: pIndex,
                pageName: page.name,
                boxId: box.id,
                text: box.text.slice(0, 70),
              })
            }
          }
        }
        const settings = readTranslationSettings?.() ?? {}
        const qa = lintChapter(targetPages, {
          glossaryText: settings.glossary ?? "",
          sourceLanguage: settings.source ?? "Japanese",
          targetLanguage: settings.target ?? "Vietnamese",
          maxIssues: 25,
        })
        for (const item of qa.issues) {
          if (item.severity !== "warning") continue
          issues.push({
            type: item.type,
            pageIndex: item.pageIndex + offset,
            pageName: item.pageName,
            boxId: item.boxId,
            text: item.message,
          })
        }
        return {
          summary: issues.length
            ? `Phát hiện ${issues.length} vấn đề trên ${targetPages.length} trang`
            : `Tất cả ${targetPages.length} trang đều đạt chuẩn, sẵn sàng xuất`,
          data: { checkedPages: targetPages.length, totalIssues: issues.length, qaSummary: qa.byType, issues: issues.slice(0, 50) },
        }
      },
    },
    {
      name: "lint_chapter_qa",
      category: "read",
      isConcurrencySafe: true,
      timeoutMs: 8000,
      description:
        "Quét tức thì toàn bộ chương (hoặc một trang) để tìm lỗi dịch thuật & biên tập: sót chữ gốc (Nhật/Hàn/Trung), lệch tên/thuật ngữ so với Bảng thuật ngữ, khung thoại mẫu/rỗng, và lỗi dấu câu/khoảng trắng thừa.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", description: "Số trang (1-based). Bỏ trống để quét cả chương." },
        },
      },
      async run(args) {
        const { pages: targetPages, offset } = resolveTargetPages(state, selectedPage, args?.pageIndex)
        if (!targetPages.length) {
          return { summary: "Không có trang nào để rà QA.", data: { total: 0, byType: {}, issues: [] } }
        }
        const settings = readTranslationSettings?.() ?? {}
        const qa = lintChapter(targetPages, {
          glossaryText: settings.glossary ?? "",
          sourceLanguage: settings.source ?? "Japanese",
          targetLanguage: settings.target ?? "Vietnamese",
        })
        return {
          summary: qa.total
            ? `Phát hiện ${qa.total} lỗi QA (sót gốc: ${qa.byType.untranslated_source}, thuật ngữ: ${qa.byType.glossary_violation}, dấu câu: ${qa.byType.punctuation_spacing})`
            : `Không có lỗi QA nào trên ${targetPages.length} trang`,
          data: { ...qa, issues: qa.issues.map((item) => ({ ...item, pageIndex: item.pageIndex + offset })) },
        }
      },
    },
    {
      name: "check_style_guide",
      category: "read",
      isConcurrencySafe: true,
      timeoutMs: 8000,
      description:
        "Rà ngay lập tức (0-token, không gọi LLM) toàn bộ chương hoặc một trang theo Hướng dẫn phong cách của dự án: dấu ngoặc kép, cách viết hoa và xử lý âm thanh/SFX. Nên chạy trước khi dịch hoặc chỉnh sửa hàng loạt để bắt lỗi theo trang/khung.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: { type: "integer", description: "Số trang (1-based). Bỏ trống để quét cả chương." },
        },
      },
      async run(args) {
        const guide = normalizeStyleGuide(readTranslationSettings?.()?.styleGuide)
        if (!guide) {
          return {
            summary: "Dự án chưa có Hướng dẫn phong cách; mở 'Hướng dẫn phong cách…' trong phần cài đặt dịch để tạo.",
            data: { active: false, total: 0, byType: {}, issues: [] },
          }
        }
        const { pages: targetPages, offset } = resolveTargetPages(state, selectedPage, args?.pageIndex)
        if (!targetPages.length) {
          return { summary: "Không có trang nào để rà phong cách.", data: { active: true, total: 0, byType: {}, issues: [] } }
        }
        const qa = lintStyleGuide(targetPages, guide)
        return {
          summary: qa.total
            ? `Phát hiện ${qa.total} lỗi phong cách (ngoặc kép: ${qa.byType.quote_style}, viết hoa: ${qa.byType.casing}, SFX: ${qa.byType.sfx})`
            : `Không có lỗi phong cách nào trên ${targetPages.length} trang`,
          data: { active: true, ...qa, issues: qa.issues.map((item) => ({ ...item, pageIndex: item.pageIndex + offset })) },
        }
      },
    },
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
