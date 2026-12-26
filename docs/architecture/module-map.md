# Bản đồ module Nixio

Mốc kiểm kê là `9cdc00afd48fd218a16b2705cd1e494f9b38495c`, sau khi PR #232 hợp nhất. Các cạnh lúc khảo sát được lấy từ `go list -json -deps ./...` và đối chiếu với mã nguồn theo biến thể hệ điều hành. `go list -test -json ./...` được lưu riêng để nhận diện cạnh chỉ dùng trong kiểm thử. Tệp [policy.json](policy.json) khai báo owner, package, các cạnh trực tiếp được phép và các nhóm hợp đồng. Cạnh thực tế được in bằng `go run ./cmd/archguard graph`.

| Owner | Package | Dữ liệu, hợp đồng và kiểm thử |
|---|---|---|
| Model | domain | Tọa độ, kiểu chữ, ID, schema dự án, QA thuần. Đối chiếu `src/project.js`, script-sync và fixture v1–v6. |
| Lịch sử tài liệu | document | Engine ghi duy nhất, CAS theo generation/revision, Undo/Redo và COW ảnh. Kiểm thử lệnh, lịch sử và cách ly snapshot. |
| Cảnh trang | render | Cảnh dùng chung cho canvas/PNG, ghép điểm ảnh và kiểu chữ. Kiểm thử hình đọc lại từ Gio và PNG. |
| Lưu trữ | storage | Offset, ghi nguyên tử, backup, recovery, ZIP và xác minh. Đối chiếu `src/project.js` và worker ProjectStorage. |
| Hàng đợi | jobs | Thời gian sống, tiến độ, giới hạn và hủy tác vụ tổng quát. Kiểm thử hàng đầy, shutdown. |
| Worker | imagebridge | KTR1 v1 và quản lý tiến trình .NET. Các tệp build tag Windows và non-Windows xử lý vòng đời con. Kiểm thử worker thật và framing. |
| Provider | provider | HTTP, cấu hình endpoint, codec và bộ khóa. Tệp kho khóa riêng cho Linux, Darwin, Windows và hệ còn lại. Fixture transport trong Go và đối chiếu hợp đồng legacy. |
| Agent | agent, agent/policy, agent/review, agent/session, agent/orchestrator | Lượt chạy, metadata quyền, bản nháp, đề xuất hợp nhất, nhật ký và DAG. Go 24 kịch bản điều phối và fixture 35 ca legacy. |
| Phiên và use case | appcore | Đường dẫn, lựa chọn chuyển chương, review, job ticket, OCR/cleanup, xuất. Controller nối engine với adapter. |
| Giao diện | ui, i18n | Gio sở hữu widget và sự kiện. i18n giữ catalogue. Test thao tác qua Gio Router, smoke gói Linux. |
| Cập nhật | update | Chữ ký, stage, xác nhận khỏe và rollback binary. Test với fixture và khóa công khai repo. |
| Điểm vào | cmd/nixio | Flags, lựa chọn profile và vòng đời ứng dụng. Build và smoke từ nhị phân. |

Ở mốc khảo sát, `workstation.go` có 1.351 dòng, `lifecycle.go` 835, `workflows.go` 974, `runner.go` 1.315 và `harness.go` 1.956. Workstation giữ cả widget, dispatch, xác minh smoke và các điểm chạm vào dependency của Controller. Các callback từ scheduler và Agent giao việc về vòng lặp Gio. `Engine.mu` giữ transaction và history, `Controller.mu` bảo vệ đường dẫn, trạng thái job và preview. Agent có mutex theo phiên, DAG và bộ nhớ cục bộ. Ngăn xếp hiện tại giữ một `go.mod` và một ứng dụng Gio cùng worker KTR1.

```mermaid
flowchart LR
  Root[cmd/nixio] --> UI[Gio]
  UI --> App[appcore]
  UI -. truy cập hiện hữu .-> Direct[document / agent / storage / jobs / provider]
  App --> Doc[document]
  App --> Store[storage]
  App --> Render[render]
  App --> Worker[imagebridge]
  App --> Queue[jobs]
  App --> Run[orchestrator và agent]
  Run --> Provider[provider]
  Doc --> Model[domain]
  Store --> Model
  Render --> Model
```

JS vào qua Vite `index.html` / `src/main.js` và Electron `desktop/main.cjs` theo `package.json`. C# vào qua lệnh `KhungThoai.Redraw --rpc`. Bản kê Go không lập đồ thị cho dynamic imports JS, các worker JS hoặc IPC Electron. Chúng được kiểm tra bằng bộ legacy đầy đủ. PR #233 sửa JS, test legacy và một dòng thống kê trong AGENTS. PR #153 sửa giao diện provider Electron. Các điểm giao nhau của schema và bundle được xử lý bằng kiểm thử tương thích.

| Thay đổi | Hệ quả cần xác minh | Ranh giới |
|---|---|---|
| Kiểu chữ canvas | Cảnh, overflow, PNG/ZIP, pixel Gio | Provider và updater độc lập với scene. |
| Lưu trữ | lifecycle, nhập, phục hồi, giải mã v1–v6 | Storage chỉ nhận DTO và luồng ảnh. |
| Codec provider | Agent runtime, adapter appcore, faux transport | Codec xử lý wire, Engine sở hữu tài liệu. |
| KTR1 | imagebridge, OCR/cleanup, hủy và capability | Worker trả kết quả theo phiên, ticket bị kiểm tra trước commit. |
| Quyền Agent | dispatcher, child runtime, review, manual offline | Chỉnh sửa thủ công dùng command qua Engine. |
| i18n và cấu hình | view, catalogue, preferences | Bản dịch UI không đổi revision tài liệu. |
| Update | staging, package, rollback | Update chỉ xử lý binary. |

## Đồ thị sau khi tách các luồng

```mermaid
flowchart LR
  Cmd[cmd/nixio] --> UI[Workstation và nhóm intent]
  UI --> Facade[appcore facade]
  UI --> Smoke[smoke riêng]
  Smoke --> Store[storage]
  Facade --> Doc[Document Engine]
  Facade --> Export[chapterexport riêng]
  Facade --> Store
  Export --> Scene[Shared render]
  Facade --> Orch[Supervisor]
  Orch --> Runner[Agent turn loop]
  Runner --> Wire[Provider conversation và codec]
  Facade --> Jobs[jobs]
  Facade --> KTR[imagebridge KTR1]
```

Các module độc lập có thể kiểm riêng, kể cả `chapterexport` với writer giả lập ngắn và provider với hai lượt gọi qua HTTP transport fixture. Cổng appcore giữ chữ ký xuất cũ. Luồng smoke xác minh tệp từ CLI và dùng profile tạm. Thao tác giao diện có kiểm thử riêng qua Gio Router. Appcore có thể khởi tạo phiên thủ công mà không tạo registry, transport, journal hoặc Supervisor. Khởi tạo thông thường vẫn dùng cấu hình hiện hành.

| Chỉ số và điểm chạm | Trước | Sau |
|---|---:|---:|
| Package Go khai báo | 17 | 21 |
| Cạnh Go nội bộ production trực tiếp | 45 | 52 |
| Dòng `workstation.go` | 1.351 | 564 |
| Dòng `lifecycle.go` | 835 | 706 |
| Dòng `workflows.go` | 974 | 965 |
| Dòng `runner.go` | 1.315 | 820 |
| Dòng `harness.go` | 1.956 | 1.948 |
| Field công khai của Controller | 13 | 13 |

Tám cạnh mới kết nối hai package use case và hai package công cụ. Đường UI gọi storage trực tiếp đã được gỡ. Package xác minh smoke đọc/xác minh tệp qua storage. Cổng chặn mở rộng field công khai trên Controller và chặn các truy cập `ws.ctrl` tới dependency cụ thể có tên trong policy. Đó là kiểm tra cú pháp trên đường gọi hiện hành, không phân tích alias theo kiểu. Cạnh ngoại lệ còn lại dùng cho DTO trình bày Agent, cấu hình, jobs và orchestrator. Dashboard vẫn dùng một Controller cho nhiều phần, và phần đăng ký handler lớn còn trong Harness. File `workflows.go` còn OCR/cleanup và các tác vụ khác. Những phần này là seam cho các bước tiếp theo.

Impact của PR này cần đầy đủ CI do thay đổi cấu trúc import, điểm vào CLI, fixture chia sẻ và cấu hình workflow. Khi chỉ đổi code một panel mà giữ nguyên import, báo cáo liệt kê consumer đã phân tích, không kéo provider vào qua cạnh xuôi. Khi thay codec, chạy fixture transport và agent plus đường thao tác thủ công. Khi thay storage, chạy tương thích tệp, phục hồi, export và kiểm thử lifecycle của consumer. [Cách chạy và phương pháp đo](verification.md)
