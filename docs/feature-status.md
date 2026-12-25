# Trạng thái tính năng và bằng chứng (Feature Status)

Tài liệu này phân biệt rõ bốn trạng thái trong kho mã **Nixio**:

- **shipped**: có trong bản phát hành công khai mới nhất ([v1.4.4](https://github.com/wiothemilo-lang/Nixio/releases/tag/v1.4.4), runtime Electron + worker C#/.NET 10).
- **implemented on main**: đã hợp nhất vào nhánh `main` sau `v1.4.4`, chưa có tag phát hành công khai mới.
- **experimental (Go-native branch)**: đã triển khai và kiểm chứng cục bộ trên nhánh `refactor/go-native-desktop` (Go + Gio + worker C# KTR1), chưa cutover thay thế bản ổn định.
- **unavailable / blocked**: chưa có hoặc bị chặn bởi điều kiện nền tảng/parity, cần xử lý trước khi cutover.

## Bảng tổng hợp

| Nhóm tính năng | Nguồn chính | Kiểm thử / Bằng chứng | Trạng thái | Giới hạn đã biết |
|---|---|---|---|---|
| Dàn thoại, bong bóng thoại/suy nghĩ/hét, Undo/Redo, phím tắt | `src/canvas.js`, `src/history.js` / Go: `internal/domain/`, `internal/document/`, `internal/ui/` | `npm test`, `go test -race ./...`, `--e2e-smoke` | **shipped** (`v1.4.4`) & **experimental** (Go Linux x64) | Bản Go chưa đạt đủ mức trợ năng screen-reader desktop như DOM/ARIA của Electron. |
| Định dạng `.khungthoai` v1–v6, ghi atomic, bản sao lưu `.bak`, phục hồi tự lưu | `src/project.js`, `desktop/project-files.cjs` / Go: `internal/storage/` | `npm test`, `go test -race ./internal/storage`, `FuzzReadProject`, bài test interop Go→JS 50 trang | **shipped** (`v1.4.4`) & **experimental** (Go) | `.khungthoai` lưu ảnh trang hiện tại, không lưu ảnh raw gốc trước xử lý hay lịch sử Undo/Redo. |
| Xử lý ảnh & Redraw (mask, PatchMatch inpaint, Poisson blend, clean raw, tone, webtoon, bubbles) | `native/*.cs` (C#/.NET 10, giao thức KTR1 v1) / Go client: `internal/imagebridge/` | `REQUIRE_NATIVE=1 npm test`, `npm run benchmark`, `go test -race ./internal/imagebridge` | **shipped** (`v1.4.4`) & **experimental** (Go gọi chung worker C#) | Giữ worker C#/.NET 10 vì kiểm chứng hiệu năng/độ chính xác vượt trội; không phải binary thuần Go không phụ thuộc worker. |
| OCR cục bộ (tiếng Anh, tiếng Việt, tiếng Nhật dọc/ngang) | `native/Ocr.cs` + Tesseract CLI / Go client: `internal/imagebridge/` | `npm run benchmark` (CER=0 trên fixture mẫu), `TestKTR1LiveWorkerCapabilitiesToneAndOCR` | **shipped** (`v1.4.4`) & **experimental** (Go) | Bản phát hành không đóng gói sẵn Tesseract; cần cài Tesseract và gói ngôn ngữ trên máy. |
| Xuất PNG & ZIP tất định (`1980-01-01`) | `src/export.js` / Go: `internal/storage/export.go` | `npm test`, `go test -race ./internal/storage`, `--e2e-smoke` | **shipped** (`v1.4.4`) & **experimental** (Go) | — |
| Xuất PSD có lớp chữ chỉnh sửa được (`ag-psd`) | `src/psd.js` (JS/Electron) / Go: `ErrPSDNotSupportedYet` | `npm test` (legacy JS); `internal/storage/storage_test.go` xác nhận Go trả lỗi rõ ràng | **shipped** (Electron) / **blocked** (Go-native) | Bản Go **từ chối rõ ràng** thay vì âm thầm rasterize; là blocker chính trước khi gỡ Electron. |
| Kịch bản CSV/JSON, đồng bộ 3 chiều, QA chương, bộ nhớ dịch, đọc readiness | `src/script-sync.js`, `src/qa-review.js`, `src/nextgen-*.js` / Go: `internal/domain/` | `npm test`, `go test -race ./internal/domain`, `FuzzParseCSVStrict` | **shipped** (cơ bản) / **implemented on main** (NextGen) / **experimental** (Go) | Một số màn hình NextGen mới hợp nhất trên `main` (PR #226) chưa có trong tag `v1.4.4`. |
| Nhà cung cấp AI (Gemini, OpenAI-compatible/Local LLM, Anthropic, ChatGPT) & bảo mật khóa | `desktop/ai-provider.cjs`, `desktop/secret-store.cjs` / Go: `internal/provider/` | `npm test`, `go test -race ./internal/provider` | **shipped** (Gemini/OpenAI-compat ở `v1.4.4`) / **implemented on main** (Anthropic, ChatGPT) / **experimental** (Go) | Cần kết nối mạng và khóa/tài khoản nhà cung cấp do người dùng tự cấu hình; từ chối lưu plaintext nếu OS không có keyring. |
| Trợ lý AI Harness v3 (75 tool, review diff, single-Undo token, chống ghi đè) | `src/agent-*.js` / Go: `internal/agent/` | `npm run eval:agent` (35/35), `go test -race ./internal/agent` (35/35 golden fixtures) | **shipped** (cơ bản) / **implemented on main** / **experimental** (Go) | Đánh giá 35/35 là kiểm thử ngoại tuyến (offline deterministic); kết quả thực tế phụ thuộc model AI người dùng chọn. |
| Cập nhật có chữ ký Ed25519 & rollback | `desktop/updater-core.mjs`, `desktop/release-key.pub` / Go: `internal/update/` | `npm test`, `go test -race ./internal/update` | **shipped** (`.nxupdate` cho Electron) / **experimental** (định dạng verifier Go) | Gói `.nxupdate` của Electron không tự nâng cấp chéo sang bản Go-native; cần bộ cài đầy đủ một lần có sao lưu và rollback. |
| Gói phân phối theo hệ điều hành | `v1.4.4`: Win x64, macOS arm64/x64, Linux x64 (`.deb`, `.rpm`, `.tar.gz`) / Go: `scripts/package-go-native.sh` | `v1.4.4` trên GitHub Releases; Linux x64 Go `.tar.gz` tái lập SHA-256 + smoke offline | **shipped** (`v1.4.4` 3 OS) / **experimental** (Go Linux x64) / **blocked** (Go Windows & macOS) | Chưa có runner Windows/macOS để build và nghiệm thu thực tế gói Go-native trên hai hệ điều hành này. |
| Trình duyệt web thuần (`vite`) | `index.html`, `src/` | `npm run build`, browser scripts trong CI | **implemented on main** (dev/fallback) | Bản desktop là trọng tâm; các tính năng phụ thuộc OS (OCR cục bộ, kho khóa bảo mật, file handle) không chạy đầy đủ trên trình duyệt. |
| Giấy phép gốc kho mã (`LICENSE`) | Chưa có tệp `LICENSE` ở thư mục gốc | Kiểm tra kho mã | **unavailable / blocked** | Hiện chỉ có các tệp giấy phép font OFL trong `src/assets/fonts/*-OFL.txt`; cần chủ dự án quyết định và thêm `LICENSE` trước khi phát hành chính thức bản mới. |

## Điều kiện bắt buộc trước khi cutover sang Go-native

1. Giải quyết parity xuất PSD có lớp chữ chỉnh sửa được (hoặc quyết định sản phẩm tường minh).
2. Nghiệm thu thực tế gói cài đặt/portable Go-native + worker C# trên Windows x64 và macOS (Apple Silicon & Intel) trên runner thật.
3. Hoàn thiện độ phủ giao diện chi tiết, hỗ trợ trợ năng desktop (accessibility) và diễn tập nâng cấp một lần + rollback từ `v1.4.4` sang bản Go-native trên dữ liệu người dùng thật.
4. Bổ sung tệp `LICENSE` gốc rõ ràng cho kho mã.
