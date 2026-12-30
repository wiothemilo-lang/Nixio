# Build phát hành tái lập (reproducible release builds)

Mục tiêu: hai lần build Linux từ cùng một commit nguồn phải cho artifact `.deb` / `.rpm` / `.tar.gz` giống nhau từng byte (cùng SHA-256). Tài liệu này liệt kê các đầu vào đã được pin, cách kiểm chứng, và phần còn lại chưa tái lập được.

## Đầu vào đã pin

| Đầu vào | Cơ chế pin |
|---|---|
| Dependency JS | `package-lock.json` + `npm ci` trong CI |
| SDK .NET | [`global.json`](../global.json) ghim chính xác phiên bản SDK dùng cho build cục bộ, CI và đóng gói. Khi nâng SDK, đối chiếu phiên bản `Microsoft.NET.ILLink.Tasks` với `native/packages.lock.json` và kiểm tra lại `npm run desktop:native` trên cả ba nền tảng. |
| Dependency .NET | `native/packages.lock.json` (committed) + `<RestorePackagesWithLockFile>` + `<RestoreLockedMode>` trong `KhungThoai.Redraw.csproj`; `desktop-build.mjs` truyền thêm `-p:RestoreLockedMode=true`. Locked restore **fail** khi dependency thay đổi mà lock file chưa cập nhật. CI cache thư mục `~/.nuget/packages` (`actions/cache`, key = OS + hash của `native/packages.lock.json` + `global.json`) chỉ để tránh tải lại gói — locked restore vẫn đối chiếu lock file trên mọi job, nên cache không đổi đầu vào hay đầu ra build |
| Builder .NET | `<ContinuousIntegrationBuild>true</ContinuousIntegrationBuild>` + `<Deterministic>true</Deterministic>` — tắt timestamp/đường dẫn tuyệt đối trong PE/assembly |
| Timestamp archive | `SOURCE_DATE_EPOCH` (giây Unix). Nếu không set, fallback về commit time của `git HEAD` — cùng nguồn luôn ra cùng epoch. `resolveSourceDateEpoch()` throw nếu cả hai đều không có |
| `.tar.gz` | `tar --sort=name --dereference --mtime=@<epoch> --owner=0 --group=0 --numeric-owner` + `gzip -n` (bỏ tên file & timestamp trong header gzip) |
| `.deb` | `normalizeTreeTimestamps()` đặt mtime mọi file/thư mục/symlink trong staging về epoch trước `dpkg-deb --build`; `--root-owner-group` chuẩn hoá owner |
| `.rpm` | spec sinh bởi `buildRpmSpec()` đặt `use_source_date_epoch_as_buildtime`, `clamp_mtime_to_source_date_epoch` và `_buildhost reproducible` để header không mang giờ build hay tên máy runner, và chạy `find %{buildroot} -exec touch -h -d "@<epoch>"` ở cuối `%install`, sau khi launcher, `.desktop`, icon và MIME XML đã được ghi |
| Thứ tự file | `--sort=name` của GNU tar; manifest sắp xếp input theo code-unit (không phụ thuộc locale) |
| Phiên bản builder | `release-manifest.json` ghi `node`, `dotnet --version`, `tar`, `gzip`, `dpkg-deb`, `rpmbuild` để đối chiếu khi digest lệch |

## Manifest & kiểm chứng

- `scripts/package-release.mjs` (qua `packageRelease()`) luôn ghi `release-manifest.json` vào thư mục output: danh sách input (`package.json`, `package-lock.json`, `global.json`, csproj, `packages.lock.json`, toàn bộ `native/*.cs`, scripts build, workflow release…) kèm `sha256` + kích thước, `sourceDateEpoch`, git commit và phiên bản builder.
- `scripts/verify-release-repro.mjs <rid> [version] [--app] [--keep]` build hai lần liên tiếp (tuỳ chọn build lại cả app Electron bằng `--app`) rồi so `diffArtifactSets()` trên SHA-256 từng artifact. Kết quả ghi `release-verify/reproducibility-report.json`; exit code khác 0 khi có artifact thiếu hoặc digest lệch — digest lệch **chặn publish**.
- `.github/workflows/release.yml` có job `verify-linux-repro` chạy `verify-release-repro.mjs linux-x64 --app`; job `publish` phụ thuộc job này.

Chạy tay:

```sh
npm run desktop:package -- linux-x64          # cần desktop-dist/ sẵn có
node scripts/verify-release-repro.mjs linux-x64 1.4.3          # chỉ so packaging
node scripts/verify-release-repro.mjs linux-x64 1.4.3 --app    # build app 2 lần + package 2 lần
SOURCE_DATE_EPOCH=1700000000 node scripts/package-release.mjs linux-x64
```

Khi phân phối qua GitHub Releases, updater Desktop sử dụng thuộc tính `digest` và `size` của tài sản đúng release để kiểm tra gói đã tải. `SHA256SUMS.txt` vẫn được công bố để kiểm tra tải thủ công.

Với bản ổn định trùng phiên bản nguồn, mỗi nền tảng/kiến trúc cũng xuất gói `.nxupdate` định danh đúng phiên bản Electron của bản đóng gói. Gói ghi manifest UTF-8 và hai tệp `app.asar` và worker C# theo thứ tự cố định, với độ dài và SHA-256 cho từng tệp. Không chép Electron, OCR đi kèm, timestamp hoặc đường dẫn máy build vào gói. Gói được đưa vào `SHA256SUMS.txt` và bộ đối chiếu Linux. Khi thay Electron hoặc định dạng gói lõi, chọn gói cài đặt đầy đủ. Tăng định danh định dạng trong tên gói nếu bootstrap cũ không đọc được định dạng mới.

## Phần còn chưa tái lập (và lý do)

- **Electron binary**: `@electron/packager` tải zip Electron từ GitHub Releases theo version trong `package-lock.json`. Version được pin nhưng nội dung zip phụ thuộc upstream (trên thực tế release GitHub bất biến, song repo không hash-pin zip).
- **`.deb` internals**: thứ tự member trong `data.tar`/`control.tar` và header `ar` phụ thuộc phiên bản `dpkg-deb`. Đã chuẩn hoá mtime/owner của cây file và `SOURCE_DATE_EPOCH`, nhưng đổi phiên bản dpkg vẫn có thể đổi byte.
- **`.rpm` internals**: payload ordering và nén xz phụ thuộc phiên bản `rpmbuild`; build time, build host và mtime mọi tệp trong buildroot đã được pin theo `SOURCE_DATE_EPOCH`.
- **Windows**: Inno Setup (`ISCC.exe`) và `7z`/`Compress-Archive` chưa được chuẩn hoá timestamp/ordering — artifact Windows **không** cam kết byte-identical (acceptance chỉ yêu cầu Linux).
- **asar**: thứ tự entry trong archive do `@electron/packager`/`asar` quyết định theo thứ tự duyệt file; chưa có sort tường minh.
- **Native worker**: `PublishSingleFile`+`PublishTrimmed` deterministic khi cùng SDK + `ContinuousIntegrationBuild`, nhưng đổi RID hoặc SDK vẫn đổi byte (kỳ vọng đúng).
- Gate so sánh **hai lần build trong cùng một job** (cùng toolchain resolve một lần); chưa so chéo digest giữa các job CI độc lập.

## Gói thử nghiệm Go-native

Workflow kiểm chứng Go-native dành tối đa 45 phút cho từng job hệ điều hành, với ngân sách 30 phút mỗi package của lượt race đầy đủ. Deadline nội bộ và assertions của test giữ nguyên. Sau `npm ci --ignore-scripts`, CI chạy riêng `TestHandoffLegacyInterop` với tag `handoffinterop` trên ba nền tảng để so năm profile JS→Go→JS; test tagged không thuộc lượt Go mặc định. Oracle này chỉ dùng module JavaScript, không cần lifecycle script cài Electron. Các bước này không xuất bản artifact phát hành.

### Runner kiểm chứng macOS

Hai lượt `main` [52536442667](https://github.com/wiothemilo-lang/Nixio/actions/runs/52536442667) và [52482384632](https://github.com/wiothemilo-lang/Nixio/actions/runs/52482384632) hủy cả hai job macOS trước bước đầu tiên. Annotation xác nhận không cấp được hosted runner và cảnh báo thiếu dung lượng pool macOS arm64. Không có log thực thi hoặc kết quả test cho các job bị hủy này.

Lần thử pool Intel ở candidate `c92194f` ([52713934312](https://github.com/wiothemilo-lang/Nixio/actions/runs/52713934312)) đã cấp được cả hai runner, rồi cả hai hết hạn ở bước cài OCR: Electron 25 phút, Go 45 phút. Homebrew cảnh báo ngừng cung cấp bottle Intel từ tháng 9/2026; log cho thấy build dependency từ source, riêng CMake trong job Go mất 27 phút. Coverage, native build và các bộ test macOS chưa chạy trong lượt này. Giữ nguyên kết quả CANCELLED; không chạy lại candidate cũ hoặc tăng deadline.

`verify.yml` chọn runner chuẩn **`macos-26` (ARM64)** cho hai mục macOS. [Metadata image GitHub](https://github.com/actions/runner-images/blob/main/images/macos/macos-26-arm64-Readme.md) xác nhận image macOS 26 ARM64; [Tesseract](https://formulae.brew.sh/api/formula/tesseract.json) có bottle `arm64_tahoe`, [tesseract-lang](https://formulae.brew.sh/api/formula/tesseract-lang.json) có bottle `all` tại lúc đối chiếu 30/12/2026. [Chính sách Homebrew](https://docs.brew.sh/Support-Tiers) liệt kê Apple Silicon macOS 26 trong nền tảng được hỗ trợ và Intel là Tier 3. Metadata này không đảm bảo dung lượng runner hoặc thời gian cài từng dependency; cần kết quả hosted đúng candidate.

Giữ nhãn logic `matrix.os=macos-15` để tên check và hợp đồng branch protection hiện có không đổi. Tên check này là định danh lịch sử; hệ điều hành thực thi là **macOS 26**, lượt thường lệ không còn bao phủ macOS 15. Các mục Linux/Windows tiếp tục chọn runner theo `matrix.os`. Mọi bước coverage/native, đóng gói Electron/smoke macOS, Go race/Handoff/fuzz và gói portable giữ nguyên, cùng deadline và `fail-fast: false`. Test hồi quy nằm trong `test/ci-gates.test.js`.

`release.yml` vẫn giữ riêng hai kiến trúc arm64/x64 trên các runner cũ; nhánh Intel còn rủi ro cài Homebrew tương tự và cần kiểm riêng trước phát hành. Thay đổi này không chạy phát hành hoặc chứng minh nghiệm thu GUI Go-native trên máy thật. Theo [tài liệu runner GitHub](https://docs.github.com/en/actions/reference/runners/github-hosted-runners), `macos-26` là runner chuẩn, dùng miễn phí cho repository công khai. Có thể hoàn nguyên mapping về macOS 15 ARM64 khi pool đó ổn định, giữ nguyên tên check và các gate; không quay lại Intel dựa trên kết quả CANCELLED hiện có.

### Nội dung và kiểm chứng gói

Gói Linux x64 và ZIP nội bộ Windows x64 dùng phiên bản trong `package.json`. Cả hai đặt 21 font WOFF2 và bốn thông báo OFL nguyên byte trong `fonts/` cạnh executable, đồng thời giữ bản sao OFL trong `licenses/`. Packager đối chiếu tên, kích thước và SHA-256 trực tiếp với bảng pin của `storage.BundledHandoffFonts`; thiếu tệp, thừa tệp hoặc đổi byte (kể cả đổi LF thành CRLF) đều làm lệnh thất bại. `SHA256SUMS.txt` trong gói liệt kê mọi tệp còn lại; tệp `.sha256` cạnh gói đối chiếu toàn bộ archive.

Từ khi giấy phép MIT được duyệt trong PR #263, hai packager cũng giữ nguyên tệp `LICENSE` của repository ở gốc gói và đưa tệp này vào checksum. Notice trong gói dẫn tới giấy phép MIT cùng các OFL riêng của font. Gói Windows cũ được đo trước thay đổi này giữ checksum lịch sử; chưa gán checksum cũ cho gói có thêm giấy phép.

**Linux x64:** chuẩn bị worker C# cho `linux-x64` theo [hướng dẫn cài đặt](install.md). Từ thư mục repo, dùng hai thư mục output mới với cùng toolchain, worker và `SOURCE_DATE_EPOCH`. Script build app, kiểm ELF x64, chạy `--version` và gửi yêu cầu KTR1 `capabilities` đến worker. GNU tar/gzip cố định thứ tự, quyền, UID/GID và thời gian; gzip bỏ tên nguồn và timestamp. Chạy lại cần tên staging và archive chưa tồn tại.

```sh
version=$(node scripts/package-go-native.mjs version)
SOURCE_DATE_EPOCH=1766620800 ./scripts/package-go-native.sh artifacts/go-linux-a
SOURCE_DATE_EPOCH=1766620800 ./scripts/package-go-native.sh artifacts/go-linux-b
archive="nixio-go-native-$version-linux-x64.tar.gz"
(cd artifacts/go-linux-a && sha256sum -c "$archive.sha256")
cmp "artifacts/go-linux-a/$archive" "artifacts/go-linux-b/$archive"
extracted=$(mktemp -d)
tar -xzf "artifacts/go-linux-a/$archive" -C "$extracted"
(cd "$extracted/nixio-$version-linux-x64" && sha256sum -c SHA256SUMS.txt)
```

**Windows x64:** chạy bằng Node.js x64 (22.12+) trên Windows với hai executable dựng sẵn đáng tin cậy. Dùng app Go/Gio và worker .NET self-contained dạng single-file, có thể chạy độc lập sau khi giải nén. Nếu worker publish còn phụ thuộc DLL cạnh exe, publish lại với `-p:IncludeNativeLibrariesForSelfExtract=true`. Script kiểm PE x64, `nixio.exe --version` và phản hồi KTR1 `capabilities` trên bản sao tạm của hai executable theo bố cục gói, rồi tạo ZIP STORE với thứ tự tên và ngày `1980-01-01` cố định. `verify-win-x64` kiểm lại hai executable dựng sẵn theo cùng cách, so ZIP từng byte với nội dung dự kiến từ các đầu vào đó và kiểm SHA-256 cạnh ZIP. Hai thư mục output phải chưa tồn tại và có thư mục cha sẵn. Nếu ghi bị gián đoạn, dùng thư mục output mới.

```powershell
$app = 'artifacts/nixio-native.exe'
$worker = 'native/out/win-x64/native-worker/KhungThoai.Redraw.exe'
node scripts/package-go-native.mjs win-x64 $app $worker 'artifacts/Go dev A'
node scripts/package-go-native.mjs win-x64 $app $worker 'artifacts/Go dev B'
node scripts/package-go-native.mjs verify-win-x64 $app $worker 'artifacts/Go dev A'
node scripts/package-go-native.mjs verify-win-x64 $app $worker 'artifacts/Go dev B'
$version = node scripts/package-go-native.mjs version
$zip = "nixio-go-native-$version-win-x64-dev.zip"
if ((Get-FileHash "artifacts/Go dev A/$zip").Hash -ne (Get-FileHash "artifacts/Go dev B/$zip").Hash) { throw 'ZIP SHA-256 mismatch' }
Expand-Archive "artifacts/Go dev A/$zip" 'artifacts/Go dev extracted'
& 'artifacts/Go dev extracted/nixio.exe' --version
& 'artifacts/Go dev extracted/nixio.exe' --sample
```

Tính tái lập của bước đóng gói phụ thuộc vào các byte đầu vào; hai binary được build với toolchain hoặc cấu hình khác nhau có thể cho digest khác. ZIP Windows dành cho kiểm tra nội bộ, không ký, không có trình cài đặt và không đi qua pipeline phát hành. Probe xác nhận giao thức worker; vẫn cần chạy app đã giải nén để kiểm tra giao diện và các thao tác gọi worker. Kiểm tra font trong luồng Handoff cần bản tích hợp gọi `storage.BundledHandoffFonts`.

## Chữ ký gói cập nhật nhẹ

Mỗi `.nxupdate` phải được ký Ed25519 trước khi publish. Khoá công khai đã commit ở `desktop/release-key.pub` (SPKI DER, base64); khoá riêng nằm ở repo secret `NXUPDATE_SIGNING_KEY` (PKCS#8 DER base64 hoặc PEM).

```sh
node scripts/sign-release.mjs --keygen          # in ra cặp khoá mới
node scripts/sign-release.mjs release-assets    # đọc NXUPDATE_SIGNING_KEY rồi ghi <gói>.sig
```

Chữ ký phủ đúng bộ `{version, platform, arch, electron, sha256}` mà manifest gói cưỡng chế, và được ghi thành asset cạnh gói nên nằm trong `SHA256SUMS.txt`. Job `stage-release` chạy bước ký trước khi sinh `SHA256SUMS.txt` và đóng băng bộ tệp `release-staged`; thiếu secret thì release vẫn đi qua các cổng nâng cấp bộ cài đặt (đồng thời xác minh app cũ từ chối gói nhẹ chưa ký) và ghi cảnh báo trong release notes. Đổi khoá thì commit khoá mới: máy đang chạy bản cũ vẫn dùng khoá cũ trong asar của nó cho tới lần cập nhật kế tiếp.

## Cổng kiểm chứng nâng cấp trước khi xuất bản

Workflow phát hành (`.github/workflows/release.yml`) tách rõ hai lớp kiểm chứng để không bao giờ xuất bản trước khi bộ cài đặt cuối cùng và gói nhẹ đã ký vượt qua kiểm tra nâng cấp thật:

- **Kiểm tra fixture trong CI (`verify.yml` — `scripts/desktop-update-smoke.mjs`)**: kiểm tra giao diện cập nhật, khôi phục lỗi và quay lui bằng gói `.nxupdate` dựng tổng hợp (synthetic fixture) trên bản đóng gói Linux; không đại diện cho bộ cài đặt hay chữ ký phát hành cuối cùng.
- **Cổng kiểm chứng artifact cuối cùng trong CD (`release.yml` — `scripts/verify-release-upgrade.mjs`)**: chạy **sau** `stage-release` (khi bộ tệp `release-staged` đã có chữ ký `.sig` và `SHA256SUMS.txt`) và **trước** `publish` (mọi job cổng đều là `needs` của `publish`; `publish` chỉ tải `release-staged` và đối chiếu lại `sha256sum -c SHA256SUMS.txt`):
  - **Fedora RPM (`verify-upgrade-fedora-rpm`)**: chạy trên container Fedora sạch, cài bản ổn định trước đó bằng `dnf`, tạo dữ liệu dự án mẫu với người dùng thường (`nixiotest`, giữ nguyên `/opt/nixio` kể cả khi bản trước còn lỗi quyền `#191`), nâng cấp bằng `.rpm` ứng viên, kiểm tra quyền `/opt/nixio` & `/usr/bin/nixio` (`checkInstalledLinuxPermissions`), rồi khởi chạy `/usr/bin/nixio` bằng người dùng thường và xác nhận phiên bản, worker C#, `RecoveryCatalog` và tệp `.khungthoai` còn nguyên vẹn.
  - **Debian `.deb` & gói nhẹ đã ký (`verify-upgrade-debian-deb`)**: nâng cấp bản ổn định trước đó lên `.deb` ứng viên và khởi chạy bằng người dùng thường; sau đó chạy ứng dụng bản ổn định trước đó đối chiếu **đúng tệp `.nxupdate` + `.nxupdate.sig` + `SHA256SUMS.txt` cuối cùng** qua khoá `desktop/release-key.pub` nhúng sẵn, áp dụng cập nhật nhẹ, xác nhận dữ liệu dự án sống sót, rồi quay lui về bản cũ và xác nhận dữ liệu tiếp tục còn nguyên (khi đổi phiên bản Electron, xác nhận bản cũ từ chối gói nhẹ và rơi về bộ cài đầy đủ).
  - **Windows Setup (`.exe`, `verify-upgrade-windows`)**: cài bản ổn định trước đó ở chế độ im lặng vào thư mục tách biệt, tạo dữ liệu dự án mẫu, nâng cấp tại chỗ bằng bộ cài `.exe` ứng viên và xác nhận khởi chạy, worker C# cùng dữ liệu dự án.
  - **macOS (`.dmg`, `verify-upgrade-macos`)**: gắn `.dmg` bản ổn định trước đó vào thư mục `Applications` tách biệt, tạo dữ liệu mẫu, thay thế bằng `.dmg` ứng viên và xác nhận khởi chạy, worker C# cùng dữ liệu dự án.
- Các bước kiểm tra khởi động bản đóng gói hiện có (`npm run test:desktop -- --packaged`) ở `build-linux`, `build-windows` và `build-macos` vẫn được giữ nguyên.

```sh
# Tra cứu bản ổn định trước đó và kiểm tra chữ ký + SHA256SUMS.txt trên thư mục phát hành cuối
node scripts/verify-release-upgrade.mjs resolve-previous --candidate-version 1.4.5
node scripts/verify-release-upgrade.mjs verify-assets --assets-dir release-assets --version 1.4.5 --require-signed

# Chạy từng cổng nâng cấp cục bộ
node scripts/verify-release-upgrade.mjs verify-fedora-rpm --assets-dir release-assets --candidate-version 1.4.5
node scripts/verify-release-upgrade.mjs verify-lightweight --assets-dir release-assets --candidate-tag v1.4.5 --candidate-version 1.4.5 --require-signed
```

## Icon ứng dụng

Ảnh gốc được giữ ở `desktop/assets/icon-source.png`. Chạy `node scripts/build-icons.mjs` với ImageMagick để tạo PNG 512 px cho Linux, ICO nhiều kích thước cho Windows, ICNS đến 1024 px cho macOS và PNG 256 px cho giao diện. Các tệp tạo sẵn được commit để CI đóng gói không cần ImageMagick. Packager nhúng icon vào executable/bundle, main dùng PNG cho cửa sổ và các gói Linux cài PNG vào hicolor/512x512.

Phiên bản cập nhật tuân theo thứ tự SemVer cho cả số thử nghiệm dài vượt độ chính xác của JavaScript Number. Tag chứa build metadata được đối chiếu theo phiên bản đã chuẩn hóa, chấp nhận URL tải có dấu cộng được mã hóa. Manifest JSON rỗng bị từ chối bằng lỗi toàn vẹn trước khi ký hoặc staging.
