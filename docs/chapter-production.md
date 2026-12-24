# Sản xuất chương trong Nixio

Báo cáo kỹ thuật ngày 16/12/2026. Hướng dẫn thao tác nằm ở [README](../README.md#sản-xuất-chương). Ba ảnh minh họa dùng trang tự vẽ bằng Canvas và lời thoại mẫu.

## A. Điểm xuất phát

- Kho [wiothemilo-lang/Nixio](https://github.com/wiothemilo-lang/Nixio), nhánh `feat/chapter-production` tách từ [main tại e0b1a9a](https://github.com/wiothemilo-lang/Nixio/commit/e0b1a9a1ede2b30f33c62589ddbcd32caa2f6bfa). Phiên bản ứng dụng giữ ở 1.4.4. Mốc mã thực thi dùng cho đợt đo cuối là `9d78232b6ff0f9fc9cded592d2b1682c0d62093e`.
- Trước thay đổi đã có bảng tác vụ, OCR Desktop, Worker ảnh trên Web, bộ nhớ dịch, đồ thị thuật ngữ, dịch tăng dần, Agent Harness v3, layer, undo, QA Triage, rà font, ZIP theo hồ sơ và phục hồi. Các công cụ nằm ở nhiều nơi và thiếu định danh thoại bền khi gửi đi rồi nhận lại.
- Các thay đổi #212–216 liên quan đến đề xuất cũ, cập nhật, đặt lời, hiệu năng và bố cục. Nhánh giữ kiểm tra font từ #217, phạm vi QA từ #218, ngân sách và Tool Manager từ #219, hướng dẫn ngoại tuyến từ #220 và các sửa lỗi parser, chi phí, lưu trữ từ #222. [PR #221](https://github.com/wiothemilo-lang/Nixio/pull/221) còn mở khi rà soát. Chuỗi mới dùng nhóm `prod.*` trong ba catalogue, tránh chuyển lại hàng loạt thông báo controller mà PR đó xử lý.
- Sau `npm ci`, lần `npm test` trên main trước khi chuẩn bị worker ghi nhận 1.645 bài, 1.594 đạt, 50 bỏ qua và 1 lỗi. Bài dựng câu thông báo phát hành trong `release-workflow.test.js` cần Bash. Chạy lại qua Git for Windows có Bash trong PATH đã qua. Build ban đầu thành công. Số bài bỏ qua của lần đầu và lần cuối phụ thuộc vào môi trường khác nhau.

## B. Phạm vi năm tính năng

Giao diện nằm trong **Tệp → Sản xuất chương**, dùng hộp thoại gốc của trình duyệt, nhãn điều khiển, thanh tiến độ và vùng thông báo. `src/production-workspace.js` nhận các dịch vụ từ `main.js`. Các mô-đun dưới đây nằm trong `src/`. Tên bộ kiểm thử tương ứng nằm trong `test/`.

| Công cụ | Hành vi và mô-đun | Nền tảng và bằng chứng | Giới hạn |
|---|---|---|---|
| Quy trình | `chapter-workflow.js`, `workflow-view.js` và `production-data.js` xếp 15 bước theo thứ tự cố định, có sáu mẫu, kiểm tra phụ thuộc, chỉnh lời nguồn, tạm dừng, tiếp tục, hủy, thử lại, bỏ bước tùy chọn trên một trang, lịch sử và ETA | Web và Desktop. `chapter-workflow.test.js`, kịch bản Chromium có tải lại tệp thật, dừng ở ngân sách 0 và xuất ZIP | Nhập ảnh trước khi chạy. OCR cần Desktop và bộ ngôn ngữ. Chỉ làm sạch ảnh và tìm bóng chạy đồng thời. Xuất dùng hồ sơ hiện hành |
| Bộ truyện | `series.js`, `series-view.js`, controller dịch và `agent-tools.js` liên kết theo dự án và ngôn ngữ, lấy các mục khớp, nhập cặp đã duyệt từ bộ nhớ và ghi quyết định khi rà | Web và Desktop. `series.test.js`, `controllers.test.js`, `agent-tools.test.js` và thao tác liên kết trên Chromium | Tìm theo chuỗi chuẩn hóa NFC và tên người nói. Quy tắc dạng ưu tiên/dạng cần soát do người dùng đặt. Chưa suy luận quan hệ hay tự đồng bộ trên mạng |
| Đồng bộ thoại | `script-sync.js`, `script-view.js`, `project.js`, `placement.js` và `io.js` so bản xuất, bản hiện tại và bản nhận. Tô khác biệt bằng `text-diff.js`, duyệt từng dòng hoặc nhóm và ghi một mốc undo | Web và Desktop. `script-sync.test.js` có tiếng Việt tổ hợp, Nhật, Hàn, emoji, CSV, sửa đồng thời, khóa, lưu lại và undo. Chromium thử nhập dòng mới rồi đặt vào khung trống | Danh sách chuỗi toàn chương chưa có UUID, chỉ đối chiếu thủ công. Không tự xóa dòng thiếu. Thay đổi thông tin người nói, ghi chú hoặc trạng thái cần duyệt |
| Soát trang | `visual-proof.js`, `proof-view.js`, `canvas.js` và `qa-review.js` ghép kết quả linter với kiểm tra tràn, va chạm, phông, tỷ lệ, biên nền và nét đậm. Có lọc, so gốc, chuyển khung, ghi quyết định và xuất JSON | Web và Desktop. `visual-proof.test.js` kiểm tra điều hướng, tuổi quyết định, cache và pixel. Chromium thử dấu tạm trên editor. Electron mở bản xem trước | Va chạm dựa trên hình chữ nhật. Dấu thứ tự dựa vào thứ tự khung. Độ tin cậy OCR chỉ có khi phiên làm việc cung cấp. Bản xem trước bỏ qua nét cọ thủ công |
| Bàn giao | `handoff.js` và `handoff-view.js` tạo ZIP cho dịch giả, người xóa chữ, dàn chữ, kiểm tra hoặc sao lưu. Dùng lại dự án, danh sách phông và bộ ghi ZIP. Kiểm tra rồi mở bản sao riêng | Web và Desktop. `handoff.test.js` kiểm tra tệp hỏng, cấu trúc, bí mật, OFL và tính tất định. Chromium mở bản sao từ ZIP có phông. Electron đọc tài sản OFL qua giao thức ứng dụng | Mọi hồ sơ đều có toàn bộ dự án. Dữ liệu phụ tải riêng, không tự nhập hồ sơ bộ truyện vào máy nhận. Không gói phông tự nạp hay cài phông tự động |

[Quy trình tiếng Việt](chapter-production/workflow.png) · [Soát trang tiếng Nhật](chapter-production/proof.png) · [Bàn giao tiếng Anh](chapter-production/handoff.png)

### Giới hạn và cách dùng dữ liệu

- **Quy trình.** Tối đa 50 trang, 30 mẫu tự lưu, tệp mẫu 16 KiB và mốc phục hồi tối đa 32.768 ký tự khi đọc. Giới hạn trên là 4 trang, 3 tác vụ ảnh, 5 lần thử lại, 100 lượt dịch, 2.000.000 token, 10.000 cent Mỹ và 2.048 MiB ảnh ước tính. Mặc định xử lý lần lượt, 384 MiB. Cấu hình thấp dùng 160 MiB, 3 lượt dịch, 12.000 token, 50 cent và một lượt thử lại. Mỗi lượt AI cần xác nhận. Lịch sử và ETA phục vụ lượt chạy, không lưu nhật ký dài hạn.
- **Bộ truyện.** `localStorage` theo origin, tối đa 32 hồ sơ, 120 nhân vật mỗi hồ sơ, 100.000 ký tự JSON gọn, tệp nhập tối đa 400.000 byte. Tối đa 500 quyết định gần nhất theo cặp chương và bộ truyện. Dữ liệu có phiên bản 1, phiên bản lạ bị từ chối. Khi trùng UUID, người dùng xác nhận thay thế hoặc nhân bản. So khớp tối đa 200 khung và 12.000 ký tự nguồn trên trang. Xem tối đa 8 mục đã lọc, tổng ngữ cảnh bộ truyện tối đa 700 token ước tính. Cùng hàm chọn mục tạo cả danh sách xem và chuỗi gửi. Sửa hồ sơ làm mất hiệu lực dấu dịch cho cả chương liên kết, kể cả khi mục sửa không được dùng trên mọi trang.
- **Trao đổi.** JSON v1 và CSV tối đa 4 MiB, 5.000 dòng dữ liệu. Mỗi trường nội dung tối đa 16.000 ký tự, mỗi trường người nói, trạng thái, ghi chú tối đa 1.000. Dòng mới cần UUID mới, UUID trang hiện hữu, `base` và `revision` rỗng. Sau khi duyệt, dòng nằm trong hàng chờ trang. Câu chưa có tọa độ có thể vào chỗ trống theo thứ tự. Mục OCR mơ hồ giữ nguyên trong hàng chờ. CSV thêm dấu nháy đơn với tiền tố công thức và bảo toàn nháy đơn ban đầu. Không đánh giá công thức hoặc HTML.
- **Soát trang.** Tạo dần theo khung hình, dùng ảnh thu nhỏ sẵn có, vùng xem tối đa 768 px và lấy mẫu nét đậm tối đa 48 × 48 điểm mỗi vùng. Phần kiểm tra bố cục xét tối đa 300 khung mỗi trang, có cảnh báo nếu cắt ngắn. Quyết định cùng dùng kho QA tối đa 2.000 mục. Nội dung xuất báo cáo gồm mã, loại, vị trí, mức độ và trạng thái. Cần xem bằng mắt để đánh giá nền lặp, tổn hại nét vẽ và chữ còn sót. Số trang hết cảnh báo mở chỉ mô tả lượt soát.
- **Bàn giao.** ZIP v1 tối đa 128 MiB và 32 mục. Manifest tối đa 16 KiB. Tệp phụ tối đa 4 MiB mỗi mục. Dự án chứa sẵn ảnh hiện hành, bảng thuật ngữ, bộ nhớ, mẫu chữ, hướng dẫn phong cách, hồ sơ xuất và quyết định QA. Bản sao lưu loại trạng thái lượt dịch. Tệp bộ truyện phụ chỉ lấy nhân vật liên quan, bỏ gợi ý, thuật ngữ chung, tóm tắt và ghi chú tổng. Phần bổ sung QA là số lượng từ linter. Danh sách phông chỉ ghi tên, nguồn và tình trạng trên máy gửi.

## C. Lỗi đã xác nhận và hồi quy

Mức độ bên dưới là đánh giá tác động tới công việc. Các dòng ghi “khi tích hợp” được phát hiện trong lúc xây dựng tính năng mới.

| Mức độ và vị trí | Cách tái hiện và nguyên nhân | Xử lý và kiểm thử |
|---|---|---|
| Cao · `controllers/tasks.js` | Giữ một tác vụ chạy rồi phát 15 kết quả hoàn tất. Cắt 10 dòng cuối làm mất dòng hoạt động và sai số đếm | Hiển thị mọi tác vụ đang chạy hoặc chờ trước lịch sử, chặn bước lùi và tin trễ của 256 mã kết thúc gần nhất. `controllers.test.js` kiểm tra dòng, số đếm và tiến độ vô hạn |
| Vừa · cùng controller | Cho IPC hủy trả false hoặc từ chối Promise. Cờ đang hủy khóa nút | Kiểm tra lại dòng sau khi chờ, khôi phục nút và thông báo nếu còn hoạt động. Cùng bài thử cả hai nhánh và cập nhật sau kết thúc |
| Cao · `fonts.js`, `web-storage.js`, `main.js` | FontFace nạp được nhưng IndexedDB không ghi được, báo như đã lưu. Khởi động lại có thể mất phông | Phân biệt trong phiên và đã lưu, báo lỗi khôi phục, kiểm tra đối tượng trước khi gán. `font-storage.test.js` giả lập false, rejection và thành công. Kịch bản autosave kiểm tra migration của phông đã lưu |
| Cao · `controllers/translation.js` | Đổi dự án, mở lại cùng mã, sửa chữ, đổi cấu hình hoặc khóa lớp trước khi phản hồi về. Kết quả cũ vẫn có thể ghi | Kiểm tra phiên chạy, thế hệ, revision, cấu hình và lớp. Trì hoãn áp dụng bộ nhớ đến khi có kết quả hợp lệ. `controllers.test.js` dùng adapter trả muộn |
| Vừa · `tool-registry.js` | Tên tham số trùng thuộc tính kế thừa có thể lọt qua tra cứu schema | Chỉ chấp nhận thuộc tính riêng. `agent-tools.test.js` thử ba khóa đặc biệt và chế độ chỉ đọc |
| Cao · khi tích hợp dịch | Đổi hồ sơ bên tab khác trước khi adapter trả lời. Chữ ký và dấu khung chưa xét hồ sơ | Thêm dấu phiên bản khi liên kết và kiểm tra lại trước khi ghi. `controllers.test.js` và `series.test.js` |
| Cao · khi tích hợp quy trình | Làm hỏng lần ghi sau khi áp dụng, sửa tay rồi thử lại. Lần ghi lại có thể nhận nhầm nội dung mới. Hủy lúc ghi dự trù vẫn có thể gửi yêu cầu | Xác minh lại dấu dự án trước khi ghi lại, trả lượt dự trù nếu dừng trước khi gửi. `chapter-workflow.test.js` kiểm tra số lần ghi, số yêu cầu và con trỏ |
| Cao · khi tích hợp đặt lời | Nhập câu mới chưa có tọa độ, tạo một khung trống và chạy dàn thoại. Kết quả xuất vẫn có hai dòng. Nhánh đặt tự động cũng có thể bỏ mã và ghi chú | Chia sẻ hàm ghép vị trí, thứ tự và chuyển mã. `script-sync.test.js` và `scripts/chapter-browser.mjs` kiểm tra xuất lại đúng một dòng với cùng mã và ghi chú |
| Vừa · khi tích hợp mẫu | Đặt tên mẫu giống khóa API hoặc đường dẫn máy. Kiểm tra độ dài đơn thuần vẫn cho xuất | Kiểm tra tên như dữ liệu chia sẻ. `chapter-workflow.test.js` thử ba trường hợp |
| Vừa · môi trường phát triển | Vite theo dõi cả cây SDK sinh ra cục bộ. Thời gian điều hướng từng tăng tới khoảng 13 giây | Bỏ qua cây sinh bởi công cụ trong watcher. Đo riêng bằng `scripts/chapter-perf.mjs`, không chỉnh snapshot |
| Thấp · `scripts/settings-tools-browser.mjs` | Chạy trong thư mục Windows có khoảng trắng. Dùng URL pathname cho tệp ảnh làm lặp ổ đĩa và giữ mã hóa khoảng trắng | Dùng `fileURLToPath`. Chạy lại bốn phần kịch bản trên Windows |
| Vừa · khi tích hợp cảnh báo phông | Mở trực tiếp Thư viện khi IndexedDB bị tắt. Cảnh báo khôi phục phông thay thế trạng thái của Thư viện, làm lệch 1.525 pixel trên Ubuntu | `main.js` hoãn cảnh báo đến lúc vào trình biên tập. `chapter-browser.mjs` kiểm tra cả hai trạng thái, giữ nguyên ảnh chuẩn và ngưỡng |

## D. Hiệu năng

Máy Windows 10 Pro, Intel Core i5-5200U hai nhân, RAM khoảng 8 GB. Node 26.15.0, npm 11.21.3, Chromium của Playwright, .NET SDK 10.0.404, Tesseract 5.5.0. Dùng cùng `scripts/chapter-perf.mjs` với đường dẫn đến cây mã nguồn gốc đã giải nén và với thư mục hiện tại. Chạy ba cặp liên tiếp, gốc trước, nhánh sau, tách khỏi kiểm thử native và coverage. Mỗi phép đo trong trang lấy trung vị năm mẫu rồi lấy trung vị ba phiên. Điều hướng và heap chỉ lấy một mẫu mỗi phiên.

| Thao tác | main | Nhánh |
|---|---:|---:|
| Điều hướng trang Vite mới, ms | 2.027,5 | 2.108,4 |
| Đọc 3 trang, ms | 2,8 | 3,3 |
| Đọc 50 trang, ms | 22,2 | 26,6 |
| Đọc 50 trang liên tiếp 5 lần, ms | 113,8 | 137,3 |
| Giải mã 10.000 đoạn stream cục bộ, ms | 1,2 | 1,9 |
| Lint 50 trang, ms | 3,4 | 2,8 |
| Đo lại tràn chữ 600 khung không đổi, ms | 20,9 | 1,5 |
| Vẽ lần lượt 10 trang, ms | 6,7 | 5,4 |
| 30 lần đổi vị trí và gọi vẽ, ms | 18,9 | 13,5 |
| 100 lần sửa chữ và đo, ms | 1,8 | 2,3 |
| 50 ảnh thu nhỏ 64 × 90, ms | 25,1 | 24,6 |
| Xuất một PNG, ms | 10,2 | 12,9 |
| Heap JS ban đầu, MiB | 17,04 | 17,37 |
| Heap JS cuối, MiB | 21,51 | 23,56 |

Ảnh tổng hợp 640 × 900 dùng chung một đối tượng ảnh và tệp, mỗi trang 12 khung. Thời gian đọc đo parser, không bao gồm giải mã 50 ảnh khác nhau hoặc dựng toàn bộ trình biên tập. Hàm vẽ đo thời gian gọi trên canvas, không đo độ trễ vật lý của màn hình. Điều hướng Vite không đại diện thời gian khởi động nguội Electron. Không dùng mạng cho stream mẫu.

Điểm cải thiện rõ nhất là đo tràn lặp lại. Ba phiên gốc cho 13,4–22,3 ms, nhánh cho 0,8–1,5 ms. `WeakMap` dùng đối tượng khung làm khóa và so các đầu vào bố cục. Tải phông làm mới bộ đo. Chi phí đọc dự án, sửa liên tục và xuất PNG cao hơn trong loạt đo này. Cần đo thêm với ảnh khác nhau và máy khác trước khi quy nguyên nhân. Heap cuối dao động 18,51–23,64 MiB ở gốc và 16,87–23,58 MiB ở nhánh, chưa đủ để kết luận về rò bộ nhớ hoặc mức RAM tối đa.

## E. An toàn và tương thích

- Không thêm dependency, kênh IPC, quyền đọc tệp, công cụ ghi của Agent hoặc thao tác C#. Giữ KTR1, sandbox, CSP, cách main dựng yêu cầu nhà cung cấp, chữ ký cập nhật và cơ chế phục hồi. `get_project_state` tiếp tục đi qua registry, quyền đọc, timeout, tín hiệu hủy, giới hạn đầu ra và phân trang của Harness v3. Dữ liệu tham khảo được đánh dấu không tin cậy, mã hóa dấu góc và đi vào phép tính ngữ cảnh chung của lượt Agent. Ước lượng trong tab bộ truyện chỉ tính phần tham khảo.
- Không đổi dải đọc `.khungthoai` v1–v6. UUID tùy chọn `exchangeId` trên trang, khung và lời chờ theo trang giúp đối chiếu sau khi sắp xếp lại. `script` tùy chọn chứa nguồn, người nói, trạng thái và ghi chú. `project.js` kiểm tra kiểu, độ dài và mã trùng. Tệp cũ nhận mã khi mở, cần lưu lại trước khi trao đổi. Bản cũ có thể loại các trường này khi ghi lại. Dấu phiên bản lời thoại phát hiện sai lệch thông thường, không xác thực danh tính người gửi.
- Mốc quy trình chứa cấu hình, thứ tự UUID, thế hệ, con trỏ, kết quả và mức dùng. Kiểm tra SHA-256 của bản ghi và dấu nội dung dự án, ảnh, cấu hình, liên kết trước khi khôi phục. Đọc ảnh theo khối 4 MiB. Sau khi mở lại, chỉ nhận thế hệ mới nếu dữ liệu tương ứng. Dùng Web Locks theo dự án và so nội dung lưu trước khi ghi. Giữ nguyên quy tắc tự lưu từng phiên. Mất bộ nhớ trình duyệt có thể mất mốc. Không tự phát lại một yêu cầu dịch chưa rõ kết quả.
- Gói dùng ZIP STORE, thời gian cố định, tên phẳng cho phép rõ ràng và thứ tự ổn định. So hai thư mục ZIP, kích thước, tên trùng, offset, CRC, SHA-256, kiểu nội dung, cấu trúc dự án và chữ ký đầu tệp PNG/JPEG/WebP. Phông đóng gói phải trùng với byte đi kèm ứng dụng và có giấy phép. Tệp không tin cậy không được giải nén thành đường dẫn tùy ý. Hash phát hiện hỏng dữ liệu, không ký hay mã hóa gói.
- Dựng lại dự án từ trường cho phép, bỏ trạng thái và ngữ cảnh dịch có thể mang endpoint hoặc thông báo lỗi. Không đọc vault, OAuth, thông tin CLI, lịch sử chat hoặc dự án khác. Kiểm tra chuỗi giống thông tin xác thực hay đường dẫn phổ biến là lớp bảo vệ bổ sung. Văn bản tùy ý, hình ảnh và metadata bên trong tệp ảnh vẫn có thể chứa nội dung riêng tư. Người gửi cần kiểm tra trước khi chia sẻ.
- Thử nghiệm đã bao phủ đổi dự án lúc dịch, chờ font trước xuất, dữ liệu cũ khi khôi phục, hủy khi giữ lượt dịch và tự lưu nhiều tab. Chưa chứng minh an toàn cho mọi tổ hợp mất điện, tab ghi đồng thời, hết đĩa, thay provider giữa luồng hoặc khởi động lại worker. Đã giới hạn hàng ảnh và vòng đời bản xem trước. Chưa có phép đo đủ dài để khẳng định mọi tài nguyên được giải phóng trong mọi nhánh lỗi.

## F. Kiểm chứng cục bộ

Thực hiện trên Windows với worker win-x64, Bash của Git for Windows trong PATH và hai bộ dữ liệu OCR `eng`, `jpn_vert`. Đặt `REQUIRE_NATIVE=1` khi chạy test và coverage. Định nghĩa CI dùng Node 24, khác phiên bản Node trên máy này.

| Lệnh hoặc kịch bản | Kết quả ghi nhận |
|---|---|
| `npm run desktop:native`, `npm run build` | Qua. Vite cảnh báo chunk Agent lớn hơn 500 kB |
| `npm test` | 1.678 bài, 1.668 đạt, 0 lỗi, 10 bỏ qua, 86,98 giây. Sau khi sửa cảnh báo ở Thư viện, cùng kết quả với 63,08 giây |
| `npm run test:coverage -- --test-concurrency=1` | Cùng số bài đạt và bỏ qua, 185,50 giây. Controller 11.149/13.694 dòng, 81,42%. Qua sàn 25% tổng và từng controller |
| `npm run eval:agent` | 7/7 mẫu ngoại tuyến, không gọi API trả phí |
| `npm run benchmark` | 8/8 vùng redraw đạt ngưỡng, tỷ lệ đổi nền bằng 0. Hai vùng thử chế độ bảo toàn giữ nguyên sai số. CER bằng 0 cho HELLO WORLD và こんにちは |
| `npm run test:autosave` | 6/6 trên Chromium, kể cả hai tab cùng dự án và nâng phiên bản IndexedDB bị chặn |
| `npm run test:onboarding` | 9/9 với BASE_URL trỏ vào Vite preview của bản build. Lần chạy dev trước đó từng quá hạn |
| `node scripts/image-processing-browser.mjs`, `node scripts/settings-tools-browser.mjs` | Qua xử lý ảnh Worker, undo, cài đặt, chỉnh hình học, panel, lưu lại và giao diện cập nhật |
| `node scripts/chapter-browser.mjs` | 12/12. Mỗi khổ 1100 × 700, 1280 × 800, 1366 × 768, 1920 × 1080 chạy lần lượt sáng/vi, tối/en và hệ thống/ja, giảm chuyển động. Mọi lần mở năm tab và kiểm tra tràn ngang. Thao tác đầy đủ trên 1100 × 700 tối/en |
| `npm run test:desktop`, `npm run desktop:package`, `npm run test:desktop -- --packaged` | Qua trên Windows từ mã nguồn và gói Electron, gồm mở soát trang, kiểm tra tải tài sản OFL và mở quy trình |
| `npm run test:visual` | Lệnh tự bỏ qua trên win32, không tính là so khớp ảnh. Chỉ Linux có baseline. Không sửa ảnh chuẩn |
| Kiểm tra bổ sung sau khi mở PR | Sau `9faa82b`, build và kịch bản Chromium qua cả tình huống mất IndexedDB và 12 tổ hợp hiển thị. Sau khi thêm kịch bản vào CI Linux, 29 bài trong `ci-gates`, `agent-eval`, `visual-diff` đạt |
| `git diff --check origin/main...HEAD` | Sạch trước khi mở PR |

Mười bài bỏ qua gồm hai phép tiêm lỗi giới hạn ghi tệp POSIX, ba bài cần xóa tệp đang mở, hai bài quyền Unix, hai bài cần GNU tar/stat và một bài kiểm tra phát hành RPM bằng Bash trên Linux. Chưa kiểm chứng trực tiếp trên Fedora hay macOS tại máy này. Cảnh báo hiệu năng và thử nghiệm hình ảnh trong phần D không thay thế kiểm thử ảnh chuẩn Linux.

## G. Pull request và trạng thái duyệt

[PR #223](https://github.com/wiothemilo-lang/Nixio/pull/223) từ `feat/chapter-production` vào `main` được mở dạng nháp tại [117d688](https://github.com/wiothemilo-lang/Nixio/commit/117d688813e6cb31a7a28362429057c4380cf72b). [Danh sách commit](https://github.com/wiothemilo-lang/Nixio/pull/223/commits) ghi nhận cả cập nhật báo cáo sau mốc đó. Một PR giữ cùng một bộ kiểm thử xuyên suốt vì các tab dùng chung trạng thái dự án và định danh.

| Nhóm | Commit tiêu biểu |
|---|---|
| Tác vụ, font, cô lập dịch và giới hạn | `564774f`, `792f87b`, `13f9b25`, `7c8e1d7` |
| Quy trình, tài nguyên và giao diện | `f75a4a1`, `b5e449e`, `a5fd74a` |
| Bộ truyện và Harness | `40a9d64`, `0df8b16`, `20acfe4`, `3593e3e` |
| Đồng bộ và đặt thoại | `a461af8`, `5d453d5`, `89d4799`, `9d78232` |
| Soát trang, đo đạc và thử trên Windows | `04488b0`, `0241687`, `edd574c`, `7590130` |
| Bàn giao và kiểm tra tài sản | `854f9a9`, `0c5076d`, `21d43b1` |

[Lượt CI đầu](https://github.com/wiothemilo-lang/Nixio/actions/runs/49768070032) tại `117d688` qua Windows và macOS. Ubuntu báo lệch ảnh Thư viện, cả hai ảnh editor lệch 0 pixel. [9faa82b](https://github.com/wiothemilo-lang/Nixio/commit/9faa82b285a18097d3d1d5ddd5348709e714a11f) là mốc mã ứng dụng sau khi sửa lỗi. `588828b` thêm bài thử Chromium trên Linux. Xem [kiểm tra tại HEAD hiện tại](https://github.com/wiothemilo-lang/Nixio/pull/223/checks) và phần **Kiểm chứng** trong PR để đối chiếu kết quả cuối. Sau khi đồng bộ #221, đợt rà soát bổ sung tập trung vào khôi phục và chi phí, quyền dùng hồ sơ khi mở tệp, duyệt QA, xử lý ảnh và tính nhất quán của mã thoại. Xem [trao đổi và trạng thái hợp nhất](https://github.com/wiothemilo-lang/Nixio/pull/223).

## H. Đánh giá sử dụng

Người dịch có thể tạm dừng để duyệt nguyên văn, dùng lại quy ước bộ truyện và trả bảng thoại có mã. Người dàn chữ xem được câu nào đã đổi ở cả hai phía và hoàn tác cả lần nhập. Người soát có thể đi thẳng tới khung, đối chiếu bản gốc và chuyển một bản sao có kiểm tra toàn vẹn sang máy khác.

Trước khi dùng với một chương lớn có dữ liệu thật, ưu tiên thử gián đoạn trong lúc lưu, đo RAM với 50 ảnh khác nhau và xác nhận quy ước phông trên máy nhận. Hạn mức chi phí có thể bị vượt bởi lượt cuối. Thiếu khóa trong trình duyệt hoặc không lưu được mốc trước khi gửi sẽ không trừ lượt gọi. Sau khi đã gửi, lỗi kết nối hoặc xác thực ở máy chủ vẫn có thể tính vào ngân sách quy trình. Cần đối chiếu lịch sử nhà cung cấp nếu ứng dụng dừng giữa chừng. Chưa kiểm chứng API trả phí trực tiếp hoặc chất lượng dịch trên một bộ truyện thực tế.
