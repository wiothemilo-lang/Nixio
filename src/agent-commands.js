import { BUILTIN_SKILLS } from "./agent-skills.js"
import { translate } from "./i18n.js"

const defaultTranslate = (key, params) => translate("vi", key, params)

export const SLASH_COMMANDS = Object.freeze([
  Object.freeze({ name: "help", usage: "/help", descKey: "agent.command.helpDesc" }),
  Object.freeze({ name: "plan", usage: "/plan [yêu cầu | off]", descKey: "agent.command.planDesc" }),
  Object.freeze({ name: "preflight", usage: "/preflight [trang]", descKey: "agent.command.preflightDesc" }),
  Object.freeze({ name: "qc", usage: "/qc [trọng tâm]", descKey: "agent.command.qcDesc" }),
  Object.freeze({ name: "layout", usage: "/layout [trang]", descKey: "agent.command.layoutDesc" }),
  Object.freeze({ name: "fonts", usage: "/fonts [trang]", descKey: "agent.command.fontsDesc" }),
  Object.freeze({ name: "continuity", usage: "/continuity [từ khóa]", descKey: "agent.command.continuityDesc" }),
  Object.freeze({ name: "cleanup", usage: "/cleanup [trang]", descKey: "agent.command.cleanupDesc" }),
  Object.freeze({ name: "letter", usage: "/letter [trang]", descKey: "agent.command.letterHelp" }),
  Object.freeze({ name: "autofit", usage: "/autofit", descKey: "agent.command.autofitDesc" }),
  Object.freeze({ name: "compact", usage: "/compact [ai]", descKey: "agent.command.compactDesc" }),
  Object.freeze({ name: "skill", usage: "/skill <id>", descKey: "agent.command.skillDesc" }),
  Object.freeze({ name: "replay", usage: "/replay [id|latest]", descKey: "agent.command.replayDesc" }),
  Object.freeze({ name: "remember", usage: "/remember <ghi chú>", descKey: "agent.command.rememberDesc" }),
  Object.freeze({ name: "memory", usage: "/memory", descKey: "agent.command.memoryDesc" }),
  Object.freeze({ name: "forget", usage: "/forget <số|all>", descKey: "agent.command.forgetDesc" }),
  Object.freeze({ name: "clear", usage: "/clear", descKey: "agent.command.clearDesc" }),
])

export const SLASH_COMMANDS_HELP = [
  "Các lệnh nhanh trong khung Trợ lý AI:",
  "- `/help` — Hiện danh sách lệnh này.",
  "- `/plan [yêu cầu | off]` — Bật/tắt Chế độ Kế hoạch (hoặc bật và chạy ngay yêu cầu).",
  "- `/preflight [trang]` — Rà soát tổng thể trước khi xuất (font, QA, va chạm khung, tràn chữ, câu chưa đặt).",
  "- `/qc [trọng tâm]` — Rà soát toàn chương trước khi xuất (tràn chữ, câu chưa đặt, lỗi dịch, thuật ngữ).",
  "- `/layout [trang]` — Kiểm tra bố cục, chồng lấn khung, tràn biên và đề xuất căn chỉnh.",
  "- `/fonts [trang]` — Kiểm tra font thiếu, font lỗi, font đang dùng dự phòng và font chưa xác minh.",
  "- `/continuity [từ khóa]` — Kiểm tra nhất quán thuật ngữ, xưng hô và bộ nhớ dịch toàn chương.",
  "- `/cleanup [trang]` — Rà soát chất lượng xóa chữ, vùng mẫu cleanup và nét retouch.",
  "- `/autofit` — Yêu cầu AI kiểm tra và khớp cỡ chữ cho trang đang mở.",
  "- `/compact [ai]` — Nén lịch sử chat (thêm `ai` để nhờ chính LLM viết tóm tắt thông minh).",
  `- \`/skill <id>\` — Đổi nhanh hồ sơ biên tập (${BUILTIN_SKILLS.map((s) => s.id).join(", ")}).`,
  "- `/replay [id|latest]` — Phát lại một lượt đã ghi trong bảng “Ghi & phát lại”: xem lại đúng chuỗi công cụ, không gọi API và không chạy lại công cụ nào.",
  "- `/remember <ghi chú>`, `/memory`, `/forget <số|all>` — Lưu, xem và xóa ghi chú của dự án.",
  "- `/clear` — Bắt đầu phiên chat mới.",
].join("\n")

export function parseSlashCommand(input, t = defaultTranslate) {
  const trimmed = String(input || "").trim()
  if (!trimmed.startsWith("/")) return null
  const match = /^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i.exec(trimmed)
  if (!match) return null
  const name = match[1].toLowerCase()
  const arg = (match[2] || "").trim()
  // A flag is only the first word: `/plan off now` is a typo for `/plan off`, not a request to turn
  // Plan Mode on with the prompt "off now". Leftover words after a flag are refused with the syntax
  // instead of being guessed at.
  const [flag = "", ...rest] = arg ? arg.split(/\s+/) : []
  const extra = rest.join(" ")

  if (name === "help" || name === "?") {
    return { kind: "help", text: `${SLASH_COMMANDS_HELP}\n- \`/letter\` — ${t("agent.command.letterHelp")}` }
  }
  if (name === "clear" || name === "new") {
    return { kind: "clear" }
  }
  if (name === "remember" || name === "memory" || name === "forget") {
    return { kind: "memory", action: name, text: arg }
  }
  if (name === "compact") {
    const mode = flag.toLowerCase()
    if (!arg) return { kind: "compact", useLlm: false }
    if ((mode === "ai" || mode === "llm") && !extra) return { kind: "compact", useLlm: true }
    return { kind: "usage", text: "Cú pháp: `/compact` hoặc `/compact ai` (nhờ LLM viết tóm tắt)." }
  }
  if (name === "plan") {
    if (flag.toLowerCase() === "off") {
      return extra
        ? { kind: "usage", text: "Cú pháp: `/plan` (bật), `/plan off` (tắt) hoặc `/plan <yêu cầu>` (bật và chạy ngay)." }
        : { kind: "plan", enabled: false }
    }
    if (!arg) return { kind: "plan", enabled: true }
    return { kind: "plan", enabled: true, prompt: arg }
  }
  if (name === "preflight") {
    const scope = arg ? `Tập trung vào: ${arg}.` : "Rà toàn bộ chương."
    return {
      kind: "prompt",
      prompt: `Chạy kiểm tra tổng thể trước khi xuất bản (${scope}): dùng check_export_preflight, inspect_fonts, inspect_qa_findings và detect_layout_collisions để tổng hợp font dự phòng, lỗi QA còn mở, chồng lấn/tràn biên, tràn chữ và câu chưa đặt theo từng trang.`,
    }
  }
  if (name === "layout") {
    const scope = arg ? `Phạm vi: ${arg}.` : "Kiểm tra trang đang mở (hoặc cả chương nếu cần)."
    return {
      kind: "prompt",
      prompt: `Kiểm tra bố cục dàn chữ (${scope}): gọi detect_layout_collisions, inspect_text_layout và list_dialogue_order để chỉ ra khung chồng lấn, tràn biên, cỡ chữ bất thường hoặc ngược thứ tự đọc, kèm đề xuất chỉnh sửa an toàn.`,
    }
  }
  if (name === "fonts") {
    const scope = arg ? `Phạm vi: ${arg}.` : "Kiểm tra toàn bộ chương."
    return {
      kind: "prompt",
      prompt: `Kiểm tra trạng thái font của dự án (${scope}): gọi inspect_fonts và báo cáo rõ font đã nạp, font thiếu/lỗi đang dùng font dự phòng, font đang tải và font hệ thống chưa xác minh kèm số trang/khung bị ảnh hưởng.`,
    }
  }
  if (name === "continuity") {
    const scope = arg ? `Trọng tâm: ${arg}.` : "Kiểm tra toàn bộ chương."
    return {
      kind: "prompt",
      prompt: `Rà soát nhất quán dịch thuật & xưng hô (${scope}): đối chiếu query_terminology, search_translation_memory, inspect_qa_findings và search_chapter_text để chỉ ra chỗ lệch tên riêng, thuật ngữ hoặc xưng hô giữa các trang.`,
    }
  }
  if (name === "cleanup") {
    const scope = arg ? `Phạm vi: ${arg}.` : "Kiểm tra trang đang mở."
    return {
      kind: "prompt",
      prompt: `Kiểm tra chất lượng xóa chữ và retouch (${scope}): gọi inspect_cleanup_quality (kèm ảnh nền xóa chữ nếu có) để phát hiện khung chưa cố định vùng mẫu cleanup, vùng xóa chồng khung khác hoặc biên ghép gắt.`,
    }
  }
  if (name === "qc") {
    return {
      kind: "prompt",
      prompt: arg
        ? `Chạy check_export_preflight và kiểm tra QC toàn chương, tập trung thêm vào: ${arg}`
        : "Chạy check_export_preflight cho toàn bộ chương, kiểm tra khung tràn chữ, câu chưa đặt, lỗi dịch và độ nhất quán với Bảng thuật ngữ rồi báo cáo chi tiết theo từng trang.",
    }
  }
  if (name === "autofit") {
    return {
      kind: "prompt",
      prompt: "Kiểm tra các khung thoại trên trang đang mở và chạy autofit_page để khớp cỡ chữ đẹp nhất không tràn khung.",
    }
  }
  if (name === "letter") {
    const task = arg ? `Trang hoặc yêu cầu người dùng chỉ định: ${arg}` : "Bắt đầu ở trang đang mở."
    return {
      kind: "prompt",
      prompt: `Dàn lời thoại trong mục Chưa đặt của trang. ${task}\nDùng list_unplaced_dialogue và inspect_canvas để đối chiếu câu với vùng thoại. Chỉ khi có quyền sửa, dùng place_unplaced_dialogue để đề xuất các vị trí chắc chắn rồi kiểm tra lại bản nháp bằng inspect_canvas. Hỏi khi không xác định được vị trí, báo câu còn lại và khung còn tràn.`,
    }
  }
  if (name === "skill") {
    return { kind: "skill", skillId: arg.toLowerCase() }
  }
  if (name === "replay") {
    const id = arg.trim()
    return { kind: "replay", id: !id || id === "last" ? "latest" : id }
  }
  return { kind: "unknown", name }
}
