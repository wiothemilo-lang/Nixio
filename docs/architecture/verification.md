# Kiểm chứng ranh giới Go

## Mốc và phạm vi

Mốc trước là `9cdc00afd48fd218a16b2705cd1e494f9b38495c`. PR #232 đã hợp nhất với 60 bài Go và 55 bài Node bổ sung so với đầu PR ở lần kiểm tra trước. PR #233 và #153 là các nhánh riêng. Lần chạy [main 51889711431](https://github.com/wiothemilo-lang/Nixio/actions/runs/51889711431) có ba tác vụ đạt. Hai tác vụ macOS bị hủy trong hàng đợi. Verify Go trên Windows chạy và thất bại tại `TestSpillStoreLRUEvictionAndTTLExpiry`. Ca đồng hồ cố định tái hiện lỗi chọn phần tử khi dấu thời gian bằng nhau. Sửa riêng dùng thứ tự truy cập trong mutex và giữ TTL dựa trên thời gian tạo.

Linux amd64 dùng Go 1.24.3, Gio 0.10.3, .NET SDK 10.0.404 và Tesseract có eng, vie, jpn_vert, osd.

| Phép kiểm | Mốc trước | Sau |
|---|---|---|
| `NIXIO_PERF_BENCH=1 go test -race -count=1 -json ./...` | 416 kết quả test và ca con đạt | 493 đạt, 0 lỗi, 0 test bỏ qua |
| `REQUIRE_NATIVE=1 npm test` | 1.837 đạt | 1.849 đạt, 0 lỗi, 0 bỏ qua |
| `go test -count=1 ./...`, `go vet ./...` | Đạt | Đạt |
| `npm run eval:agent`, `npm run build` | 35/35 và build đạt | 35/35 và build đạt |
| `npm run benchmark` | Đối chiếu pipeline từ legacy | Đạt với KTR1 và OCR cục bộ |
| `go mod tidy -diff`, `gofmt -l cmd internal`, `git diff --check` | x/image đã được import trực tiếp | Sạch sau khi đưa x/image về khai báo trực tiếp, giữ phiên bản và go.sum |
| `go run ./cmd/archguard check` | Chưa có | 21 module, 48 API chọn lọc và các ca vi phạm có chẩn đoán |
| Chạy thử từ tarball đã xác minh SHA256 | Gio + KTR1 trên Xvfb | Test cùng chương mẫu, thêm xác minh ZIP, profile tạm và chặn ghi đè output |

Ở lần CI [51956690325](https://github.com/wiothemilo-lang/Nixio/actions/runs/51956690325), Verify Go trên Windows đã vượt qua LRU nhưng phát hiện truy cập đồng thời ở `SteerRun`. Test cũ và ca điều phối bằng channel đều tái hiện race cục bộ trước sửa. Chụp trạng thái dưới mutex, gọi callback sau khi nhả khóa và chạy 50 lượt test steer/pause/resume/cancel có race detector.

Race detector chạy 20 lượt với các bộ xuất, page ticket, preview kịch bản, provider, điều phối và LRU. Fuzz có giới hạn chạy 9.749 đầu vào CSV, 16.056 đầu vào dự án và 1.572 đầu vào SSE trong lượt đo này. Demo review vẫn có một thay đổi, không xung đột. Fixture hai lượt với ba provider kiểm tra replay, tool ID, usage, lỗi 401/429, JSON malformed, cancel và SSE bị cắt. Catalogue được so với fixture baseline 84 tool, 65 hoạt động và 19 không sẵn sàng.

Bài mô tả Gio dùng con trỏ và cây semantic để thực hiện chọn mẫu, đổi cỡ chữ, Undo/Redo, hủy đóng, lưu và xuất PNG. Các test canvas hiện có kiểm tra kéo, tay nắm, nét cọ và bộ đọc ảnh Gio. Chạy smoke sau các frame thật thử command/save/reopen/PNG/ZIP/KTR1. Windows và macOS CI Go có unit, race và gói portable. Việc thao tác GUI Go với trình cài đặt ký số trên Windows/macOS cần chạy riêng.

## Cách đọc phép đo

Các phép đo thực hiện xen kẽ baseline và bản refactor ở commit mã `af7f9fe` trên cùng môi trường, `GOMAXPROCS=2`. Mỗi bên làm nóng gói một lượt trước khi ghi năm lần. Dùng `scripts/package-go-native.sh`, giải nén tarball, kiểm SHA256 và chạy trong thư mục đã giải nén với `LIBGL_ALWAYS_SOFTWARE=1 xvfb-run`. Mỗi lần dùng profile và output mới. RSS lấy mẫu cây tiến trình từ `/proc` mỗi khoảng 35 ms. Mẫu gồm Xvfb, Gio, worker và tiến trình con trong thời điểm chúng tồn tại. Số đỉnh là giá trị quan sát, có thể bỏ lỡ các đỉnh ngắn giữa hai mẫu. Go heap lấy tại cuối smoke.

`BenchmarkChapterZip50` dùng 50 ảnh 192 × 256 riêng biệt có chữ và nét cọ. Mỗi mẫu dùng một tiến trình Go test đã build với `-test.run '^$' -test.bench '^BenchmarkChapterZip50$' -test.benchtime=1x -test.count=1`. Thời gian benchmark bỏ phần dựng fixture, còn RSS mẫu tính cả tiến trình chứa fixture. Sau bản sửa race của Windows, chạy lại smoke nhưng giữ nguyên bộ năm mẫu với SHA đo ban đầu. Số liệu không dự báo trực tiếp dự án ảnh 4K hay máy 8 GB. Chưa có mẫu độ trễ thao tác cọ, chuyển trang, provider hoặc phiên OCR dài trên máy 8 GB.

[Giá trị đo và từng mẫu](measurements.json)

| Chỉ số | Trước, trung vị / cao nhất | Sau, trung vị / cao nhất |
|---|---:|---:|
| Đóng gói Go, ms | 3.549 / 3.658 | 3.605 / 3.748 |
| Khung Gio đầu tiên, ms | 430 / 547 | 352 / 479 |
| Cả lượt smoke, ms | 1.708 / 2.030 | 1.862 / 2.150 |
| RSS đỉnh quan sát của cây smoke, KiB | 276.444 / 288.716 | 279.200 / 285.328 |
| Go heap cuối smoke, MiB | 85,2 / 95,4 | 67,2 / 99,5 |
| Xuất ZIP 50 trang, ms | 1.007 / 1.105 | 963 / 1.072 |
| RSS đỉnh quan sát của cây benchmark ZIP, KiB | 35.320 / 35.748 | 35.660 / 36.080 |
| Gói tar.gz, byte | 12.544.275 | 12.620.817 |
| Binary Gio, byte | 14.094.592 | 14.259.904 |

Khung đầu và cả lượt smoke đo hai việc khác nhau. Bản mới xác minh PNG theo pixel, xác minh ZIP và mở lại bằng appcore, nên thời gian cả lượt có thêm việc. Gói nén lớn thêm 76.542 byte cùng decoder WebP và phần xác minh. Năm mẫu ZIP có dao động, vì vậy ghi số đo mà không suy ra mức tăng tốc trên máy khác.

## Báo cáo impact

`go run ./cmd/archguard impact -base origin/main` đối chiếu mốc 9cdc00a. Owner trực tiếp gồm agent, appcore, archguard, architecture, chapterexport, desktop, domain, provider, render, session, smoke và UI. Các consumer qua import production hoặc test gồm document, orchestrator, review và storage. Cần full CI vì topology và build đổi. Các nhóm test ưu tiên khi phát triển là tên package trong [policy](policy.json) và hợp đồng trong [sổ tương thích](compatibility.md).

## Rollback

Có thể revert riêng thay đổi codec, xuất hoặc WebP, giữ các chữ ký tương thích đang dùng. Khi revert một seam phải đưa khai báo cạnh và contract tương ứng về đúng trạng thái. Mô-đun smoke và chỉnh CLI profile đi chung. Dữ liệu WebP giữ kiểu đã có trong schema .khungthoai. Cần bản đọc WebP để dựng đúng nội dung nếu quay lại binary Go cũ. Electron v1.4.4 đã có WebP và đường release giữ nguyên.
