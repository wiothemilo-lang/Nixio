# ADR-003 · Ranh giới module Go-native

## Quyết định

Giữ một ứng dụng desktop, một Go module và một document engine. Mỗi package sở hữu một trách nhiệm và data cụ thể. Appcore phối hợp các use case qua hợp đồng tại chỗ. Adapter xuất tệp nhận snapshot và cổng ghi. Provider chuẩn hóa kết quả wire. UI giữ widget và định tuyến intent. Xem [bản đồ module](../architecture/module-map.md) để định vị công việc.

[Policy](../architecture/policy.json) là nguồn quy định cạnh Go. Guard phân tích **hợp** mọi tệp nguồn theo biến thể, kể cả tệp cho Windows, Darwin, Linux và build tag tùy chọn. Cách bảo thủ này áp dụng cùng một luật cho mọi build. Nếu hai biến thể loại trừ nhau tạo một đường bắc cầu trong hợp, thay đổi bị yêu cầu xem xét lại ranh giới. Test-only được khai báo riêng, không tính vào đường đi production. Impact tính cả consumer của test, dựa trên merge base, metadata import và đường dẫn trước/sau thay đổi. Với dữ liệu ngoài mô hình hoặc topology đổi, dùng đầy đủ kiểm tra và rà soát thủ công.

Ngoại lệ chỉ áp dụng cạnh trực tiếp đúng hai package đã ghi. Cạnh thừa phải được gỡ và cạnh hết hạn bị từ chối. Danh mục [API chọn lọc](../architecture/api-contracts.json) kiểm tra signature, giá trị hằng được chọn, tên field và JSON tag cho các hợp đồng quan trọng. Thay đổi hợp đồng cần migration hoặc bằng chứng giữ tương thích.

## Hệ quả và rollback

Tách trách nhiệm làm giảm phần mã cần đọc cùng lúc và giúp kiểm tra cạnh sai ngay trên CI. Giới hạn chính là guard tĩnh không phân tích runtime JS/IPC, và test có thể thiếu hành vi. Cổng cũng kiểm tra các import hệ thống bị cấm ở leaf, giới hạn field công khai được phê duyệt và các điểm gọi concrete service của Gio đã di trú. Bộ CI vẫn kiểm tra đầy đủ trên các hệ điều hành đã cấu hình. Nếu phát hiện hồi quy, revert commit của seam liên quan cùng điều chỉnh policy tương ứng. Phiên bản tệp, framing KTR1 và giao thức release có sổ kiểm chứng riêng.
