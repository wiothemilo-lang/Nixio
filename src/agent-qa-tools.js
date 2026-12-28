import { lintChapter } from "./linter.js"
import { translationSignature } from "./translation.js"
import { lintStyleGuide, normalizeStyleGuide } from "./style-guide.js"

// Deterministic QA and export preflight scans read the active (live or draft) pages and settings.
export function qaTools({ state, selectedPage, readTranslationSettings, textOverflowsFn, resolveTargetPages }) {
  return [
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
  ]
}
