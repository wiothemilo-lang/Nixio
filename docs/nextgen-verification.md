# Next-Generation Engineering Verification & Traceability Matrix

Tài liệu truy vết thực tế cho nhánh `feat/nextgen-platform` (xuất phát từ `origin/main` tại `293fbdff8e4b1c9797caa85137e45c21ba2e5a9a`). Mọi con số dưới đây được đo trực tiếp trên môi trường Linux cục bộ sau chỉnh sửa cuối cùng.

## 1. Môi trường kiểm chứng & giới hạn trung thực

- **Hệ điều hành**: Linux Fedora 45 x86_64 (`7.3.9-300.fc45.x86_64`), Intel Core i5-5200U @ 2.20 GHz (4 logical CPUs), 7.66 GiB RAM
- **Runtime**: Node `v24.22.3`, npm `11.19.1`, Electron `45.5.0`, Playwright Chromium `1255`
- **.NET SDK**: `10.0.404` (khớp `global.json`, truyền qua `KHUNG_THOAI_DOTNET`)
- **OCR**: Tesseract `5.5.5` có sẵn `eng` và `vie`
- **Chưa thể kiểm chứng cục bộ (chờ CI 3/3 nền tảng)**:
  - Build/smoke đóng gói trên **Windows (`windows-latest`)** và **macOS (`macos-15`)**
  - Gói ngôn ngữ OCR dọc tiếng Nhật **`jpn_vert`** chưa cài trên máy cục bộ (`npm run benchmark` báo `unavailable: "jpn_vert"` và không tự cài thêm)
  - Gọi trực tiếp LLM thật có khóa API (toàn bộ `eval:agent` chạy 100% offline với phản hồi mô phỏng)

## 2. Kết quả chạy kiểm thử & cổng chất lượng (G0–G10)

| Hạng mục | Lệnh thực thi | Kết quả thực tế |
|---|---|---|
| Build C# native worker | `KHUNG_THOAI_DOTNET=... npm run desktop:native` | **PASS** (0 cảnh báo, `net10.0` linux-x64 trimmed) |
| Build Web (Vite 8) | `npm run build` | **PASS** (249 modules) |
| Full test suite + C# native + Coverage | `REQUIRE_NATIVE=1 npm run test:coverage -- --test-concurrency=2` | **1782/1782 PASS**, 0 fail, 0 skip; all-files **82.14%**, mọi controller ≥ 57.10% (floor 25%) |
| Offline Agent Eval (H10) | `npm run eval:agent` | **35/35 PASS** (0 mạng, kiểm schema `validateToolArgs`, 100% tất định, cả OpenAI & Gemini) |
| Visual Regression | `npm run test:visual` | **3/3 PASS** (`editor-light`: **0 px**, `editor-dark`: **0 px**, `library`: **0 px**) |
| Autosave multi-tab browser | `npm run test:autosave` | **6/6 PASS** |
| Next-Gen UI browser E2E | `node scripts/nextgen-browser.mjs` | **PASS** (1366×768 sáng/tối, 1920×1080 tối, 0 lỗi console/trang) |
| Chapter workspace matrix | `node scripts/chapter-browser.mjs` | **12/12 PASS** (1100/1280/1366/1920 × light/dark/system × vi/en/ja) |
| Chapter performance | `node scripts/chapter-perf.mjs` | **PASS** (`navigation` 3085ms vs 3567ms baseline, `exportPNG` 13.3ms vs 34.2ms, `thumbnails` 21.7ms vs 51.6ms, `finalHeap` 19.0 MiB) |
| Image processing browser | `node scripts/image-processing-browser.mjs` | **PASS** |
| Settings & tools browser | `node scripts/settings-tools-browser.mjs` | **PASS** |
| Shortcuts browser | `node scripts/shortcuts-browser.mjs` | **PASS** |
| Onboarding browser | `npm run test:onboarding` (trên `vite preview` 5173) | **9/9 PASS** |
| Redraw & OCR benchmark | `npm run benchmark` | **8/8 redraw PASS**, English OCR CER = 0 (`jpn_vert` unavailable) |
| Webtoon benchmark | `node scripts/benchmark-webtoon.mjs` | **PASS** (SHA-256 giống hệt giữa full 191 MiB và banded 148 MiB) |
| Electron source smoke | `npm run test:desktop` | **PASS** (`Source desktop workflow passed on linux`) |
| Electron packaged build | `KHUNG_THOAI_DOTNET=... npm run desktop:package` | **PASS** (`desktop-dist/Nixio-linux-x64`) |
| Electron packaged smoke | `npm run test:desktop -- --packaged` | **PASS** (`Packaged desktop workflow passed on linux`) |
| Desktop updater smoke | `node scripts/desktop-update-smoke.mjs` | **PASS** (one-click, backup retry, broken core recovery, manual rollback) |

## 3. So sánh hiệu năng C#/.NET 10 Native vs JS (`scripts/nextgen-perf.mjs`)

Đo đầu-cuối (bao gồm KTR1 framing & stdio copy) trên ảnh 2000×3000 RGBA (6 MP), 5 lượt warm sau cold start:

| Workload | JS warm p50 (ms) | Native C# warm p50 (ms) | Tỷ lệ tốc độ | Quyết định định tuyến |
|---|---:|---:|---:|---|
| `region_analysis` (2000×3000, stride 1) | 440.80 | **152.86** | **2.88×** (cold 4.79×) | Định tuyến qua C# khi sẵn sàng |
| `image_diff` + heatmap (2000×3000) | 309.53 (p95 1100.09) | **145.59** (p95 177.79) | **2.13×** (p95 6.19×) | Định tuyến qua C# khi tạo heatmap |
| `image_diff` không heatmap (2000×3000) | 175.21 | 188.59 (cold 213.78 vs 268.16) | 0.93× | Hiệu chuẩn ngưỡng rõ ràng, parity bit-exact |
| `qa_pixel_metrics` (2000×3000, 48 ROI lấy mẫu thưa) | **73.85** | 91.74 (copy 24 MB KTR1) | 0.80× | Giữ JS/Worker cho batch nhỏ/thưa; chỉ gửi C# khi batch dày đặc (`>= 4MP, >= 32 ROI, maxAxis >= 128`) hoặc `forceNative` |
| `spatialIndex` (300 boxes × 20) | bruteForce 5.98 | sweepLine **5.79** | **1.03×** | Typed-array sweep-line không cấp phát thừa |
| Memory churn (10 dự án × 10 trang) | — | 715.77 ms | **0 residual entries / 0 bytes**, peak JS heap **7.04 MiB** | Xác nhận giải phóng cache sạch |

## 4. Ma trận truy vết đầy đủ

### Nhóm P — Hiệu năng & Động cơ Native C#/.NET 10 (P01–P08)
| Mã | Thành phần triển khai | Kiểm thử xác minh |
|---|---|---|
| P01 | `scripts/nextgen-perf.mjs`, baseline `chapter-perf.mjs` | `node scripts/nextgen-perf.mjs`, `node scripts/chapter-perf.mjs` |
| P02 | `native/QaMetrics.cs`, `src/qa-metrics.js`, `src/visual-proof.js`, `src/image-processing.js`, `src/image-worker.js` | `test/native-nextgen.test.js`, `test/perf-modules.test.js` |
| P03 | `native/ImageDiff.cs`, `src/image-diff.js`, `src/image-processing.js`, `src/image-worker.js` | `test/native-nextgen.test.js`, `test/perf-modules.test.js` |
| P04 | `src/controllers/export.js` (`writeProfileEntries` single-pass render/decode) | `test/export-controller.test.js` |
| P05 | `src/pixel-cache.js` (bounded LRU, per-project & global cap, invalidation) | `test/perf-modules.test.js`, `scripts/nextgen-perf.mjs` |
| P06 | `native/RegionAnalysis.cs`, `src/region-analysis.js`, `src/spatial-index.js` | `test/native-nextgen.test.js`, `test/perf-modules.test.js` |
| P07 | `src/resource-budget.js` (`createThumbnailLru`, `createPriorityScheduler`, `createResourceBudgetManager`) | `test/perf-modules.test.js`, `test/nextgen-ui.test.js` |
| P08 | `scripts/nextgen-perf.mjs`, `native/README.md`, `docs/architecture.md`, tài liệu này | Đo thực tế trên máy đích Linux x64 |

### Nhóm E — Nền tảng Sản xuất Cốt lõi (E01–E16)
| Mã | Mô-đun lõi | Điểm vào người dùng / Agent | Kiểm thử |
|---|---|---|---|
| E01 | `src/readiness.js` | Tab `Sẵn sàng & Hệ thống` (`src/readiness-view.js`), Bảng lệnh `prod.readiness`, tool `inspect_chapter_readiness`, `/readiness` | `test/wave2-essential.test.js`, `test/nextgen-ui.test.js`, `scripts/nextgen-browser.mjs` |
| E02 | `src/queue-monitor.js` | Tool `inspect_task_queue`, `/engine` | `test/wave2-essential.test.js`, `test/wave5-harness.test.js` |
| E03 | `src/source-import.js` | Tool `inspect_source_import_plan` (qua `sessionId` mờ) | `test/wave2-essential.test.js`, `test/wave5-harness.test.js` |
| E04 | `src/project-health.js` | Tab `Sẵn sàng & Hệ thống`, tool `inspect_project_health` | `test/wave2-essential.test.js`, `test/nextgen-ui.test.js` |
| E05 | `src/chapter-navigator.js` | Nút & Bảng lệnh `Nhảy tới mục chưa xong kế tiếp` (`nav.nextUnresolved`) | `test/wave2-essential.test.js`, `test/nextgen-ui.test.js` |
| E06 | `src/scoped-preview.js` | Xem trước lô có phạm vi & kiểm xung đột revision/lớp khóa | `test/wave2-essential.test.js` |
| E07 | `src/ocr-review.js` | Tab `Sẵn sàng & Hệ thống`, tool `inspect_ocr_review`, kỹ năng `ocr-repair` | `test/wave2-essential.test.js`, `test/wave5-harness.test.js` |
| E08 | `src/translation-delta.js` | Tab `Sẵn sàng & Hệ thống`, tool `inspect_translation_delta` (bảo toàn #224 manual-kept) | `test/wave2-essential.test.js`, `test/wave5-harness.test.js` |
| E09 | `src/font-rehearsal.js` | Tab `Sẵn sàng & Hệ thống`, tool nâng cấp `inspect_fonts` (H-T07) | `test/wave3-essential.test.js`, `test/nextgen-ui.test.js` |
| E10 | `src/export-verify.js` | Tab `Sẵn sàng & Hệ thống` (`Chạy dự toán xuất`), Bảng lệnh `export.dryRun`, tool `plan_export_dry_run`, `/rehearse` | `test/wave3-essential.test.js`, `test/nextgen-ui.test.js`, `scripts/nextgen-browser.mjs` |
| E11 | `src/preset-governance.js` | Kiểm tra schema, ẩn bí mật, so khác & giải quyết xung đột preset | `test/wave3-essential.test.js` |
| E12 | `src/resource-budget.js` | Tab `Sẵn sàng & Hệ thống` (đo/ước tính/chưa rõ + xóa cache tái tạo được), tool `inspect_resource_budget`, `/engine` | `test/perf-modules.test.js`, `test/nextgen-ui.test.js` |
| E13 | `src/project-health.js` | Tích hợp cùng E04 trên `readiness-view.js` & `inspect_project_health` | `test/wave2-essential.test.js` |
| E14 | `src/provider-diagnostics.js` | Chặn model không khả dụng (#225), kiểm phê duyệt trước mọi probe | `test/wave3-essential.test.js` |
| E15 | `src/handoff-reconcile.js` | Tool `inspect_handoff_contents` (qua `sessionId` mờ) | `test/wave3-essential.test.js`, `test/wave5-harness.test.js` |
| E16 | `src/support-bundle.js` | Tab `Sẵn sàng & Hệ thống` (`Tải gói chẩn đoán JSON`), Bảng lệnh `support.bundle` | `test/wave3-essential.test.js`, `test/nextgen-ui.test.js`, `scripts/nextgen-browser.mjs` |

### Nhóm N — Công cụ Sáng tạo Cục bộ (N01–N12)
| Mã | Mô-đun lõi | Điểm vào người dùng / Agent | Kiểm thử |
|---|---|---|---|
| N01 | `src/lettering-lab.js` | Tab `Xưởng sáng tạo` (`src/creative-lab-view.js`), Bảng lệnh `prod.lab`, tool `propose_lettering_variants`, `/lab` | `test/wave4-creative.test.js`, `test/nextgen-ui.test.js`, `scripts/nextgen-browser.mjs` |
| N02 | `src/rhythm-map.js` | Tab `Xưởng sáng tạo`, tool `inspect_reading_rhythm`, `/rhythm` | `test/wave4-creative.test.js`, `test/nextgen-ui.test.js` |
| N03 | `src/voice-studio.js` | Tab `Xưởng sáng tạo`, tool `inspect_continuity_board` | `test/wave4-creative.test.js`, `test/wave5-harness.test.js` |
| N04 | `src/sfx-composer.js` | Tab `Xưởng sáng tạo` (`Áp dụng SFX nổi bật (1 Hoàn tác)`), tôn trọng lớp khóa & báo trung thực `psdWarpPreserved` | `test/wave4-creative.test.js`, `test/nextgen-ui.test.js` |
| N05 | `src/balloon-assistant.js` | Tab `Xưởng sáng tạo` (nhập tọa độ neo X/Y → `Xem trước đuôi v6` / `Áp dụng đuôi v6`), tool `propose_balloon_tail` | `test/wave4-creative.test.js`, `test/wave5-harness.test.js` |
| N06 | `src/reader-proof.js` | Tab `Xưởng sáng tạo` (mô phỏng thứ tự đọc RTL/LTR không mutate `page.boxes`, vùng an toàn, reduced-motion) | `test/wave4-creative.test.js`, `test/nextgen-ui.test.js` |
| N07 | `src/cleanliness-overlay.js` | Tab `Xưởng sáng tạo`, Bảng lệnh `overlay.cleanliness` (transient, vẽ lại cùng `renderCanvas`, không xuất ảnh) | `test/wave4-creative.test.js`, `test/nextgen-ui.test.js` |
| N08 | `src/style-blueprint.js` | Tab `Xưởng sáng tạo` (Trích xuất & Áp dụng bản mẫu), tool `plan_style_blueprint` | `test/wave4-creative.test.js`, `test/nextgen-ui.test.js` |
| N09 | `src/continuity-board.js` | Tool `inspect_continuity_board` (liên kết bộ truyện có kiểm phạm vi) | `test/wave4-creative.test.js`, `test/wave5-harness.test.js` |
| N10 | `src/layout-sandbox.js` | Tab `Xưởng sáng tạo` (`Chạy 3 kịch bản bố cục`), tool `propose_layout_scenario`, `/lab` | `test/wave4-creative.test.js`, `test/nextgen-ui.test.js`, `scripts/nextgen-browser.mjs` |
| N11 | `src/accessibility-proof.js` | Tab `Xưởng sáng tạo` (`Đo khả năng đọc`, `Xuất phụ lục Alt-Text (JSON)`), tool `inspect_accessibility_proof`, `/rehearse` | `test/wave4-creative.test.js`, `test/nextgen-ui.test.js` |
| N12 | `src/recipe-replay.js` | Tab `Xưởng sáng tạo` (`Xuất quy trình an toàn (JSON)`), tool `inspect_recipe_replay` | `test/wave4-creative.test.js`, `test/nextgen-ui.test.js`, `test/wave5-harness.test.js` |

### Nhóm H — Tiến hóa Agent Harness (H-T01–H-T20, §07, H01–H10)
| Mã | Triển khai | Kiểm thử |
|---|---|---|
| H-T01..H-T20 | 18 công cụ mới trong `src/agent-nextgen-tools.js` + nâng cấp `inspect_fonts` (H-T07) & `inspect_cleanup_quality` (H-T12) trong `src/agent-manga-tools.js` → tổng **75 công cụ** | `test/tool-registry.test.js`, `test/wave5-harness.test.js`, `npm run eval:agent` |
| §07 System Prompt | `buildStructuredSystemPrompt` (`LAYER_PROMPT_VERSION = "4.0"`, mã băm tất định, phân lớp A/B/C/E, `formatUntrustedDataBlock`) trong `src/agent-context.js` & `src/agent-harness.js` | `test/agent-context.test.js`, `test/wave5-harness.test.js` |
| H02 / H04 | `src/agent-plan.js` (máy trạng thái kế hoạch gắn `projectId` + `inputRevision` + chặn phát lại side-effect + `assessTaskComplexity`) | `test/wave5-harness.test.js` |
| H03 | `computeContextBudget` có `breakdown` theo từng phần (`core`, `skill`, `turn`, `toolSchema`, `toolResult`) | `test/wave5-harness.test.js` |
| H07 | `TOOL_DUPLICATE_CALL_ID` chống gọi trùng mã trong `src/agent-pipeline.js` & `seenCallIds` xuyên bước trong `src/agent-harness.js` | `test/wave5-harness.test.js`, `openai-agent-duplicate-call-id-guard` |
| H08 | `buildRedactedTurnReport` trong `src/agent-timeline.js` | `test/wave5-harness.test.js` |
| H09 | 16 kỹ năng (`src/agent-skills.js`, +6 mới + xuất/nhập JSON phiên bản hóa) + 22 lệnh nhanh (`src/agent-commands.js`, +5 mới) | `test/agent-commands.test.js`, `test/wave5-harness.test.js`, `test/i18n.test.js` |
| H10 | Mở rộng `test/eval/fixtures/manifest.json` từ 7 → **35 kịch bản offline** + `compareEvalReports` / `--compare` trong `scripts/agent-eval.mjs` | `npm run eval:agent`, `test/eval/agent-eval.test.js`, `test/wave5-harness.test.js` |
