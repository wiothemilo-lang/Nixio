# Nixio

Workstation biên tập và dàn thoại truyện tranh/manga đa nền tảng. Bản phát hành ổn định hiện tại (**v1.4.4**) chạy trên **Electron + worker ảnh C#/.NET 10**; giao diện desktop **Go (Gio) + worker C# KTR1** đang được phát triển trên nhánh `refactor/go-native-desktop` (chưa cutover — xem [trạng thái tính năng](docs/feature-status.md)).

## Tải và cài đặt

Tải bản **v1.4.4** từ [GitHub Releases](https://github.com/wiothemilo-lang/Nixio/releases/latest):

1. Chọn gói đúng hệ điều hành: Windows x64 (`.exe` / portable `.zip`), macOS Apple Silicon hoặc Intel (`.dmg` / `.zip`), Linux x64 (`.deb`, `.rpm` hoặc `.tar.gz`).
2. Đối chiếu SHA-256 với `SHA256SUMS.txt` đi kèm.
3. Cài đặt và mở Nixio; có thể bắt đầu ngay với truyện mẫu hoặc mở tệp `.khungthoai`.

Xem chi tiết cài đặt, SmartScreen/Gatekeeper, bật OCR cục bộ và xử lý sự cố tại [docs/install.md](docs/install.md) và [docs/getting-started.md](docs/getting-started.md).

## Nixio làm được gì

- **Biên tập & dàn thoại:** khung thoại, bong bóng thoại/suy nghĩ/hét có đuôi, chữ ngang/dọc, mẫu kiểu chữ và hoàn tác/làm lại ([docs/getting-started.md](docs/getting-started.md)).
- **Xử lý ảnh & xóa chữ (Redraw):** lọc raw, chỉnh tông, phát hiện bong bóng, retouch và phục hồi nền trên worker C#/.NET 10 qua giao thức KTR1 ([native/README.md](native/README.md)).
- **OCR cục bộ & kịch bản:** nhận dạng chữ ngoại tuyến bằng Tesseract do người dùng cài, đồng bộ kịch bản CSV/JSON, thuật ngữ và kiểm tra QA chương ([docs/chapter-production.md](docs/chapter-production.md)).
- **Dự án `.khungthoai` v1–v6:** lưu nguyên tử kèm bản sao lưu `.bak`, phục hồi tự lưu và tương thích chéo giữa Electron và lõi Go ([docs/architecture.md](docs/architecture.md)).
- **Xuất tệp:** PNG, gói ZIP tất định (`1980-01-01`), ghép/cắt Webtoon; xuất PSD có lớp chữ hiện có trên bản Electron (nhánh Go từ chối rõ ràng thay vì rasterize ngầm).
- **AI tùy chọn:** hỗ trợ Gemini, OpenAI-compatible/Local LLM (Anthropic và ChatGPT có trên `main`, chưa có trong `v1.4.4`) cùng quy trình xem trước diff trước khi áp dụng ([docs/providers.md](docs/providers.md), [docs/agent-guide.md](docs/agent-guide.md)).

## Yêu cầu và giới hạn

- **OS/Arch:** `v1.4.4` hỗ trợ Windows x64, macOS `arm64`/`x64`, Linux x64 (không có AppImage hay Linux/Windows ARM64). Nhánh Go-native hiện mới kiểm chứng đóng gói trên **Linux x64**; Windows/macOS Go chưa kiểm thử trên runner thật.
- **Ngoại tuyến & dịch vụ ngoài:** chỉnh tay chạy ngoại tuyến; OCR cần cài riêng Tesseract; AI cần mạng và khóa/hạn mức từ nhà cung cấp của bạn.
- **Kiểm tra chữ ký:** `SHA256SUMS.txt` kiểm tra toàn vẹn tệp, không thay thế Authenticode (Windows) hay Apple Notarization (macOS).
- **Chặn cutover Go-native:** xuất PSD lớp chữ, trợ năng screen-reader trên Gio và gói Windows/macOS ([docs/feature-status.md](docs/feature-status.md)).

## Dành cho lập trình viên

Bản ổn định/kế thừa cần **Node.js 22.12+** và **.NET 10 SDK** (`global.json`):

```sh
npm ci
npm run desktop:native
REQUIRE_NATIVE=1 npm test
npm run desktop
```

Nhánh phát triển Go-native cần thêm **Go 1.24.3+** (`go.mod`) và thư viện X11/Wayland/EGL trên Linux ([docs/install.md](docs/install.md)):

```sh
go test -race ./...
go build -o artifacts/nixio-native ./cmd/nixio
./scripts/package-go-native.sh
```

## Tài liệu, đóng góp và giấy phép

- **Tài liệu:** [Bắt đầu](docs/getting-started.md) · [Cài đặt](docs/install.md) · [Trạng thái tính năng](docs/feature-status.md) · [Kiến trúc](docs/architecture.md) · [ADR-001](docs/adr/001-go-native-desktop-architecture.md) · [Nhà cung cấp AI](docs/providers.md) · [Trợ lý AI](docs/agent-guide.md) · [Sản xuất chương](docs/chapter-production.md) · [Đa ngôn ngữ](docs/i18n.md) · [Tái lập phát hành](docs/release-reproducibility.md) · [AGENTS.md](AGENTS.md).
- **Đóng góp:** gửi issue/PR trên [GitHub](https://github.com/wiothemilo-lang/Nixio/issues) theo [AGENTS.md](AGENTS.md).
- **Giấy phép & ghi nhận:** kho mã hiện chưa có tệp `LICENSE` gốc; giấy phép font OFL nằm ở `src/assets/fonts/`. Thuật toán PatchMatch/Poisson và Harness v3 là triển khai độc lập lấy cảm hứng khái niệm từ PhotoCraft và DeepSeek Harness, không phụ thuộc SDK hay có quan hệ đối tác.
