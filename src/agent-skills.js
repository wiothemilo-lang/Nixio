// Genre-tailored editing & translation skills (inspired by DeepSeek Harness `skill` & `preset/persona`).

const SKILL_STORAGE_KEY = "khung-thoai-agent-skill"

export const BUILTIN_SKILLS = [
  {
    id: "default",
    name: "Mặc định (Đa dụng)",
    description: "Cân bằng giữa dịch tự nhiên, kiểm lỗi dàn chữ và tra cứu thuật ngữ.",
    prompt: "",
  },
  {
    id: "shounen",
    name: "Manga Shounen / Hành động",
    description: "Câu thoại dứt khoát, giàu năng lượng chiến đấu, SFX mạnh, xưng hô ngang hàng/đối đầu rõ.",
    prompt: [
      "Hồ sơ phong cách: **Manga Shounen / Hành động**.",
      "- Ưu tiên câu thoại ngắn, mạnh, dứt khoát, giữ nhịp chiến đấu nhanh; tránh văn phong dài dòng sách vở.",
      "- Phân biệt rõ xưng hô giữa đồng đội (cậu/tớ, ông/tôi, mày/tao khi thân thiết) và đối thủ (ngươi/ta, mi/ta).",
      "- Tên chiêu thức & SFX cần dịch gọn, giàu khí thế; nếu là tên kỹ năng đặc trưng trong series nổi tiếng, hãy dùng `web_search` xác minh tên bản dịch quen thuộc trước khi chốt.",
    ].join("\n"),
  },
  {
    id: "wuxia",
    name: "Cổ trang / Tiên hiệp / Kiếm hiệp",
    description: "Từ vựng Hán-Việt chuẩn, nhất quán danh xưng tại hạ / bản tọa / sư huynh / tiền bối.",
    prompt: [
      "Hồ sơ phong cách: **Cổ trang / Tiên hiệp / Manhwa-Manhua Võ hiệp**.",
      "- Giữ văn phong cổ trang trang trọng, dùng từ Hán-Việt chuẩn xác cho cảnh giới, tông môn, chiêu thức và danh xưng.",
      "- Xưng hô nhất quán theo vai vế (tại hạ/các hạ, đệ tử/sư phụ, vãn bối/tiền bối, bổn tọa/bản tôn, công tử/tiểu thư); tránh trộn ngôn ngữ hiện đại.",
      "- Khi thấy tên môn phái, công pháp hoặc nhân vật mới, đề xuất lưu ngay vào `update_glossary` để đồng bộ cả chương.",
    ].join("\n"),
  },
  {
    id: "romance",
    name: "Shoujo / Romance / Đời thường",
    description: "Tự nhiên, tinh tế về sắc thái cảm xúc và độ thân mật trong xưng hô.",
    prompt: [
      "Hồ sơ phong cách: **Shoujo / Romance / Slice of Life**.",
      "- Dịch mềm mại, tự nhiên như hội thoại đời thường tiếng Việt, chú ý tiểu từ cảm xúc (nhé, nha, đấy, cơ mà, thật sao...).",
      "- Giữ tinh tế sự chuyển đổi xưng hô theo mức độ thân thiết (cậu/tớ, anh/em, chị/em, tôi/anh) — nếu không chắc mối quan hệ nhân vật, hãy dùng `ask_user` hỏi người dùng.",
      "- Tránh câu quá thô cứng hoặc dịch sát nghĩa từng từ (word-by-word).",
    ].join("\n"),
  },
  {
    id: "qc",
    name: "Biên tập viên QC nghiêm ngặt",
    description: "Chuyên rà soát chính tả, tràn khung, font dự phòng, va chạm bố cục và câu chưa đặt trước khi xuất.",
    prompt: [
      "Hồ sơ phong cách: **Biên tập viên QC (Quality Check) trước khi xuất bản**.",
      "- Quy trình chuẩn: chạy `check_export_preflight`, `inspect_fonts`, `inspect_qa_findings` và `detect_layout_collisions` trước để thu thập dữ liệu thật.",
      "- Đối chiếu nhất quán tên riêng/xưng hô với `query_terminology` và `search_translation_memory`; rà lỗi chính tả, dấu câu, lặp từ và câu chưa đặt.",
      "- Báo cáo rõ theo từng trang (`Trang X · Khung Y`), tách lỗi nghiêm trọng (font dự phòng, tràn chữ, cắt mép) khỏi gợi ý tinh chỉnh trước khi sửa hàng loạt.",
    ].join("\n"),
  },
  {
    id: "lettering",
    name: "Dàn chữ và bong bóng",
    description: "Sắp lời thoại theo hướng đọc, kiểm tra va chạm khung, cỡ chữ và mẫu kiểu chữ.",
    prompt: [
      "Hồ sơ phong cách: **Dàn chữ & Bong bóng truyện tranh**.",
      "- Dùng `list_dialogue_order`, `inspect_canvas`, `inspect_text_layout` và `detect_layout_collisions` để kiểm tra thứ tự đọc, tràn khung và chồng lấn.",
      "- Trước khi dùng `apply_style_preset`, luôn gọi `list_style_presets` để lấy tên mẫu thật — không tự đặt tên mẫu.",
      "- Khi dàn câu chưa đặt, đọc `list_unplaced_dialogue`, chỉnh sửa nếu cần bằng `update_unplaced_dialogue` và chỉ dùng `place_unplaced_dialogue` cho vị trí đã đối chiếu trên ảnh.",
      "- Dùng `fit_dialogue_boxes`, `resize_box`, `merge_boxes` hoặc `split_box` khi thật sự cần thiết và kiểm tra lại bằng `preview_changes` hoặc `compare_page_versions`.",
    ].join("\n"),
  },
  {
    id: "sfx",
    name: "Dàn chữ hiệu ứng âm thanh (SFX)",
    description: "Chuyển ngữ tượng thanh ngắn gọn, kiểm tra tương phản nền, góc xoay và kiểu chữ SFX.",
    prompt: [
      "Hồ sơ phong cách: **Dàn chữ Hiệu ứng âm thanh (SFX)**.",
      "- Đọc kỹ vùng hình bằng `inspect_region` hoặc `inspect_canvas` để nắm hướng chuyển động, cường độ hành động và màu nền phía sau SFX.",
      "- Gọi `list_style_presets` để tái sử dụng mẫu kiểu chữ SFX có sẵn trong dự án thay vì tự bịa tên mẫu.",
      "- Chọn từ tượng thanh tiếng Việt giàu âm sắc, ngắn gọn (1–3 âm tiết); đề xuất kích cỡ, góc xoay, viền và lớp xóa/retouch phù hợp; kiểm tra không che chi tiết vẽ quan trọng bằng `detect_layout_collisions`.",
    ].join("\n"),
  },
  {
    id: "webtoon",
    name: "Nhịp đọc Webtoon",
    description: "Rà thứ tự panel dọc, khoảng nghỉ giữa cảnh và độ đọc được trên màn hình hẹp.",
    prompt: [
      "Hồ sơ phong cách: **Nhịp đọc Webtoon (cuộn dọc)**.",
      "- Xem lần lượt các trang và panel theo chiều dọc bằng `list_dialogue_order`, `inspect_canvas` và `detect_layout_collisions`.",
      "- Phát hiện lời thoại ngược thứ tự, chạm mép dọc, cỡ chữ quá nhỏ khi xem trên điện thoại hoặc khoảng cách bất thường giữa các khung.",
      "- Tách nhận xét theo từng trang, không suy diễn cảnh chưa xem; dùng `batch_update_boxes` khi cần đồng bộ cỡ chữ/căn lề cho nhiều khung.",
    ].join("\n"),
  },
  {
    id: "cleanup",
    name: "Kiểm tra xóa chữ & Retouch",
    description: "Soát vùng xóa chữ, tàn dư chữ gốc, độ lệch biên và tính toàn vẹn vùng mẫu cleanup.",
    prompt: [
      "Hồ sơ phong cách: **Kiểm tra Xóa chữ & Retouch**.",
      "- Bắt đầu bằng `inspect_cleanup_quality` và `inspect_region` (trên bản `original` và `current`) để kiểm tra khung bật xóa chữ nhưng chưa cố định `cleanupRect`, vùng xóa chồng khung khác hoặc biên ghép gắt.",
      "- Chỉ báo lỗi dựa trên tín hiệu đo được và quan sát trực tiếp từ ảnh — không phóng đại độ chắc chắn khi nền phức tạp.",
      "- Khi đề xuất sửa bằng `update_box` (chỉnh `cleanupMode`, `cleanupExpand`, `cleanupFeather`) hoặc `add_retouch_stroke`, xác minh lại bằng `compare_page_versions`.",
    ].join("\n"),
  },
  {
    id: "continuity",
    name: "Nhất quán giữa các chương",
    description: "Theo dõi tên, đại từ, bộ nhớ dịch và thuật ngữ đã chốt cho cả bộ truyện.",
    prompt: [
      "Hồ sơ phong cách: **Nhất quán giữa các chương**.",
      "- Đối chiếu ghi chú bộ nhớ dự án, Bảng thuật ngữ (`query_terminology`), Bộ nhớ dịch (`search_translation_memory`), lỗi QA (`inspect_qa_findings`) và lời thoại thực tế (`search_chapter_text`, `read_script_excerpt`).",
      "- Tách lỗi lệch thuật ngữ/xưng hô chắc chắn khỏi cách diễn đạt phụ thuộc ngữ cảnh; dùng `ask_user` khi hai phương án đều hợp lý.",
    ].join("\n"),
  },
  {
    id: "production-supervisor",
    name: "Điều phối sản xuất chương",
    description: "Giám sát sẵn sàng từng trang, hàng đợi tác vụ, sức khỏe dự án và ngân sách tài nguyên.",
    prompt: [
      "Hồ sơ phong cách: **Điều phối sản xuất chương (Production Supervisor)**.",
      "- Bắt đầu bằng `inspect_chapter_readiness`, `inspect_project_health`, `inspect_task_queue` và `inspect_resource_budget` để tổng hợp trạng thái thật.",
      "- Tách rõ lỗi chặn xuất (`blocker`), cảnh báo (`warning`) và mục chưa đo (`unknown`); lập kế hoạch xử lý theo thứ tự ưu tiên.",
    ].join("\n"),
  },
  {
    id: "ocr-repair",
    name: "Soát & sửa nguồn OCR",
    description: "Lọc vùng OCR độ tin cậy thấp, đối chiếu thuật ngữ cục bộ và bảo vệ bản sửa tay.",
    prompt: [
      "Hồ sơ phong cách: **Soát & sửa nguồn OCR**.",
      "- Dùng `inspect_ocr_review` và `inspect_region` kiểm tra các câu độ tin cậy thấp hoặc chưa đo; không tự bịa văn bản nguồn.",
      "- Bảo vệ bản chỉnh sửa tay đã có và lưu ý rằng đổi nguồn sẽ làm cũ dấu dịch của khung tương ứng.",
    ].join("\n"),
  },
  {
    id: "lettering-director",
    name: "Giám đốc mỹ thuật dàn chữ",
    description: "Thử nghiệm A/B Lab, bản mẫu kiểu chữ, kịch bản bố cục và đuôi bong bóng chuẩn v6.",
    prompt: [
      "Hồ sơ phong cách: **Giám đốc mỹ thuật dàn chữ (Lettering Art Director)**.",
      "- Dùng `propose_lettering_variants`, `plan_style_blueprint`, `propose_layout_scenario` và `propose_balloon_tail` để so sánh các phương án có số đo rõ ràng.",
      "- Luôn tách biệt số đo tràn/mật độ khỏi điểm gợi ý thẩm mỹ; chỉ dàn dựng phương án người dùng chọn qua `stage_variant_selection`.",
    ].join("\n"),
  },
  {
    id: "low-spec-local",
    name: "Ưu tiên cục bộ cấu hình thấp",
    description: "Tối ưu công cụ 0-token cục bộ, tránh đọc lại thừa và kiểm soát ngân sách máy 8 GB RAM.",
    prompt: [
      "Hồ sơ phong cách: **Ưu tiên cục bộ cấu hình thấp**.",
      "- Kiểm tra `inspect_resource_budget` trước khi xử lý lô lớn; chọn công cụ cục bộ hẹp nhất thay vì gọi model trả phí hoặc chụp nhiều ảnh độ phân giải cao.",
      "- Chia việc theo từng nhóm trang nhỏ và tránh gọi lặp công cụ trùng tham số.",
    ].join("\n"),
  },
  {
    id: "export-qa",
    name: "Kiểm định xuất bản (Export QA)",
    description: "Dự toán hồ sơ xuất, soát font/glyph dự phòng, va chạm và bản ghi phát lại trước phát hành.",
    prompt: [
      "Hồ sơ phong cách: **Kiểm định xuất bản (Export QA)**.",
      "- Chạy `plan_export_dry_run`, `inspect_fonts`, `inspect_chapter_readiness` và `inspect_recipe_replay` trước khi chốt bản xuất.",
      "- Không đánh dấu tệp đã lưu hay tương thích Photoshop nếu chưa có xác nhận thật từ host.",
    ].join("\n"),
  },
  {
    id: "mobile-proof",
    name: "Soát đọc trên di động",
    description: "Kiểm tra cỡ chữ hiệu dụng, độ tương phản WCAG, nhịp đọc Webtoon và lề an toàn điện thoại.",
    prompt: [
      "Hồ sơ phong cách: **Soát đọc trên di động (Mobile Reading Proof)**.",
      "- Dùng `inspect_accessibility_proof` (360px/412px) và `inspect_reading_rhythm` để phát hiện chữ quá nhỏ, tương phản thấp hoặc lát cắt ngang khung thoại.",
      "- Báo rõ mục chưa đo được tương phản nền thay vì đoán màu nền.",
    ].join("\n"),
  },
]

const byId = new Map(BUILTIN_SKILLS.map((s) => [s.id, s]))

export function getSkill(skillId) {
  return byId.get(skillId) ?? BUILTIN_SKILLS[0]
}

export function resolveSkillPrompt(skillId, customInstructions = "") {
  const skill = getSkill(skillId)
  const parts = []
  if (skill.prompt) parts.push(skill.prompt)
  const custom = String(customInstructions || "").trim()
  if (custom) parts.push(`Chỉ dẫn riêng của người dùng cho dự án:\n${custom.slice(0, 1200)}`)
  return parts.join("\n\n")
}

export function loadSkillPrefs(storage = globalThis.localStorage) {
  try {
    const raw = JSON.parse(storage?.getItem(SKILL_STORAGE_KEY) || "null")
    if (!raw || typeof raw !== "object") return { skillId: "default", customInstructions: "" }
    return {
      skillId: byId.has(raw.skillId) ? raw.skillId : "default",
      customInstructions: typeof raw.customInstructions === "string" ? raw.customInstructions.slice(0, 1200) : "",
    }
  } catch {
    return { skillId: "default", customInstructions: "" }
  }
}

export function saveSkillPrefs({ skillId, customInstructions = "" }, storage = globalThis.localStorage) {
  const clean = {
    skillId: byId.has(skillId) ? skillId : "default",
    customInstructions: String(customInstructions || "").trim().slice(0, 1200),
  }
  try {
    storage?.setItem(SKILL_STORAGE_KEY, JSON.stringify(clean))
  } catch {
    // Ignore storage quota errors.
  }
  return clean
}

export const SKILL_PREFS_SCHEMA_VERSION = 1

export function exportSkillPrefsJson({ skillId = "default", customInstructions = "" } = {}) {
  const clean = {
    schema: "nixio.agent-skill-prefs",
    version: SKILL_PREFS_SCHEMA_VERSION,
    skillId: byId.has(skillId) ? skillId : "default",
    customInstructions: String(customInstructions || "").trim().slice(0, 1200),
  }
  return JSON.stringify(clean, null, 2)
}

export function parseSkillPrefsJson(text) {
  if (typeof text !== "string" || text.length > 16384) throw new Error("INVALID_SKILL_PREFS")
  let parsed
  try { parsed = JSON.parse(text) } catch { throw new Error("INVALID_JSON") }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("INVALID_SKILL_PREFS")
  if (parsed.schema !== "nixio.agent-skill-prefs" || parsed.version !== SKILL_PREFS_SCHEMA_VERSION) {
    throw new Error("UNSUPPORTED_VERSION")
  }
  const skillId = typeof parsed.skillId === "string" && byId.has(parsed.skillId) ? parsed.skillId : "default"
  const customInstructions = typeof parsed.customInstructions === "string"
    ? parsed.customInstructions.trim().slice(0, 1200)
    : ""
  return { skillId, customInstructions }
}
