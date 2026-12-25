# Cài đặt và cập nhật Nixio

Bản phát hành công khai mới nhất là **[v1.4.4](https://github.com/wiothemilo-lang/Nixio/releases/tag/v1.4.4)** trên [GitHub Releases](https://github.com/wiothemilo-lang/Nixio/releases/latest) (runtime Electron + lõi xử lý ảnh C#/.NET 10 tự chứa). Nhánh `refactor/go-native-desktop` đang phát triển giao diện desktop Go + Gio dùng chung worker C# KTR1 và chưa thay thế bản phát hành ổn định.

## Yêu cầu hệ thống (`v1.4.4` ổn định)

- **Windows 10/11 x64**: không cần cài thêm runtime.
- **macOS 13+** (Apple Silicon `arm64` hoặc Intel `x64`): không cần cài thêm runtime.
- **Linux x64** (Debian/Ubuntu `.deb`, Fedora `.rpm`, hoặc portable `.tar.gz`): gói `.deb`/`.rpm` tự khai báo phụ thuộc GTK 3, NSS, GBM, libXScrnSaver, ALSA, AT-SPI và libdrm.
- **OCR cục bộ (tùy chọn)**: cần cài riêng Tesseract (xem bên dưới).
- **Mạng**: chỉ cần khi gọi nhà cung cấp AI, tra cứu web hoặc kiểm tra cập nhật; biên tập, dàn thoại và xuất ảnh thủ công chạy ngoại tuyến.

## Tải tệp phù hợp (`v1.4.4`)

| Hệ điều hành | Tệp phát hành | Ghi chú |
|---|---|---|
| Windows 10/11 x64 | `Nixio-1.4.4-win-x64-setup.exe` | Trình cài đặt Inno Setup, tự liên kết `.khungthoai` |
| Windows x64 (portable) | `Nixio-1.4.4-win-x64-portable.zip` | Giải nén và chạy `Nixio.exe` |
| macOS Apple Silicon | `Nixio-1.4.4-mac-arm64.dmg` (hoặc `.zip`) | Kéo `Nixio.app` vào `Applications` |
| macOS Intel | `Nixio-1.4.4-mac-x64.dmg` (hoặc `.zip`) | Kéo `Nixio.app` vào `Applications` |
| Ubuntu / Debian / dẫn xuất x64 | `nixio_1.4.4_amd64.deb` | Cài bằng `sudo apt install ./nixio_1.4.4_amd64.deb` |
| Fedora x64 | `nixio-1.4.4-1.x86_64.rpm` | Cài bằng `sudo dnf install ./nixio-1.4.4-1.x86_64.rpm` |
| Linux khác x64 | `nixio-1.4.4-linux-x64.tar.gz` | Giải nén và chạy `./Nixio` |

Hiện **không** có AppImage, Linux ARM64 hay Windows ARM64. Các tệp `.nxupdate` và `.nxupdate.sig` dùng cho trình cập nhật nội bộ, không phải trình cài đặt.

## Kiểm tra toàn vẹn SHA-256 (khuyến nghị)

Tải thêm `SHA256SUMS.txt` cùng thư mục với tệp cài đặt rồi đối chiếu:

```sh
# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing

# macOS
grep "Nixio-1.4.4-mac-arm64.dmg" SHA256SUMS.txt && shasum -a 256 Nixio-1.4.4-mac-arm64.dmg
```

```powershell
# Windows (PowerShell)
Get-FileHash .\Nixio-1.4.4-win-x64-setup.exe -Algorithm SHA256
Select-String "win-x64-setup.exe" .\SHA256SUMS.txt
```

> Lưu ý: đối chiếu SHA-256 xác minh tệp không bị sửa đổi so với bản phát hành trên GitHub, nhưng **không** đồng nghĩa với ký mã Authenticode (Windows) hay công chứng Apple Notarization (macOS).
> - **Windows**: nếu SmartScreen cảnh báo, đối chiếu SHA-256 trước rồi chọn **More info → Run anyway**.
> - **macOS**: nếu Gatekeeper chặn bản chưa ký Developer ID, nhấp chuột phải → **Open**, hoặc chạy `xattr -dr com.apple.quarantine /Applications/Nixio.app`.

## Bật OCR cục bộ (tùy chọn)

Bản phát hành không đóng gói sẵn Tesseract. Nixio tìm lệnh `tesseract` trong `PATH` hoặc qua biến môi trường `KHUNG_THOAI_TESSERACT`:

- **Ubuntu / Debian**: `sudo apt install tesseract-ocr tesseract-ocr-eng tesseract-ocr-vie tesseract-ocr-jpn tesseract-ocr-jpn-vert`
- **Fedora**: `sudo dnf install tesseract tesseract-langpack-eng tesseract-langpack-vie tesseract-langpack-jpn tesseract-langpack-jpn_vert`
- **Windows 10/11**: `winget install UB-Mannheim.TesseractOCR`
- **macOS**: `brew install tesseract tesseract-lang`

## Cập nhật và gỡ cài đặt (`v1.4.4`)

- Nixio kiểm tra bản mới trên GitHub Releases (hoặc thủ công qua **Trợ giúp → Cập nhật**). Gói cập nhật nhẹ `.nxupdate` chỉ được áp dụng khi khớp SHA-256 và chữ ký Ed25519 (`desktop/release-key.pub`), sao lưu dự án trước khi khởi động lại theo thao tác của người dùng.
- Nếu phiên bản mới đổi runtime (ví dụ nâng cấp Electron hoặc chuyển sang bản Go-native trong tương lai), ứng dụng yêu cầu tải **bộ cài đầy đủ** và không tự chạy bộ cài thay người dùng.
- Gỡ cài đặt (`Settings → Apps` trên Windows, xóa `Nixio.app` trên macOS, `apt remove nixio` / `dnf remove nixio` trên Linux) **không** tự xóa thư mục dữ liệu người dùng (`userData`) chứa bản tự lưu và khóa API đã mã hóa. Hãy lưu dự án `.khungthoai` ra ngoài trước khi dọn thư mục dữ liệu.

## Xử lý sự cố thường gặp

- **Không tìm thấy Tesseract**: cài gói Tesseract ở mục trên hoặc đặt `KHUNG_THOAI_TESSERACT`.
- **Không lưu được khóa API trên Linux**: bật dịch vụ keyring (`Secret Service` / GNOME Keyring / KWallet). Nixio từ chối lưu khóa dạng văn bản thuần khi thiếu mã hóa hệ điều hành.
- **Thiếu worker C# khi chạy từ mã nguồn**: chạy `npm run desktop:native` (cần .NET 10 SDK theo `global.json`).
- **Mất thay đổi sau khi đóng đột ngột**: mở lại Nixio để khôi phục từ bản tự lưu gần nhất.

## Đóng gói thử nghiệm bản Go-native (Linux x64, nhà phát triển)

Trên nhánh `refactor/go-native-desktop`, bản desktop Go + Gio + worker C# KTR1 đã kiểm chứng trên Linux x64 (chưa phát hành công khai, chưa kiểm chứng artifact Windows/macOS):

1. Cài Go `1.24.3+` (theo `go.mod`), `.NET 10 SDK` (theo `global.json`), và thư viện phát triển X11/Wayland/EGL/Vulkan trên Linux (`libwayland-dev`, `libxkbcommon-dev`, `libxkbcommon-x11-dev`, `libx11-xcb-dev`, `libxcursor-dev`, `libegl-dev`, `libgles-dev`, `libvulkan-dev`, `libgl-dev`, `libxrandr-dev`, `libxinerama-dev`, `libxi-dev`, `libxxf86vm-dev`).
2. Biên dịch worker C# và đóng gói bản Linux x64 tất định:
   ```sh
   npm run desktop:native
   ./scripts/package-go-native.sh
   ```
3. Gói tạo ra nằm tại `artifacts/go-native-linux-x64/nixio-go-native-<version>-linux-x64.tar.gz` kèm `SHA256SUMS.txt`. Giải nén và chạy `./nixio --sample` (tự nhận `native-worker/KhungThoai.Redraw` cùng thư mục, không cần Node.js hay Electron).
