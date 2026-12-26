# Kế hoạch tách module và kiểm chứng

| Mục | Owner và phạm vi | Hợp đồng cần giữ | Cổng và cách quay lại |
|---|---|---|---|
| A | `cmd/archguard`, `internal/architecture`, manifest, CI và tài liệu | Graph prod/test, mọi biến thể build tag, API công khai chọn lọc | Meta-test cạnh cấm, package mới, cạnh bắc cầu, exception hết hạn, rename/delete. Có thể hoàn tác riêng commit công cụ. |
| B | Appcore export và service riêng | PNG/ZIP, cấu hình web-default, nguồn/đích, hủy, tiến độ, snapshot | Kiểm thử API cũ với writer thật, fake writer lỗi, đổi phiên giữa lúc xuất. Giữ signature Controller để phục hồi caller. |
| C | UI và facade hẹp ở appcore | Thứ tự xử lý intent, trạng thái dirty, event Gio, JSON CLI smoke | Test qua Gio Router, chạy gói giải nén. Khi hoàn tác, giữ transaction và file output format. |
| D | Agent runner và provider | OpenAI/Gemini/Anthropic, stream, usage, tool call, quyền, 65/84 công cụ | Fixture protocol và bộ 24/35 ca, giữ adapter tương thích. |
| E | Chỉ chọn port thuần có oracle và phạm vi rõ | Semantic parity, runtime ổn định | Tránh vùng PR #233/#153. Không thay đường chạy legacy khi chưa có bằng chứng. |
| F | Hardening và số liệu | Không đổi version dự án, KTR1 và release format | Race/fuzz, đóng gói, số liệu cùng môi trường, ghi rõ phần chưa đo/thiếu runner. |
| G | Nhánh riêng và PR | CI theo SHA, rollback bằng revert | Báo tình trạng chính xác từng OS. |

Quy trình mỗi phần là ghi rõ API và consumer, chạy ca mô tả hành vi, tách trách nhiệm, chạy test phần bị ảnh hưởng và kiểm tra cạnh import. Toàn bộ các gate trong CI vẫn chạy cho mọi thay đổi.
