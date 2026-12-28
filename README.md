# Nixio

[Hướng dẫn biên tập Gio](docs/editor-toolkit.md) · Kéo, xoay, đổi cỡ khung, vẽ và tẩy, duyệt OCR, sắp xếp trang, lưu và xuất PNG/ZIP. Đây là nhánh thử nghiệm.

Workstation biên tập và dàn thoại truyện tranh/manga đa nền tảng. Bản phát hành ổn định công khai hiện tại là **[v1.4.4](https://github.com/wiothemilo-lang/Nixio/releases/latest)** (**Electron + worker ảnh C#/.NET 10**). Giao diện desktop **Go (Gio v0.10.3) + worker C# KTR1** đã hợp nhất vào `main` (từ PR #227) ở trạng thái **experimental** — chưa cutover thay thế bản ổn định (xem [trạng thái tính năng](docs/feature-status.md) và [sổ kiểm chứng Go-native](docs/native-parity-ledger.md)).

## Tải và cài đặt (Bản ổn định v1.4.4)

Tải bản **v1.4.4** từ [GitHub Releases](https://github.com/wiothemilo-lang/Nixio/releases/latest):

1. Chọn gói đúng hệ điều hành: Windows x64 (`.exe` / portable `.zip`), macOS Apple Silicon hoặc Intel (`.dmg` / `.zip`), Linux x64 (`.deb`, `.rpm` hoặc `.tar.gz`).
2. Đối chiếu SHA-256 với `SHA256SUMS.txt` đi kèm.
3. Mở Nixio: bắt đầu ngay từ thư mục ảnh, tệp `.khungthoai` hoặc truyện mẫu ngoại tuyến (không bắt buộc AI hay tài khoản).

Xem chi tiết cài đặt, SmartScreen/Gatekeeper và bật OCR cục bộ tại [docs/install.md](docs/install.md) và [docs/getting-started.md](docs/getting-started.md).

## Khả năng chính & phạm vi từng runtime

| Nhóm tính năng | Electron (`v1.4.4` ổn định) | Go-native (`main`, experimental) |
|---|---|---|
| Nhập ảnh trang PNG, JPEG, WebP | Shipped | Kiểm thử mở WebP, lưu rồi mở lại, xuất PNG giữ alpha |
| Dàn thoại, bong bóng v6, khoá lớp, Undo/Redo | Shipped | E2E verified (Home gọn, 5 bước hướng dẫn, Bảng lệnh `Ctrl+K`) |
| `.khungthoai` v1–v6, ghi atomic + `.bak`, phục hồi | Shipped | Kiểm thử đọc v1–v6 và phục hồi. Lần lưu thiếu dữ liệu ảnh giữ nguyên tệp đích và bản sao lưu |
| Xuất PNG & ZIP tất định (`1980-01-01`) đã ghép chữ | Shipped | Ghép ở độ phân giải gốc và giải mã kiểm tra trước khi thay tệp đích |
| Xuất PSD có lớp chữ chỉnh sửa được (`ag-psd`) | Shipped | **Bị chặn tường minh** (`ErrPSDNotSupportedYet`, không rasterize ngầm) |
| Xoá chữ (Redraw/Tone/Clean Raw) & OCR cục bộ | Shipped | E2E verified (gọi worker C# KTR1 thật + Hộp duyệt OCR, 1 Undo) |
| QA chương, Proof di động, Thẻ kiểu chữ, Kịch bản CSV/JSON, Focus Mode | Shipped / main | Kiểm thử Proof, Style Cards, nhập 3-way CSV/JSON và Duyệt thoại tập trung. Tổng quan QA tính cả cảnh báo thuật ngữ và thoại chưa đặt |
| Trợ lý AI Harness v4 & Nhóm AI (tùy chọn) | Shipped (OS vault) | **65/84** tool hoạt động (`56/75` canonical + `9` điều phối; **19** tool trả `ERR_TOOL_UNAVAILABLE`); chạy bất đồng bộ với Supervisor/DAG, quyền `ask`/`plan`/`propose`/`apply`, Nhóm AI opt-in (Dịch / Dàn chữ & QA / Cả chương), Review Queue 1 Hoàn tác, OS Keyring + fallback RAM phiên; chế độ mô phỏng tách riêng |

## Yêu cầu và giới hạn

- **OS/Arch:** `v1.4.4` phát hành cho Windows x64, macOS `arm64`/`x64`, Linux x64. Bản Go-native trên `main` đã kiểm chứng đóng gói `.tar.gz` + GUI `--e2e-smoke` trên **Linux x64**; Windows và macOS kiểm chứng build/unit/race tests và gói portable CLI trên CI (chưa có installer ký số/GUI smoke trên 2 OS này).
- **Chế độ thủ công & Đa tác tử (Multi-Agent):** mọi tính năng dàn thoại, lưu `.khungthoai`, xoá chữ, OCR và xuất PNG/ZIP hoạt động **hoàn toàn ngoại tuyến** không cần AI. Khi bật AI (1 tác tử mặc định hoặc Nhóm AI tùy chọn), hỗ trợ Gemini, OpenAI-compatible/Local LLM (streaming `tool_calls`), Anthropic (`tool_use`/`tool_result`) và OpenAI Responses API với giới hạn ngân sách/luồng và hộp duyệt diff 1 bước Hoàn tác — không tự ghi đè chỉnh sửa thủ công hay tự duyệt thao tác rủi ro.
- **Kế toán token và chi phí AI:** lượt chat, tóm tắt hội thoại bằng AI và xếp hạng truyện ghi vào dự án và trang nơi tác vụ bắt đầu. Các bước tiếp theo kiểm tra hạn mức của dự án đó. Bảng kế toán hiển thị số liệu của dự án và trang đang mở.
- **Phụ thuộc runtime Go-native:** thư viện đồ hoạ hệ thống (X11/Wayland + OpenGL/EGL trên Linux) và binary worker C# `KhungThoai.Redraw` đi kèm; OCR cục bộ cần cài riêng Tesseract + gói ngôn ngữ.
- **Electron:** worker tác vụ C# được tái sử dụng giữa các job; khi hủy tác vụ đang chạy, worker isolated bị đóng và job tiếp theo dùng worker mới.
- **Chặn cutover Go-native:** xuất PSD lớp chữ chỉnh sửa được, trợ năng screen-reader trên Gio, installer ký số Windows/macOS, 19 tool UI/KTR1/web còn lại và tệp `LICENSE` gốc.

## Dành cho lập trình viên

Trước khi sửa mã, đọc [AGENTS.md](AGENTS.md). Mã phải cẩn thận, không chỉ cần chạy được với ca đang thử: tính tới mở rộng, tương thích dữ liệu cũ và di trú, lỗi/hủy, nhiều nền tảng và hiệu năng tương lai (mục §3.1 của AGENTS.md).

Bản Electron/JS kế thừa cần **Node.js 22.12+** và **.NET 10 SDK** (`global.json`):

```sh
npm ci
npm run desktop:native
REQUIRE_NATIVE=1 npm test
npm run desktop
```

Bản Go-native (`main`) cần thêm **Go 1.24.3+** (`go.mod`) và thư viện X11/Wayland/EGL trên Linux ([docs/install.md](docs/install.md)):

```sh
go test -race -count=1 ./...
go build -trimpath -o artifacts/nixio-native ./cmd/nixio
./artifacts/nixio-native --sample
./scripts/package-go-native.sh
```

## Bản Rust experimental (spike, chưa phải mặc định)

Nhánh này thêm lõi Go headless `cmd/nixio-core` và shell Rust native `desktop-rust/` (egui/eframe 0.38.1, chỉ `glow` + `x11`, không Electron/WebView/Tauri/HTML/CSS/JS/localhost). Đây là **spike thử nghiệm**: Electron `v1.4.4` vẫn ổn định, Go/Gio vẫn là native oracle và fallback. Lõi Go sở hữu tài liệu, render, lưu trữ, workflow, cài đặt, job, provider, agent, updater và worker KTR1; Rust chỉ là GUI và IPC adapter qua stdio.

```sh
go build -trimpath -o .tools/bin/nixio-core ./cmd/nixio-core
NIXIO_CORE_BIN="$PWD/.tools/bin/nixio-core" \
  cargo test --locked --manifest-path desktop-rust/Cargo.toml \
  -p nixio-protocol -p nixio-core-client -p nixio-platform
cargo check --locked --manifest-path desktop-rust/Cargo.toml -p nixio-ui
cargo build --locked --release --manifest-path desktop-rust/Cargo.toml -p nixio-ui
./desktop-rust/target/release/nixio-desktop --core "$PWD/.tools/bin/nixio-core"
```

Hợp đồng: [contracts/desktop-v1/README.md](contracts/desktop-v1/README.md). Phạm vi đã kiểm, giới hạn và rollback: [docs/rust-native-migration.md](docs/rust-native-migration.md). Shell chưa có hộp thoại tệp native, kéo/retouch/OCR/QA/AI, i18n, accessibility hay đóng gói; chưa mở cửa sổ thật trên máy này vì thiếu display và thư viện phát triển Wayland/XKB.

## Tài liệu và giấy phép

- **Tài liệu:** [Bắt đầu](docs/getting-started.md) · [Cài đặt](docs/install.md) · [Trạng thái tính năng](docs/feature-status.md) · [Sổ kiểm chứng Go-native](docs/native-parity-ledger.md) · [Kiến trúc](docs/architecture.md) · [ADR-001](docs/adr/001-go-native-desktop-architecture.md) · [ADR-002](docs/adr/002-multi-agent-orchestrator-permissions.md) · [Agent Runtime](docs/agent-runtime.md) · [Ma trận công cụ AI](docs/agent-tool-matrix.md) · [Nhà cung cấp AI](docs/providers.md) · [Đa ngôn ngữ](docs/i18n.md) · [AGENTS.md](AGENTS.md).
- **Giấy phép:** kho mã hiện **chưa có tệp `LICENSE` gốc** (cần chủ dự án quyết định trước khi phát hành bản mới); giấy phép font OFL nằm ở `src/assets/fonts/`.
