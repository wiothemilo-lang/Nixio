# PR #265: công việc còn lại

Kiểm kê ngày 30/12/2026 theo PR body, [báo cáo M/G/F/B](go-first-lifecycle-report.md), [tám tính năng ưu tiên](go-first-priority-inventory.md), [module map](architecture/module-map.md) và mã nguồn. Mục mở được đóng bằng mã, test và bằng chứng đúng candidate. CI xanh của `c3bbaa5` chỉ đóng kiểm chứng của source đó. Đây chưa phải nghiệm thu parity hoặc cutover.

## Triển khai và tương thích

| Mục | Owner / hiện trạng | Điều kiện hoàn tất còn lại |
|---|---|---|
| G04 PSD editable | storage/chapterexport; `ExportPSD` trả `ErrPSDNotSupportedYet` | Writer cho tập layer hỗ trợ, editable text, đọc lại bằng reader/editor độc lập; giữ lỗi tường minh với dữ liệu không hỗ trợ |
| G07 cầu nối agent | agent/appcore/UI/imagebridge; 65/84 tool, 19 unavailable | Nối đủ adapter ở bảng dưới, kiểm scope/quyền/consent/cancel/stale và cập nhật matrix từ registry |
| G02/F11 graph và TM | domain/document/appcore; lookup/scope đã có differential | Xử lý hoặc duyệt riêng khác biệt rune offset, dấu/kana, occurrence, contextual case, reference ownership; kiểm lưu chéo runtime với giới hạn Go 1.000/2.000 rune và JS 400/400 UTF-16 |
| G01/F05 linked-series | domain/storage/appcore/UI; đọc `series.json` có validate | Producer native, persistence, selection và consumer terminology/Handoff; không ngầm xuất series rỗng |
| G05 ảnh và export | render/storage/chapterexport; PNG/JPEG/WebP, PNG/ZIP nguyên trang | Profile/webtoon còn thiếu, differential đúng profile, lỗi/cancel/atomic; không port kernel C# thiếu benchmark/oracle |
| G06 provider | provider/appcore/UI; loopback và Windows vault đã kiểm | OAuth theo flow được duyệt; nghiệm thu dịch vụ thật và vault từng OS với quyền truy cập hợp lệ; không dùng dịch vụ trả phí để kiểm |
| G08 helper build | packaging; helper hiện dùng Node, runtime native độc lập | Chuyển helper sang Go, giữ phiên bản duy nhất, checksum/font/license và hợp đồng lệnh; fixture và gói thật kiểm riêng |
| G09 kiểm kê toàn bộ | architecture và từng owner; mới đủ tám đường ưu tiên | API/consumer/oracle/fixture/artifact/license cho mọi module; giữ mọi consumer legacy đang dùng |
| F02 canvas | UI/render; cache toàn trang/cancel hiện có | Viewport tiles, full-native zoom, neighbor prefetch có giới hạn và đo hiệu năng |
| F03 timeline | document/UI; budget/history hiện có | Before/after preview và bảng thuộc tính đã đổi đầy đủ |
| F07 lettering | agent/document/UI; style cards và variants hiện có | Preview gốc/phương án, snap/tail/scoring và áp dụng nhóm đã duyệt |
| F08 QA | domain/appcore/UI; preflight/export hiện có | Điều hướng issue, severity, resolve và gate theo quyết định người dùng |
| F09 export queue | jobs/chapterexport/UI; streaming progress/cancel hiện có | Queue bền vững, pause/resume/retry từng item, xử lý trùng tên và ETA |
| F10 cleanup recipe | appcore/imagebridge/UI; redraw/ROI/compare/Undo hiện có | Ghi tham số recipe và batch workflow |
| F13 session | agent/orchestrator/provider/appcore/UI; steer/retry và kiểm tích hợp cục bộ PASS, review log/manifest độc lập đã xong | Đối chiếu staging/commit cuối, CI đúng candidate và thao tác GUI thật |
| F14 recipe runner | orchestrator/appcore/UI; schema/DAG một phần | Schema/effects/capability/dry-run/replay đầy đủ và giao diện, adapter `inspect_recipe_replay` |
| F16 beginner/pro | UI/platform; basic journeys hiện có | Autofocus/Enter trong palette, shortcut khi editor có focus và nghiệm thu bàn phím/IME/trợ năng/DPI |

### 19 adapter chưa có

| Owner | Tool |
|---|---|
| UI/history | `inspect_page_image`, `inspect_editor_state`, `read_edit_history`, `undo_last_ai_apply`, `inspect_canvas_viewport`, `select_boxes`, `preview_compare_split` |
| Live KTR1 | `run_ocr`, `adjust_cleanup_mask`, `detect_bubbles`, `inspect_cleanup_quality`, `inspect_page_tone`, `inspect_scan_geometry` |
| Appcore workflow | `inspect_source_import_plan`, `inspect_ocr_review`, `propose_layout_scenario`, `inspect_recipe_replay` |
| Web tùy chọn | `web_search`, `fetch_url`; cần quyết định bật outbound và bảo vệ SSRF được kiểm |

Nguồn: [agent-tool-matrix](agent-tool-matrix.md), registry và fallback trong `internal/agent/harness.go`. Không đếm handler trả unavailable thành tính năng hoàn tất.

## Nghiệm thu và cục diện lỗi

| Mục | Còn thiếu |
|---|---|
| F01/B/M memory | Process-tree/GPU, C# managed heap/LOH/slope, GUI chương lớn, fault classes và goroutine-growth ngoài fixture hiện có |
| F04 | Picker thực Linux/macOS |
| F05 | Dialog trong gói thật; lựa chọn hỗ trợ FAT32/exFAT vì đường công bố hiện cần hard link |
| F06 | Differential whole-word và unplaced text của legacy |
| F11/F12/F15 | IME/trợ năng, accept/reject và recovery trong gói; các ca symlink thiếu quyền Windows |
| Ghi atomic | Fault copy/sync/close/cleanup và thay đích đồng thời; input Handoff/fonts/bundles trực tiếp |
| Rollback từng lát | Audit isolated-index cũ có 10/18 lát xung đột; cần revert độc lập kèm build và behavior test tại integrated tip |
| B04 | Artifact Electron stable và Rust release/window đủ điều kiện; đo xen kẽ brush/page-switch p95 và idle 60 giây trên ba runtime |
| GUI ba OS | Keyboard/focus/vi-ja IME/font fallback/DPI 100/125/150% trên máy thật; ảnh Windows DPI 96 hiện có còn vùng trắng/cắt |
| Screen reader | Gio còn thiếu semantic tree desktop đầy đủ; cần triển khai và kiểm với screen reader từng nền tảng |
| Installer | Ký/notarize, cài/nâng cấp/rollback có quyền và credentials; không tự phát hành |
| macOS Intel | Release matrix giữ nguyên; Homebrew Intel thiếu bottle, chưa có bằng chứng phát hành hai kiến trúc |
| Môi trường local | Tidy/Rust offline thiếu cache, Windows symlink/Tesseract `vie`, visual baseline Linux; giữ trạng thái chưa kiểm |

## Phạm vi giữ nguyên

Electron tiếp tục là oracle/fallback, Rust experimental, Engine ghi duy nhất qua command/CAS; giữ KTR1, `.khungthoai` v1–v6, desktop-v1, dependency và runtime mặc định. MIT đã được main duyệt ở #263. Giữ credit ArturLauche cho fixture trang 12 từ #258. Không sửa #255/#256/#258, không công bố raw artifacts, không tự merge/tag/release hoặc viết lại lịch sử đã push.
