# Phạm vi kiểm chứng biên tập Gio

Ngày 26/12/2026 theo giờ Việt Nam. Mốc đối chiếu là `e7b30b0fe5a8adc61a2b9310a25184cc5e178cac`. Đây là đợt cải tiến có giới hạn. [Hướng dẫn thao tác](editor-toolkit.md) mô tả các đường vào giao diện.

## Các lỗi và rủi ro đã đối chiếu

| Mục | Hành vi, test và giới hạn |
|---|---|
| E01 | TestPageWorkReopen tái hiện worker trễ trả thành công sau khi mở lại cùng ID. PageWork giữ phiên tài liệu, trang, băm ảnh, phiên bản và lượt tác vụ. TestPageWorkEpochAndAccept, TestPageWorkStaleApply và TestScriptPreviewRevision kiểm tra kết quả cũ. QA đọc đồng bộ. Chưa có hàng đợi xem trước xuất bản. |
| E02 | Trước sửa, thay ghi chú có thể đưa lời thoại B trở lại A. TestFocusPreservesConcurrentChanges và TestFocusCommitButtonKeepsConflictingDraft kiểm tra hợp nhất từng trường, báo xung đột, giữ nháp. |
| E03 | TestCanvasArtworkMatchesPNG so bộ đệm với PNG ở 100, 125 và 150%. TestCanvasGioReadback đọc lại GPU 1:1 với sai lệch kênh lớn nhất 0 trên máy này. Không suy rộng sang GPU và font khác. |
| E04 | TestCanvasPointerGesture đi qua bộ định tuyến Gio, gồm kéo, đổi cỡ, xoay, tạo khung, vẽ, tẩy, hủy, mở lại và khóa. TestCanvasRotatedHit kiểm tra vùng chọn xoay. |
| E05 | Khóa cũ trả sai kích thước khi ảnh cùng ID đổi. TestCanvasContentReplacement, TestCanvasByteLRU và TestCanvasDelayedRasterDiscard kiểm tra thay ảnh, 50 ảnh khác nhau và kết quả muộn. Chưa có tile hiển thị hay cache thumbnail. |
| E06 | TestClosedPageQueue kiểm tra lỗi nộp việc. Worker chuyển trạng thái qua pageEvent cho vòng lặp Gio. Có kiểm thử race. Chưa mô phỏng mọi kết hợp hàng đợi đầy và đóng cửa sổ hệ điều hành. |
| E07 | TestWorkbenchStroke tái hiện nét đi ngược làm mức 128 tăng lên 192. Dùng vùng phủ hợp nhất, tẩy alpha của lớp vẽ, áp độ đục lớp một lần. Khi kéo, nét nháp chỉ là đường chỉ dẫn. |
| E08 | TestPageWorkROI tái hiện 9.216 thay vì 1.024 pixel và bỏ sót alpha. TestPageWorkNoOp và TestPageWorkTileEdgesAndInvalidLength kiểm tra ảnh giữ nguyên, vùng 1.025 px và phản hồi hỏng. TestP1A7LiveKTR1WorkerOCRInboxAndRedrawStudio dùng worker thật. |
| E09 | WriteZipStream xuất từng ảnh, xác minh hash và giải mã trước khi đổi tên. TestZipCancelPreservesDestination, TestZipRejectsIncompletePNGAndCaseCollisions, TestZipStreamCountAndOrder và TestChapterZipGuardsAndCancellation kiểm tra hủy, đường dẫn, 99/100/101 trang và bảo toàn tệp. Lệnh xuất trên Gio còn đồng bộ. |
| E10 | LocalOcr.cs trả tọa độ 0–1000. TestPageWorkEpochAndAccept kiểm tra biên, dòng lỗi, ID lặp, sửa và nhận lại. Chống trùng theo hình chữ nhật của dòng có dữ liệu kịch bản, còn hạn chế nếu OCR dịch vị trí. |
| E11 | TestWorkbenchWrap giữ dấu tổ hợp và khoảng trắng. TestFitUsesScene kiểm tra cả hai hướng, cỡ sàn và đường đo chung. Chưa có bộ định hình chữ đầy đủ. |
| E12 | Kiểm tra hiện/ẩn trong TestCompositePagePNGIncludesLetteringLayersAndVisibility. Chưa hỗ trợ đầy đủ nhiều lớp cùng loại. Ảnh nền đã thay không tách lại được sau đóng và mở tệp. |

## Kiểm kê theo thao tác

| Mục | Tình trạng |
|---|---|
| T01–T03 | Đã thử thao tác đơn trong Gio. Còn thiếu chọn nhóm, marquee, tay nắm cạnh và một số phím bổ trợ. |
| T04–T06 | Pan, zoom, gióng mép/tâm và nudge có đường vào. TestStyleHistoryAndSnap kiểm tra ngưỡng. Chưa có căn và phân bố nhóm. |
| T07–T09 | Có các tùy chọn Pro, thu chữ một khung và đổi hình. TestBeginnerFitPreview kiểm tra xem, hủy và áp dụng. Thiếu chọn họ font đầy đủ, chỉnh đuôi và chỉnh hàng loạt. |
| T10–T12 | Có khóa, hiện, độ đục theo mức, vẽ và tẩy. Clone/heal thủ công chưa hỗ trợ. |
| T13–T15 | Xử lý vùng theo khung, thanh so sánh, OCR trang, duyệt dòng, Focus, CSV/JSON. Chưa có mặt nạ tự do, OCR cả chương hoặc bảng thoại đầy đủ. |
| T16–T17 | Thẻ kiểu một khung, nhập tự nhiên và sắp xếp từng trang. Thiếu thư viện nâng cao, kéo nhóm, xoay và nhân bản trang. |
| T18–T20 | PNG, ZIP, lịch sử có thể nhảy mốc, QA có thể chuyển đến khung. Chưa có chia lát webtoon, giới hạn byte toàn lịch sử hay kiểm tra glyph toàn diện. |
| P01–P03 | Chưa triển khai chọn hình tự động, SFX uốn cong và cọ screentone. |
| P04–P07 | Chưa triển khai thay thế có xem trước, bảng nhất quán, thứ tự đọc trực quan và thư viện mẫu. Cảnh báo thuật ngữ có sẵn trong QA. |
| P08–P12 | Chưa có ghép/tách trang, điều hướng panel, công thức hàng loạt, gói chuyển giao và PSD chữ chỉnh sửa được. |

## Đối chiếu và triển khai

- src/canvas.js và src/retouch.js giữ vai trò đối chiếu cho internal/ui/canvas.go và internal/render. src/history.js đối chiếu với internal/document. src/script-sync.js đối chiếu với internal/domain/script_sync.go. src/placement.js và src/qa-metrics.js chưa có đầy đủ tương đương native.
- Không xóa mã Electron, thay schema, đăng ký công cụ AI mới hoặc đổi quyền Supervisor. Chưa kiểm chứng đầy đủ qua lại từng định dạng v1–v6 bằng hai runtime. Giữ tệp nguồn và dùng Lưu thành. Muốn quay lại bản ổn định, dùng bản sao trước khi sửa.
- TestEditorFivePages kiểm tra nhập năm ảnh tổng hợp, di chuyển trang, thêm ba khung, xoay, đổi cỡ, vẽ, tẩy, Undo/Redo, lưu, mở lại, xuất PNG/ZIP. Trước sửa, page-001 trở thành ID rỗng sau mở lại. Đây là kiểm thử qua API. Chưa chạy trọn K12 bằng tay với đề xuất AI đang chờ.
- Linux amd64, Go 1.24.3, Gio 0.10.3, .NET SDK 10.0.404, Tesseract có eng, vie và jpn_vert. Gói tar.gz qua kiểm tra SHA256 và chạy Xvfb với hai trang mẫu, KTR1 thật, Undo/Redo, lưu và mở lại, xuất PNG/ZIP. Một lần chạy ghi nhận khung đầu 517,833 ms và RSS tiến trình Go tại lúc lấy mẫu 204,8 MiB. Chưa đo đỉnh toàn cây tiến trình. Có cảnh báo XDG_RUNTIME_DIR nhưng smoke hoàn tất.
- Ảnh Gio thật từ chế độ --sample --screenshot trên Linux, chụp khung đầu khi trạng thái worker có thể còn đang kiểm tra. [900×600 VI tối 100%](editor-evidence/900x600-vi.png) · [1366×768 EN sáng 125%](editor-evidence/1366x768-en.png) · [1920×1080 JA tối 150%](editor-evidence/1920x1080-ja.png). Chưa thử toàn bộ tích tổ hợp DPI, ngôn ngữ, IME, trình đọc màn hình và trình cài đặt Windows/macOS.

## Kiểm thử bổ sung cho PR #231

- `TestApplyAtRejectsStaleScopes` và `TestApplyAtConcurrentWriters` kiểm tra hai tác vụ dùng cùng revision và việc mở lại cùng ID. Lệnh bị từ chối không đổi trạng thái hoặc lịch sử.
- `TestEditorRejectsInvalidGeometryAndOpacity` và `TestPageMoveKeepsActivePageAndContent` kiểm tra tọa độ lỗi, số không hữu hạn, giữ trang đang xem khi đổi thứ tự, Undo và Redo.
- `TestScriptCSVQuotedFields` và `TestDialogueExchangePreservesTextAndMetadata` kiểm tra BOM, CRLF, trường được trích dẫn, dữ liệu nhiều ngôn ngữ, giới hạn và bảo toàn metadata. Phần đệm sau dấu đóng ngoặc kép được bỏ như trên Electron. Dữ liệu thừa sau dấu đóng bị từ chối.
- `TestWriteVerifiedPNGRejectsInvalidArtifacts` tái hiện PNG thiếu IEND, lỗi checksum và IDAT bị cắt. Xác minh bằng cách giải mã toàn bộ bản ghi tạm. Các test ZIP bổ sung kiểm tra tương thích tên tệp, lỗi giữa nhiều trang, thứ tự manifest và tính tất định.
- `TestOCRRejectsMalformedRowsAndKeepsBoundaryRows`, `TestOCRLateReplyCannotReplaceNewInbox` và `TestOCREditRequiresExpectedRowAndRevision` kiểm tra tọa độ, ngưỡng tin cậy, tác vụ trễ và sửa dòng từ bản cũ.
- `TestStrokeRasterMatchesSegmentDistance` đối chiếu alpha từng pixel cho nét chạm, nét sát biên, nét chéo, nét lặp và nét tự cắt.

## Ma trận kiểm thử hồi quy

- `internal/storage/project_compatibility_test.go` dựng tệp thử độc lập với bộ ghi cho cả sáu phiên bản. Kiểm tra đọc đầy đủ và đọc lười, bao gồm vị trí ảnh trang sau artwork của panel. Khi nguồn đọc lười bị cắt, lần lưu thất bại và giữ nguyên tệp đích lẫn bản sao lưu.
- `internal/document/history_matrix_test.go` kiểm tra nội dung và vị trí sau khi nhảy lịch sử rồi Undo/Redo từng bước, token hết hiệu lực và mốc đã lưu khi lịch sử cũ bị loại. Các ca kiểm tra snapshot sửa dữ liệu lồng nhau để xác nhận ảnh chụp không đổi tài liệu đang mở.
- `internal/domain/readiness_regression_test.go` kiểm tra mức độ, số lượng và đích điều hướng của cảnh báo. Cảnh báo thoại chưa đặt ở cấp chương và sai thuật ngữ được tính vào trạng thái tổng hợp. Thứ tự cảnh báo thuật ngữ ổn định khi đọc lại.
- `internal/appcore/lifecycle_matrix_test.go` chạy các quyết định Lưu, Bỏ qua và Hủy trước khi đóng hoặc chuyển chương. Mỗi ca kiểm tra phiên đang mở và bytes tệp trên đĩa. Ca phục hồi mở lại snapshot thật và xác nhận trạng thái chưa lưu của bản chính được giữ nguyên.
- `TestStopRunCancelsParentBeforeDrainingChild` quan sát trạng thái phiên cha ngay khi xử lý hủy tác vụ con. Phiên phải nhận hủy trước khi tác vụ con có thể kết thúc và chốt trạng thái.

## Đo xuất chương

[10 mẫu gốc](editor-evidence/zip.json) từ BenchmarkChapterZip50, Linux amd64, hai luồng Go, 50 ảnh khác nhau 192 × 256, mỗi trang có khung và nét. Chạy xen kẽ năm lần mỗi bản, mỗi lần trong tiến trình mới. Bản đối chiếu thay riêng ExportChapterZIP và storage/export.go bằng mã e7b30b0 qua go test -overlay, cùng renderer và dữ liệu. Thời gian đo phần xuất. RSS lấy từ wait4 cho cả tiến trình kiểm thử, bao gồm tạo ảnh.

| Phép đo | Trước | Sau |
|---|---:|---:|
| RSS cực đại của tiến trình, trung vị (KiB) | 44.704 | 35.660 |
| RSS lớn nhất (KiB) | 45.408 | 35.908 |
| Thời gian trung vị (ms) | 745,1 | 823,8 |
| Thời gian dài nhất (ms) | 801,7 | 947,1 |

Bản ghi luồng dùng ít bộ nhớ thường trú hơn trong phép đo này và chậm hơn khi kiểm tra lại ảnh. Kích thước ảnh nhỏ. Chưa mô phỏng đủ webtoon dài, phiên làm việc trên máy 8 GB, độ trễ từng khung, đóng giữa tác vụ hoặc chi phí GPU.
