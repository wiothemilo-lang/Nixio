# G02/F11 · Thuật ngữ và bộ nhớ dịch trong Go

## Phạm vi

Đây là thay đổi trên cây làm việc thử nghiệm, chưa phải bằng chứng phát hành hoặc CI của một candidate SHA. Electron tiếp tục làm oracle/fallback; shell Rust giữ trạng thái experimental. Không đổi schema `.khungthoai` v1–v6, TM v1, KTR1 hoặc desktop-v1.

Gio mở **Bảng thuật ngữ** qua Bảng lệnh hoặc `Ctrl+Shift+G`/`⌘⇧G`. Giao diện giữ mẫu hộp thoại hiện hành, gồm ba thẻ:

- **Thuật ngữ:** sửa văn bản cặp nguồn/bản dịch cùng các directive; xem tên, kính ngữ, bí danh, biến thể, dạng cấm và quan hệ đồ thị.
- **Duyệt bản dịch:** xem nguồn đã ghi, cảnh báo chưa dịch/dạng cấm và một gợi ý TM có phạm vi; tự sửa bản nháp rồi chọn từng khung.
- **Xung đột:** xem quan hệ `@conflict` xuất hiện trong các dòng cùng người nói. Người nói trống được tách theo dòng. Đây là kiểm tra quy tắc khai báo; chất lượng giọng văn cần người duyệt.

Không chọn sẵn thay đổi. Người dùng xác nhận riêng việc lưu glossary đã sửa. Xem trước và tra cứu không sửa tài liệu hoặc đánh dấu TM đã duyệt. Nhóm thay đổi hợp lệ tạo một Undo/Redo.

## Owner và bất biến

| Owner | Tệp | Điểm vào / consumer | Bất biến và ca âm |
|---|---|---|---|
| Project model | `internal/domain/terminology*.go`, `readiness.go` | Graph/TM/scopes; readiness, agent, continuity, Focus, document | Cặp ngôn ngữ và glossary key tường minh; index theo tác vụ, kết quả tách khỏi index; 100 lần sửa cùng số mục, caller sửa map/kết quả, Unicode, TM sai ngôn ngữ/key, glossary cũ quá lớn. |
| Document history | `internal/document/terminology*.go` | `PreviewTerminology`, lệnh được Engine áp dụng | Bản xem trước chỉ giữ chữ/đồ thị; chọn sai/trùng chỉ số bị từ chối. CAS, identity, nguồn/người nói/kiểu chữ/tên trang được kiểm; hủy trước commit giữ nguyên tài liệu. |
| Application lifecycle | `internal/appcore/terminology*.go`, `dialogue_workflows.go` | Facade cho Gio và Focus | Preview chụp tài liệu trong worker có giới hạn; từ chối controller đóng, dirty transition, reopen và tác vụ stale. Merge nội dung trên revision hiện tại, giữ notes/status/source. |
| Native presentation | `internal/ui/terminology*.go`, command/router; `internal/i18n/terminology.go` | Bảng lệnh, shortcut, modal | Widget chỉ đổi trên Gio loop; Esc/reset/Close giải phóng preview, callback cũ bị bỏ; vi/en/ja. Chỉ cập nhật editor các hàng đang hiển thị. |

Không mở cạnh package mới, server cục bộ hoặc kênh credential. Không thêm provider request. Giữ nguyên quyền tool; cập nhật glossary qua agent vẫn bị chặn khi read-only hoặc hủy.

## Tương thích và giới hạn

- Dùng cặp ngôn ngữ, glossary key, page/style để xếp hạng TM. Chỉ bản dịch exact đã được người duyệt ở scope hiện tại đủ điều kiện tự dùng ở tầng domain. F11 luôn yêu cầu người dùng chọn.
- Cùng prefix glossary của series cũ chỉ được gợi ý khi cặp đã duyệt; không tự áp dụng. Native chưa có producer series liên kết.
- Chuẩn hóa NFC/NFD, chữ thường và các thuộc tính Unicode được ghim ở Unicode 17. Dữ liệu sinh ngoại tuyến từ Node 26.15.0 / ICU 78.3, giữ thông báo Unicode-3.0; runtime Go dùng stdlib. Generator tại `scripts/generate-terminology-unicode.mjs` có `--check`. Kiểm thử Node dùng tập Unicode ≤15 cố định để chạy với Node 22; vector Unicode 16/17 có kỳ vọng độc lập.
- Scope và xếp hạng TM được đối chiếu trực tiếp với JS. Đồ thị native vẫn có khác biệt có chủ đích: giữ phân biệt dấu và âm đục kana khi so khớp tường minh; offset là rune; duyệt các lần xuất hiện sau để không bỏ sót một từ đứng riêng. Chữ thường theo ngữ cảnh sửa ca sigma/Deseret mà oracle JS gập từng đơn vị UTF-16 xử lý chưa đúng. Quan hệ mơ hồ dùng thứ tự nguồn tất định và chỉ nhận khóa gập có owner duy nhất. Vì vậy G02 chưa đạt parity toàn đồ thị.
- Giới hạn glossary cho tác vụ: 256 KiB, 4.096 dòng. Legacy lớn hơn vẫn round-trip trong dự án; tác vụ tra cứu báo giới hạn.
- Preview tối đa 5.000 khung, 4 MiB dữ liệu chữ/kết quả và 1.000 xung đột. Trần công việc quét là 256 MiB, dựa trên lượng chữ và số dòng glossary; phần TM giới hạn tích số hàng với tổng byte nguồn cùng cặp ngôn ngữ. Vượt trần từ chối toàn bộ preview.
- Quét xung đột giữ tối đa 16.384 cặp người nói/thuật ngữ có quan hệ xung đột. Thuật ngữ không có quan hệ này không chiếm bảng ghi nhận; các dòng vô danh không giữ tham chiếu sang dòng khác. Vượt trần trả lỗi toàn bộ preview.
- Giữ nguyên giới hạn persistence TM của Go: nguồn 1.000 và đích 2.000 rune. JS dùng nguồn/đích 400 đơn vị UTF-16; đây vẫn là khác biệt persistence cần nghiệm thu riêng.
- Một số scalar legacy như U+0344 nở thành hai dấu sau NFC. Nếu nguồn đã hợp lệ sẽ vượt trần sau NFC, persistence giữ cách viết gốc đã chuẩn hóa khoảng trắng; index vẫn dùng khóa NFC. Khóa nở chỉ được tra cứu exact khi tồn tại trong index, không mở rộng giới hạn fuzzy. Xác thực lại đầu ra phải cho cùng dữ liệu.
- Duyệt thoại tập trung hiển thị hàng biên tập ngay; graph/TM chạy trên worker hộp thoại có giới hạn và có thể hủy. Gợi ý chỉ được công bố khi revision còn đúng; công bố không thay bản nháp hay ghi chú đang gõ. Khi vượt ngân sách, thao tác duyệt tay vẫn dùng được và giao diện báo gợi ý không khả dụng.
- Khi nhận bản dịch, chỉ sửa `Box.Text`. Notes, trạng thái và nguồn thuộc phiên bản hiện tại. Khung bị khóa, mất hoặc đổi nội dung theo hai hướng được đếm và bỏ qua. Đổi glossary/ngôn ngữ hoặc reopen yêu cầu preview mới.
- Glossary đã sửa được kiểm dòng thiếu nguồn/đích và nguồn trùng; comment và directive chưa biết vẫn giữ nguyên. Dữ liệu legacy không bị viết lại khi mở/tra cứu.

## Bằng chứng hiện có

- RED consumer: `artifacts/g02-consumer-red.txt`, `g02-scope-red.txt`; GREEN domain/agent/continuity tại `g02-consumer-green-1.txt` (Focus còn RED ở lượt đó).
- RED F11 document/API tại `f11-document-red.txt`, `f11-appcore-red-2.txt`, `f11-ui-red.txt`. GREEN document/appcore và Focus tại `f11-integrated-green-2.txt`; lượt này có UI RED trước khi hoàn thiện đường thao tác click.
- Gio Router + GPU readback: `f11-ui-green-3.txt`. Chụp ba thẻ × vi/en/ja × 100%/150%, cửa sổ tương đương 900×600 dp, tại `artifacts/f11-*-scale-*-tab-*.png`. Đây là ảnh render headless, chưa kiểm IME/accessibility ở cửa sổ thật.
- Differential JS bổ sung phát hiện sai lệch Unicode tại `f11-integrated-green-1.txt`; sau sửa, scope/lookup và Unicode differential đã PASS focused tại `g02-review-green-2.txt`. Parity toàn đồ thị vẫn chưa đạt.
- `g02-f11-unicode-green-4.txt`: domain/document focused PASS; 6.254 đầu vào Unicode đối chiếu Node 26. `g02-persistence-red.txt` và `g02-canonical-limits-red.txt` tái hiện nguồn NEL, target NEL/BOM và phân rã Greek bốn scalar; giữ test cho từng bản vá. `g02-graph-case-red.txt` tái hiện query sigma và Latin mở rộng.
- `m09-live-lifecycle-green-1.txt`: KTR1 C# thật đã qua race, gồm lặp cleanup/filter/OCR, hủy sau progress, deadline, khởi động lại và đóng khi OCR có tiến trình con. Working set/private commit là số đo tiến trình; chưa có dữ liệu managed heap.
- Review độc lập phát hiện thêm bốn ca đã tái hiện tại `g02-review-red.txt`, `g02-focus-budget-red-2.txt` và `g02-focus-worker-red-2.txt`. Sau sửa, `g02-review-green-2.txt` chạy race focused domain/document/appcore/ui đạt, bao gồm 6.254 đầu vào Unicode. Log có tên “green” ở những lượt trước vẫn có thể chứa lỗi; dùng kết quả cuối của lệnh cụ thể.

Full integrated race cục bộ đã PASS ở lượt `artifacts/go-race-final-4.jsonl`: 1.213 test/subtest PASS, bảy SKIP liên quan quyền symlink Windows, không có FAIL. Regression chọn lọc ×20 cũng PASS đủ 19 test mỗi test 20 lần; source trước/sau giữ nguyên. Xem [báo cáo chốt](go-first-lifecycle-report.md) để biết phạm vi, source digest và các lượt FAIL lịch sử. CI candidate, Linux/macOS GUI và cutover còn BLOCKED.

## Di trú và rollback

Không di trú tệp. Scope/index tính lại theo tác vụ, không ghi key mới vào các mục TM đã lưu. Bản dịch/glossary được người dùng chấp nhận dùng trường v1–v6 hiện có. Rollback riêng lát cắt G02/F11 trả về đường tra cứu/giao diện trước đó; các tệp đã lưu vẫn mở được. Undo khôi phục cùng lúc glossary và nội dung được nhận trong một lần áp dụng, giữ những ghi chú có trước giao dịch.
