# Kiến trúc hệ thống

Tài liệu này mô tả cả hai đường chạy đang tồn tại song song trong giai đoạn chuyển đổi:

- **Go-native thử nghiệm trên `main`.** `cmd/nixio` chạy Gio và gọi worker C#/.NET 10 qua KTR1 v1. Ứng dụng Go dùng cửa sổ native và worker con qua stdin/stdout.
- **Electron và Web.** Electron v1.4.4 là bản phát hành ổn định. Các đường chạy legacy tiếp tục làm mốc đối chiếu tương thích.

## 0. Kiến trúc Go-native

Mọi thay đổi kiến trúc phải cẩn thận theo [AGENTS.md §3.1](../AGENTS.md): không chỉ cần chạy được, mà phải tính tới mở rộng sau này, tương thích và di trú dữ liệu cũ, lỗi/hủy, cả hai đường chạy và hiệu năng khi dữ liệu lớn. Đổi hợp đồng phải ghi cách di trú và rollback.

Nixio dùng một `go.mod` và một Engine giữ quyền ghi tài liệu. Gio gửi intent đến appcore. Engine thực hiện lệnh và lịch sử qua kiểm tra generation/revision. Render nhận dữ liệu đã chụp, dùng cảnh chung cho preview và PNG. Storage xác minh và ghi tệp nguyên tử. Jobs quản lý hàng đợi, còn imagebridge quản lý tiến trình KTR1. Xem [operation KTR1](../native/README.md#protocol).

Harness **v4** có Supervisor, DAG, ranh giới quyền theo vai trò và review theo patch. Agent thao tác trên bản nháp. Bản áp dụng được kiểm tra phạm vi và xung đột qua Engine. Provider giữ transport và key vault. Updater giữ trạng thái stage/rollback riêng và xác minh manifest đã ký. Xem [runtime](agent-runtime.md) và [ADR-002](adr/002-multi-agent-orchestrator-permissions.md).

Đọc [bản đồ module](architecture/module-map.md), [quyết định ranh giới Go](adr/003-native-module-boundaries.md) và [sổ hợp đồng](architecture/compatibility.md) trước khi sửa. Chạy từ gốc kho:

```sh
go run ./cmd/archguard check
go run ./cmd/archguard graph
go run ./cmd/archguard impact -base origin/main
```

Đóng gói Go trên Linux bằng `scripts/package-go-native.sh`. Bản dựng gồm binary Gio và worker. Xem [trạng thái nền tảng](feature-status.md).

## 1. Sơ đồ tiến trình (Electron / Web kế thừa & v1.4.4)

```mermaid
flowchart LR
    subgraph Renderer["Renderer (chia sẻ Web / Electron)"]
        UI["src/ controllers & canvas"]
        Bridge["window.khungThoaiDesktop<br/>(preload.cjs)"]
    end

    subgraph Main["Main process (desktop/main.cjs)"]
        Trusted["trusted() frame check"]
        Allow["Operation allowlist"]
        PF["ProjectFiles + RecoveryCatalog"]
        TQ["TaskQueue"]
        WS["web-search / updater / dialogs"]
    end

    subgraph Workers["Worker C# (KhungThoai.Redraw --rpc)"]
        IW["imageWorker (persistent)"]
        FW["file worker (persistent)"]
        TW["task worker (isolated, persistent)"]
    end

    UI --> Bridge --> Trusted --> Allow
    Allow -->|"pixel ops: capabilities, mask, inpaint,<br/>content_aware_cleanup, seamless_clone,<br/>clean_raw, tone, wand, mask_adjust, preprocess, ocr, png, webtoon,<br/>qa_pixel_metrics, image_diff, region_analysis"| IW
    Allow -->|"ocr / preprocess / png / qa_pixel_metrics / image_diff / region_analysis + taskId"| TQ --> TW
    Trusted -->|"project-* channels"| PF --> FW
    Trusted -->|"web-search / fetch-url / check-update / open-external"| WS
```

- Bản **Web** không có `desktop` (`src/native.js` đọc `globalThis.khungThoaiDesktop`): mọi thao tác ảnh chạy trên Canvas 2D / Web Worker (`src/image-worker.js`), lưu phiên vào IndexedDB, xuất qua JSZip/ag-psd.
- Bản **Desktop** dùng chung renderer đó; `preload.cjs` expose đúng một object `khungThoaiDesktop` với danh sách hàm cố định.
- Main process spawn tối đa ba vai trò worker từ cùng một executable: `worker` (file), `imageWorker` (pixel) và một worker isolated persistent dùng chung cho mọi tác vụ trong `TaskQueue` — [desktop/main.cjs](../desktop/main.cjs), [desktop/task-queue.cjs](../desktop/task-queue.cjs).

### 1.1 Workspace manga, Harness và thuật toán ảnh

Nixio dùng một ứng dụng và một trạng thái dự án, không ghép ba sản phẩm độc lập:

| Trách nhiệm | Triển khai hiện có | Giới hạn |
|---|---|---|
| Trình bày và tương tác theo hướng IDE | `src/main.js`, các controller workspace/chat, explorer, tab trang, canvas, bảng lệnh và QA | Trang truyện/khung thoại/thuật ngữ là đối tượng làm việc; không đổi thành mô hình source code của Cursor. |
| Điều phối AI | [src/agent-harness.js](../src/agent-harness.js), [src/agent-tools.js](../src/agent-tools.js), [src/agent-context.js](../src/agent-context.js) và controller chat — Harness v3 phát triển từ ý tưởng DeepSeek Harness. Từ refactor feat/agent-workspace-refactor, state và logic của controller chat được tách thành các module thuần: [src/agent-session.js](../src/agent-session.js) (session store), [src/agent-turn.js](../src/agent-turn.js) (turn coordination), [src/agent-composer.js](../src/agent-composer.js) (composer/picker state), [src/agent-transcript.js](../src/agent-transcript.js) (transcript/streaming), [src/agent-review-ui.js](../src/agent-review-ui.js) (review decision flow), [src/agent-turn-target.js](../src/agent-turn-target.js) (scope/model labels) — xem [docs/agent-contracts.md](agent-contracts.md) cho ranh giới module và hợp đồng | Catalogue, validation, scope, ngân sách, review và replay hiện có vẫn là đường chạy Agent; UI không tạo thêm engine Agent hay state dự án song song. |
| Render và xử lý ảnh | [src/canvas.js](../src/canvas.js), [src/redraw.js](../src/redraw.js), [src/retouch.js](../src/retouch.js), [src/mask-ops.js](../src/mask-ops.js), cùng worker JS/C# | Các triển khai clean-room PatchMatch và Poisson trong [native/PatchMatchInpaint.cs](../native/PatchMatchInpaint.cs), [native/PoissonBlend.cs](../native/PoissonBlend.cs) ghi rõ cảm hứng PhotoCraft và tài liệu thuật toán; không phải dependency PhotoCraft SDK hay toàn bộ editor PhotoCraft. Web có fallback riêng, không suy ra tương đương native. |

Các thuật toán liên quan PhotoCraft đã có còn nằm trong `src/wand.js`, `src/rank-filter.js`, `src/page-tone.js`, `src/color-to-alpha.js` và hình học chữ của renderer. Chúng tiếp tục phục vụ workflow manga (mask xóa chữ, phục hồi nền, retouch và dàn thoại); không thay thế bằng một engine ảnh mới cho Agent.

### Xử lý ảnh ngoài luồng giao diện

`src/image-processing.js` nối kernel mask vào C# (`wand`, `mask_adjust`), sau đó Worker nếu native thiếu/cũ/lỗi. Tone histogram/Otsu từ 4 MP chọn C# (`tone`); LUT nhẹ và trang nhỏ chọn Worker để tránh chi phí truyền RGBA qua KTR1. `src/image-worker-client.js` giữ một Worker module dùng chung cho Raw, tone, spatial filter, median, mask, bong bóng và PSD; timeout/lỗi deserialization kết thúc các request đang đợi và thay Worker, sự kiện muộn từ Worker cũ bị bỏ. Đầu vào được giữ nguyên cho history/fallback; đầu ra dùng transferable ArrayBuffer. Không hỗ trợ Worker mới chạy JS đồng bộ dự phòng.

Median nằm trong `RawCleanup` C#, metadata `despeckle` ngăn lọc lại tại renderer. Brush vẫn rasterize và composite bằng Canvas để giữ cạnh nét; chỉ flood-fill đũa thần và expand/feather đi qua kernel native/Worker. `redrawLayout` dùng pending render khi Web cần mask bất đồng bộ, giữ cache signature, cờ superseded và đường export đợi xử lý xong. PSD được parse/ghép bằng `ag-psd` trong Worker, trả ảnh và metadata đã validate bởi cùng `readPsdPage`; main/renderer vẫn sở hữu URL và trạng thái trang. Không đổi framing KTR1, phiên bản dự án hoặc ranh giới filesystem.

`spatial_filter` trong `native/SpatialFilter.cs` thực hiện Unsharp và ngưỡng thích ứng Sauvola bằng tổng cột cửa sổ trượt O(pixels), bộ nhớ phụ O(width). Xem trước dùng JS trên ảnh thu nhỏ; ảnh đầy đủ đi qua C#/Worker trong cùng controller chỉnh tông, giữ kiểm tra nguồn cũ, dừng và Undo theo lô. `bubbles` trong `native/BubbleDetection.cs` nhận ảnh dò cạnh tối đa 640 px, trả tối đa 24 vùng đã lọc theo diện tích. `src/bubble-processing.js` áp dụng cùng helper JS sắp thứ tự đọc sau native để tránh khác biệt sort giữa runtime; Worker đã trả thứ tự cuối. Cả hai thao tác giữ fallback Worker/JS, không đổi giao thức hay định dạng dự án.

`src/controllers/settings.js` sở hữu cửa sổ modal với tìm kiếm và 5 tab; các controller locale, credential, model và chat tiếp tục sở hữu trường có ID cũ. `src/controllers/personalization.js` áp dụng tùy chỉnh giao diện/cọ/zoom; `src/personal-preferences.js` chuẩn hóa một allowlist nhỏ lưu trong localStorage, dùng bản phiên khi kho bị chặn. Chúng không nằm trong dữ liệu dự án, lịch sử hoặc bản xuất. Chọn engine Worker chỉ ảnh hưởng các bộ lọc qua `image-processing.js` và dò bong bóng; Raw/OCR giữ engine riêng.

Chỉnh hình học trang scan lấy tứ giác có hướng và kích thước đầu ra từ phần xem trước. Kernel `scan_geometry` nhận RGBA, trả RGBA đổi kích thước bằng ánh xạ ngược và nội suy alpha tiền nhân. Desktop chạy C# theo hàng song song, Web dùng cùng phép tính trong Worker. Mỗi trang được xử lý toàn ảnh một lượt, commit một bước Undo khi ảnh nguồn vẫn là ảnh đã chọn. Công cụ chặn trang đã có bố cục khung, thoại, nét retouch hoặc công việc dịch vì chúng mang tọa độ theo ảnh cũ.

Khung truyện được dựng bằng Canvas ra ảnh nền PNG dùng chung cho xem, OCR và xuất. Phiên chỉnh bố cục giữ bản sao hình học trong dialog, mỗi ảnh nguồn là File riêng. Manifest v5 chứa hình học và metadata ảnh nguồn, sau mỗi ảnh nền là bytes của các ảnh khung tương ứng theo thứ tự khung. Chỉ file có bố cục mới ghi v5. History chia sẻ File bất biến và sao chép hình học. Lưu lại bố cục dựng một ảnh nền mới cùng kích thước trang.

Ghép dọc và cắt thông minh Webtoon trên Desktop dùng operation `webtoon` trong `native/WebtoonImaging.cs`: renderer đọc từng dải nguồn tối đa 2 MP (~8 MiB RGBA) qua một canvas tạm tái sử dụng và stream vào phiên nén PNG trong bộ nhớ của worker (`stream_begin`/`stream_band`/`stream_finish`/`stream_cancel` cho ghép dải hoặc mảnh cắt lớn, `encode_png` cho mảnh cắt ≤ 2 MP). C# đổi kích thước song song theo lát 64 hàng (song tuyến tiền nhân khi phóng, trung bình vùng khi thu nhỏ), ghép nền nếu có và nén thẳng vào `ZLibStream` mà không giữ buffer RGBA toàn dải. Bước tìm khoảng trống (`findSmartSliceCuts`) được đo riêng bằng `node scripts/benchmark-webtoon.mjs`: vì ảnh dò thu nhỏ (`<= 512×4096`) đã nằm trong JS nên tìm khoảng trống chạy nhanh hơn khoảng 3× so với gửi qua KTR1 và tiếp tục giữ ở JS. Bản Web, cấu hình `processingEngine: "worker"` hoặc worker cũ tự lùi về Canvas.

### 1.2 Hợp đồng ngữ cảnh chỉ đọc và phạm vi tool

Catalogue [src/agent-tools.js](../src/agent-tools.js) là nguồn xác định tool Agent thực sự gọi được. `get_project_state`, `list_chapter_pages`, `list_boxes`, `search_chapter_text`, `query_terminology`, `read_script_excerpt` cung cấp bối cảnh dự án/chương, thoại, dịch và glossary. Tool `inspect_page_image` chụp trang/crop quanh khung qua cơ chế capture đang có để gửi ảnh cho model hỗ trợ; nó không chạy OCR.

`inspect_editor_state` thuộc nhóm `read`, chỉ nhận `pageIndex` tùy chọn (đếm từ 1; mặc định trang đang mở), từ chối tham số lạ và không sửa project. Kết quả giới hạn như sau:

- Kích thước canvas/ảnh và `originalAvailable`; không có pixel buffer, path, file hay handle native.
- Tối đa `layerLimit` (24) layer, tên rút gọn 80 ký tự, kind/visible/opacity/`locked`/active và số nét retouch. Kind chỉ là `cleanup`, `retouch`, `text`; `locked` là khoá thật của dự án nên tool trả `layerLockingSupported: true`, và một lớp đang khoá chỉ nhận đúng một thay đổi: `update_layer` với `locked: false`.
- Tối đa 12 khung chọn và 12 khung có cleanup/mask, cùng tổng số và cờ `truncated`. Vùng chọn là hình chữ nhật của khung thoại, không phải selection pixel tùy ý.
- Cleanup cho biết vùng chữ nhật, mode, số nét mask/wand, expand và feather; không trả nội dung từng nét hay mask bitmap tổng quát. Retouch chỉ có tổng số, số nét hiện và thống kê mode `paint`/`clone`/`inpaint`/`erase`.

Hook `readEditorHistory` nối từ controller chat về `history.entries().slice(-20)` và được tool chỉ đọc `read_edit_history` dùng: tool trả nhãn, loại, thời điểm và cờ đã áp dụng, không truyền snapshot chứa dữ liệu trang/ảnh và không cho Agent điều khiển playhead. Lịch sử phục vụ review/undo trong UI vẫn là [src/history.js](../src/history.js), không phải một kho lịch sử AI khác.

Thay đổi lớp do `update_layer` đề xuất là loại `layer` trong [src/agent-review.js](../src/agent-review.js) (khóa `layerId` + trường `visible`/`opacity`/`name`/`position`/`locked`); khóa thay đổi của khung giữ nguyên định dạng cũ để bộ nhớ từ chối đã lưu vẫn khớp. Xung đột được kiểm tra trên giá trị lớp hiện tại trước khi áp dụng, và một lớp người dùng khoá sau lúc đề xuất chỉ còn nhận đúng thay đổi `locked`.

Các write tool thao tác trường khung, văn bản, glossary, layout và preset: `update_box`, `create_box`, `delete_box`, `replace_box_text_exact`, `replace_chapter_text`, `autofit_page`, `align_boxes`, `distribute_boxes`, `apply_style_preset`, `update_glossary`. Write tool ảnh và lớp là `update_layer`, `add_layer`, `remove_layer` và `add_retouch_stroke`: chúng chạy trên bản nháp như mọi write tool, và review sinh các loại thay đổi `layer`, `layerAdded`, `layerRemoved`, `stroke`. Nét do tool đề xuất mang `proposalId` chỉ trong bản nháp để diff nhận ra; áp dụng sẽ đi qua `validateRetouchStroke` và `addStroke`, nên id này không bao giờ vào dự án. Lớp thêm mới được áp dụng trước nét vẽ vào nó trong cùng lượt; xóa lớp bị coi là xung đột nếu lớp hoặc số nét của nó đã đổi.

`run_ocr` là read tool cần host hook `ocr`, chỉ được đăng ký khi controller OCR cung cấp `recognize`. Hàm này dùng chung đường `imagePixels` → `runNativeTask("ocr")` → `mapOcrBox` → `groupOcrLines` với bảng OCR và trả mã lỗi cố định (`OCR_UNAVAILABLE`, `OCR_LANGUAGE_UNAVAILABLE`, `OCR_BUSY`). `undo_last_ai_apply` là write tool `direct: true` cần host hook `undoReview`: registry không dàn dựng nó, `execute` luôn đòi phê duyệt, và controller chat hoàn tác bằng `undoAction(token)` của lượt áp dụng AI gần nhất. Không có gateway gọi mọi native operation; Agent chỉ thấy các tool có mô tả và schema trong catalog.

### 1.3 Giao dịch review dùng chung renderer và lịch sử

```text
Yêu cầu → phân giải bối cảnh/scope → kế hoạch khi cần → tool trên draft
        → diff + preview → áp dụng/từ chối → checkpoint lịch sử
```

[src/agent-review.js](../src/agent-review.js) clone dữ liệu editable bằng `clonePagesForDraft` nhưng dùng chung ảnh, File và object URL. Review tool sửa draft để tạo diff trường/khung/glossary; draft không thay đổi trang live. Trước preview và apply, controller chốt form đang sửa. `applyAcceptedChanges` kiểm tra project và toàn bộ xung đột của batch trước khi ghi: cập nhật trường so giá trị live với `before`; xóa khung so toàn bộ nội dung khung; thêm khung đòi ID chưa tồn tại; glossary so chuỗi gốc. Khung/trang đã mất hoặc giá trị đã đổi bởi người dùng khiến dòng đó bị đánh dấu xung đột, không ghi đè. Các dòng hợp lệ có thể áp dụng riêng; đây không phải merge tự động hay khóa toàn bộ trang trong lúc review.

`buildReviewPreview` dựng trang đề xuất từ các thay đổi còn chờ/được chọn đã qua kiểm tra xung đột. [src/controllers/agent-preview.js](../src/controllers/agent-preview.js) mở dialog **Hiện tại / Đề xuất** và gọi lại `drawPage(canvas, page)` trong renderer đang dùng. Chỉ một canvas tồn tại khi mở; không snapshot pixel hoặc giữ hai bitmap cho hai phía. Renderer có thể trả Promise cleanup: controller đợi rồi repaint, giới hạn hai lượt render, không lặp vô hạn. Generation check bỏ kết quả cũ khi đổi phía, đóng hoặc mở lại; project khác hoặc project bận bị chặn. Lỗi chỉ hiển thị chuỗi catalogue cố định. Đóng preview đưa kích thước canvas về 1×1, bỏ dialog và tham chiếu trang, trả focus. Preview không commit, không có nút gọi một engine ảnh khác và không render glossary thành ảnh.

Apply tạo checkpoint trên cùng `EditHistory` với chỉnh sửa tay, kèm token `{id, session, revision}` của batch. Nút hoàn tác AI và thông báo gọi `undoCleanupAction(token)`, dùng `checkUndoToken` để chỉ undo đúng checkpoint mới nhất: từ chối nếu có hành động sau, timeline đã di chuyển, token đã undo/hết hạn/khác phiên, form/nudge chưa chốt, gesture hoặc project bận. Không fallback về undo mù hành động mới nhất; từ chối phải giữ nguyên chỉnh sửa tay đến sau. Undo thành công đưa các dòng tương ứng về trạng thái chờ để có thể review lại.

**Raw gốc chỉ sống trong phiên:** xử lý raw giữ `originalFile`, `originalImage`, `originalUrl` dùng chung tham chiếu cho so sánh nguồn và lịch sử trong bộ nhớ. Writer `.khungthoai` chỉ ghi `page.file` hiện tại, không serialize bộ raw gốc riêng; autosave/recovery dùng cùng định dạng và cũng không lưu toàn bộ timeline. Vì vậy không hứa phục hồi scan trước xử lý sau khi đóng/mở lại dự án. Người dùng vẫn cần giữ file scan nguồn; draft/preview dùng chung asset không làm giới hạn này biến mất.

### 1.4 Hướng dẫn trong workspace

Onboarding là mô-đun của renderer dùng chung cho Web và Desktop, không thêm RPC hay định dạng dự án. [`src/controllers/onboarding.js`](../src/controllers/onboarding.js) nối màn hình chào, Trung tâm học tập, bộ điều khiển hướng dẫn, lệnh của ứng dụng và các sự kiện kết quả. [`src/learning-content.js`](../src/learning-content.js) giữ định nghĩa bài/bước/đích và tải catalogue học tập theo ngôn ngữ khi mở. [`src/controllers/walkthrough.js`](../src/controllers/walkthrough.js) chỉ trình bày một hướng dẫn tại một thời điểm; nó lấy trạng thái qua callback, không sửa nội dung dự án. Việc cập nhật vị trí/focus theo vòng đời hướng dẫn, không có polling thường trực. Xem [hợp đồng thêm hướng dẫn và sự kiện](onboarding.md#thêm-hướng-dẫn-và-bước).

[`src/onboarding-progress.js`](../src/onboarding-progress.js) chỉ lưu ID và tùy chọn học tập trong `localStorage`; không lưu ảnh, lời thoại, lời nhắc hay khóa API, và không ghi vào `.khungthoai`. Thiếu storage hoặc dữ liệu lỗi thì phiên hiện tại vẫn dùng được. Định nghĩa có thể phát lại bằng cách mở bài trong danh mục; tiến độ là vị trí học tập, không phải bản lưu hay lịch sử chỉnh sửa của dự án.

Mô-đun [trang mẫu](../src/practice-fixture.js) chỉ được tải khi cần; SVG nội bộ được raster hóa thành các tệp PNG rồi mở qua luồng ảnh thường. [Bộ điều khiển dự án](../src/controllers/project.js) giữ ranh giới phiên thực hành: chỉ bắt đầu ở workspace trống, chặn tự lưu/phục hồi và không đăng ký bản sao là dự án đang mở. Xuất ảnh và lưu bản sao là thao tác do người dùng yêu cầu. Reset hoặc thoát không chuyển dữ liệu thực hành sang phiên thật; việc lưu, phục hồi và quyền bên ngoài phiên vẫn theo các luồng có sẵn.

## 2. Khung RPC KTR1

Giao tiếp renderer ↔ C# không đi qua JSON-RPC mà qua frame nhị phân trên stdio của tiến trình con. Mỗi frame (cả request lẫn reply) có cùng bố cục:

| Offset | Kích thước | Trường |
|---:|---:|---|
| 0 | 4 byte | Magic ASCII `KTR1` |
| 4 | 4 byte | uint32 little-endian: số byte metadata JSON |
| 8 | 4 byte | uint32 little-endian: số byte payload nhị phân |
| 12 | N byte | Metadata JSON UTF-8 |
| 12 + N | M byte | Payload nhị phân (có thể rỗng) |

```mermaid
sequenceDiagram
    participant JS as NativeWorker (desktop/native-worker.cjs)
    participant CS as NativeRpc.Run (native/NativeRpc.cs)
    participant OP as Operation impl

    JS->>CS: frame KTR1 {version:1, operation, options} + payload
    CS->>CS: kiểm magic, biên JSON 2 B–4 MiB, payload 0–512 MiB
    CS->>OP: dispatch theo operation
    loop Khi có cập nhật tiến độ
        CS-->>JS: frame KTR1 {version:1, event:"progress"}
    end
    alt Thành công
        OP-->>CS: (JsonObject metadata, byte[] bytes)
        CS-->>JS: frame KTR1 {version:1, ok:true, ...} + bytes
    else Lỗi operation
        CS-->>JS: frame KTR1 {version:1, ok:false, error}
    end
```

Quy tắc đã kiểm chứng trong mã:

- **Request**: JSON tối đa 4 MiB (`metaLength` trong `[2, 4 MiB]`), payload tối đa 512 MiB (`dataLength` trong `[0, 512 MiB]`). `NativeRpc.Run` đọc từng frame trong vòng lặp và `return 1` ngay khi magic/sai biên — tiến trình thoát, stream đóng. Phía JS, `native-worker.cjs` ghi header 12 byte rồi metadata rồi payload ([desktop/native-worker.cjs:107-121](../desktop/native-worker.cjs)).
- **Metadata request**: `{version, operation: string, options: object, protocol: {min, max}}`; dải không giao nhau với `ProtocolMinimum`/`ProtocolVersion`, hoặc `version` ngoài dải, ném `InvalidDataException("Native protocol incompatible: …")` → reply `ok:false` kèm dải của worker. Phía JS đóng gói dải nó chấp nhận khi enqueue ([desktop/native-worker.cjs:82-87](../desktop/native-worker.cjs)).
- **Reply**: `{version, protocolVersion, minProtocol, maxProtocol, ok: boolean}` cộng metadata operation; `ok:false` kèm `error`. JS chọn version chung nhỏ nhất, lưu nó cho connection và đòi mọi reply sau khai đúng version đó cùng `typeof result.ok === "boolean"`; frame thiếu cả dải lẫn version vẫn bị coi là không hỗ trợ và dừng worker ([desktop/native-worker.cjs:184-199](../desktop/native-worker.cjs)).
- **Progress**: operation dài gọi `NativeProgress.Emit(progress, stage)` ([native/NativeProgress.cs](../native/NativeProgress.cs)); `NativeRpc` gán `Report` trong lúc dispatch và emit frame `{version:1, event:"progress", progress, stage}` với payload rỗng **trước** reply cuối. `Report` được reset về `null` sau mỗi operation. Phía JS, `read()` nhận diện `event === "progress"` và có thể xử lý nhiều frame trong một chunk stdout bằng đệ quy trên phần dư ([desktop/native-worker.cjs:174-182](../desktop/native-worker.cjs)).
- **Lỗi transport vs lỗi operation**: lỗi *operation* (validate options, I/O thất bại…) trả `ok:false` + `error`, stream vẫn đồng bộ và worker tiếp tục phục vụ request sau. Lỗi *framing* (magic sai, count vượt biên, header/body cắt ngắn, JSON hỏng, byte thừa sau reply cuối) khiến client dừng luồng phản hồi hoặc worker thoát khi không đọc được khung yêu cầu. JSON request hỏng trong một khung đọc đủ được trả về dưới dạng `ok:false`. Reply khai dải protocol khác là lỗi *phiên bản*, không phải framing: request đang chờ bị reject bằng `NativeProtocolError` (`code: NATIVE_PROTOCOL_INCOMPATIBLE`), tiến trình giữ nguyên file handle, mọi request sau lỗi ngay trên cùng lỗi đó và chỉ `close()` mới kill worker.
- **Giới hạn phía JS**: mỗi `NativeWorker` từ chối khi `queued >= 8` hoặc `data.byteLength > 512 MiB`; metadata > 4 MiB bị từ chối trước khi ghi ([desktop/native-worker.cjs:72-88](../desktop/native-worker.cjs)). Timeout request: 90 giây cho `ocr`, 120 giây cho các operation còn lại.

### Điểm vào legacy

`Program.cs` không có `--rpc` chạy chế độ cũ: mỗi frame là header 24 byte (6 × uint32 LE: `width, height, left, top, right, bottom`) + `width*height*4` byte RGBA, reply là uint32 độ dài + patch. `TextureWorker` trong [desktop/worker.cjs](../desktop/worker.cjs) là client tương ứng. Desktop hiện luôn truyền `--rpc` qua `NativeWorker` ([desktop/native-worker.cjs:58](../desktop/native-worker.cjs)) nên đường legacy chỉ còn cho chạy executable trực tiếp; `redraw` trên RPC đi qua cùng engine `RedrawEngine`.

## 3. Quy tắc phiên bản

Khi thêm trường, operation hay định dạng mới, thiết kế để bản tương lai còn mở rộng tiếp được: dùng version/schema rõ ràng, giữ đường đọc bản cũ, tránh field bắt buộc phá tương thích (xem [sổ hợp đồng](architecture/compatibility.md) và §3.1 của [AGENTS.md](../AGENTS.md)).

- Cả request lẫn reply đều mang `version` trong metadata JSON; magic `KTR1` định danh framing. Request khai báo dải chấp nhận `protocol: {min, max}`, reply mang `protocolVersion`, `minProtocol`, `maxProtocol`, còn `capabilities` thêm `operationVersions` để renderer phát hiện tính năng thay vì giả định (issue #58). Dải không giao nhau (worker cũ hoặc mới hơn) → một lỗi ổn định `NativeProtocolError` (`code: NATIVE_PROTOCOL_INCOMPATIBLE`) nêu cả hai dải; tiến trình **không** bị kill vì nó giữ file handle dự án, request sau lỗi ngay trên cùng lỗi đó, và renderer fallback về đường JS. Chỉ frame hỏng mới kết thúc tiến trình.
- Đổi framing không tương thích (layout header, ngữ nghĩa field) yêu cầu bump dải protocol ở cả hai đầu ([native/NativeRpc.cs](../native/NativeRpc.cs), [src/native.js](../src/native.js), [desktop/native-worker.cjs](../desktop/native-worker.cjs)) và cập nhật `desktop/worker.cjs` nếu legacy bị ảnh hưởng.
- Thêm operation mới **không** đổi version: operation lạ rơi vào `ProjectStorage.Execute` → `InvalidDataException("Unknown native operation")` → `ok:false`, và renderer bị chặn sớm hơn bởi allowlist ở main process.
- Field mới trong `options`/reply phải optional và validate ở operation tương ứng; field project (`.khungthoai`) validate tập trung ở `src/project.js`.

## 4. Máy trạng thái

### 4.1 Tác vụ nền (TaskQueue)

Chỉ `ocr`, `preprocess`, `png`, `qa_pixel_metrics`, `image_diff`, `region_analysis` đi qua hàng đợi khi renderer truyền `taskId` ([desktop/main.cjs:203](../desktop/main.cjs)); mọi job dùng chung **một worker isolated persistent**, tạo lazy ở job đầu tiên và đóng trong `close()` ([desktop/task-queue.cjs:30-58](../desktop/task-queue.cjs)).

```mermaid
stateDiagram-v2
    [*] --> queued: submit(id, op, options, data)
    queued --> running: drain() dùng worker persistent (tạo nếu chưa có)
    queued --> cancelled: cancel(id) khi chưa chạy
    running --> done: worker.call resolve
    running --> error: worker.call reject / timeout / crash
    running --> cancelled: cancel(id) → kill process tree, reject ngay
    done --> [*]
    error --> [*]
    cancelled --> [*]
```

- `id` phải khớp `/^[a-zA-Z0-9-]{1,80}$/`, không trùng, tối đa 16 job trong `jobs` ([desktop/task-queue.cjs:11-14](../desktop/task-queue.cjs)).
- Mỗi chuyển trạng thái `emit` một update `{id, operation, state, progress, stage}` về renderer qua `khung-thoai:task`; `progress` bị kẹp đơn điệu trong `[0,100]`. Renderer giữ 10 tác vụ gần nhất và chỉ hiện nút Hủy ở `queued`/`running` ([src/controllers/tasks.js](../src/controllers/tasks.js)).
- Worker persistent được tái sử dụng giữa các job nên mỗi batch không còn trả cold start .NET + handshake KTR1 cho từng operation. Worker không còn phục vụ được (`reusable === false`: đã `close()` hoặc nhiễm `protocolError`, [desktop/worker.cjs:17](../desktop/worker.cjs), [desktop/native-worker.cjs:73](../desktop/native-worker.cjs)) bị đóng và thay bằng worker mới ở job kế tiếp; job vừa lỗi **không** được retry ([desktop/task-queue.cjs:39-43](../desktop/task-queue.cjs)).
- Hủy job đang chạy loại bỏ worker isolated và yêu cầu dừng cây tiến trình ([desktop/task-queue.cjs](../desktop/task-queue.cjs), [desktop/native-worker.cjs](../desktop/native-worker.cjs)); job reject `Đã hủy tác vụ.` ngay cả khi taskkill Windows chưa hoàn tất. Tiến độ/kết quả đến muộn bị bỏ qua; job tiếp theo dùng worker mới, không tự retry job đã hủy. Hủy job còn chờ không đóng worker.
- `close()` (will-quit, điều hướng main frame) hủy toàn bộ job **và đóng worker persistent**; `did-start-navigation` cũng đóng queue và `cancelAll()` các phiên file ([desktop/main.cjs:72](../desktop/main.cjs)).

### 4.2 Phiên ghi / đọc / xuất file (ProjectFiles + ProjectStorage)

API truyền file không trả về đường dẫn hay handle native. Renderer nhận `id` UUID phiên do main cấp, main giữ map sang `nativeId` handle trong `ProjectStorage` ([desktop/project-files.cjs](../desktop/project-files.cjs), [native/ProjectStorage.cs](../native/ProjectStorage.cs)).

```mermaid
stateDiagram-v2
    [*] --> wb: projectBegin → fileBegin/zipBegin/zipProfileBegin (path từ dialog hoặc catalog.prepare)
    wb --> wa: projectWrite fileAppend / zipPage (zipPage qua encodePng → zipAppend)
    wa --> wc: fileCommit → flush, đóng tệp tạm, thay thế tệp đích rồi cập nhật bản sao lưu
    wa --> wx: fileCancel / lỗi → xóa temp
    wc --> [*]
    wx --> [*]
```

```mermaid
stateDiagram-v2
    [*] --> ro: projectOpen → fileOpen (path từ dialog, recovery, catalog.resolve)
    ro --> rr: projectRead → fileReadNext 4 MiB/lần, kiểm size không đổi
    rr --> rc: hết byte → fileClose tự động
    rr --> rx: projectCancelRead / lỗi → fileClose
    rc --> [*]
    rx --> [*]
```

- `projectWrite` chỉ chấp nhận operation trong allowlist theo mode: zip → `zipPage|fileCommit|fileCancel`, còn lại → `fileAppend|fileCommit|fileCancel`; `fileCommit`/`fileCancel` đóng phiên và dọn map ([desktop/project-files.cjs:78-97](../desktop/project-files.cjs)).
- `fileBegin`/`zipBegin` ghi vào `path.<guid>.tmp` cùng thư mục đích; `fileCommit` flush và đóng tệp tạm, kiểm tra ZIP nếu có, chuẩn bị bản sao của tệp dự án cũ, rồi thay thế tệp đích bằng `File.Move` hoặc `File.Replace`. Bản sao `.bak` được công bố sau khi tệp chính đã thay thế thành công. Nếu cập nhật bản sao thất bại, worker giữ bản sao trước đó ([native/ProjectStorage.cs:81-99](../native/ProjectStorage.cs)).
- ZIP giới hạn 50 trang, tên phải là `*.png` an toàn; `zipPage` được main chuyển thành `zipAppend` sau khi `encodePng` (tác vụ `png` qua TaskQueue) ([native/ProjectStorage.cs:65-80](../native/ProjectStorage.cs), [desktop/project-files.cjs:83-87](../desktop/project-files.cjs)).

Xuất ZIP theo hồ sơ trên Desktop dùng phiên `profile-zip`. Canvas vẫn dựng và mã hóa từng mảnh, chờ `zipProfileEntry` ghi xong rồi mới tạo mảnh sau. Main mở hộp thoại lưu, giữ đường dẫn và handle native, giới hạn thao tác theo loại phiên và gửi mã lỗi cố định. Worker chỉ nhận tên mục phẳng PNG/JPEG và manifest cuối cùng khớp danh sách tên/thứ tự, dùng ngày ZIP 1980-01-01 và công bố tệp khi commit. Hủy hoặc lỗi dọn phiên tạm. Web và worker chưa khai báo capability `zipProfileEntry` đi qua JSZip.

### 4.3 Vòng đời snapshot phục hồi

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> due: sửa đổi (revision đổi) + 20s interval, hoặc flush khi đóng cửa sổ
    due --> writing: autosave() → saveDesktopProject("autosave")
    writing --> committed: fileAppend* → fileCommit → catalog.committed() cập nhật metadata.json và thử dọn các snapshot cũ vượt quá 10
    writing --> failed: lỗi → fileCancel, snapshot cũ nguyên vẹn
    committed --> idle
    failed --> idle
```

- Mỗi lần hoàn tất ghi đều được đối chiếu với **ảnh chụp phiên** `{projectId, generation, revision}`; chỉ khi `projectId` và `generation` còn trùng thì `savedRevision`/`lastWebSnapshot` mới được cập nhật. `generation` tăng mỗi lần thay phiên biên tập (mở tệp, mở bản phục hồi, dự án mới), nên một lần ghi hoàn tất muộn không thể đánh dấu phiên kế tiếp là đã lưu; lần ghi cũ vẫn giữ nguyên bản của nó và một lần ghi mới được xếp ngay cho thế hệ mới ([src/controllers/project.js](../src/controllers/project.js)).
- Desktop: `autosave()` chạy mỗi 20 giây khi `nativeReady` và không busy/gesture, bỏ qua khi thay đổi hiện tại đã nằm trong tệp hoặc một bản tự lưu native. Khi đóng app, renderer cam kết `commitLiveForm` trước, chờ các lần ghi đang chạy có giới hạn thời gian, ưu tiên `autosave()` qua worker, rồi đến bản tự lưu trình duyệt dự phòng. Nhánh dự phòng chỉ tính là bền vững khi bản ghi đúng `{projectId, generation, revision}` đọc lại được từ IndexedDB (`webSnapshotAvailable`); nếu người dùng sửa tiếp trong lúc ghi, bản mới nhất được ghi lại thay vì chấp nhận bản cũ. Cửa sổ chỉ đóng khi thay đổi đã bền vững hoặc người dùng xác nhận bỏ; sự kiện đóng lặp lại được gộp bằng cờ `closing`, bị hủy nếu đang có tác vụ chạy, và một lần lưu tay quá hạn chờ không bị await vô hạn.
- Lưu dự án thủ công chỉ ghi tệp: nó không xóa bản tự lưu trình duyệt của chính tab này hay của tab khác. Trong shell desktop, thao tác tải tệp (`saveFile`) không được coi là bằng chứng đã lưu vì hộp thoại lưu có thể bị hủy; nhãn **Còn thay đổi chưa lưu** và quyết định đóng vẫn dựa trên bản ghi bền vững.
- Snapshot autosave đặt tại `userData/projects/<projectId>/<timestamp>-<uuid>.khungthoai` do `RecoveryCatalog.prepare` cấp; `committed()` ghi `metadata.json` qua file tạm + rename và xóa snapshot vượt quá 10 ([desktop/recovery-catalog.cjs:41-62](../desktop/recovery-catalog.cjs)).
- Đọc snapshot cũ đi qua `catalog.resolve(projectId, snapshotId)` — ID snapshot phải khớp pattern chặt, không nhận path tự do ([desktop/recovery-catalog.cjs:73-81](../desktop/recovery-catalog.cjs)).
- Web (và desktop chưa có worker): cùng nhịp 20 giây nhưng ghi snapshot IndexedDB (`saveWebSnapshot`), không qua worker. Khóa gồm `snapshot:<savedAt>:<projectId>:<writer>:<epoch>` cho blob và `meta:` cùng hậu tố cho bản ghi nhẹ. **Mỗi page instance sở hữu một slot**: một lần ghi thay đúng slot của nó theo epoch. Các lần tải lại và các tab nhân bản có epoch riêng, kể cả khi dùng cùng writer trong `sessionStorage`. Toàn bộ việc quét khóa, quyết định và ghi/xóa diễn ra trong **một transaction readwrite**, nên hai tab không thể chen giữa. Giới hạn 8 bản tổng và 3 bản mỗi dự án chỉ chặn session mới: khi không còn chỗ an toàn, lần ghi bị từ chối (`capacity`/`project-capacity`), các bản đã lưu giữ nguyên và phiên khởi tạo vẫn ở trạng thái chưa lưu. Bản ghi `latest` của phiên bản cũ được chuyển vào khóa mới trong cùng transaction rồi xóa, không bị dọn để lấy chỗ; bản ghi của bản nháp trước đó (khóa không có `epoch`) vẫn đọc được và được tính vào giới hạn; `fonts` không bị chạm. `onversionchange` đóng kết nối và mở lại khi tab khác nâng cấp schema, `onblocked` trả lý do `blocked` để UI hướng dẫn đóng tab cũ; `BroadcastChannel` chỉ để làm mới danh sách, không phải điều kiện đúng đắn — trước khi đóng, controller đọc lại đúng bản ghi thay vì tin thông báo.

### 4.4 Chuẩn bị cập nhật Desktop

- Main nhận diện môi trường chạy (hệ điều hành, kiến trúc, hình thức cài đặt `installed`/`portable`/`unpackaged`, họ Linux từ `/etc/os-release` và Rosetta trên macOS) thành tập giá trị enum cố định không chứa đường dẫn, gửi kèm khả năng áp dụng gói nhẹ, lý do bộ cài là bắt buộc (Electron khác, gói nhẹ thiếu chữ ký hoặc không tương thích) và danh sách gói đã xác minh (sắp ưu tiên theo môi trường) cho renderer. Hộp thoại dùng dữ liệu này để hiển thị đúng một hành động chính: **Cập nhật và khởi động lại** khi có gói nhẹ đã xác minh, **Khởi động lại để cập nhật** khi gói đã tải xong, hoặc nút tải bộ cài phù hợp nhất khi buộc phải cài đầy đủ; gói đã tải xong không tự khởi động lại ở nhánh tải nền, tự tải khi khởi động hay **Tiếp tục tải trong nền**.
- Main dùng manager của mã đang chạy cho thao tác cập nhật, giữ nguyên quyền bật/tắt, runtime và phiên bản nền từ bootstrap đã cài. Callback xác nhận khởi động vẫn thuộc bootstrap.
- Mỗi lượt xác minh chữ ký có thứ tự riêng. Kết quả cũ trả về sau lượt mới giữ kết quả của chính nó và nhường quyền cập nhật danh sách gói cho lượt mới nhất.
- Main xác định gói theo tên tài sản của đúng release và hệ điều hành/kiến trúc. Gói cần URL GitHub đúng repo, kích thước và digest SHA-256 do API của release công bố. Tải streaming vào tệp `.part`, dùng HTTPS đã pin DNS, kiểm tra host chuyển hướng, rồi đổi tên sau khi xác minh. Renderer nhận tên và tiến độ, không nhận đường dẫn.
- `update-backup` dùng chung phiên ghi KTR1 và định dạng `.khungthoai`. Worker commit vào đích tạm. Main đọc lại kích thước và SHA-256 trước khi công bố snapshot `update-…`. Giữ 3 bản trước cập nhật mỗi dự án, độc lập với 10 mốc tự lưu thường. Danh sách phục hồi đọc được cả các mốc cũ và bản `.bak` cạnh tệp lưu tay.
- Renderer khóa thao tác trong lúc lưu và kiểm tra `{projectId, generation, revision}`. Main chỉ áp dụng gói nhỏ, quay về bản trước hoặc mở thư mục chứa bộ cài khi nhận ID của bản sao thuộc dự án đang hoạt động và đọc lại SHA-256 khớp bản đã ghi.
- Trên Windows/macOS/Linux (x64 và arm64), bootstrap trong gói cài đặt chọn mã ứng dụng và worker từ thư mục cập nhật riêng trong hồ sơ, sau khi kiểm tra tính toàn vẹn và phiên bản Electron. Tiến trình đặc quyền dùng mã nhúng. Cấu hình dự án, credential vault và OCR vẫn ở vị trí cũ.
- Main xác nhận bản thử sau khi renderer đã khởi tạo qua IPC tin cậy và worker trả lời `capabilities`. Bootstrap ghi trạng thái thử trước khi nạp mã. Nếu lỗi khởi động, lần khởi động kế tiếp chọn bản trước hoặc bản nhúng. Tệp bộ chọn được ghi nguyên tử. Mã đã áp dụng và một phiên bản trước được giữ để phục hồi. Renderer mở lại dự án bằng ID bản sao trước cập nhật sau khi quy trình kiểm tra khởi động hoàn tất. Main chỉ xóa yêu cầu phục hồi khi renderer xác nhận đã mở đúng ID bản sao. Lỗi đọc hoặc lỗi worker giữ yêu cầu để thử lại khi khởi động sau.

## 5. Ranh giới tin cậy IPC

Hai kênh `local-agent-scan` và `local-agent-reveal` đi qua `trusted()`. Main dò đúng tên `codex`, `claude` và `agy` trong `PATH` và các thư mục cài sẵn của hệ điều hành, kiểm tra tệp có thể chạy và giữ đường dẫn trong bộ nhớ main. Renderer chỉ nhận ID cố định và mã trạng thái. Hiện vị trí yêu cầu một ID đã tìm thấy và dùng trình quản lý tệp của hệ điều hành. Cơ chế này không thực thi lệnh, gọi API hoặc đọc thông tin đăng nhập. Điều kiện tích hợp của từng dịch vụ được nêu trong tài liệu chính thức. [Codex CLI](https://learn.chatgpt.com/docs/codex/cli) · [Claude Code Legal and Compliance](https://code.claude.com/docs/en/legal-and-compliance#can-customers-offer-claude-code-in-their-products) · [Antigravity Terms](https://antigravity.google/terms)

Mô tả theo hướng phòng thủ: mỗi hàng là một điểm mà dữ liệu vượt ranh giới, kèm kiểm soát thực tế trong mã.

| Ranh giới | Kiểm soát thực tế |
|---|---|
| Renderer → preload | `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, `webviewTag: false` ([desktop/main.cjs:62-68](../desktop/main.cjs)). `contextBridge` chỉ expose `khungThoaiDesktop` với hàm cố định; không lộ `ipcRenderer` thô ([desktop/preload.cjs](../desktop/preload.cjs)). |
| Preload → main (IPC) | Mọi handler `ipcMain.handle` đều bọc bởi `trusted()`: `event.sender === mainWindow.webContents`, `senderFrame` không có parent, và `senderFrame.url` (bỏ fragment) đúng bằng `app://khung-thoai/index.html`. Frame lạ nhận `{error: "Untrusted desktop frame."}` ([desktop/main.cjs:93-99](../desktop/main.cjs)). |
| Điều hướng & cửa sổ | `setWindowOpenHandler` deny, `will-navigate` prevent, `will-attach-webview` prevent; `did-start-navigation` chỉ dọn dẹp khi là main frame, **không** in-place và URL khác entry — chuyển giữa `#editor`/`#library` giữ nguyên TaskQueue và phiên file, còn điều hướng thật đóng queue, hủy phiên file và `cancelAll()` các lượt provider ([desktop/main.cjs](../desktop/main.cjs)). CSP chặt qua header trên scheme `app` ([desktop/main.cjs:13-21](../desktop/main.cjs)). |
| Static assets | `localFile()` chỉ phục vụ file nằm dưới `dist/` sau `path.resolve` + kiểm `path.relative` — chặn path traversal ([desktop/main.cjs:43-50](../desktop/main.cjs)). Quyền permission (camera, notification…) bị deny toàn bộ. |
| Renderer → native op | Allowlist cứng trong `khung-thoai:native`: `capabilities, mask, inpaint, content_aware_cleanup, seamless_clone, clean_raw, tone, wand, mask_adjust, preprocess, ocr, png, webtoon, qa_pixel_metrics, image_diff, region_analysis` — `redraw` đi kênh riêng `redraw-texture`, file ops không bao giờ lộ ra renderer ([desktop/main.cjs:100-105](../desktop/main.cjs)). |
| Renderer → kho khóa của OS | Chỉ ba kênh `credential-status`, `credential-save`, `credential-remove`; không có kênh đọc, liệt kê hay xuất. Scope được main suy ra từ cặp `provider`/`endpoint` do chính main canonical hóa (HTTPS, hoặc HTTP với loopback literal; từ chối userinfo/query/fragment), renderer chỉ nhận handle băm 31 ký tự. Mọi lỗi được thay bằng chuỗi cố định nên cause native, stack hay path không tới renderer ([desktop/credential-ipc.cjs](../desktop/credential-ipc.cjs)). Ciphertext nằm ở `userData/credentials/<handle>` (file 0600, thư mục 0700) và chỉ được coi là đã bảo vệ khi tag của safeStorage chứng minh provider của OS — `v10` DPAPI/Keychain, `v11` Secret Service, `v12` portal; tag lạ bị từ chối thay vì tin ([desktop/credential-store.cjs](../desktop/credential-store.cjs)). |
| Renderer → danh mục model | Hai kênh `config-read`/`config-write` sau `trusted()`; main đọc/ghi đúng một tệp cố định `userData/model-config.json` (tên tệp không do renderer chọn, ≤ 256 KiB, tệp tạm + `rename`, mode 0600). Renderer chỉ thấy chuỗi JSON và mã lỗi cố định (`MODEL_CONFIG_WRITE_FAILED`, `MODEL_CONFIG_TOO_LARGE`); tệp không chứa khóa API ([desktop/model-config.cjs](../desktop/model-config.cjs), [src/model-config.js](../src/model-config.js)). |
| Renderer → provider | `provider-request`, `provider-stream`, `provider-activate`, `provider-cancel` chỉ nhận `provider`, `operation`, `model`, `payload`, `endpoint` (chỉ với OpenAI-compatible) và `timeoutMs` đã kiểm biên. Main tự dựng URL từ scope canonical, đọc khóa từ kho, ghim đúng IP đã phân giải, áp hạn chót cho cả lượt, và redact mọi dạng phản chiếu của khóa (literal, base64, base64url, URL-encode) trước khi body tới renderer ([desktop/provider-transport.cjs](../desktop/provider-transport.cjs), [src/provider-bridge.js](../src/provider-bridge.js)). |
| Renderer → filesystem | Không có kênh trực tiếp. `project-*` channels nhận `id` phiên UUID; path chỉ đến từ `dialog.showOpenDialog/showSaveDialog`, `recovery.khungthoai` cố định, hoặc `RecoveryCatalog` dưới `userData`. `projectBegin` kiểm mode ở main và `ProjectFiles.begin` kiểm `validId(projectId)` ([desktop/main.cjs:115-119](../desktop/main.cjs), [desktop/project-files.cjs](../desktop/project-files.cjs)). |
| Main → worker C# | Spawn process con với `stdio: ["pipe","pipe","ignore"]`, args cố định `--rpc`, `windowsHide`, không shell; isolated task worker `detached` để kill cả process group ([desktop/worker.cjs:46-53](../desktop/worker.cjs), [desktop/native-worker.cjs:58](../desktop/native-worker.cjs)). Worker chỉ thấy bytes trên stdin — Các lệnh I/O dự án do `ProjectStorage` xử lý với đường dẫn do main cấp. OCR cũng có thể chạy Tesseract như tiến trình con. |
| Worker → filesystem | `ProjectStorage` chỉ thao tác trên `options.path`/`options.id` do main truyền; commit qua temp + move atomic cùng thư mục; reader mở `FileShare.ReadWrite \| Delete` để atomic replace không làm hỏng phiên đọc ([native/ProjectStorage.cs:29-35](../native/ProjectStorage.cs), [native/ProjectStorage.cs:113-121](../native/ProjectStorage.cs)). |
| Renderer → cập nhật | `check-update` và các kênh `update-*` đều sau `trusted()`; renderer chỉ nêu **tên tệp** đã nằm trong danh sách main tự kiểm, và chỉ tên đó mới tải được. Main ghim IP đã phân giải, chỉ theo redirect trên `release-assets.githubusercontent.com`/`objects.githubusercontent.com`, so `content-length` với kích thước asset, băm SHA-256 theo luồng và đối chiếu `digest` của GitHub trước khi công bố tệp. Payload phát hành được chuẩn hoá ở đúng một chỗ, dùng chung cho main và renderer: SemVer 2.0, allowlist host GitHub (không port/credential), `digest`, trần 40 tệp ([desktop/updater-core.mjs](../desktop/updater-core.mjs), [desktop/update-download.cjs](../desktop/update-download.cjs)). Gói nhẹ còn phải có chữ ký Ed25519 khớp khoá đã commit — thiếu chữ ký hoặc sai khoá thì chỉ còn gói cài đặt ([desktop/release-signature.cjs](../desktop/release-signature.cjs)). Dialog chỉ liệt kê bộ cài đặt và gói nhẹ đã qua kiểm, không liệt kê tệp `.sig`, `SHA256SUMS.txt` hay manifest ([desktop/updater-core.mjs](../desktop/updater-core.mjs)). |
| Mạng | `connect-src` giới hạn `self` + HTTPS + loopback; `web-search.cjs` cố định IP đã phân giải cho kết nối và giới hạn dữ liệu giải nén; `open-external` chỉ mở HTTPS public đã validate ([desktop/web-search.cjs](../desktop/web-search.cjs), [desktop/main.cjs:129-134](../desktop/main.cjs)). |

## 6. Phân định dữ liệu

| Loại | Nơi sở hữu | Định dạng / vòng đời |
|---|---|---|
| Dữ liệu dự án persist | File `.khungthoai` do `ProjectStorage` ghi atomic; nội dung do renderer dựng | Blob `KHUNGTHOAI\n` + uint32 độ dài manifest + JSON manifest ≤16 MiB (`version: 2`, thêm `version: 3` khi có bộ nhớ dịch, `version: 4` khi trang có layer stack riêng hoặc có quyết định QA, thêm `version: 5` khi có bố cục khung truyện, đọc được `version: 1`–`5`) + bytes ảnh từng trang; validate từng field ở `src/project.js`, sai cấu trúc → `invalidProject()`. Stack mặc định không được ghi xuống, nên dự án chưa đụng tới lớp vẫn mở được ở bản cũ; `locked` là field tuỳ chọn của bản ghi lớp v4 (chỉ ghi khi lớp đang khoá), nên bản cũ đọc tệp mới vẫn mở được và bỏ qua khoá. |
| Catalog & snapshot phục hồi | `RecoveryCatalog` trong main process sở hữu `userData/projects/<id>/` và `metadata.json` | Tối đa 10 snapshot `.khungthoai` mỗi `projectId` + bản legacy `recovery.khungthoai[.bak]`; path không bao giờ do renderer tự chọn. |
| Trạng thái phiên renderer | `EditHistory` (Undo/Redo ≤40) và DOM/canvas | Lịch sử chỉ sống trong bộ nhớ renderer; mỗi checkpoint có id, tên hành động, thời điểm và nhóm, nên panel lịch sử nhảy tới đúng mốc trước một hành động mà vẫn giữ được thứ tự redo (`Ctrl+Shift+H`). Tệp dự án lưu trạng thái chỉnh sửa hiện tại và `translationJob`; job đang chạy được lưu ở trạng thái chờ. Ảnh/File dùng chung tham chiếu, chỉ dữ liệu editable bị clone ([src/history.js](../src/history.js)). |
| Khóa API | `CredentialStore` trong main process, thư mục `userData/credentials/` | Ciphertext của `safeStorage` theo handle; plaintext chỉ sống trong biến cục bộ của main đúng lúc gọi provider, không cache lại. Cấu hình AI cũ được migrate một lần qua `migrateLegacyCredentials`: khóa chỉ bị xóa khỏi localStorage sau khi đã nằm trong kho, và giữ nguyên khi kho chưa mở (`MIGRATION_DEFERRED`) ([src/credential-settings.js](../src/credential-settings.js)). |
| Danh mục model & nhà cung cấp | `ModelConfigStore` trong main process, `userData/model-config.json`; bản Web dùng `localStorage` khoá `khung-thoai-model-config` | JSON version 1 (`providers[]` với `id`, `label`, `type`, `baseUrl`, `models`, `defaultModel`), tối đa 16 nhà cung cấp × 40 model, ≤ 256 KiB; validate tập trung ở [src/model-config.js](../src/model-config.js), mục hỏng bị loại riêng lẻ. Đây là **danh mục**, không phải lựa chọn đang chạy: lựa chọn vẫn nằm ở các ô cài đặt mà Dịch và Agent cùng đọc. Tệp không chứa khóa API. |
| Fallback trình duyệt | IndexedDB (`src/web-storage.js`) + Canvas/JSZip/inpaint JS | Cùng nhịp autosave 20s; không có worker C#, không có filesystem — `desktop` là `undefined` nên mọi nhánh `desktop?.` tự tắt. Store `snapshots` chứa cặp bản ghi blob + meta theo khóa `snapshot:`/`meta:` (schema 2, dùng chung DB v2 nên không cần nâng cấp khi migrate `latest`). Mỗi page instance một slot, thay slot của chính nó; giới hạn 8 bản tổng và 3 bản/dự án chỉ từ chối session mới, không dọn bản của session khác. |

## 7. Checklist thêm một operation

Tổng hợp từ [Extending the worker](../native/README.md#extending-the-worker) và các điểm đăng ký thực tế trong mã. Giả sử operation mới tên `dichVuX`.

1. **Quyết định phạm vi quyền.** Operation có chạm filesystem không? Không → có thể thêm vào allowlist sau khi kiểm tra phạm vi quyền. Có → bắt buộc đi qua `ProjectFiles`/`ProjectStorage`, renderer chỉ thấy `project-*` channels và handle UUID — không thêm vào allowlist `khung-thoai:native`.
2. **Cài đặt C# trong file riêng** (ví dụ `native/DichVuX.cs`): hàm nhận `(JsonObject options, byte[] data)` và trả `(JsonObject metadata, byte[] bytes)`; validate `options` (dimension ảnh qua `NativeImaging.Dimensions`, enum, range); gọi `NativeProgress.Emit` nếu chạy lâu; ném exception cho lỗi operation — `NativeRpc` tự gói `ok:false`.
3. **Đăng ký dispatch** trong `NativeRpc.Run` ([native/NativeRpc.cs:65-77](../native/NativeRpc.cs)): thêm `"dichVuX" => DichVuX.Execute(options, data)` vào switch. Operation file thì thêm `case` trong `ProjectStorage.Execute` thay vì switch chính.
4. **Khai báo capability**: thêm category vào mảng `operations` trong `LocalOcr.Capabilities` ([native/LocalOcr.cs:43-66](../native/LocalOcr.cs)) nếu renderer cần phát hiện qua `nativeCapabilities()`; `operations` và `operationVersions` sinh từ `NativeRpc.Operations`, nên thêm operation không đổi `ProtocolVersion` trừ khi đổi framing.
5. **Expose qua main process**: thêm `"dichVuX"` vào allowlist ở `handle("khung-thoai:native")` ([desktop/main.cjs:102](../desktop/main.cjs)). Nếu operation dài, đưa vào nhóm `["ocr","preprocess","png"]` để renderer truyền `taskId` chạy trên worker isolated.
6. **Gọi từ renderer** qua `src/native.js`: `desktop.native("dichVuX", options, data)` cho tác vụ ngắn, `runNativeTask(...)` khi cần hàng đợi/tiến độ/hủy. Không truyền path, handle hay URL file.
7. **Giữ giao thức**: metadata request vẫn `{version, operation, options, protocol: {min, max}}`; payload ≤512 MiB, JSON ≤4 MiB; không thêm field bắt buộc phá tương thích; chỉ bump dải protocol khi đổi framing.
8. **Test theo native/README**: error recovery (operation lỗi không làm mất đồng bộ stream), biên (0/512 MiB, ảnh méo), alpha compositing nếu liên quan pixel, và cancellation nếu đi qua TaskQueue — xem `test/native-framing.test.js`, `test/task-queue.test.js`, `test/recovery-catalog.test.js`.
9. **Cập nhật tài liệu**: thêm operation vào danh sách protocol trong `native/README.md` và sơ đồ §1 của tài liệu này nếu thêm vai trò worker/kênh IPC mới.

Các operation pixel `tone`, `wand`, `mask_adjust` áp dụng checklist này: kernel nằm ở `native/PageTone.cs`, `native/MaskFilters.cs` và `NativeImaging.Mask`, được đăng ký trong dispatch/operations và allowlist sau `trusted()`. Chỉ nhận option và RGBA, không có path/handle. `test/native-filters.test.js` kiểm biên, alpha, stream phục hồi và parity; native/README mô tả tham số. `spatial_filter` và `bubbles` cũng theo checklist này: implementation riêng, đăng ký `NativeRpc.Operations`/dispatch, allowlist sau `trusted()`, test parity/bounds/khôi phục stream trong `test/native-tools.test.js`, và smoke UI Desktop có xác nhận native trả thành công. `clean_raw` chỉ thêm option/metadata median tương thích ngược; không bump protocol.

Operation `scan_geometry` đã được nối vào capability và allowlist IPC ảnh. Đầu vào chỉ là RGBA và tùy chọn tọa độ/kích thước đã giới hạn, đầu ra là RGBA. Bộ test xác minh kernel JavaScript/C# cho cùng kết quả, từ chối góc giao nhau/kích thước lỗi và thao tác Desktop thực sự gọi worker. KTR1 giữ nguyên framing và version.

Capability `zipProfileEntry` nhận diện nhóm thao tác file `zipProfileBegin` / `zipProfileEntry`. Dispatch nằm ở `ProjectStorage`, sau `project-*` tin cậy và allowlist `profile-zip` trong main, giữ nguyên KTR1. Kiểm thử đối chiếu bytes ZIP sau giải nén, thứ tự, ngày cố định và việc bảo toàn tệp đích khi manifest sai hoặc ghi lỗi.

Operation `webtoon` (`native/WebtoonImaging.cs`) thuần xử lý ảnh/PNG trong bộ nhớ, không đụng filesystem, nằm trong `NativeRpc.Operations` và allowlist `khung-thoai:native` sau `trusted()`, giữ nguyên KTR1. `test/native-webtoon.test.js` và `test/webtoon.test.js` kiểm tra đối chiếu pixel/PNG không vết nối giữa stream theo dải và một lượt, đối chiếu `find_cuts`, giới hạn phiên, phục hồi lỗi stream và fallback về Canvas; `scripts/desktop-smoke.mjs` xác nhận cả ghép dọc lẫn cắt thông minh trên Electron đều gọi worker C#.

Ba operation phân tích ảnh thế hệ mới — `qa_pixel_metrics` (`native/QaMetrics.cs`), `image_diff` (`native/ImageDiff.cs`), và `region_analysis` (`native/RegionAnalysis.cs`) — đều tuân thủ checklist §7: thuần tính toán RGBA trong bộ nhớ (không chạm filesystem), đăng ký trong `NativeRpc.Operations`/dispatch và allowlist `khung-thoai:native` sau `trusted()`, giữ nguyên framing KTR1 v1. `test/native-nextgen.test.js` kiểm chứng đối chiếu từng bit với cài đặt JS (`src/qa-metrics.js`, `src/image-diff.js`, `src/region-analysis.js`), phục hồi lỗi stream và biên kích thước; `scripts/nextgen-perf.mjs` đo thời gian đầu-cuối để hiệu chuẩn ngưỡng định tuyến (giữ batch ROI nhỏ ở JS/Worker, đưa `region_analysis` và `image_diff` qua C#).

## 8. Walkthrough (docs-only): operation giả định `inkBounds`

Ví dụ minh họa checklist trên với một operation **không đụng filesystem**: nhận RGBA + options, trả JSON các bounding box vùng mực, payload rỗng. Không có mã nào được thêm — walkthrough này chỉ đối chiếu từng bước với mã hiện tại.

| Bước | Việc sẽ làm | Đối chiếu mã hiện tại |
|---|---|---|
| 1. Phạm vi | `inkBounds` thuần tính toán → có thể được expose renderer sau khi kiểm tra phạm vi quyền; không đụng `ProjectFiles`. | Renderer đã gọi op pixel trực tiếp qua `desktop.native` ([src/retouch.js:321](../src/retouch.js)); file op mới là thứ bị cấm ([desktop/main.cjs:102](../desktop/main.cjs)). |
| 2. C# | `native/InkBounds.cs` mới; `Execute(options, data)` validate `width/height` qua `NativeImaging.Dimensions`, duyệt pixel tìm bounding box, trả `(JsonObject{boxes:[...]}, [])`. | Dispatch bọc kết quả `NativeImaging.Mask` thành `(JsonObject, byte[])` tại [native/NativeRpc.cs:41](../native/NativeRpc.cs); lỗi ném `InvalidDataException` như `Redraw` ở [native/NativeRpc.cs:79-84](../native/NativeRpc.cs). |
| 3. Dispatch | Thêm `"inkBounds" => InkBounds.Execute(options, data)` vào switch trước nhánh `_ => storage.Execute(...)`. | Switch tại [native/NativeRpc.cs:65-77](../native/NativeRpc.cs); op lạ hiện rơi vào storage và trả `Unknown native operation`. |
| 4. Capability | Thêm `"inkBounds"` vào `NativeRpc.Operations`; dải protocol giữ nguyên. | [native/LocalOcr.cs:43-66](../native/LocalOcr.cs); renderer đọc qua `nativeCapabilities()` ở [src/native.js:86-90](../src/native.js). |
| 5. Main | Thêm `"inkBounds"` vào mảng allowlist; nếu tính cả chương thì đưa vào nhóm task để có `taskId`. | Allowlist [desktop/main.cjs:102](../desktop/main.cjs); nhóm task `["ocr","preprocess","png"]` cùng dòng; `tasks.submit` validate id qua regex ở [desktop/task-queue.cjs:11](../desktop/task-queue.cjs). |
| 6. Renderer | Gọi `desktop.native("inkBounds", {width,height}, pixels)` hoặc `runNativeTask` nếu qua queue; vẽ kết quả lên canvas như `runNativeTask("png", …)` ở [src/canvas.js:463-465](../src/canvas.js). | Reply `{result, data}` được `preload` mở gói `{value}`/`{error}` ([desktop/preload.cjs:3-7](../desktop/preload.cjs)). |
| 7. Giao thức | Request `{version:1, operation:"inkBounds", options, protocol:{min:1,max:1}}` + payload RGBA; reply mang `protocolVersion`/`minProtocol`/`maxProtocol` = 1 cùng `ok:true, boxes:[…]` payload rỗng; lỗi → `ok:false`. Không bump dải protocol. | Khung và giới hạn ở §2; `NativeProgress.Emit` chỉ cần nếu op phát progress frame ([native/NativeProgress.cs](../native/NativeProgress.cs)). |
| 8. Test | Case mới trong `test/native-framing.test.js` style (reply `ok:true` metadata-only) + test operation trong `test/` Node runner; case hủy nếu qua TaskQueue. | `CASE_BUDGET`/seeded generator tại [test/native-framing.test.js](../test/native-framing.test.js); queue tests ở `test/task-queue.test.js`. |
| 9. Docs | Thêm bullet `inkBounds` vào protocol list trong `native/README.md`; sơ đồ §1 đã đủ vì không thêm vai trò/kênh mới. | Danh sách protocol [native/README.md:21-29](../native/README.md). |

Kết quả mong đợi nếu triển khai thật: renderer gọi `inkBounds` → main kiểm `trusted()` + allowlist → `imageWorker.call` (hoặc `TaskQueue` nếu truyền `taskId`) → frame KTR1 → C# dispatch → reply metadata-only → JS resolve `{result:{version:1, ok:true, boxes}, data:empty}` — không chạm `ProjectFiles`, không path nào lộ ra renderer.

`rank_filter` follows the operation checklist in §7. `RankFilter.Execute` validates dimensions and bounded rank options; `NativeRpc.Operations`/dispatch and the trusted renderer allowlist expose only RGBA processing. The existing raw median wrapper shares the kernel. `processImagePixels` normalizes JS options and selects native at 65,536 pixels for rank/despeckle, with preference-aware Worker fallback. Kernel parity, RPC error recovery and packaged IPC are covered by native rank tests and desktop smoke.

## 9. Hoàn tác refactor Agent Harness

Để hoàn tác toàn bộ refactor trên `main`, lấy SHA của squash commit từ PR #258. Tạo nhánh từ `main`
mới nhất, dùng `git revert` với đúng SHA đó, xử lý xung đột với các thay đổi về sau nếu có, rồi chạy
CI qua một PR hoàn tác. [PR #258](https://github.com/wiothemilo-lang/Nixio/pull/258)

Hoàn tác toàn bộ cũng gỡ các bản sửa định danh hội thoại và chặn thao tác duyệt chéo dự án. Nếu sự cố
chỉ nằm ở một phần giao diện, dùng diff của PR để sửa phần đó và giữ các kiểm tra về hội thoại, từ
chối đề xuất và đổi dự án. Bản trước refactor vẫn đọc được dữ liệu hội thoại đã lưu theo quy tắc
tương thích trong [hợp đồng Agent](agent-contracts.md#2-run-identity-captured-on-send-pinned-for-the-whole-run).
