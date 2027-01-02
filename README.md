# Nixio

[![Verify desktop and image quality](https://github.com/wiothemilo-lang/Nixio/actions/workflows/verify.yml/badge.svg)](https://github.com/wiothemilo-lang/Nixio/actions/workflows/verify.yml)
[![Verify experimental Rust desktop contract](https://github.com/wiothemilo-lang/Nixio/actions/workflows/verify-rust-contract.yml/badge.svg)](https://github.com/wiothemilo-lang/Nixio/actions/workflows/verify-rust-contract.yml)
[![go-anything gate](https://github.com/wiothemilo-lang/Nixio/actions/workflows/go-anything.yml/badge.svg)](https://github.com/wiothemilo-lang/Nixio/actions/workflows/go-anything.yml)
[![Release Desktop Installers](https://github.com/wiothemilo-lang/Nixio/actions/workflows/release.yml/badge.svg)](https://github.com/wiothemilo-lang/Nixio/actions/workflows/release.yml)
[![Latest release](https://img.shields.io/github/v/release/wiothemilo-lang/Nixio)](https://github.com/wiothemilo-lang/Nixio/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js 22.12+](https://img.shields.io/badge/Node.js-%3E%3D22.12-339933?logo=node.js&logoColor=white)](package.json)
[![Go 1.24.3+](https://img.shields.io/badge/Go-%3E%3D1.24.3-00ADD8?logo=go&logoColor=white)](go.mod)
[![.NET 10](https://img.shields.io/badge/.NET-10-512BD4?logo=dotnet&logoColor=white)](global.json)

[Hướng dẫn biên tập Gio](docs/editor-toolkit.md) · Kéo, xoay, đổi cỡ khung, vẽ và tẩy, duyệt OCR, sắp xếp trang, lưu và xuất PNG/ZIP. Đây là nhánh thử nghiệm.

Workstation biên tập và dàn thoại truyện tranh/manga đa nền tảng. Bản phát hành ổn định công khai hiện tại là **[v1.4.4](https://github.com/wiothemilo-lang/Nixio/releases/latest)** (**Electron + worker ảnh C#/.NET 10**). Giao diện desktop **Go (Gio v0.10.3) + worker C# KTR1** đã hợp nhất vào `main` (từ PR #227) ở trạng thái **experimental** — chưa cutover thay thế bản ổn định (xem [trạng thái tính năng](docs/feature-status.md) và [sổ kiểm chứng Go-native](docs/native-parity-ledger.md)).

## Tải và cài đặt (Bản ổn định v1.4.4)

Tải bản **v1.4.4** từ [GitHub Releases](https://github.com/wiothemilo-lang/Nixio/releases/latest):

1. Chọn gói đúng hệ điều hành: Windows x64 (`.exe` / portable `.zip`), macOS Apple Silicon hoặc Intel (`.dmg` / `.zip`), Linux x64 (`.deb`, `.rpm` hoặc `.tar.gz`).
2. Đối chiếu SHA-256 với `SHA256SUMS.txt` đi kèm.
3. Mở Nixio: bắt đầu ngay từ thư mục ảnh, tệp `.khungthoai` hoặc truyện mẫu ngoại tuyến (không bắt buộc AI hay tài khoản).

Xem chi tiết cài đặt, SmartScreen/Gatekeeper và bật OCR cục bộ tại [docs/install.md](docs/install.md) và [docs/getting-started.md](docs/getting-started.md).

## Khả năng chính & phạm vi từng runtime

Các bổ sung Go-first trên nhánh `fix/go-run-lifecycle` đang được kiểm chứng trong [PR #265](https://github.com/wiothemilo-lang/Nixio/pull/265), chưa phát hành. Candidate `c3bbaa5` có 7/7 verification PASS và quality PASS; hai job macOS chạy trên macOS 26 ARM64, giữ tên check lịch sử `macos-15`. Kết quả đó gắn với source của candidate. Phần bổ sung F13 bên dưới đã qua full Go race, vet, archguard và npm bắt buộc native cục bộ; CI riêng và nghiệm thu GUI còn chờ. Nguyên nhân hành vi mở tệp hosted Windows trước đây chưa xác nhận; lịch sử FAIL được giữ trong [báo cáo kiểm chứng](docs/go-first-lifecycle-report.md). [Kiểm kê tám tính năng ưu tiên](docs/go-first-priority-inventory.md) và [các công việc còn lại của PR](docs/pr-265-completion.md) ghi rõ phạm vi, khác biệt parity và nghiệm thu chưa đạt.

| Nhóm tính năng | Electron (`v1.4.4` ổn định) | Go-native (experimental; phạm vi dưới đây) |
|---|---|---|
| Nhập ảnh trang PNG, JPEG, WebP | Shipped | Kiểm thử mở WebP, lưu rồi mở lại, xuất PNG giữ alpha |
| Dàn thoại, bong bóng v6, khoá lớp, Undo/Redo | Shipped | E2E verified (Home gọn, 5 bước hướng dẫn, Bảng lệnh `Ctrl+K`) |
| `.khungthoai` v1–v6, ghi atomic + `.bak`, phục hồi | Shipped | Kiểm thử đọc v1–v6. Trung tâm phục hồi cho phép ghim, xác minh, mở bản sao hoặc tệp gốc |
| Xuất PNG & ZIP tất định (`1980-01-01`) đã ghép chữ | Shipped | Ghép ở độ phân giải gốc và giải mã kiểm tra trước khi thay tệp đích |
| Xuất PSD có lớp chữ chỉnh sửa được (`ag-psd`) | Shipped | **Bị chặn tường minh** (`ErrPSDNotSupportedYet`, không rasterize ngầm) |
| Xoá chữ (Redraw/Tone/Clean Raw) & OCR cục bộ | Shipped | E2E verified (gọi worker C# KTR1 thật + Hộp duyệt OCR, 1 Undo) |
| QA chương, Proof di động, Thẻ kiểu chữ, Kịch bản CSV/JSON, Focus Mode | Shipped / main | Kiểm thử Proof, Style Cards, nhập 3-way CSV/JSON và Duyệt thoại tập trung. Tổng quan QA tính cả cảnh báo thuật ngữ và thoại chưa đặt |
| Thuật ngữ, bí danh, kính ngữ và bộ nhớ dịch theo ngôn ngữ | Có trong mã Electron/Web; phạm vi bản ổn định xem ledger | Bảng thuật ngữ thử nghiệm `Ctrl+Shift+G`: sửa đồ thị, xem cảnh báo và gợi ý TM, chọn từng thay đổi, một Undo; xem [phạm vi và bằng chứng](docs/go-first-terminology.md) |
| Trợ lý AI Harness v4 & Nhóm AI (tùy chọn) | Shipped (OS vault) | **65/84** tool hoạt động (`56/75` canonical + `9` điều phối; **19** tool trả `ERR_TOOL_UNAVAILABLE`); chạy bất đồng bộ với Supervisor/DAG, quyền `ask`/`plan`/`propose`/`apply`, Nhóm AI opt-in (Dịch / Dàn chữ & QA / Cả chương), Review Queue 1 Hoàn tác, OS Keyring + fallback RAM phiên; chế độ mô phỏng tách riêng |

**Lưu có bản sao lưu trong Go-native:** nếu tệp đích hiện có được hệ thống báo là tệp không thông thường, thao tác lưu dừng trước khi thay tệp. Tệp chính, bản `.bak` trước đó và chỉnh sửa chưa lưu được giữ nguyên. Lưu lần đầu vào tên mới và lưu trên tệp thông thường giữ hành vi hiện có.

**Thử Agent trong Electron/Web:** khi đã có mô hình trong danh sách và chưa mở trang, chọn câu mẫu kiểm tra tràn chữ để điền vào ô soạn trống. Thao tác này giữ nguyên bản nháp đang có và không gửi yêu cầu tới nhà cung cấp.

**Duyệt đề xuất AI trong Go-native:** mở **Xem đề xuất AI** ở Chat hoặc tìm **Hộp duyệt đề xuất AI** trong Bảng lệnh (`Ctrl+K` hoặc `⌘K`). Lọc theo khung, nội dung, tác vụ hoặc công đoạn, rồi chọn thay đổi và phương án xung đột. Bộ lọc giữ nguyên lựa chọn ở cả các mục đang ẩn. Chấp nhận tạo một bước Hoàn tác cho các thay đổi hợp lệ. Mục đã sửa tay hoặc bị khóa được bỏ qua. `Esc` đóng bản xem trước; **Từ chối cả đề xuất** loại đề xuất khỏi hàng đợi. Kiểm thử trang 12 dựa trên tình huống của ArturLauche (#258).

Tác vụ Nhóm AI theo trang dùng trang được giao làm mặc định trên bản nháp, giữ nguyên trang đang mở của người dùng. Tác vụ dịch có thể tra thuật ngữ dùng chung của dự án; công cụ này không đọc nội dung trang khác hoặc bộ nhớ dịch. Bộ lọc trang và danh sách công cụ được phép vẫn áp dụng khi nhận lệnh từ mô hình.

**Phiên tác nhân AI:** mở Bảng lệnh và chọn **Phiên tác nhân AI** để xem các bước phụ thuộc, thời gian, giới hạn và nhật ký đã lọc của dự án. Bạn có thể tạm dừng xếp lịch bước mới, tiếp tục xếp lịch, dừng cả phiên hoặc dừng một tác nhân đang chạy. Các bước đã bắt đầu vẫn chạy khi tạm dừng xếp lịch. Chọn một phiên chờ duyệt để mở đúng đề xuất của phiên đó. Với tác nhân gọi mô hình, bạn có thể xếp hàng chỉ dẫn tối đa 4.000 ký tự Unicode cho lượt gọi kế tiếp nếu tác nhân còn chạy và còn ngân sách. Chỉ dẫn có thể chưa được đọc nếu tác nhân kết thúc trước lượt gọi đó. Khi lượt gọi mô hình thất bại, **Thử lại lượt gọi mô hình** giữ bản nháp và kết quả công cụ đã hoàn tất, dùng giới hạn bước/lượt gọi/thời gian còn lại. Thử lại không phê duyệt công cụ, không chạy lại công cụ đã xong và có thể phát sinh phí kể cả ở lượt lỗi; mức token thực chi chưa biết khi nhà cung cấp không trả usage. Tác vụ cục bộ và tác nhân đã kết thúc không có các điều khiển này.

**Bảng thuật ngữ (Gio):** mở bằng `Ctrl+Shift+G` (`⌘⇧G` trên macOS) hoặc tìm trong Bảng lệnh. Sửa cặp `nguồn = bản dịch` và các dòng bí danh/quan hệ, rồi **Xem trước**. Thẻ **Duyệt bản dịch** hiển thị dạng bị cấm, thuật ngữ chưa được dịch và gợi ý TM của đúng cặp ngôn ngữ/phạm vi thuật ngữ. Chọn từng khung và xác nhận riêng việc lưu thuật ngữ. Áp dụng nhóm tạo một Undo, giữ ghi chú hiện tại và bỏ qua khung khóa hoặc nội dung xung đột. Kiểm tra giọng nói chỉ dựa trên quan hệ xung đột được khai báo; chất lượng văn phong cần người dùng duyệt.

**Trung tâm phục hồi (Gio):** mở từ Trang chủ, Bảng lệnh hoặc `Ctrl+Shift+R` (`⌘⇧R` trên macOS). **Tạo bản phục hồi** kiểm tra từng ảnh trước khi lưu vào hồ sơ cục bộ; trạng thái lưu tệp chính vẫn độc lập. Dùng `↑`/`↓` để chọn, rồi **Kiểm tra toàn vẹn** để xem thời điểm, số trang và SHA-256. **Mở bản sao** cấp mã dự án mới và lưu riêng. **Mở tệp gốc** tiếp tục lưu vào tệp đã chọn. Khi được hỏi về thay đổi chưa lưu, bạn có thể lưu, bỏ thay đổi hoặc hủy.

Mỗi dự án giữ tối đa 10 bản phục hồi (tổng 2 GiB) và 3 bản trước cập nhật (tổng 1 GiB). Bản ghim tính vào hạn mức. Khi hết chỗ, lần tạo mới có thể thay thế bản cũ chưa ghim; bỏ ghim không xóa ngay. Giới hạn kiểm tra và mở trong trung tâm là 512 MiB mỗi tệp và 32 MiB mỗi ảnh.

**Gói bàn giao Go-native:** xuất gói và lưu bản sao từ gói từ chối ghi đè tệp đã tồn tại. Khi bấm tạo gói, đường dẫn và lựa chọn nội dung nhận trong cùng lượt sự kiện được dùng cho gói đó. Đường xuất hiện dùng hard link để công bố tệp; đích lưu cần hệ thống tệp hỗ trợ hard link. FAT32 và exFAT chưa được hỗ trợ cho các thao tác này.

**Cài đặt nhà cung cấp Go-native:** nếu tác vụ hộp thoại trước đang hủy, cửa sổ chờ tác vụ đó kết thúc rồi tải cài đặt một lần. Lỗi đọc được giữ trên màn hình; đóng và mở lại để thử đọc lại. Kết quả từ hộp thoại đã đóng không được áp dụng sang cửa sổ mới.

## Yêu cầu và giới hạn

- **OS/Arch:** `v1.4.4` phát hành cho Windows x64, macOS `arm64`/`x64`, Linux x64. Bản Go-native trên `main` đã kiểm chứng đóng gói `.tar.gz` + GUI `--e2e-smoke` trên **Linux x64**; Windows và macOS kiểm chứng build/unit/race tests và gói portable CLI trên CI (chưa có installer ký số/GUI smoke trên 2 OS này).
- **Chế độ thủ công & Đa tác tử (Multi-Agent):** mọi tính năng dàn thoại, lưu `.khungthoai`, xoá chữ, OCR và xuất PNG/ZIP hoạt động **hoàn toàn ngoại tuyến** không cần AI. Khi bật AI (1 tác tử mặc định hoặc Nhóm AI tùy chọn), hỗ trợ Gemini, OpenAI-compatible/Local LLM (streaming `tool_calls`), Anthropic (`tool_use`/`tool_result`) và OpenAI Responses API với giới hạn ngân sách/luồng và hộp duyệt diff 1 bước Hoàn tác — không tự ghi đè chỉnh sửa thủ công hay tự duyệt thao tác rủi ro.
- **Phụ thuộc runtime Go-native:** thư viện đồ hoạ hệ thống (X11/Wayland + OpenGL/EGL trên Linux) và binary worker C# `KhungThoai.Redraw` đi kèm; OCR cục bộ cần cài riêng Tesseract + gói ngôn ngữ.
- **Electron:** worker tác vụ C# được tái sử dụng giữa các job; khi hủy tác vụ đang chạy, worker isolated bị đóng và job tiếp theo dùng worker mới.
- **Bảng Agent trên Electron/Web:** lượt chạy hiển thị model và khung đang chọn. Dải duyệt gom các đề xuất đang chờ, đánh dấu phần thoại còn tràn và mở chi tiết từng thay đổi để duyệt.
- **Chặn cutover Go-native:** xuất PSD lớp chữ chỉnh sửa được, trợ năng screen-reader trên Gio, installer ký số Windows/macOS và 19 tool UI/KTR1/web còn lại.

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

CI kiểm chứng Electron và Go trên Linux, Windows và macOS 26 ARM64 (`macos-26`). Hai check macOS giữ tên lịch sử `Verify (macos-15)` và `Verify Go Native (macos-15)` để tương thích branch protection; lượt thường lệ không còn kiểm macOS 15. Pool macOS 15 ARM64 từng không cấp được máy; thử Intel sau đó hết hạn ở Homebrew vì thiếu bottle. Các bước kiểm thử, build, smoke và deadline giữ nguyên; pipeline phát hành vẫn có cả macOS arm64 và x64, với rủi ro Homebrew Intel cần xử lý trước phát hành. Xem [phạm vi runner và cách kiểm chứng](docs/release-reproducibility.md#runner-kiểm-chứng-macos).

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
- **Giấy phép:** mã nguồn theo giấy phép [MIT](LICENSE); giấy phép font OFL nằm ở `src/assets/fonts/`.
