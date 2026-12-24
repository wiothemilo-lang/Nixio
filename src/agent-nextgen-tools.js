// H-T01..H-T20: Next-Generation specialized production & creative Harness tools (18 new tools;
// H-T07 inspect_fonts and H-T12 inspect_cleanup_quality are upgraded in agent-manga-tools.js).
// Every tool reuses Nixio's pure modules, enforces strict additionalProperties:false schemas,
// bounds output sizes, keeps reads pure with zero provider calls, and routes writes exclusively
// through staged agent-review diffs bound to live project/revision/locks.

import { evaluateAccessibilityProof } from "./accessibility-proof.js"
import { proposeBalloonTail } from "./balloon-assistant.js"
import { textOverflows as defaultTextOverflows } from "./canvas.js"
import { buildExportDryRun } from "./export-verify.js"
import { normalizeFontName } from "./fonts.js"
import { layerLocked, layerVisible, pageLayers } from "./layers.js"
import { createLayoutSandbox } from "./layout-sandbox.js"
import { generateLetteringVariants } from "./lettering-lab.js"
import { buildOcrReviewLedger } from "./ocr-review.js"
import { inspectPageSourceIntegrity } from "./project-health.js"
import { evaluateChapterReadiness, filterReadinessFindings } from "./readiness.js"
import { dryRunRecipeTimeline } from "./recipe-replay.js"
import { analyzeVisualRhythm } from "./rhythm-map.js"
import { extractStyleBlueprint, planBlueprintApplication } from "./style-blueprint.js"
import { buildTranslationDelta } from "./translation-delta.js"
import { lintDialogueVoice, normalizeVoiceCard } from "./voice-studio.js"

const pageIndexSchema = { type: "integer", minimum: 1, description: "Số trang (1-based)." }
const STAGED_ALLOWED_STYLE_FIELDS = new Set([
  "size", "font", "color", "align", "rotation",
  "bold", "italic", "uppercase", "vertical", "bubbleFit",
  "warp", "warpAmount", "lineHeight", "strokeWidth", "strokeColor",
  "shadowBlur", "shadowColor", "fill", "fillShape", "fillColor", "tailX", "tailY",
])
const STAGED_ALLOWED_LAYOUT_FIELDS = new Set([
  ...STAGED_ALLOWED_STYLE_FIELDS,
  "x", "y", "w", "h",
])

function textLayerUnlocked(page) {
  const layers = pageLayers(page).filter((l) => l.kind === "text")
  return layers.length > 0 && !layers.some((l) => layerLocked(l))
}

function sanitizeStagedPatch(patch, allowedFields) {
  const clean = {}
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (!allowedFields.has(key)) continue
    if (key === "font") {
      const normalized = normalizeFontName(value)
      if (normalized) clean.font = normalized
    } else {
      clean[key] = value
    }
  }
  return clean
}

function typedError(code, message) {
  const error = new Error(`${code}: ${message}`)
  error.code = code
  return error
}

function samplePageRgbaForProof(page) {
  if (!page?.image?.naturalWidth || !page?.image?.naturalHeight) return null
  if (typeof document === "undefined") return null
  try {
    const natW = page.image.naturalWidth
    const natH = page.image.naturalHeight
    const scale = Math.min(1, 640 / Math.max(natW, natH))
    const w = Math.max(1, Math.round(natW * scale))
    const h = Math.max(1, Math.round(natH * scale))
    const canvas = document.createElement("canvas")
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext("2d")
    if (!ctx) return null
    ctx.drawImage(page.image, 0, 0, w, h)
    return { data: ctx.getImageData(0, 0, w, h).data, width: w, height: h }
  } catch {
    return null
  }
}

export function nextGenAgentTools({
  state,
  selectedPage,
  resolvePage,
  readTranslationSettings,
  qaReview = null,
  textOverflows = defaultTextOverflows,
  draft = false,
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
  proposalStore = new Map(),
  stagedProposals = new Map(),
}) {
  const currentProjectId = () => state.projectId ?? null
  const currentRevision = () => Number(getProjectRevision?.() ?? 0) || 0

  function storeProposal(entry) {
    // Keep proposal store bounded per session.
    if (proposalStore.size >= 40) {
      const oldest = proposalStore.keys().next().value
      if (oldest) proposalStore.delete(oldest)
    }
    proposalStore.set(entry.proposalId, entry)
    return entry.proposalId
  }

  return [
    // H-T01: inspect_chapter_readiness
    {
      name: "inspect_chapter_readiness",
      title: "Kiểm tra sẵn sàng xuất chương",
      category: "read",
      group: "qa",
      isConcurrencySafe: true,
      description:
        "Đánh giá mức độ sẵn sàng từng trang và từng bước (nguồn, OCR, câu chưa đặt, font, tràn chữ, bố cục, xóa chữ, xuất). Tách rõ blocker, warning và unknown (chưa đo != đạt). Không trả hàng loạt ảnh/văn bản.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: pageIndexSchema,
          level: { type: "string", enum: ["all", "blockers", "warning", "unknown"] },
          step: { type: "string", enum: ["all", "source", "ocr", "unplaced", "fonts", "overflow", "order", "mask", "export"] },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          offset: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      },
      async run(args = {}) {
        const settings = readTranslationSettings?.() ?? {}
        const report = evaluateChapterReadiness(state.pages ?? [], {
          queue: state.queue ?? [],
          settings,
          qaReviewState: qaReview?.review?.() ?? null,
          overflowFn: textOverflows,
        })
        const filtered = filterReadinessFindings(report, {
          level: args.level ?? "all",
          step: args.step ?? "all",
          pageIndex: args.pageIndex ?? null,
          limit: args.limit ?? 50,
          offset: args.offset ?? 0,
        })
        return {
          summary: `Sẵn sàng chương (${report.pageCount} trang): ${report.counts.blockers} chặn xuất, ${report.counts.warnings} cảnh báo, ${report.counts.unknown} chưa đo`,
          data: {
            overall: report.overall,
            canExportWithoutOverride: report.canExportWithoutOverride,
            counts: report.counts,
            stepTotals: report.stepTotals,
            pages: report.pages.slice(0, 50),
            findings: filtered,
          },
        }
      },
    },

    // H-T02: inspect_task_queue
    {
      name: "inspect_task_queue",
      title: "Xem hàng đợi tác vụ nền",
      category: "read",
      group: "inspect",
      isConcurrencySafe: true,
      description:
        "Đọc trạng thái các tác vụ nền đang chạy/chờ/tạm dừng/lỗi theo mã mờ (không lộ đường dẫn, biến môi trường hay bí mật và không tự hủy/chạy lại tác vụ).",
      parameters: {
        type: "object",
        properties: {
          state: { type: "string", enum: ["all", "queued", "running", "paused", "cancelling", "done", "failed", "cancelled"] },
          limit: { type: "integer", minimum: 1, maximum: 40 },
        },
        additionalProperties: false,
      },
      async run(args = {}) {
        if (!getQueueSnapshot) {
          return {
            summary: "Trình theo dõi hàng đợi tác vụ chưa được kết nối trong phiên này.",
            data: { available: false, activeCount: 0, runningCount: 0, failedCount: 0, jobs: [] },
          }
        }
        const filter = args.state && args.state !== "all" ? args.state : null
        const snap = getQueueSnapshot(filter)
        const limit = Math.min(40, Math.max(1, args.limit ?? 20))
        const jobs = (snap.jobs ?? []).slice(0, limit).map((j) => ({
          id: j.id,
          kind: j.kind,
          stage: j.stage,
          state: j.state,
          progress: j.progress,
          cancellable: Boolean(j.cancellable),
          etaSeconds: j.etaSeconds ?? null,
          errorCode: j.errorCode ?? null,
        }))
        return {
          summary: `Hàng đợi tác vụ: ${snap.activeCount ?? 0} đang hoạt động, ${snap.failedCount ?? 0} lỗi`,
          data: {
            available: true,
            activeCount: snap.activeCount ?? 0,
            runningCount: snap.runningCount ?? 0,
            failedCount: snap.failedCount ?? 0,
            jobs,
          },
        }
      },
    },

    // H-T03: inspect_project_health
    {
      name: "inspect_project_health",
      title: "Kiểm tra sức khỏe dự án & lưu trữ",
      category: "read",
      group: "inspect",
      isConcurrencySafe: true,
      description:
        "Kiểm tra phiên bản sửa đổi dự án hiện tại, trạng thái lưu/tự lưu, tính toàn vẹn ảnh nguồn từng trang và khả năng phục hồi (không trả đường dẫn tệp hay nội dung sao lưu).",
      parameters: {
        type: "object",
        properties: {
          includePages: { type: "boolean" },
        },
        additionalProperties: false,
      },
      async run(args = {}) {
        const source = inspectPageSourceIntegrity(state.pages ?? [])
        const hostHealth = getProjectHealth ? getProjectHealth() : null
        return {
          summary: `Sức khỏe dự án (${source.pageCount} trang): ${source.missingImageCount} thiếu ảnh, ${source.previewOnlyCount} chỉ xem trước`,
          data: {
            projectId: currentProjectId(),
            revision: currentRevision(),
            saveHealth: hostHealth?.saveHealth ?? { state: "unknown", dirty: null, chatPersistenceSeparate: true },
            recoveryCount: hostHealth?.recoveryCount ?? null,
            sourceIntegrity: {
              pageCount: source.pageCount,
              missingImageCount: source.missingImageCount,
              previewOnlyCount: source.previewOnlyCount,
              originalAvailableCount: source.originalAvailableCount,
              ...(args.includePages ? { pages: source.pages.slice(0, 50) } : {}),
            },
          },
        }
      },
    },

    // H-T04: inspect_source_import_plan
    {
      name: "inspect_source_import_plan",
      title: "Xem khay nhập ảnh chờ duyệt",
      category: "read",
      group: "inspect",
      isConcurrencySafe: true,
      description:
        "Chỉ đọc một phiên nhập ảnh mà người dùng đã chọn sẵn thông qua mã phiên mờ (`sessionId`). Công cụ không thể duyệt thiết bị hoặc nhập tệp tự do.",
      parameters: {
        type: "object",
        required: ["sessionId"],
        properties: {
          sessionId: { type: "string", minLength: 4, maxLength: 100 },
        },
        additionalProperties: false,
      },
      async run(args) {
        if (!inspectImportSession) {
          throw typedError("NOT_AVAILABLE", "Không có phiên nhập ảnh đang mở.")
        }
        const inspected = inspectImportSession(args.sessionId, currentProjectId())
        if (!inspected?.ok) {
          throw typedError(inspected?.code ?? "NOT_AVAILABLE", inspected?.error ?? "Phiên nhập ảnh không hợp lệ hoặc đã hết hạn.")
        }
        return {
          summary: `Khay nhập ${inspected.sessionId}: ${inspected.includedCount}/${inspected.totalFiles} tệp hợp lệ, ${inspected.duplicateContentCount} trùng nội dung, ${inspected.invalidCount} lỗi`,
          data: inspected,
        }
      },
    },

    // H-T05: inspect_translation_delta
    {
      name: "inspect_translation_delta",
      title: "Soát trạng thái sai khác bản dịch",
      category: "read",
      group: "translation",
      isConcurrencySafe: true,
      description:
        "Phân loại từng câu thoại theo trạng thái mới / cũ / đã duyệt / lệch nguồn / đổi thuật ngữ / giữ chỉnh sửa tay kèm lý do chính xác. Không đổ toàn bộ chương.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: pageIndexSchema,
          stateFilter: { type: "string", enum: ["all", "new", "stale", "approved", "conflicting-source", "changed-glossary", "manual-kept"] },
          limit: { type: "integer", minimum: 1, maximum: 120 },
        },
        additionalProperties: false,
      },
      async run(args = {}) {
        const settings = readTranslationSettings?.() ?? {}
        const delta = buildTranslationDelta(state.pages ?? [], {
          pageIndex: args.pageIndex ?? null,
          settings,
          styleGuide: settings.styleGuide ?? state.styleGuide ?? null,
          seriesRevision: settings.seriesRevision ?? "",
          stateFilter: args.stateFilter ?? "all",
          limit: args.limit ?? 60,
        })
        return {
          summary: `Sai khác dịch: ${delta.unresolvedCount} câu chưa chốt (${delta.counts["changed-glossary"]} đổi thuật ngữ, ${delta.counts["conflicting-source"]} lệch nguồn, ${delta.counts["manual-kept"]} giữ bản tay)`,
          data: delta,
        }
      },
    },

    // H-T06: inspect_ocr_review
    {
      name: "inspect_ocr_review",
      title: "Soát chất lượng OCR",
      category: "read",
      group: "inspect",
      isConcurrencySafe: true,
      description:
        "Đọc danh sách khung có độ tin cậy OCR thấp hoặc chưa đo (`unknown`), kèm gợi ý từ bảng thuật ngữ cục bộ. Không tự chạy lại OCR hay tự bịa chữ.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: pageIndexSchema,
          filter: { type: "string", enum: ["all", "low-confidence", "unknown", "missing-order"] },
          lowThreshold: { type: "number", minimum: 10, maximum: 99 },
          limit: { type: "integer", minimum: 1, maximum: 100 },
        },
        additionalProperties: false,
      },
      async run(args = {}) {
        const settings = readTranslationSettings?.() ?? {}
        const ledger = buildOcrReviewLedger(state.pages ?? [], {
          pageIndex: args.pageIndex ?? null,
          filter: args.filter ?? "all",
          lowThreshold: args.lowThreshold ?? 70,
          glossary: settings.glossary ?? "",
          limit: args.limit ?? 60,
        })
        return {
          summary: `Soát OCR: ${ledger.counts.lowConfidence} độ tin cậy thấp, ${ledger.counts.unknownConfidence} chưa đo`,
          data: ledger,
        }
      },
    },

    // H-T08: plan_export_dry_run
    {
      name: "plan_export_dry_run",
      title: "Dự toán kế hoạch xuất bản",
      category: "read",
      group: "qa",
      isConcurrencySafe: true,
      description:
        "Dự toán danh sách mảnh cắt, độ rộng đánh số đồng nhất (99/100/101+), cảnh báo trùng tên và dung lượng ước tính theo hồ sơ xuất mà không ghi byte hay đường dẫn nào.",
      parameters: {
        type: "object",
        properties: {
          profileId: { type: "string", enum: ["goc", "naver", "kakaopage", "tapas", "webtoon-canvas"] },
          customZipName: { type: "string", maxLength: 120 },
          pageIndices: { type: "array", items: { type: "integer", minimum: 1 }, maxItems: 50 },
        },
        additionalProperties: false,
      },
      async run(args = {}) {
        const dryRun = buildExportDryRun(state.pages ?? [], {
          profileId: args.profileId ?? "goc",
          customZipName: args.customZipName ?? "",
          pageIndices: args.pageIndices ?? null,
        })
        return {
          summary: dryRun.ok
            ? `Dự toán xuất ${dryRun.profile.name}: ${dryRun.totalSlices} mảnh (đánh số ${dryRun.padWidth} chữ số) → ${dryRun.zipName}`
            : `Không thể dự toán xuất (${dryRun.code})`,
          data: {
            ...dryRun,
            entries: dryRun.entries.slice(0, 60),
            entriesTruncated: dryRun.entries.length > 60,
          },
        }
      },
    },

    // H-T09: inspect_resource_budget
    {
      name: "inspect_resource_budget",
      title: "Xem ngân sách tài nguyên cục bộ",
      category: "read",
      group: "inspect",
      isConcurrencySafe: true,
      description:
        "Kiểm tra bộ nhớ đệm ảnh thu nhỏ/phân tích, số tác vụ đang chờ, khả năng worker C# và khuyến nghị cấu hình thấp; phân biệt rõ giá trị đã đo, ước tính và không rõ.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      async run() {
        const snap = getResourceBudget
          ? getResourceBudget()
          : {
              mode: "standard",
              measured: { activeJobs: 0, decodedPages: state.pages?.length ?? 0, nativeAvailable: false },
              estimated: { totalCacheBytes: 0, jsHeapBytes: null },
              unknown: { exactSystemRamBytes: true, gpuMemoryBytes: true, jsHeapUnavailable: true },
              recommendations: [],
            }
        return {
          summary: `Tài nguyên (${snap.mode}): ${snap.measured?.activeJobs ?? 0} tác vụ, native=${Boolean(snap.measured?.nativeAvailable)}`,
          data: snap,
        }
      },
    },

    // H-T10: propose_lettering_variants
    {
      name: "propose_lettering_variants",
      title: "Đề xuất phương án dàn chữ A/B",
      category: "read",
      group: "lettering",
      isConcurrencySafe: true,
      description:
        "Tạo tối đa 4 phương án kiểu chữ (cỡ, giãn dòng, đậm, viền, căn lề) cho các khung chọn kèm điểm đo tràn/mật độ/độ rõ. Chỉ đọc, không sửa dự án; dùng stage_variant_selection để dàn dựng phương án đã chọn.",
      parameters: {
        type: "object",
        required: ["boxIds"],
        properties: {
          pageIndex: pageIndexSchema,
          boxIds: { type: "array", items: { type: "string", minLength: 1, maxLength: 80 }, minItems: 1, maxItems: 24 },
          maxVariants: { type: "integer", minimum: 2, maximum: 4 },
          minSize: { type: "number", minimum: 8, maximum: 200 },
          maxSize: { type: "number", minimum: 8, maximum: 400 },
          font: { type: "string", maxLength: 80 },
        },
        additionalProperties: false,
      },
      async run(args) {
        const { page, index } = resolvePage(args.pageIndex)
        if (!page) throw new Error("Không tìm thấy trang chỉ định.")
        const result = generateLetteringVariants(page, args.boxIds, {
          projectId: currentProjectId(),
          revision: currentRevision(),
          maxVariants: args.maxVariants ?? 4,
          constraints: { minSize: args.minSize, maxSize: args.maxSize, font: args.font },
          overflowFn: textOverflows,
        })
        if (!result.ok) throw new Error(`${result.code}: Không tạo được phương án dàn chữ.`)
        storeProposal({ kind: "lettering-variants", ...result })
        return {
          summary: `Đã tạo ${result.variants.length} phương án dàn chữ cho ${result.boxIds.length} khung (Tr.${index + 1}, mã ${result.proposalId})`,
          data: {
            proposalId: result.proposalId,
            pageIndex: index + 1,
            locked: result.locked,
            revision: result.revision,
            variants: result.variants.map((v) => ({
              variantId: v.variantId,
              label: v.label,
              measured: v.measured,
              heuristicNote: v.heuristicNote,
              heuristicScore: v.heuristicScore,
            })),
          },
        }
      },
    },

    // H-T11: inspect_reading_rhythm
    {
      name: "inspect_reading_rhythm",
      title: "Phân tích nhịp đọc & khoảng trống",
      category: "read",
      group: "layout",
      isConcurrencySafe: true,
      description:
        "Phân tích mật độ thoại, khoảng trống giữa khung và vị trí lát cắt hồ sơ xuất theo chiều đọc. Nêu rõ giới hạn khi chưa có dữ liệu điểm ảnh; không suy diễn cảm xúc câu chuyện.",
      parameters: {
        type: "object",
        properties: {
          pageIndices: { type: "array", items: { type: "integer", minimum: 1 }, maxItems: 20 },
          profileId: { type: "string", enum: ["goc", "naver", "kakaopage", "tapas", "webtoon-canvas"] },
        },
        additionalProperties: false,
      },
      async run(args = {}) {
        const allPages = state.pages ?? []
        const requestedIndices = Array.isArray(args.pageIndices) && args.pageIndices.length
          ? [...new Set(args.pageIndices)]
          : (allPages.length > 20 ? Array.from({ length: 20 }, (_, i) => i + 1) : null)
        const truncated = !args.pageIndices && allPages.length > 20
        const rhythm = analyzeVisualRhythm(allPages, {
          pageIndices: requestedIndices,
          profileId: args.profileId ?? "webtoon-canvas",
        })
        return {
          summary: `Nhịp đọc (${rhythm.pageCount} trang, hồ sơ ${rhythm.profileId})`,
          data: { ...rhythm, truncated },
        }
      },
    },

    // H-T13: propose_balloon_tail
    {
      name: "propose_balloon_tail",
      title: "Đề xuất đuôi bong bóng theo neo người nói",
      category: "read",
      group: "layout",
      isConcurrencySafe: true,
      description:
        "Tính toán góc và tọa độ tương đối (tailX, tailY chuẩn v6) cho bong bóng thoại/suy nghĩ dựa trên điểm neo người nói (x, y chuẩn hóa 0..1) do người dùng cung cấp. Không tự gán người nói và không ghi dự án.",
      parameters: {
        type: "object",
        required: ["boxId", "anchorX", "anchorY"],
        properties: {
          pageIndex: pageIndexSchema,
          boxId: { type: "string", minLength: 1, maxLength: 80 },
          anchorX: { type: "number", minimum: 0, maximum: 1 },
          anchorY: { type: "number", minimum: 0, maximum: 1 },
        },
        additionalProperties: false,
      },
      async run(args) {
        const { page, index } = resolvePage(args.pageIndex)
        if (!page) throw new Error("Không tìm thấy trang chỉ định.")
        const box = (page.boxes ?? []).find((b) => b.id === args.boxId)
        if (!box) throw new Error(`Không tìm thấy khung "${args.boxId}".`)
        const res = proposeBalloonTail(page, box, { x: args.anchorX, y: args.anchorY })
        if (!res.ok) throw new Error(`${res.code}: ${res.error}`)
        return {
          summary: `Đề xuất đuôi bong bóng Tr.${index + 1} (${res.direction}): tailX=${res.proposal.tailX}, tailY=${res.proposal.tailY}`,
          data: res,
        }
      },
    },

    // H-T14: plan_style_blueprint
    {
      name: "plan_style_blueprint",
      title: "Lập kế hoạch áp dụng bản mẫu kiểu chữ",
      category: "read",
      group: "lettering",
      isConcurrencySafe: true,
      description:
        "Trích xuất thống kê kiểu chữ bền vững với ngoại lệ từ trang mẫu và lập dự toán áp dụng theo tỷ lệ khổ trang đích (không sao chép ảnh, lời thoại hay bí mật; không ghi dự án).",
      parameters: {
        type: "object",
        required: ["sourcePageIndex"],
        properties: {
          sourcePageIndex: pageIndexSchema,
          sourceBoxIds: { type: "array", items: { type: "string", minLength: 1, maxLength: 80 }, maxItems: 50 },
          targetPageIndices: { type: "array", items: { type: "integer", minimum: 1 }, maxItems: 50 },
        },
        additionalProperties: false,
      },
      async run(args) {
        const { page: sourcePage } = resolvePage(args.sourcePageIndex)
        if (!sourcePage) throw new Error(`Không tìm thấy trang nguồn ${args.sourcePageIndex}.`)
        const extracted = extractStyleBlueprint(sourcePage, args.sourceBoxIds ?? null)
        if (!extracted.ok) throw new Error(`${extracted.code}: ${extracted.error}`)
        const targets = Array.isArray(args.targetPageIndices) && args.targetPageIndices.length
          ? [...new Set(args.targetPageIndices)].map((i) => state.pages?.[i - 1]).filter(Boolean)
          : (state.pages ?? []).filter((p) => p.id !== sourcePage.id)
        const plan = planBlueprintApplication(extracted.blueprint, targets, {
          projectId: currentProjectId(),
          revision: currentRevision(),
        })
        if (!plan.ok) throw new Error(`${plan.code}: Không lập được kế hoạch bản mẫu kiểu chữ.`)
        const remappedChanges = plan.changes.map((c) => {
          const realIdx = (state.pages ?? []).findIndex((p) => p.id === c.pageId)
          return { ...c, pageIndex: realIdx >= 0 ? realIdx + 1 : c.pageIndex }
        })
        const remappedPlan = { ...plan, changes: remappedChanges }
        storeProposal({ kind: "style-blueprint", blueprint: extracted.blueprint, ...remappedPlan })
        return {
          summary: `Bản mẫu kiểu chữ (${extracted.blueprint.stats.font}): dự toán sửa ${plan.affectedBoxes} khung (mã ${plan.proposalId})`,
          data: {
            proposalId: plan.proposalId,
            blueprint: extracted.blueprint,
            fontAvailable: plan.fontAvailable,
            fontWarning: plan.fontWarning,
            lockedSkipped: plan.lockedSkipped,
            affectedBoxes: plan.affectedBoxes,
            previewChanges: remappedChanges.slice(0, 30),
          },
        }
      },
    },

    // H-T15: inspect_continuity_board
    {
      name: "inspect_continuity_board",
      title: "Kiểm tra bảng nhất quán bộ truyện",
      category: "read",
      group: "translation",
      isConcurrencySafe: true,
      description:
        "Kiểm tra thẻ giọng thoại nhân vật và bảng nhất quán trong phạm vi bộ truyện đã liên kết. Không truy cập chéo dự án tùy ý; nhân vật chưa gắn thẻ được báo rõ `unknown`.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: pageIndexSchema,
        },
        additionalProperties: false,
      },
      async run(args = {}) {
        const settings = readTranslationSettings?.() ?? {}
        const board = getContinuityBoard ? getContinuityBoard() : null
        const boardReport = board
          ? board.inspect({ expectedLocale: settings.target ?? "" })
          : { ok: false, code: "SERIES_DETACHED", discrepancies: [], annotations: [], externalCallsSent: 0 }
        const rawCards = getVoiceCards?.() ?? []
        const validCards = []
        let invalidCardCount = 0
        for (const card of Array.isArray(rawCards) ? rawCards : []) {
          try { validCards.push(normalizeVoiceCard(card)) } catch { invalidCardCount++ }
        }
        const voiceLint = lintDialogueVoice(state.pages ?? [], validCards, {
          sourceLanguage: settings.source ?? "",
          targetLanguage: settings.target ?? "",
          pageIndex: args.pageIndex ?? null,
        })
        return {
          summary: `Nhất quán bộ truyện: ${boardReport.discrepancyCount ?? 0} điểm cần soát, ${voiceLint.findingCount} lưu ý giọng thoại, ${voiceLint.unknownSpeakerCount} thoại chưa rõ người nói`,
          data: {
            board: boardReport,
            voiceLint,
            ...(invalidCardCount ? { invalidCardCount } : {}),
          },
        }
      },
    },

    // H-T16: inspect_recipe_replay
    {
      name: "inspect_recipe_replay",
      title: "Kiểm tra chạy thử quy trình & lịch sử phát lại",
      category: "read",
      group: "qa",
      isConcurrencySafe: true,
      description:
        "Xem các bước đã ghi, kiểm tra thiếu năng lực hoặc lệch phiên bản dự án và chi phí thực/ước tính (đã ẩn bí mật). Không tự động chạy lại hay gửi yêu cầu AI trả phí.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      async run() {
        const timeline = getRecipeTimeline ? getRecipeTimeline() : null
        if (!timeline) {
          return {
            summary: "Chưa có dòng thời gian quy trình nào được ghi trong phiên này.",
            data: { available: false, dryRun: null },
          }
        }
        const dryRun = dryRunRecipeTimeline(timeline, {
          currentProjectId: currentProjectId(),
          currentRevision: currentRevision(),
          availableCapabilities: getAvailableCapabilities?.() ?? [],
          userApprovedReplay: false,
        })
        return {
          summary: `Chạy thử quy trình (${timeline.stepCount} bước): ${dryRun.ok ? "tương thích" : dryRun.code}, ${dryRun.paidStepCount} bước trả phí cần duyệt`,
          data: { available: true, timeline, dryRun },
        }
      },
    },

    // H-T17: propose_layout_scenario
    {
      name: "propose_layout_scenario",
      title: "Thử nghiệm kịch bản bố cục trang",
      category: "read",
      group: "layout",
      isConcurrencySafe: true,
      description:
        "Chạy thử 3 chiến lược bố cục (thu gọn khít, mở rộng bong bóng, tách va chạm) trên bản sao nhẹ không trùng ảnh và trả chỉ số trước/sau. Không sửa trang thật.",
      parameters: {
        type: "object",
        properties: {
          pageIndex: pageIndexSchema,
          boxIds: { type: "array", items: { type: "string", minLength: 1, maxLength: 80 }, maxItems: 50 },
        },
        additionalProperties: false,
      },
      async run(args = {}) {
        const { page, index } = resolvePage(args.pageIndex)
        if (!page) throw new Error("Không tìm thấy trang chỉ định.")
        const sandbox = createLayoutSandbox(state.pages ?? [], {
          projectId: currentProjectId(),
          pageId: page.id,
          boxIds: args.boxIds ?? null,
          baseRevision: currentRevision(),
          overflowFn: textOverflows,
        })
        if (!sandbox.ok) throw new Error(`${sandbox.code}: Không tạo được kịch bản bố cục.`)
        const scenarios = sandbox.getScenarios()
        sandbox.dispose()
        storeProposal({
          kind: "layout-scenario",
          proposalId: sandbox.proposalId,
          projectId: sandbox.projectId,
          pageId: sandbox.pageId,
          revision: sandbox.baseRevision,
          locked: sandbox.locked,
          scenarios,
        })
        return {
          summary: `Thử nghiệm bố cục Tr.${index + 1}: 3 kịch bản (mã ${sandbox.proposalId})`,
          data: {
            proposalId: sandbox.proposalId,
            pageIndex: index + 1,
            locked: sandbox.locked,
            baselineScore: sandbox.baselineScore,
            scenarios: scenarios.map((s) => ({
              scenarioId: s.scenarioId,
              score: s.score,
              delta: s.delta,
              changeCount: s.changeCount,
            })),
          },
        }
      },
    },

    // H-T18: stage_variant_selection
    {
      name: "stage_variant_selection",
      title: "Dàn dựng phương án đã chọn để duyệt",
      category: "write",
      group: "lettering",
      forceManualReview: true,
      requiresApproval: (args) => {
        if (Array.isArray(args?.boxIds) && args.boxIds.length > 5) return true
        const p = proposalStore.get(args?.proposalId)
        if (!p) return false
        if (p.kind === "style-blueprint") return true
        if (p.kind === "layout-scenario") {
          const chosen = (p.scenarios ?? []).find((s) => s.scenarioId === args?.selectionId)
          if (chosen) {
            return new Set((chosen.changes ?? []).map((c) => c.boxId)).size > 5
          }
          const maxBoxes = Math.max(0, ...(p.scenarios ?? []).map((s) => new Set((s.changes ?? []).map((c) => c.boxId)).size))
          return maxBoxes > 5
        }
        return (p.boxIds?.length ?? p.changes?.length ?? 0) > 5
      },
      isConcurrencySafe: false,
      description:
        "Dàn dựng phương án đã chọn từ propose_lettering_variants, plan_style_blueprint hoặc propose_layout_scenario vào phiên duyệt agent-review. Luôn kiểm tra dự án/phiên bản/lớp khóa và yêu cầu người dùng duyệt trước khi áp dụng.",
      parameters: {
        type: "object",
        required: ["proposalId", "selectionId"],
        properties: {
          proposalId: { type: "string", minLength: 4, maxLength: 120 },
          selectionId: { type: "string", minLength: 1, maxLength: 80 },
          boxIds: { type: "array", items: { type: "string", minLength: 1, maxLength: 80 }, maxItems: 50 },
        },
        additionalProperties: false,
      },
      async run(args) {
        if (!draft) {
          throw typedError("CONFLICT", "stage_variant_selection chỉ dàn dựng qua phiên duyệt (agent-review), không tự ý áp dụng trực tiếp vào dự án.")
        }
        const proposal = proposalStore.get(args.proposalId)
        if (!proposal) throw typedError("NOT_AVAILABLE", "Không tìm thấy mã đề xuất hoặc đề xuất đã hết hạn.")
        if (proposal.projectId !== currentProjectId()) {
          throw typedError("OUT_OF_SCOPE", "Đề xuất thuộc dự án khác.")
        }
        if (proposal.revision !== currentRevision()) {
          throw typedError("CONFLICT", "Trang đã thay đổi sau khi tạo đề xuất; hãy tạo lại đề xuất mới.")
        }

        const sortedIds = [...new Set((args.boxIds ?? []).map(String))].sort()
        const idempotenceKey = `${args.proposalId}|${args.selectionId}|${sortedIds.join(",")}`
        const priorEntry = stagedProposals instanceof Map ? stagedProposals.get(args.proposalId) : null
        const priorKey = typeof priorEntry === "string" ? priorEntry : priorEntry?.key
        const alreadyActive = stagedProposals instanceof Map
          ? priorKey === idempotenceKey
          : stagedProposals.has(idempotenceKey)
        if (alreadyActive) {
          return {
            summary: `Phương án "${args.selectionId}" của đề xuất ${args.proposalId} đã được dàn dựng trước đó (không nhân bản).`,
            data: { idempotentReplay: true, stagedCount: 0, proposalId: args.proposalId, selectionId: args.selectionId },
          }
        }

        // Switching selections on the same proposalId restores prior mutated fields to pre-proposal
        // baseline first so mutually exclusive variants/scenarios never merge into a hybrid diff.
        if (Array.isArray(priorEntry?.restore) && priorEntry.restore.length) {
          for (const rec of priorEntry.restore) {
            const page = (state.pages ?? []).find((p) => p.id === rec.pageId)
            const box = page?.boxes?.find((b) => b.id === rec.boxId)
            if (!box) continue
            if (rec.hadKey) box[rec.field] = rec.value
            else delete box[rec.field]
          }
        }

        const recordedKeys = new Set()
        const restoreSnapshot = []
        const captureField = (pageId, box, field) => {
          const k = `${pageId}|${box.id}|${field}`
          if (recordedKeys.has(k)) return
          recordedKeys.add(k)
          const hadKey = Object.hasOwn(box, field)
          const raw = box[field]
          restoreSnapshot.push({
            pageId,
            boxId: box.id,
            field,
            hadKey,
            value: raw && typeof raw === "object" ? { ...raw } : raw,
          })
        }

        const boxFilter = sortedIds.length ? new Set(sortedIds) : null
        let stagedCount = 0

        if (proposal.kind === "lettering-variants") {
          const page = (state.pages ?? []).find((p) => p.id === proposal.pageId)
          if (!page) throw typedError("CONFLICT", "Không tìm thấy trang đích.")
          if (!textLayerUnlocked(page)) throw typedError("CONFLICT", "Lớp chữ đang bị khóa.")
          const variant = (proposal.variants ?? []).find((v) => v.variantId === args.selectionId)
          if (!variant) throw typedError("BAD_ARGS", `Không tồn tại phương án "${args.selectionId}".`)
          for (const item of variant.patches) {
            if (boxFilter && !boxFilter.has(item.boxId)) continue
            const box = (page.boxes ?? []).find((b) => b.id === item.boxId)
            if (!box) continue
            const styleOnly = sanitizeStagedPatch(item.patch, STAGED_ALLOWED_STYLE_FIELDS)
            const keys = Object.keys(styleOnly)
            if (keys.length) {
              for (const field of keys) captureField(page.id, box, field)
              Object.assign(box, styleOnly)
              stagedCount++
            }
          }
        } else if (proposal.kind === "style-blueprint") {
          if (args.selectionId !== proposal.blueprintId && args.selectionId !== "apply-blueprint") {
            throw typedError("BAD_ARGS", `selectionId không khớp blueprint "${proposal.blueprintId}".`)
          }
          let lockedPagesHit = 0
          for (const item of proposal.changes ?? []) {
            if (boxFilter && !boxFilter.has(item.boxId)) continue
            const page = (state.pages ?? []).find((p) => p.id === item.pageId)
            if (!page) continue
            if (!textLayerUnlocked(page)) { lockedPagesHit++; continue }
            const box = (page.boxes ?? []).find((b) => b.id === item.boxId)
            if (!box) continue
            const styleOnly = sanitizeStagedPatch(item.patch, STAGED_ALLOWED_STYLE_FIELDS)
            const keys = Object.keys(styleOnly)
            if (keys.length) {
              for (const field of keys) captureField(page.id, box, field)
              Object.assign(box, styleOnly)
              stagedCount++
            }
          }
          if (stagedCount === 0 && lockedPagesHit > 0) {
            throw typedError("CONFLICT", "Tất cả trang đích của bản mẫu kiểu chữ đang khóa lớp chữ.")
          }
        } else if (proposal.kind === "layout-scenario") {
          const page = (state.pages ?? []).find((p) => p.id === proposal.pageId)
          if (!page) throw typedError("CONFLICT", "Không tìm thấy trang đích.")
          if (!textLayerUnlocked(page)) throw typedError("CONFLICT", "Lớp chữ đang bị khóa.")
          const scenario = (proposal.scenarios ?? []).find((s) => s.scenarioId === args.selectionId)
          if (!scenario) throw typedError("BAD_ARGS", `Không tồn tại kịch bản "${args.selectionId}".`)
          for (const change of scenario.changes ?? []) {
            if (boxFilter && !boxFilter.has(change.boxId)) continue
            if (!change.field || !STAGED_ALLOWED_LAYOUT_FIELDS.has(change.field)) continue
            const box = (page.boxes ?? []).find((b) => b.id === change.boxId)
            if (!box) continue
            if (["x", "y", "w", "h"].includes(change.field) && box.cleanup && !box.cleanupRect && !box.originalBox) {
              captureField(page.id, box, "cleanupRect")
              box.cleanupRect = { x: box.x, y: box.y, w: box.w, h: box.h }
            }
            const cleanPatch = sanitizeStagedPatch({ [change.field]: change.after }, STAGED_ALLOWED_LAYOUT_FIELDS)
            if (Object.hasOwn(cleanPatch, change.field)) {
              captureField(page.id, box, change.field)
              box[change.field] = cleanPatch[change.field]
              stagedCount++
            }
          }
        } else {
          throw typedError("BAD_ARGS", "Loại đề xuất không được hỗ trợ.")
        }

        return {
          summary: `Đã dàn dựng phương án "${args.selectionId}" (${stagedCount} mục) vào phiên duyệt chờ người dùng xác nhận.`,
          data: {
            proposalId: args.proposalId,
            selectionId: args.selectionId,
            stagedCount,
            idempotentReplay: false,
            idempotenceKey,
          },
          _stagedRestore: restoreSnapshot,
        }
      },
    },

    // H-T19: inspect_handoff_contents
    {
      name: "inspect_handoff_contents",
      title: "Kiểm tra nội dung gói bàn giao",
      category: "read",
      group: "inspect",
      isConcurrencySafe: true,
      description:
        "Chỉ đọc một phiên kiểm tra gói bàn giao ZIP mà người dùng đã chọn sẵn qua `sessionId`. Không tự mở dự án và không lộ đường dẫn tệp.",
      parameters: {
        type: "object",
        required: ["sessionId"],
        properties: {
          sessionId: { type: "string", minLength: 4, maxLength: 100 },
        },
        additionalProperties: false,
      },
      async run(args) {
        if (!inspectHandoffSession) {
          throw typedError("NOT_AVAILABLE", "Chưa có phiên kiểm tra gói bàn giao nào.")
        }
        const result = inspectHandoffSession(args.sessionId, currentProjectId())
        if (!result?.ok) {
          throw typedError(result?.code ?? "NOT_AVAILABLE", result?.error ?? "Phiên gói bàn giao không hợp lệ.")
        }
        return {
          summary: `Gói bàn giao (${result.kind}): ${result.sender?.pageCount ?? 0} trang, ${result.warnings?.length ?? 0} cảnh báo`,
          data: result,
        }
      },
    },

    // H-T20: inspect_accessibility_proof
    {
      name: "inspect_accessibility_proof",
      title: "Kiểm tra khả năng đọc & tương phản trang xuất",
      category: "read",
      group: "qa",
      isConcurrencySafe: true,
      description:
        "Đánh giá cỡ chữ hiển thị ước tính, độ tương phản WCAG và nguy cơ cắt chữ ở độ rộng màn hình chỉ định (200–3840 px). Không suy diễn nội dung hình ảnh hay tự tạo mô tả alt-text.",
      parameters: {
        type: "object",
        required: ["displayWidth"],
        properties: {
          pageIndex: pageIndexSchema,
          displayWidth: { type: "integer", minimum: 200, maximum: 3840 },
          mode: { type: "string", enum: ["normal", "grayscale", "high-contrast", "reduced-zoom"] },
        },
        additionalProperties: false,
      },
      async run(args) {
        const { page, index } = resolvePage(args.pageIndex)
        if (!page) throw new Error("Không tìm thấy trang chỉ định.")
        const textLayer = pageLayers(page).find((l) => l.kind === "text")
        const effectiveOpacity = textLayer && !layerVisible(textLayer) ? 0 : (textLayer?.opacity ?? 1)
        const needsBgSample = (page.boxes ?? []).some((b) => !b.fill)
        const sampled = needsBgSample ? samplePageRgbaForProof(page) : null
        const report = evaluateAccessibilityProof(page, {
          displayWidth: args.displayWidth,
          mode: args.mode ?? "normal",
          textLayerOpacity: effectiveOpacity,
          pageRgba: sampled?.data ?? null,
          pageRgbaWidth: sampled?.width ?? null,
          pageRgbaHeight: sampled?.height ?? null,
          overflowFn: textOverflows,
        })
        if (!report.ok) throw new Error(`${report.code}: ${report.error}`)
        return {
          summary: `Kiểm tra khả năng đọc Tr.${index + 1} (${args.displayWidth}px): ${report.summary.smallTextCount} chữ nhỏ, ${report.summary.lowContrastCount} tương phản thấp, ${report.summary.unknownContrastCount} chưa đo mẫu nền`,
          data: {
            ...report,
            diagnosticsTruncated: report.diagnostics.length > 60,
            diagnostics: report.diagnostics.slice(0, 60),
          },
        }
      },
    },
  ]
}
