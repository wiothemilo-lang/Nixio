# Trạng thái tính năng và bằng chứng (Feature Status)

## Đợt Go-first trong PR #265

Nhánh `fix/go-run-lifecycle` bổ sung các đường Gio thử nghiệm: giám sát tài nguyên, nhập chương có duyệt, Portable Handoff, tìm/thay thế, bảng thuật ngữ, hộp duyệt AI, quản lý phiên và trung tâm phục hồi. Candidate `c3bbaa5` đã có 7/7 verification và quality PASS. Bổ sung F13 sau candidate đó đã nối chỉ dẫn và retry inference, qua full race/native-required npm cục bộ; CI riêng còn chờ. Chưa có artifact phát hành mới. [Báo cáo theo M/G/F/B](go-first-lifecycle-report.md) phân biệt từng mốc nguồn và bằng chứng; [kiểm kê ưu tiên](go-first-priority-inventory.md) ghi tám tính năng, còn [kiểm kê công việc PR](pr-265-completion.md) giữ mọi phần chưa hoàn tất. [G02/F11](go-first-terminology.md) ghi khác biệt graph/TM. PSD chữ chỉnh sửa được tiếp tục trả lỗi tường minh. Ảnh cửa sổ Windows thật ở một DPI còn vùng trắng/cắt mép; chưa nghiệm thu toàn bố cục hoặc bàn phím OS/IME/accessibility.

Các bảng bên dưới giữ mốc kiểm kê lịch sử; số test và điều kiện máy trong đó không thay cho bằng chứng của cây làm việc hiện tại.

[Công cụ biên tập Gio](editor-toolkit.md) và [phạm vi kiểm thử](editor-workbench-evidence.md) cập nhật các đường thao tác thủ công. ZIP hiện chỉ xuất PNG nguyên trang theo web-default.

Tài liệu này phân biệt rõ năm trạng thái trong kho mã **Nixio** (cập nhật sau PR #227 đã hợp nhất vào `main` ngày 25/12/2026):

- **shipped (`v1.4.4`)**: có trong bản phát hành ổn định công khai mới nhất ([v1.4.4](https://github.com/wiothemilo-lang/Nixio/releases/tag/v1.4.4), Electron + worker C#/.NET 10).
- **E2E verified (Go on `main`)**: đã triển khai ở backend + nối giao diện Go (Gio) + kiểm thử thực tế (unit/race/live worker/GUI smoke).
- **backend verified (Go on `main`)**: lõi Go đã triển khai và kiểm thử, giao diện chuyên sâu đang mở rộng dần.
- **partial / session-only**: hoạt động trong phạm vi hạn chế nêu rõ (không tuyên bố đủ parity).
- **blocked / unavailable**: chưa hỗ trợ hoặc bị chặn trước cutover; từ chối tường minh thay vì giả thành công.

## Bảng tổng hợp

| Nhóm tính năng | Nguồn chính (Electron / Go) | Bằng chứng kiểm thử | Trạng thái | Giới hạn đã biết |
|---|---|---|---|---|
| Dàn thoại, bong bóng v6 (đuôi, xoay, nét viền), Undo/Redo, khoá lớp | `src/canvas.js`, `src/history.js` / Go: `internal/domain/`, `internal/document/commands.go`, `internal/ui/` | `REQUIRE_NATIVE=1 npm test` (1782/1782), `go test -race ./...`, `TestWorkstationJourney...` | **shipped** (`v1.4.4`) · **E2E verified** (Go on `main`) | Gio `v0.10.3` chưa có cây trợ năng screen-reader (AT-SPI/UIA/NSAccessibility) như Electron. |
| Dự án `.khungthoai` v1–v6, vòng đời tài liệu, ghi atomic + `.bak`, phục hồi | `src/project.js`, `desktop/project-files.cjs` / Go: `internal/storage/`, `internal/appcore/lifecycle.go` | `go test -race ./internal/storage ./internal/appcore`, `FuzzReadProject`, Go→JS 50p interop | **shipped** (`v1.4.4`) · **E2E verified** (Go on `main`) | Sample mở tách biệt (`DocSamplePractice`), không ghi đè tệp dự án trước đó; `.khungthoai` lưu ảnh trang hiện tại, không lưu lịch sử Undo. |
| Xuất PNG & ZIP tất định (`1980-01-01`) đã ghép bong bóng & chữ | `src/export.js` / Go: `internal/render/scene.go`, `internal/storage/export.go` | `TestCompositePagePNG...`, `TestP0A2ExportPNGAndZIPContainCompositedLettering`, `--e2e-smoke` | **shipped** (`v1.4.4`) · **E2E verified** (Go on `main`) | Chế độ strict từ chối rõ ràng hiệu ứng `warp` (`arc`/`wave`) hoặc cọ `clone` chưa hỗ trợ thay vì lặng lẽ bỏ qua. |
| Xuất PSD có lớp chữ chỉnh sửa được (`ag-psd`) | `src/psd.js` (Electron) / Go: `ErrPSDNotSupportedYet` | `npm test` (Electron); `storage_test.go` & Export Wizard Go báo chặn rõ ràng | **shipped** (Electron) · **blocked** (Go-native) | Blocker cutover: bản Go từ chối tường minh, không rasterize ngầm thành PSD. |
| Xử lý ảnh & Xoá chữ (Redraw, Tone, Clean Raw) qua worker C# KTR1 | `native/*.cs` / Go: `internal/imagebridge/`, `internal/appcore/workflows.go` | `REQUIRE_NATIVE=1 npm test`, `TestP1A7LiveKTR1WorkerOCRInboxAndRedrawStudio`, `--e2e-smoke` | **shipped** (`v1.4.4`) · **E2E verified** (Go on `main`) | Gọi trực tiếp worker C#/.NET 10 KTR1 trên ảnh trang thật, giữ bản gốc + Undo 1 bước; cần binary `KhungThoai.Redraw` đi kèm. |
| OCR cục bộ (Tesseract) & Hộp duyệt OCR | `native/LocalOcr.cs` / Go: `internal/appcore/workflows.go`, `internal/ui/inspector.go` | `TestP1A7LiveKTR1WorkerOCRInboxAndRedrawStudio` (live fixture `english.rgba.gz`) | **shipped** (`v1.4.4`) · **E2E verified** (Go on `main`) | Cần cài Tesseract & gói ngôn ngữ trên máy; kết quả đưa vào hộp duyệt OCR (không tự ghi đè lời dịch hiện có). |
| Kịch bản CSV/JSON (3-way merge), Duyệt thoại tập trung (Focus Mode), QA chương, Proof di động, Thẻ kiểu chữ | `src/script-sync.js`, `src/nextgen-*.js` / Go: `internal/domain/`, `internal/appcore/dialogue_workflows.go`, `internal/ui/dialogue_modals.go` | `go test -race ./internal/domain ./internal/appcore ./internal/ui`, `FuzzParseCSVStrict` | **shipped** (cơ bản) · **E2E verified** (Go on `main`) | Đầy đủ trình nhập 3-way CSV/JSON (mẫu CSV + bật/tắt từng dòng + 1 Undo) và chế độ Duyệt thoại tập trung (gợi ý glossary + dòng chưa dịch tiếp + tôn trọng khoá lớp). |
| Nhà cung cấp AI (Gemini, OpenAI-compat + SSE stream, Anthropic `tool_use`, Responses) & kho khoá | `desktop/ai-provider.cjs`, `desktop/secret-store.cjs` / Go: `internal/provider/` (`keyring*.go`, `transport.go`, `ratelimit.go`) | `go test -race ./internal/provider ./internal/agent` (OpenAI SSE streaming `tool_calls` + truncation, Anthropic multi-turn, shared rate limiter + `Retry-After`, atomic `TokenLedger`) | **shipped** (Electron) · **E2E/httptest verified** (Go on `main`) | OS Keyring gốc (macOS/Win/Linux) + fallback RAM phiên (`VaultModeSessionOnly`); chưa có OAuth ChatGPT trên Go; CI mặc định dùng `httptest` cục bộ (không gọi API trả phí thật). |
| Trợ lý AI Harness v4, Multi-Agent Orchestrator & ma trận tool | `src/agent-*.js` / Go: `internal/agent/` (`policy`, `review`, `session`, `orchestrator`), `internal/appcore/agent_runtime.go`, `internal/ui/agent_dock.go` | `npm run eval:agent` (35/35); `go test -race ./...` (35/35 legacy + 24/24 multi-agent golden + negative meta-tests + H01–H10 + `-count=20` stress + `FuzzOpenAISSEAssembler` + 50p COW bench) | **implemented on main** (Electron) · **E2E verified (65/84 tools active)** (Go on `main`) | **65/84** tool có handler thật (`56/75` canonical + `9` điều phối); **19/84** tool (cầu nối viewport/KTR1 live/web) trả `ERR_TOOL_UNAVAILABLE`. Xem [docs/agent-tool-matrix.md](agent-tool-matrix.md) và [docs/agent-runtime.md](agent-runtime.md). |
| Cập nhật chữ ký Ed25519, staging & rollback | `desktop/updater-core.mjs` / Go: `internal/update/` | `go test -race ./internal/update` (rehearsal trong thư mục tạm) | **shipped** (`.nxupdate` Electron) · **backend verified** (Go staging/apply/rollback) | Chặn chéo `.nxupdate` của Electron; chưa diễn tập bộ cài ký số 3 hệ điều hành trên dữ liệu thật. |
| Đóng gói theo hệ điều hành | `v1.4.4` (Win/macOS/Linux) / Go: `scripts/package-go-native.sh`, `.github/workflows/verify.yml` | Linux x64 Go `.tar.gz` + SHA-256 + Xvfb `--e2e-smoke`; Win/macOS Go build + race test + portable `--version` trên CI | **shipped** (`v1.4.4` 3 OS) · **E2E verified** (Go Linux x64) · **partial** (Go Win/macOS build/CLI) | Chưa có installer ký số Authenticode / Apple Notarization và GUI smoke đầy đủ trên Windows/macOS. |
| Shell Rust experimental (spike) | `desktop-rust/`, `cmd/nixio-core`, `contracts/desktop-v1` | `go test -race ./internal/ipc ./internal/desktopapi`; `cargo test` với core thật (handshake, sample, sửa, stale, preview, undo, lưu/mở, PNG/ZIP); `cargo check`/`cargo build -p nixio-ui` | **experimental spike** | Chưa mở cửa sổ thật/không có display trên máy này; thiếu hộp thoại native, retouch/OCR/QA/AI, i18n, accessibility, đóng gói, updater, benchmark. Không phải runtime mặc định. Xem [báo cáo](rust-native-migration.md). |
| Giấy phép gốc kho mã (`LICENSE`) | `LICENSE` MIT đã được duyệt ở #263 | Tệp gốc và checksum trong gói | **đã có trên main** | Dependency và fixture bên thứ ba vẫn cần đối chiếu giấy phép riêng. |

Xem chi tiết bằng chứng từng lỗi A1–A10, H01–H10, M01–M18 và C01–C12 tại [docs/native-parity-ledger.md](native-parity-ledger.md).

## Điều kiện bắt buộc trước khi cutover sang Go-native

1. Giải quyết parity xuất PSD có lớp chữ chỉnh sửa được (hoặc quyết định sản phẩm tường minh).
2. Nghiệm thu thực tế gói cài đặt/portable Go-native + GUI smoke + OS keyring & nâng cấp/rollback trên máy desktop Windows x64 và macOS (Apple Silicon & Intel).
3. Đánh giá phương án trợ năng screen-reader desktop trên Gio.
4. Đối chiếu giấy phép dependency và fixture bên thứ ba; giữ `LICENSE` MIT đã được duyệt ở #263 trong gói.
5. Hoàn thiện hoặc quyết định phạm vi cho **19/84** công cụ agent phụ thuộc UI viewport/KTR1 live/web còn lại.
