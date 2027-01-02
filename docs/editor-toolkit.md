# Nixio Gio · công cụ biên tập thử nghiệm

Bản ổn định vẫn là Electron v1.4.4. Mở bản mẫu bằng `nixio --sample`. Mở bảng lệnh bằng Ctrl/Cmd+K nếu thanh công cụ thu gọn. Các thao tác dưới đây chạy cục bộ.

## Thao tác trên trang

| Phím hoặc đường dẫn | Tác dụng và giới hạn |
|---|---|
| V · Chọn | Kéo thân khung để di chuyển, bốn góc để đổi cỡ, chấm tròn để xoay. Esc hủy thao tác. Mũi tên dịch 1 pixel ảnh, Shift + mũi tên dịch 10 pixel. |
| Shift hoặc Alt khi kéo thân | Shift giữ một trục. Alt tạm tắt căn tự động theo mép hoặc tâm. Dùng hình chữ nhật bố cục trước xoay để căn. |
| T · Chữ | Kéo vùng chữ theo hai hướng bất kỳ. Nhập lời thoại rồi chọn Áp dụng. Sau khi tạo khung, công cụ trở về Chọn. |
| P · Cọ, E · Tẩy | Chọn cỡ theo pixel, độ đục và một trong các màu có sẵn. Mỗi nét ghi một bước lịch sử. Tẩy chỉ xóa lớp vẽ. |
| Kéo nền hoặc dùng nút chuột giữa, cuộn | Di chuyển vùng nhìn hoặc phóng quanh con trỏ. Nút phần trăm đưa trang về vừa cửa sổ. |
| Chỉnh sửa → Thu chữ vừa khung | Xem trước cỡ nhỏ hơn, chọn Áp dụng hoặc ×. Mức sàn 10 px. Áp dụng bản thảo lời thoại trước khi đo. Cỡ đề xuất dựa vào chữ đã lưu và vùng chữ bên trong bong bóng. |
| Pro → Chỉnh sửa | Đậm, viết hoa, dọc, căn lề, giãn dòng, viền và màu. Chế độ dọc xếp cụm ký tự từ trên xuống, cột từ phải qua trái. |
| Trang → ↑ hoặc ↓ | Di chuyển toàn bộ trang đang chọn cùng ảnh, lớp và khung. Mở Trang để hiện lại thanh bên ở cửa sổ nhỏ. |
| Lớp → tên lớp và phần trăm | Đổi độ đục theo các mức 0, 25, 50, 75 và 100% cho lớp chữ hoặc cọ chưa khóa. |
| Lịch sử | Chọn mốc đầu hoặc trạng thái sau một thao tác. Undo/Redo dùng Ctrl/Cmd+Z và Ctrl/Cmd+Y khi con trỏ không ở ô nhập. |
| O · OCR | Chọn ngôn ngữ từ worker và PSM 11, 3, 5 hoặc 6. Dùng ‹ và › duyệt từng dòng. Sửa nội dung, bấm nút số dòng và độ tin cậy để chọn hoặc bỏ chọn, rồi nhận nhóm. |
| Chọn khung → Xóa chữ | KTR1 xử lý hình chữ nhật của khung. Kéo thanh so sánh ảnh gốc và ảnh xử lý trước khi áp dụng. Hủy để giữ nguyên. |
| Kiểm tra → cảnh báo | Chọn cảnh báo có trang để chuyển tới trang và khung tương ứng. Cảnh báo tràn chữ của bảng kiểm tra vẫn dùng ước lượng. |
| Ctrl/Cmd+Shift+G · Bảng thuật ngữ | Sửa cặp nguồn/bản dịch, bí danh, kính ngữ và quan hệ. Xem trước thuật ngữ chưa dịch, dạng bị cấm, xung đột khai báo theo người nói và gợi ý TM có phạm vi. Chọn từng khung và xác nhận riêng thay đổi thuật ngữ; nhóm thay đổi có một Undo. Esc hủy bản xem trước. |
| Xuất tệp | PNG theo trang hoặc ZIP ảnh PNG nguyên trang theo thứ tự chương. Nixio giải mã kiểm tra PNG trước khi thay tệp đích. Chỉ hồ sơ web-default được triển khai trên đường xuất ZIP này. |

## Bảo toàn dữ liệu

Chỉ dùng ảnh có quyền sử dụng. Giữ bản gốc riêng và lưu sang tệp mới sau khi dọn chữ. Lịch sử nằm trong bộ nhớ. Việc thay ảnh trang chưa tạo kho bản gốc bền vững. Phiên bản định dạng dự án giữ nguyên. ID trang nhập mới dùng trường exchangeId hiện có.

Nếu tài liệu đổi sau khi bắt đầu OCR, dọn ảnh hoặc duyệt tệp kịch bản, hãy chạy lại. Duyệt lời thoại kiểm tra riêng nội dung và ghi chú. Khi có xung đột, trường độc lập còn hợp lệ vẫn có thể được áp dụng. Không tự ghi đè trường đã đổi theo hai hướng.

Bảng thuật ngữ giữ nguyên ghi chú, trạng thái và nguồn khi nhận bản dịch. Thay đổi ghi chú trong lúc duyệt vẫn được giữ. Nếu đổi người nói, nguồn, kiểu chữ hoặc tên trang, khung đó được báo xung đột; nếu mở lại tài liệu hoặc đổi ngôn ngữ/thuật ngữ, cần xem trước lại. Giới hạn xử lý và phạm vi kiểm chứng ở [G02/F11](go-first-terminology.md).

## Kiến trúc và giới hạn

Gio dùng kết quả `render.RenderPageImage` như đường xuất PNG. Chỉ khung chọn, đường gióng, nét nháp và tay nắm được vẽ riêng. Đơn vị chữ là pixel ảnh. Kho đệm LRU 256 MiB tính 8 byte mỗi pixel cho bộ đệm CPU và ước lượng texture. Giới hạn này không bao gồm bộ nhớ tạm của trình dựng. Tối đa 25 triệu pixel cho ảnh và 32 triệu pixel cho một vùng chữ có đệm. Xem trước ảnh dọn chữ cần cùng lúc hai ảnh trong kho đệm. Chưa chia ô hiển thị cho trang quá dài.

Dùng segmenter của go-text/typesetting v0.3.5 đã có trong đồ thị phụ thuộc Gio. Chưa có bảo đảm về chữ hai chiều, kiểu chữ phức tạp, mọi font tùy chỉnh hoặc dấu câu dọc. KTR1 nhận ô tối đa 1024 × 1024 với phần đệm tối đa 32 pixel mỗi phía. Chỉ sao chép vùng bên trong. Cần đánh giá thêm chất lượng tại đường nối trên bản quét thật.

Electron ghi PSD bằng ag-psd tại `src/canvas.js`; đường đọc PSD nằm ở `src/psd-import.js`, qua `src/image-processing.js` hoặc `src/image-worker.js`. `src/export-verify.js` chỉ kiểm chữ ký/kích thước PSD. Xuất PSD có chữ chỉnh sửa được trong Go vẫn bị chặn. Chưa có chứng cứ từ trình đọc độc lập cho lớp chữ, biến đổi và độ đục. Warp và clone tiếp tục bị từ chối trong chế độ dựng nghiêm ngặt.

Xem [kiểm thử, ảnh và các phần còn thiếu](editor-workbench-evidence.md).
