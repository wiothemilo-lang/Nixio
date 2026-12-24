![Biểu tượng Nixio](public/assets/nixio-icon.png)

# Nixio

Công cụ biên tập, xóa chữ (redraw), OCR, dịch thuật và dàn thoại truyện tranh/manga chạy trên **trình duyệt Web** và **ứng dụng Desktop (Electron + lõi xử lý ảnh C#/.NET 10 tự chứa)**.

Nixio là dự án độc lập, lấy cảm hứng từ Lilyzono; workspace theo hướng IDE lấy cảm hứng từ Cursor, Agent Harness v3 phát triển từ ý tưởng DeepSeek Harness, còn một số thuật toán ảnh được triển khai clean-room theo hướng tiếp cận của PhotoCraft và các công trình được dẫn trong mã. Đây là các thành phần tích hợp trong Nixio, không phải ba ứng dụng hay một PhotoCraft SDK được nhúng. Lõi phục hồi kết cấu dùng **Multi-Scale PatchMatch** nhận biết cấu trúc nét, **SIMD `Vector<float>`** và **Poisson Seamless Blending** đa luồng; **Trợ lý AI Agent Harness v3** được tối ưu từ ý tưởng của DeepSeek Harness. Bản hiện tại trên `main` bổ sung bộ nhớ dịch, dịch tăng dần, QA triage, mẫu dự án, hồ sơ xuất theo nền tảng, kế toán token/chi phí, kho khóa hệ điều hành và giao diện vi/en/ja. Xem thêm [DESIGN.md](DESIGN.md), [docs/architecture.md](docs/architecture.md) (kiến trúc RPC, máy trạng thái, ranh giới tin cậy IPC), [docs/i18n.md](docs/i18n.md) (catalogue giao diện, thêm ngôn ngữ) và [native/README.md](native/README.md).

---

## Bắt đầu với trang truyện đầu tiên

Chọn **Bắt đầu hướng dẫn** hoặc **Thử với truyện mẫu** ở màn hình chào. Bạn có thể dàn chữ, rà lỗi và xuất PNG trên hai trang mẫu ngoại tuyến, hoặc chọn hướng dẫn dùng ảnh của bạn trong **Trung tâm học tập**. Không cần tài khoản hay khóa API để làm các bước đó.

- [Bắt đầu nhanh](docs/getting-started.md): thực hành, dùng ảnh của bạn, tiếp tục hoặc tắt hướng dẫn.
- [Trung tâm học tập và hướng dẫn đóng góp](docs/onboarding.md): nội dung, giới hạn và cách thêm bước hướng dẫn.

## Tính năng chính

| Nhóm | Bản Web | Bản Desktop (Electron + C#/.NET 10) |
|---|---|---|
| [Sản xuất chương](#sản-xuất-chương) | Quy trình theo trang, duyệt nguồn, dịch tăng dần, xuất ZIP | Có thêm OCR cục bộ khi đã cài Tesseract và ngôn ngữ |
| Bộ truyện và tính nhất quán | Hồ sơ cục bộ, nhân vật, từ đã duyệt, gợi ý theo cặp ngôn ngữ | Có |
| Đồng bộ thoại | JSON/CSV, so sánh ba phiên bản, duyệt và hoàn tác cả lượt | Có |
| Soát trang | Ảnh thu nhỏ, dấu lỗi, duyệt kết quả và báo cáo JSON | Có |
| Bàn giao | ZIP kèm dự án, bảng thoại, tổng hợp QA và lựa chọn phông OFL | Có |
| **Giao diện Pro Workstation** (Light/Dark Mode trung tính phong cách Figma/Clip Studio, **Thanh công cụ dọc 44px** với 11 icon SVG nét mảnh, bàn vẽ lưới chấm tối đa diện tích, Inspector thu gọn dạng Accordion), biên tập khung thoại, co giãn 8 tay cầm (kể cả khung xoay), xoay theo nấc 15°, chọn nhiều khung & căn hàng 6 hướng / chia đều khoảng cách, hút lưới tự động, **Chấm bong bóng tự động** (`bubble`) & **Quét toàn bộ bong bóng trên trang**, **Ghép & Cắt Webtoon thông minh** (dọc khoảng trống không đứt tranh), zoom 25%–400%, kéo bàn vẽ, so sánh gốc (`\`) & **Thanh kéo so sánh gốc Before/After (`Shift + \`)** | Có | Có |
| Dàn chữ nâng cao (viền chữ `stroke`, đổ bóng `shadow`, đậm/nghiêng/IN HOA/chữ dọc, **dàn chữ ôm bong bóng bầu dục**, **uốn chữ SFX** vòng cung/lượn sóng, giãn dòng `0.8–2.2`, hình nền chữ nhật/bầu dục/bo góc, **bong bóng thoại/suy nghĩ/hét kèm đuôi chỉnh được** (kéo tay cầm, phím mũi tên hoặc nút hướng), **4 font lettering đóng gói sẵn hỗ trợ tiếng Việt** (Baloo 2, Patrick Hand, Mali, Be Vietnam Pro) cộng 4 font hệ thống, tự khớp cỡ chữ cho khung/trang, **ngắt dòng giữ nguyên dấu ghép Unicode và emoji** (ngang/dọc/SFX), **Bộ Mẫu dàn chữ toàn cục + Xuất/Nhập JSON**, nạp & tự lưu font `.ttf`/`.otf`/`.woff`/`.woff2` vào IndexedDB) | Có | Có |
| Cọ retouch thủ công (Hút màu, Cọ vẽ che chữ, Cọ sao chép nền Clone Stamp có **Hòa biên Poisson Seamless**, **Cọ tẩy chữ thông minh Inpaint**, **Cọ tẩy nét redraw**, **Xem trước Xử lý Raw 60fps** & **Làm sạch ảnh Raw từng trang / cả chương**, hoàn tác nét cọ gần nhất, cache offscreen) & mặt nạ vùng xóa cửa sổ trượt, **Đũa thần chọn vùng cùng màu** (dung sai, liền kề, khử răng cưa), **Làm mềm biên vùng xóa (feather Gauss)**, **Khử lốm đốm median** trong Làm sạch raw | Có (Inpaint JS; Raw, median, feather và đũa thần dùng **Web Worker**) | Có (**Inpaint C# Multi-Scale Gradient-Aware SIMD PatchMatch + Poisson Seamless Clone/Blend**, **Làm sạch ảnh raw + median C# đa luồng**, feather và đũa thần C#) |
| Xóa chữ tự động (Redraw) | Nền giấy sáng trơn và **Nền tranh phức tạp** trong Worker, bảo vệ nét vẽ cắt biên; cọ Inpaint JS | Nền trơn, nền chuyển sắc, screentone lặp (chu kỳ ≤ 32 px, kể cả screentone chuyển sáng), **Auto Content-Aware Cleanup (PatchMatch C#)** chọn trực tiếp trên từng khung, bảo vệ nét vẽ cắt biên + Cọ Inpaint/Clone C# |
| **Tự làm truyện** từ trang trắng, mẫu hai hoặc bốn khung hay Webtoon ba khung, kéo thả khung và ảnh. **Cắt và nắn trang** với xoay 90°, cân theo đường kẻ và phối cảnh bốn góc. **Chỉnh tông ảnh** với Levels/Gamma, Curves ba điểm, Posterize, sáng–tương phản, ngưỡng đen trắng thủ công/tự động Otsu, tương phản tự động, thang xám, đảo màu, **tăng nét Unsharp** và **ngưỡng thích ứng Sauvola**; xem trước và áp dụng cho các trang đã chọn với tiến độ, dừng và Undo chung | Có (Worker cho ảnh đầy đủ) | Có (C# tự động, Worker dự phòng) |
| Dịch & ghép kịch bản bằng **Gemini API**, **OpenAI-compatible / Local LLM** (Ollama, LM Studio, Hy-MT2, OpenRouter, hoặc model riêng khai báo bằng JSON kiểu `opencode.json`), **Anthropic API (Claude)** hoặc **gói ChatGPT** (đăng nhập, chỉ Desktop) — xem [docs/providers.md](docs/providers.md) — có **tự thử lại (`withLlmRetry`)** + **Dịch các khung chữ đang có** (không cần model Vision) | Có | Có (cho phép kết nối HTTPS và HTTP loopback `localhost`/`127.0.0.1`) |
| **Trợ lý AI · Agent Harness v3** (**AI Vision `inspect_page_image` / `inspect_region` / `compare_page_versions`** soi trực tiếp ảnh đa phương thức Gemini/OpenAI/Anthropic, **Glossary & QA Linter 0-token `lint_chapter_qa` / `inspect_qa_findings` / `inspect_fonts` / `detect_layout_collisions` / `inspect_cleanup_quality`**, **18 công cụ sản xuất & sáng tạo thế hệ mới** như `inspect_chapter_readiness`, `plan_export_dry_run`, `propose_lettering_variants`, `propose_layout_scenario`, `stage_variant_selection`, `inspect_accessibility_proof`, **SSE Token & Reasoning Streaming gom theo khung hình rAF**, **Markdown an toàn không dùng `innerHTML` kèm chép mã / sao chép / sửa & gửi lại / thu gọn**, **Timeline công cụ có cấu trúc kèm nhảy khung & gom bước đọc**, **Bộ chọn model có tìm kiếm + mức suy luận theo khả năng model**, **Quản lý công cụ Agent + Giới hạn bước tùy cấu hình (Gọn/Cân bằng/Kỹ lưỡng, trần cứng 24/100) + Tiếp tục tác vụ an toàn**, **System prompt phân lớp có phiên bản/mã băm + cô lập dữ liệu không đáng tin**, **Đo ngân sách ngữ cảnh thực tế `Context Budget Meter` có phân rã từng phần**, **Gom 1 mốc Undo + Thẻ duyệt phân loại theo trang & danh mục**, `<system-reminder>`, **16 Hồ sơ kỹ năng**, thẻ hỏi `ask_user`, duyệt thao tác hàng loạt & **Web-Taint Write Gate**, Todo, **Plan Mode**, **22 lệnh nhanh có gợi ý tự động** (`/preflight`, `/readiness`, `/lab`, `/rhythm`, `/rehearse`, `/engine`, `/qc`, `/layout`, `/fonts`, `/continuity`, `/cleanup`, `/plan`, `/autofit`, `/letter`, `/compact ai`…), chống lặp công cụ & chống trùng mã gọi (`TOOL_DUPLICATE_CALL_ID`), tự thử lại 429/503, lưu lịch sử chat theo dự án, **Web Search**, **Ghi & phát lại lượt chạy (`/replay`)**, **Kế toán token/chi phí kèm hạn mức**, **registry nhà cung cấp/công cụ** & **75 công cụ**, **bộ đánh giá offline 35 kịch bản (`npm run eval:agent`)**, **tự phục hồi khi tràn ngữ cảnh**, **kiểm tra schema chặt (`BAD_ARGS`)**, **tràn kết quả lớn sang kho `recall_output`**, **phát hiện vòng lặp A/B/C & dừng `stalled`**) | Có (Wikipedia CORS / Tavily / SearXNG) | Có (DuckDuckGo + Jisho + Wikipedia miễn phí qua IPC **pin IP DNS chống SSRF/DNS Rebinding**, **kho khóa `safeStorage` + transport provider ở main process**, hoặc Tavily / SearXNG) |
| **Sản xuất chương & Xưởng sáng tạo cục bộ** (Trong **Tệp → Sản xuất chương** và Bảng lệnh `Ctrl+Shift+P`: tab **Sẵn sàng & Hệ thống** với bảng sẵn sàng blocker/cảnh báo/chưa đo, nhảy tới mục chưa xong kế tiếp, toàn vẹn ảnh nguồn, dự toán xuất bản không ghi tệp, ngân sách tài nguyên cục bộ & xóa bộ nhớ đệm tái tạo được, gói chẩn đoán JSON đã ẩn bí mật; tab **Xưởng sáng tạo** với dàn chữ A/B Lab 1 mốc Undo, bản đồ nhịp đọc Webtoon, giọng thoại/SFX/đuôi bong bóng v6, bản mẫu kiểu chữ, sandbox 3 kịch bản bố cục, soát đọc di động/WCAG + xuất phụ lục Alt-Text, lớp phủ phổ xóa chữ không lưu vào tệp xuất và chạy thử dòng thời gian quy trình) | Có | Có (tăng tốc C# cho `region_analysis`, `image_diff`, `qa_pixel_metrics`) |
| **Bộ nhớ dịch & dịch tăng dần**: cặp đã dịch lưu theo văn bản nguồn + cặp ngôn ngữ + phiên bản glossary + trang/kiểu khung; khớp `exact` và `near` (bỏ dấu tiếng Việt, ngưỡng 0.8), **chỉ cặp đã duyệt** mới tự áp, cặp do máy dịch chỉ được gợi ý; mỗi khung có dấu vân tay đầu vào nên lần dịch sau chỉ gửi khung đã cũ và **Tiếp tục dịch** bỏ qua trang đã xong | Có | Có |
| **QA Triage & Style guide**: finding có mã ổn định, bảng lọc theo trạng thái (`open`/`accepted`/`ignored`/`fixed`/`false-positive`), mức độ, trang, loại; quyết định lưu vào dự án nên không "dính" sang khung khác sau khi sửa; style guide theo dự án (xưng hô, đại từ, quy ước) + công cụ `check_style_guide` | Có | Có |
| **Mẫu dự án**: 4 mẫu dựng sẵn (Manga trắng đen Nhật→Việt, Manhwa Hàn→Anh, 4-koma, Webtoon dọc) và tối đa 40 mẫu người dùng (hướng đọc, ngôn ngữ, ghi chú dịch, glossary, mẫu dàn chữ, font, định dạng xuất), xuất/nhập JSON dùng chung | Có | Có |
| **Danh mục model & nhà cung cấp tùy chỉnh** (`model-config.json`, kiểu `opencode.json`): thêm bao nhiêu endpoint/model tùy ý (tối đa 16 nhà cung cấp, 40 model mỗi nhà cung cấp), sửa trong Cài đặt hoặc sửa tay tệp JSON, **áp dụng chung cho Dịch lẫn Trợ lý AI**, ô chọn model của Agent liệt kê đúng model của endpoint đang chọn; khóa API vẫn ở kho hệ điều hành nên tệp chia sẻ được | Có (`localStorage` + nhập/xuất JSON) | Có (tệp trong `userData`, đọc/ghi ở main process) |
| **Lớp & chọn nhiều trang**: stack lớp thật của từng trang (`Nền đã xoá chữ` → `Cọ vẽ tay` → `Lớp chữ`, tối đa 24; bật/tắt, độ đục, đổi tên, đổi thứ tự, khoá/mở khoá, nhân bản lớp cọ, xoá, chuyển từng nét cọ giữa các lớp) và thanh thao tác hàng loạt cho trang đã chọn (dịch, nhân bản, di chuyển, xuất ZIP, xoá) | Có | Có |
| **Hồ sơ xuất theo nền tảng**: 5 hồ sơ (Bản gốc, NAVER WEBTOON, KakaoPage, Tapas, WEBTOON Canvas) quy định khổ, chiều cao mảnh, lề an toàn, định dạng/chất lượng, cách đặt tên và metadata `manifest.json`; ZIP **tất định trong từng đường xuất** | Có (JSZip) | Có (worker C# ghi từng mảnh xuống đĩa) |
| **Kế toán token & chi phí**: ghi token thật từ API (kèm ước lượng khi thiếu), bảng giá USD/1M token do người dùng tự nhập, tổng theo model/phiên/trang, cảnh báo theo % hạn mức và **chặn gọi khi vượt hạn mức** | Có | Có |
| **Thư viện chương** tìm và đề xuất truyện raw từ danh mục trực tuyến được phép, xem trước, nhập ảnh theo thứ tự hoặc tải ZIP | Có | Có |
| **Workspace IDE**: canvas trung tâm, thanh hoạt động, explorer/lớp, tab trang, panel dưới và Agent dock có thể thu gọn/đổi kích thước; bảng lệnh tìm kiếm không dấu; giao diện Tối/Sáng/Hệ thống | Có | Có |
| **Cửa sổ Cài đặt**: 5 nhóm Chung / Biên tập / Xử lý ảnh / AI / Giới thiệu, tìm kiếm xuyên nhóm, `Ctrl/Cmd+,`; cá nhân hóa cỡ giao diện, nền bàn vẽ, cỡ cọ, zoom, engine và dò bong bóng | Có | Có |
| **Đa ngôn ngữ & trợ năng**: giao diện `vi`/`en`/`ja` đổi ngay không tải lại (1989 khoá, dự phòng tiếng Việt), ngày giờ theo locale; live region cho trạng thái, tên nút/ô nhập cho trình đọc màn hình và focus ring rõ ràng | Có | Có |
| **Kiểm tra cập nhật & Trung tâm Thông báo** (kiểm tra GitHub Releases theo SemVer 2.0, tự nhận diện hệ thống và đề xuất gói cập nhật phù hợp — gói nhẹ `.nxupdate` hoặc `.deb`/`.rpm`/`.tar.gz`/`.exe`/`.zip`/`.dmg`, ghi chú phát hành, bỏ qua phiên bản; toast có nút 1 chạm cho tràn chữ / nhắc lưu / hoàn tác AI / trạng thái mạng) | Có (lọc và ưu tiên gói khớp trình duyệt/HĐH) | Có (một nút cập nhật và khởi động lại, tải nền không tự khởi động lại, tùy chọn tự tải bản nhẹ tương thích, quay lui khi khởi động lỗi) |
| OCR cục bộ offline (Tesseract, tiền xử lý phóng lớn/giảm nhiễu/xoay 0–270°, chữ dọc Nhật `jpn_vert`, gom dòng & cửa sổ duyệt kết quả có độ tin cậy) | — | Có |
| Tìm & thay thế toàn chương, xuất kịch bản (`TXT` / `CSV` / `JSON`), **Glossary & QA Linter 0-token** + rà trước khi xuất (**Export Preflight**, gồm kiểm tra font dự phòng theo trang chọn và lưu ý font cho PSD lớp chữ) | Có | Có |
| Lưu / mở dự án `.khungthoai` v1–v6 (v3: bộ nhớ dịch + mẫu; v4: lớp & quyết định QA; v5: khung truyện chỉnh sửa được; v6: nền và đuôi bong bóng) & tự lưu phục hồi | Tự lưu IndexedDB mỗi 20 giây & khi ẩn tab, mỗi tab/page instance một slot (không dọn bản của tab khác), chọn rõ bản để khôi phục | Dự án gần đây + tối đa 10 mốc tự lưu theo từng dự án, giữ bản `.bak`, tự lưu khi đóng app và bản lưu trình duyệt dự phòng khi worker C# chưa sẵn sàng |
| Nhập PSD (`.psd`, RGB/xám 8-bit, ≤ 28 MP): lớp ảnh hiện ghép thành ảnh trang khi chúng đơn giản, lớp chữ hiện thành khung thoại chỉnh sửa được | Có | Có |
| Xuất tệp | PNG, PSD lớp chữ (kèm Photoshop Layer Style `stroke`/`dropShadow`), PSD lớp ảnh, ZIP theo hồ sơ nền tảng (chia mảnh + `manifest.json`) | Như Web + dựng trang và mã hóa PNG trực tiếp bằng C# kèm bảng Tác vụ tiến độ & Hủy |

---

## Sản xuất chương

Mở **Tệp → Sản xuất chương**. Với một chương đã có lời dịch, hãy thử **Dàn thoại ngoại tuyến** để đặt lời và kiểm tra bố cục trước khi xuất. Giữ riêng ảnh quét gốc nếu dùng bước làm sạch ảnh. Lưu dự án trước lần trao đổi đầu tiên để giữ mã trang và mã thoại khi mở lại.

1. **Quy trình** có sáu mẫu. Chọn mẫu, bật các bước cần chạy, đặt giới hạn rồi nhấn **Bắt đầu**. Dùng **Nhân bản**, sửa tên rồi **Lưu** để tạo mẫu riêng. Có thể nhập và xuất cấu hình JSON. **Máy cấu hình thấp** đặt một trang và một tác vụ ảnh mỗi lần, với ngân sách ảnh ước tính 160 MiB. Dịch cần duyệt nguồn và xác nhận từng yêu cầu có phí. Token và chi phí là ngưỡng dừng trước lượt kế tiếp. Một lượt có thể vượt ngưỡng. Khi Gemini Auto gặp lỗi cho phép đổi mô hình, lượt thử lại tiếp theo sẽ yêu cầu xác nhận trước khi dùng mô hình kế tiếp.
2. **Hủy** giữ các thay đổi đã áp dụng và xóa mốc tiến độ. Sau đó cần bắt đầu quy trình mới. Để tiếp tục về sau, chọn **Tạm dừng**, đợi đến khi quy trình dừng ở ranh giới an toàn, lưu chương rồi mở lại trên cùng thiết bị và chọn **Khôi phục quy trình**. Kiểm tra bước hiện tại và chi phí trước khi tiếp tục. Nếu dấu kiểm tra khác, hãy mở đúng bản đã lưu hoặc bắt đầu quy trình mới. Mốc tiến độ trong bộ nhớ cục bộ không thay thế tệp dự án hoặc bản tự lưu.
3. Trong **Bộ truyện**, nhập cặp ngôn ngữ khớp với chương, tên, bí danh cách nhau bằng dấu phẩy và thuật ngữ dạng `gốc = đích`. Chọn **Lưu và liên kết chương** cho từng chương. Gợi ý chưa duyệt được loại khỏi ngữ cảnh. Khi dịch hoặc dùng trợ lý, nhà cung cấp có thể nhận các mục khớp cùng trích đoạn ghi chú và tóm tắt. Dùng **Rà tính nhất quán** để xem từ khớp, quyết định cách xử lý hoặc mở khung cần sửa. Gỡ liên kết giữ lại hồ sơ dùng chung. Khi mở một tệp có mã chương đã liên kết, chỉ xác nhận nếu bạn tin tệp đó. Từ chối sẽ mở bản sao độc lập. Khi hồ sơ hoặc ngữ cảnh nhân vật thay đổi, hãy duyệt lại các gợi ý từ bộ nhớ dịch.
4. Trong **Đồng bộ thoại**, xuất JSON để dịch giả sửa `text`, `speaker`, `status` và `notes`. Giữ nguyên mã, nguồn, bản gốc và dấu phiên bản. CSV dùng đúng tiêu đề và thứ tự cột khi xuất. Trình bảng tính có thể đổi dấu nháy, xuống dòng hoặc kiểu dữ liệu. Khi nhập lại, so sánh hai cột, chọn bản gửi tới, giữ bản hiện tại hoặc sửa tay. **Nhận thay đổi không xung đột** chỉ chọn dòng chỉ sửa ở phía gửi. **Áp dụng** ghi các lựa chọn trong một lượt hoàn tác. Dòng thiếu mã hoặc có mã trùng cần đối chiếu thủ công.
5. **Soát trang** cho phép lọc trang, mức độ, đánh dấu kết quả và xuất báo cáo JSON. Dùng nút mở trên bàn vẽ để đến khung. Dấu kiểm tra biến mất khi vẽ lại và không in vào ảnh. Kiểm tra vùng xóa bằng mắt trên canvas, nhất là khi có nét cọ sửa tay. Quy trình kiểm tra lại phông và QA ngay trước khi xuất ZIP. Duyệt các cảnh báo sẽ lưu quyết định trong QA. Đóng hộp thoại lưu trên Desktop sẽ tạm dừng bước xuất.
6. **Bàn giao** luôn chứa toàn bộ dự án, kể cả ảnh, ghi chú, bộ nhớ dịch và bảng thuật ngữ của chương. Hồ sơ vai trò chỉ thay đổi tệp đính kèm. Kiểm tra nội dung riêng tư và quyền chia sẻ trước khi gửi. Chỉ phông đi kèm Nixio có thể được gói với giấy phép OFL. Nếu ứng dụng báo phông tự nạp chỉ dùng được trong phiên, giữ tệp gốc và nạp lại khi có dung lượng. Người nhận chọn **Kiểm tra gói ZIP**, lưu công việc đang mở rồi **Mở thành bản sao mới**. Bản sao có mã dự án riêng. Để trả bản dịch cho chủ dự án, dùng bảng thoại có mã dự án ban đầu.

Các giới hạn và cách kiểm chứng được ghi trong [báo cáo kỹ thuật sản xuất chương](docs/chapter-production.md). Phiên bản cũ có thể bỏ mã trao đổi và thông tin người nói khi lưu lại. Hãy giữ một bản trước khi hạ phiên bản.

## Workspace, Harness và xử lý ảnh thống nhất

Workspace lấy cảm hứng từ Cursor là **lớp trình bày và tương tác**: explorer và tab mở trang truyện, canvas là vùng biên tập, vùng chọn là khung thoại, QA là chẩn đoán dịch/dàn chữ. **DeepSeek-inspired Harness v3** hiện có vẫn điều phối hội thoại, kế hoạch, kiểm tra tham số tool, giới hạn, review và replay; không có chatbot hay pipeline AI song song chỉ dành cho giao diện mới. **Lớp xử lý ảnh** vẫn dùng renderer và các thuật toán hiện có: PatchMatch/Poisson C# clean-room lấy cảm hứng từ PhotoCraft, cùng cọ retouch, magic wand, rank filter, mask cleanup và xử lý tông trang trong các module Nixio. Bản Web giữ các đường Canvas/Worker JS riêng đang có; không mặc định có chất lượng hay thuật toán native giống Desktop.

### Agent biết và làm được gì?

- `get_project_state`, `list_chapter_pages`, `list_boxes`, `search_chapter_text`, `query_terminology` và `read_script_excerpt` đọc bối cảnh dự án/chương, khung thoại, bản dịch và thuật ngữ. `inspect_page_image` là tool xem ảnh trang hoặc crop quanh khung qua đường capture hiện có, không phải tool OCR.
- `inspect_editor_state` chỉ đọc metadata canvas/trang, khung đang chọn, layer và cleanup mask của khung: tối đa 24 layer, 12 khung chọn và 12 vùng cleanup, kèm tổng số và cờ cắt ngắn. Tool báo kích thước ảnh, khả năng còn raw gốc trong phiên, độ hiện/opacity, trạng thái khoá (`locked`) và số nét retouch; không trả buffer pixel, tọa độ từng nét mask, tệp, đường dẫn hay handle native. Layer hiện tại chỉ có `cleanup`, `retouch`, `text`; `layerLockingSupported: true` vì khoá là trạng thái thật của dự án. Chưa hỗ trợ bitmap layer tùy ý hoặc hệ mask tổng quát.
- Tool sửa `update_box`, `create_box`, `delete_box`, `replace_box_text_exact`, `replace_chapter_text`, `autofit_page`, `align_boxes`, `distribute_boxes`, `apply_style_preset`, `update_glossary` đề xuất thay đổi trên dữ liệu dự án. `update_box` cũng đặt được `rotation` (−180..180). Tham số lạ hoặc màu không đúng dạng `#rrggbb` bị từ chối kèm lý do thay vì bị bỏ qua rồi báo thành công; `replace_chapter_text` chỉ sửa khung đã đặt trên trang và báo rõ số dòng khớp đang nằm trong hàng chờ **Chưa đặt**.
- **Xóa chữ / vá nền qua pipeline ảnh có sẵn:** `update_box` nhận `cleanup`, `cleanupMode` (`auto` tô nền bong bóng; `content-aware` vá nền tranh bằng inpainting PatchMatch, tự cố định vùng lấy mẫu như nút chế độ trong editor), `cleanupExpand` (−8..8 px) và `cleanupFeather` (0..32 px). Mỗi tham số là một dòng duyệt riêng, xem trước được trên canvas bằng `drawPage` trước khi áp dụng.
- **Lớp:** `update_layer` đề xuất ẩn/hiện, độ đục, tên, thứ tự (lên/xuống/trên cùng/dưới cùng) và khoá (`locked: true`/`false`) của lớp `cleanup`/`retouch`/`text` theo `layerId`. Một lớp đang khoá chỉ nhận đúng thao tác mở khoá; mọi thay đổi khác bị từ chối kèm lý do. Lớp tự sửa sau khi đề xuất được phát hiện là xung đột và không bị ghi đè, kể cả khi người dùng vừa khoá lớp đó.
- **Lịch sử:** `read_edit_history` đọc tối đa 20 mốc gần nhất (nhãn, loại, thời điểm, đã áp dụng hay đang ở nhánh Làm lại), không trả snapshot. Agent không điều khiển playhead Hoàn tác/Làm lại tùy ý.
- **Bộ nhớ Agent theo dự án** lưu ghi chú bằng `/remember`, xem qua `/memory`, xóa qua `/forget`. Hội thoại mới vẫn đọc được ghi chú đã lưu trên thiết bị. Ba skill mới tập trung vào dàn chữ, nhịp đọc Webtoon và nhất quán giữa các chương.
- **Dàn truyện & computer use trên canvas** đọc thứ tự thoại và panel, thu nhỏ các khung tràn có chọn lọc, quan sát ảnh dàn chữ và kéo khung qua tọa độ. Kéo bằng Agent luôn chờ duyệt và kiểm tra lại lớp chữ cùng giới hạn trang khi áp dụng. [Hướng dẫn Agent](docs/agent-guide.md)
- **Phân tích bố cục cho Harness:** `detect_bubbles` dò vùng bong bóng theo hướng đọc, báo khung đang chồng lên, dùng detector C# sẵn có trên Desktop và đường lui Web Worker. Kết quả là ứng viên để AI kiểm tra ảnh rồi đề xuất `create_box`/`update_box` qua review. `inspect_text_layout` chỉ đọc, phân trang tối đa 60 khung/lượt, báo khung rỗng, tràn chữ, cỡ gợi ý và liệu cỡ gợi ý có thực sự vừa. Hai tool không tự tạo khung hoặc đổi cỡ chữ.
- **OCR (Desktop):** `run_ocr` đọc chữ gốc của cả trang, một khung hoặc một vùng qua đúng pipeline Tesseract/C# của bảng OCR (cùng ngôn ngữ, bố cục, phóng lớn, giảm nhiễu). Tool chỉ trả các vùng chữ, độ tin cậy và khung đang chồng lên; đặt chữ lên trang vẫn đi qua `create_box`/`update_box` để người dùng duyệt. Bản Web không có OCR cục bộ nên tool không được đề xuất cho model.
- **Retouch:** `add_retouch_stroke` đề xuất một nét bằng chính cọ của Nixio (`inpaint`, `paint`, `erase`, `clone` kèm Poisson tùy chọn) theo `points` hoặc phủ kín một `region`. Nét nằm trên lớp retouch, xem trước được bằng `drawPage` và chỉ vào dự án khi được áp dụng.
- **Thêm/xóa lớp:** `add_layer` đề xuất lớp `retouch`/`cleanup`/`text` mới (mặc định lớp retouch ngay dưới lớp chữ, tối đa 24 lớp); nét vẽ vào lớp mới áp dụng sau lớp đó, còn áp dụng riêng nét thì bị báo xung đột. Một trang chỉ có một lớp `cleanup` và một lớp `text` vì hai loại đó vẽ chung cả trang, nên chỉ thêm lại được khi trang không còn lớp cùng loại. `remove_layer` luôn cần xác nhận, bị báo xung đột nếu người dùng đã sửa hoặc vẽ thêm vào lớp đó, và từ chối lớp đang khoá.
- **Hoàn tác:** `undo_last_ai_apply` luôn hỏi người dùng trước, rồi hoàn tác đúng lượt áp dụng AI gần nhất qua token lịch sử của thẻ duyệt; nếu sau đó đã có chỉnh sửa khác thì từ chối. Tool không được dàn dựng thành đề xuất.
- Giới hạn còn lại: Agent không gọi trực tiếp operation native tùy ý và không có hệ mask bitmap tổng quát; mask xóa chữ vẫn gắn với khung thoại.

### Review trực quan và tránh ghi đè chỉnh sửa tay

Luồng sửa có review là **yêu cầu → xác định ngữ cảnh → lập kế hoạch khi cần → tool chạy trên bản nháp → preview → áp dụng/từ chối → lịch sử**. Bản nháp sao chép dữ liệu chỉnh sửa nhưng dùng chung ảnh/File/URL hiện có. Preview theo trang dùng chính `drawPage` của canvas, một canvas luân phiên **Hiện tại / Đề xuất**, không phải ảnh render giả hay engine mới; cleanup bất đồng bộ được đợi rồi vẽ lại với số lượt giới hạn. Preview không áp dụng thay đổi; đóng sẽ giải phóng canvas và tham chiếu trang. Nội dung glossary vẫn review bằng diff chữ, không biến thành lớp ảnh. Bấm **Dừng** giữa lượt vẫn giữ lại những thay đổi công cụ đã đề xuất trước lúc dừng: chúng hiện trên thẻ duyệt như lượt đã chạy xong, với cùng kiểm tra xung đột, thay vì biến mất cùng thông báo đã dừng. Lời gọi công cụ bị cắt ngang vì cạn token đầu ra bị từ chối (không được vá rồi thi hành với nửa nội dung).

Bảng Agent hiển thị trang, khung chọn hoặc lớp đích và thu gọn chi tiết công cụ. Mở **Hiện tại / Đề xuất** từ mục duyệt để so sánh đúng đối tượng; khi đặt lời thoại chưa đặt, khung mới và câu được chuyển nằm trong cùng một mục duyệt.

Trước khi áp dụng hoặc dựng preview, Nixio chốt form đang sửa và kiểm tra project cùng giá trị gốc của từng thay đổi. Nếu người dùng đã đổi trường đó, xóa khung hoặc đổi nội dung khung sắp bị xóa, thay đổi xung đột không được âm thầm ghi đè; các thay đổi hợp lệ khác vẫn có thể được áp dụng. Mỗi lượt áp dụng vào lịch sử dùng token của đúng hành động. Nút hoàn tác AI chỉ chạy khi token vẫn là hành động mới nhất trong cùng phiên lịch sử và không có chỉnh sửa chờ, gesture hay tác vụ bận; nếu có chỉnh sửa sau đó hoặc lịch sử đã di chuyển, nó **từ chối** thay vì hoàn tác nhầm công việc mới.

**Giới hạn raw gốc:** sau xử lý raw, `originalFile`/`originalImage`/`originalUrl` giữ bản scan trước xử lý trong **phiên đang mở** để so sánh và dùng lại nguồn. `.khungthoai` và snapshot tự lưu chỉ lưu ảnh trang hiện tại, không lưu riêng raw gốc hay toàn bộ lịch sử Undo/Redo. Đóng/mở lại dự án không bảo đảm lấy lại raw trước xử lý; cần giữ tệp scan nguồn riêng. Preview và Undo không thay đổi giới hạn này.

## Cài đặt

Nixio có hai cách dùng: **cài bản phát hành** (khuyến nghị cho người dùng cuối) hoặc **chạy từ mã nguồn** (cho lập trình viên). Bản phát hành mới nhất nằm ở trang [GitHub Releases](https://github.com/wiothemilo-lang/Nixio/releases/latest) (hiện là [v1.4.4](https://github.com/wiothemilo-lang/Nixio/releases/tag/v1.4.4)).

### Yêu cầu hệ thống

| | Người dùng bản phát hành | Chạy từ mã nguồn |
|---|---|---|
| **Hệ điều hành** | Windows 10/11 x64; macOS 13+ (Apple Silicon hoặc Intel); Linux x64 (Ubuntu/Debian và dẫn xuất, Fedora, hoặc bản `.tar.gz` portable) | Windows, macOS hoặc Linux |
| **Runtime** | Không cần cài thêm: Electron và lõi C#/.NET 10 đã đóng gói tự chứa (self-contained) | Node.js **22.12+** (`engines` trong `package.json`; CI chạy Node.js 24 LTS); **.NET 10 SDK** để biên dịch lõi C# |
| **OCR cục bộ (tùy chọn)** | Cài riêng Tesseract (xem [Bật OCR cục bộ](#bật-ocr-cục-bộ-tùy-chọn)) | Như cột bên trái |
| **Mạng** | Chỉ cần khi gọi nhà cung cấp AI, tra web hoặc kiểm tra cập nhật | Cần thêm khi chạy `npm ci` |

Gói `.deb`/`.rpm` khai báo phụ thuộc hệ thống: GTK 3, NSS, GBM, libXScrnSaver, ALSA, AT-SPI và libdrm (`apt`/`dnf` tự cài khi bạn cài bằng lệnh bên dưới).

### Cài bản phát hành (người dùng cuối)

#### Bước 1 — Chọn tệp phù hợp

Tên tệp cài đặt của bản v1.4.4:

| Hệ điều hành | Tệp cần tải | Ghi chú |
|---|---|---|
| **Windows 10/11 x64** | `Nixio-1.4.4-win-x64-setup.exe` | Trình cài đặt (Inno Setup), tự liên kết tệp `.khungthoai` |
| Windows (không cài) | `Nixio-1.4.4-win-x64-portable.zip` | Giải nén và chạy `Nixio.exe` |
| **macOS Apple Silicon (M1/M2/M3…)** | `Nixio-1.4.4-mac-arm64.dmg` | Kéo vào `Applications` |
| **macOS Intel** | `Nixio-1.4.4-mac-x64.dmg` | Kéo vào `Applications` |
| macOS (không dùng dmg) | `Nixio-1.4.4-mac-arm64.zip` / `Nixio-1.4.4-mac-x64.zip` | Giải nén ra `Nixio.app` |
| **Ubuntu / Debian / Mint / Pop!_OS x64** | `nixio_1.4.4_amd64.deb` | Cài bằng `apt` |
| **Fedora x64** | `nixio-1.4.4-1.x86_64.rpm` | Cài bằng `dnf` |
| **Linux khác x64** | `nixio-1.4.4-linux-x64.tar.gz` | Portable, giải nén và chạy |

Release hiện **không** có AppImage, bản Linux ARM hay bản Windows ARM. Các tệp `.nxupdate` và `.nxupdate.sig` dành cho trình cập nhật, không phải trình cài đặt. Release cũng có `SHA256SUMS.txt`, `release-manifest.json` và `reproducibility-report.json` để đối chiếu bản tải về.

#### Bước 2 — Kiểm tra toàn vẹn (khuyến nghị)

Tải thêm `SHA256SUMS.txt` vào cùng thư mục với tệp cài đặt rồi so sánh:

```sh
# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing

# macOS
grep "Nixio-1.4.4-mac-arm64.dmg" SHA256SUMS.txt && shasum -a 256 Nixio-1.4.4-mac-arm64.dmg
```

```powershell
# Windows (PowerShell): so hai giá trị với dòng tương ứng trong SHA256SUMS.txt
Get-FileHash .\Nixio-1.4.4-win-x64-setup.exe -Algorithm SHA256
Select-String "win-x64-setup.exe" .\SHA256SUMS.txt
```

#### Bước 3 — Cài đặt theo hệ điều hành

**Windows**

1. Chạy `Nixio-1.4.4-win-x64-setup.exe`. Mặc định trình cài đặt chạy với quyền người dùng thường (không cần Admin); hộp thoại của Inno Setup cho phép chọn cài cho mọi người dùng nếu muốn. Có tùy chọn tạo biểu tượng trên Desktop.
2. Windows SmartScreen có thể cảnh báo "Windows protected your PC". Kho mã **không có bước ký Authenticode** cho bản Windows, nên cảnh báo này là bình thường với tệp mới tải: sau khi đối chiếu SHA-256 ở bước 2, chọn **More info → Run anyway**.
3. Bản portable: giải nén toàn bộ `Nixio-1.4.4-win-x64-portable.zip` rồi mở `Nixio.exe`.

**macOS**

1. Mở tệp `.dmg` đúng kiến trúc (`arm64` cho chip Apple, `x64` cho Mac Intel) và kéo **Nixio** vào `Applications`. Với bản `.zip`, giải nén rồi chuyển `Nixio.app` vào `Applications`.
2. Workflow phát hành chỉ ký và notarise khi có chứng chỉ Developer ID (secret `MACOS_CODESIGN_IDENTITY` và các secret Apple); nếu không, `.app` không được ký. Tự kiểm tra bản đã tải: `codesign -dv /Applications/Nixio.app` và `spctl -a -vv /Applications/Nixio.app`.
3. Nếu Gatekeeper báo không mở được vì không xác minh được nhà phát triển: nhấp chuột phải vào Nixio → **Open** → **Open**, hoặc gỡ cờ cách ly một lần:

```sh
xattr -dr com.apple.quarantine /Applications/Nixio.app
```

**Ubuntu / Debian / Mint / Pop!_OS**

```sh
sudo apt install ./nixio_1.4.4_amd64.deb
nixio        # hoặc mở "Nixio" từ menu ứng dụng
```

Gói cài vào `/opt/nixio`, thêm lệnh `/usr/bin/nixio`, mục menu ứng dụng và liên kết tệp `.khungthoai`.

**Fedora**

```sh
sudo dnf install ./nixio-1.4.4-1.x86_64.rpm
nixio
```

**Linux khác (portable `.tar.gz`)**

```sh
tar -xzf nixio-1.4.4-linux-x64.tar.gz
cd nixio-1.4.4-linux-x64
chmod +x Nixio    # chỉ cần khi tệp mất quyền thực thi sau khi giải nén
./Nixio
```

Bản này không cài mục menu và không tự cài thư viện hệ thống: máy cần sẵn các thư viện tương đương danh sách phụ thuộc của gói `.deb`/`.rpm` ở trên.

#### Bước 4 — Cấu hình nhà cung cấp AI

Dịch tự động và Trợ lý AI cần một nhà cung cấp model. Mở menu **AI → Cấu hình nhà cung cấp AI** (hoặc mục **Nhà cung cấp AI & khóa API** trong Cài đặt). Bản Desktop lưu khóa API trong kho bảo mật của hệ điều hành; renderer không bao giờ đọc lại được khóa. Hướng dẫn chi tiết, kể cả thêm model riêng của nhà cung cấp bên ngoài và đăng nhập tài khoản: [docs/providers.md](docs/providers.md). Cách dùng Trợ lý AI: [docs/agent-guide.md](docs/agent-guide.md).

Bản phát hành v1.4.4 chưa có Anthropic, đăng nhập ChatGPT hoặc nhập JSON kiểu OpenCode. Nếu dùng bản này, hãy chọn Gemini hoặc OpenAI-compatible / Local LLM.

#### Bật OCR cục bộ (tùy chọn)

Bản phát hành **không đóng gói Tesseract**; OCR offline cần cài riêng (Nixio tìm `tesseract` trong `PATH`, hoặc dùng biến môi trường `KHUNG_THOAI_TESSERACT` trỏ tới tệp thực thi):

- **Ubuntu / Debian**: `sudo apt install tesseract-ocr tesseract-ocr-eng tesseract-ocr-jpn tesseract-ocr-jpn-vert`
- **Fedora**: `sudo dnf install tesseract tesseract-langpack-eng tesseract-langpack-jpn tesseract-langpack-jpn_vert`
- **Windows 10/11**: `winget install UB-Mannheim.TesseractOCR` (hoặc tải từ [UB-Mannheim Tesseract](https://github.com/UB-Mannheim/tesseract/wiki))
- **macOS**: `brew install tesseract tesseract-lang`

#### Cập nhật

- Nixio tự kiểm tra bản mới trên GitHub Releases khoảng 4 giây sau khi mở và tối đa mỗi 24 giờ một lần. Bạn cũng có thể kiểm tra ngay bằng menu **Trợ giúp → Cập nhật** (hoặc nút **Kiểm tra cập nhật** trong Trung tâm thông báo).
- Khi có gói cập nhật nhẹ tương thích và có chữ ký hợp lệ, hộp thoại mở với tiêu đề **Nixio {version} đã sẵn sàng**, dòng **Bạn đang dùng v{current}** và một nút chính **Cập nhật và khởi động lại**. Một lần bấm là đủ: Nixio tải gói, xác minh SHA-256 và chữ ký, sao lưu dự án đang mở rồi khởi động lại — không hỏi xác nhận lần hai. Nếu gói đã tải xong từ trước, nút chính là **Khởi động lại để cập nhật**.
- Nếu bản mới cần bộ cài đầy đủ (Electron thay đổi hoặc không có gói nhẹ có chữ ký tương thích), hộp thoại nói ngắn gọn lý do và đưa đúng một nút tải bộ cài phù hợp. Nixio tải tệp và mở thư mục chứa nó, không tự chạy bộ cài; bản web chỉ tải bộ cài. Nếu chưa nhận diện chắc nền tảng, hộp thoại để bạn tự chọn gói thay vì đoán.
- Tùy chọn **Tự tải bản nhẹ tương thích khi khởi động** chỉ chuẩn bị bản cập nhật. Tải nền, đóng hộp thoại hay **Tiếp tục tải trong nền** đều dừng ở **Sẵn sàng khởi động lại** và không tự khởi động lại Nixio; bạn chủ động bấm **Khởi động lại để cập nhật** khi muốn. **Bỏ qua bản này** tắt nhắc cho đúng phiên bản đó.
- Gói `.deb`/`.rpm`: cài đè bằng đúng lệnh `apt install ./…` / `dnf install ./…` với tệp mới. Bản portable: giải nén bản mới sang thư mục khác rồi xóa thư mục cũ.
- Dự án `.khungthoai` bạn lưu, khóa API và bản tự lưu nằm ngoài thư mục cài đặt nên được giữ lại khi cập nhật.

#### Gỡ cài đặt

- **Windows**: Settings → Apps → Nixio → Uninstall (bản portable: xóa thư mục đã giải nén).
- **macOS**: kéo `Nixio.app` khỏi `Applications` vào Thùng rác.
- **Debian/Ubuntu**: `sudo apt remove nixio`. **Fedora**: `sudo dnf remove nixio`.
- **Portable Linux**: xóa thư mục đã giải nén.

Gỡ cài đặt không tự xóa dữ liệu người dùng (bản tự lưu, khóa API đã mã hóa) trong thư mục dữ liệu ứng dụng của hệ điều hành (`userData` của Electron). Xóa thư mục đó nếu muốn dọn sạch; **hãy lưu dự án `.khungthoai` ra ngoài trước**.

#### Xử lý sự cố

| Hiện tượng | Cách xử lý |
|---|---|
| Windows hiện SmartScreen | Xem bước 3 → Windows: đối chiếu SHA-256 rồi chọn **More info → Run anyway** |
| macOS báo không mở được | Chuột phải → **Open**, hoặc `xattr -dr com.apple.quarantine /Applications/Nixio.app` |
| `apt install` báo thiếu phụ thuộc | Chạy `sudo apt update`, rồi cài lại bằng đường dẫn có `./` (`./nixio_1.4.4_amd64.deb`) |
| Linux không mở được cửa sổ (lỗi thư viện) | Cài các gói trong danh sách phụ thuộc ở mục Yêu cầu hệ thống (đặc biệt GTK 3, NSS, GBM) |
| `Chưa tìm thấy Tesseract. Cài Tesseract hoặc đặt KHUNG_THOAI_TESSERACT.` | Cài Tesseract theo mục OCR; hoặc trỏ `KHUNG_THOAI_TESSERACT` tới tệp thực thi |
| `Chưa biên dịch worker C#. Chạy npm run desktop:native.` | Chỉ gặp khi chạy từ mã nguồn: chạy `npm run desktop:native` rồi `npm run desktop` |
| `Chưa có khóa API … trong kho bảo mật` | Mở cấu hình nhà cung cấp AI và lưu lại khóa; xem [docs/providers.md](docs/providers.md) |
| Không lưu được khóa API (`OS credential encryption is unavailable…`) | Hệ điều hành không cung cấp kho mã hóa (thường gặp trên Linux không có Secret Service/keyring): bật dịch vụ keyring của môi trường desktop rồi thử lại. Nixio từ chối lưu khóa khi không có bảo vệ của hệ điều hành |
| Mất thay đổi sau khi đóng đột ngột | Mở lại Nixio: bản tự lưu (mỗi 20 giây) được đưa vào danh sách phục hồi |
| Lỗi khác | Mở [issue](https://github.com/wiothemilo-lang/Nixio/issues) kèm hệ điều hành, phiên bản Nixio và thông báo lỗi (đã xóa khóa API) |

### Chạy từ mã nguồn (lập trình viên)

#### Yêu cầu

- **Node.js 22.12+** và npm (CI dùng Node.js 24 LTS).
- **.NET 10 SDK** đúng phiên bản trong [`global.json`](global.json) để biên dịch lõi xử lý ảnh C# trên Desktop. Chạy `dotnet --version` tại thư mục gốc để kiểm tra. Có thể bỏ qua nếu chỉ chạy bản Web; khi đó các test cần worker native có thể bị bỏ qua.
- Tesseract (tùy chọn) cho OCR cục bộ.
- Để tạo gói cài đặt: Linux cần `dpkg-deb`, `rpmbuild`, `tar`; Windows cần Inno Setup 6 (`ISCC.exe`); macOS cần `ditto`, `hdiutil`, `codesign`, `xcrun notarytool`.

#### Clone và cài phụ thuộc

```sh
git clone https://github.com/wiothemilo-lang/Nixio.git
cd Nixio
npm ci
```

#### Chạy bản Web

```sh
npm run dev       # Máy chủ phát triển Vite
npm run build     # Build production vào dist/
npm run preview   # Xem trước bản production
```

#### Chạy & đóng gói App Desktop (Electron + C#)

```sh
npm run desktop:native                  # Biên dịch lõi C# (.NET 10 SDK) vào native/out/
npm run desktop                         # Build web và mở app Electron
npm run desktop:package -- linux-x64    # Đóng gói Electron + runtime .NET vào desktop-dist/
npm run desktop:package -- win-x64      # Tương tự cho Windows x64
npm run desktop:package -- osx-arm64    # macOS Apple Silicon (.app trong desktop-dist/Nixio-darwin-arm64/)
npm run desktop:package -- osx-x64      # macOS Intel
```

Tạo gói cài đặt phát hành (`.deb`, `.rpm`, `.tar.gz` trên Linux; `.exe` Inno Setup 6 & `.zip` trên Windows; `.app`, `.dmg` & `.zip` trên macOS — kết quả nằm trong `release-dist/`):

```sh
npm run desktop:release -- linux-x64    # Yêu cầu dpkg-deb, rpmbuild, tar
npm run desktop:release -- win-x64      # Yêu cầu Inno Setup 6 (ISCC.exe)
npm run desktop:release -- osx-arm64    # Yêu cầu macOS: ditto, hdiutil, codesign, xcrun notarytool
npm run desktop:release -- osx-x64
```

#### Kiểm thử

```sh
npm test                    # Toàn bộ unit/integration test (node --test)
npm run test:coverage       # Độ phủ + luật phủ controller
npm run test:desktop        # Smoke test Electron (cần build)
npm run test:autosave       # Tự lưu trên Chromium thật
npm run test:visual         # So khớp ảnh chụp giao diện
npm run eval:agent          # Chấm prompt/tool của Agent offline
npm run benchmark           # Benchmark pipeline ảnh
```

Quy ước làm việc và bảng "chạm vào đâu thì chạy gì": [AGENTS.md](AGENTS.md).

#### Ký và notarisation bản macOS

`scripts/package-release.mjs` ký `.app` với Hardened Runtime bằng entitlements sinh ra lúc đóng gói, đối chiếu với hai tệp đã commit: `desktop/assets/entitlements.mac.plist` (app) và `desktop/assets/entitlements.mac.inherit.plist` (helper/renderer + worker C#). Các bundle lồng nhau và worker C# được ký trước bằng quyền kế thừa, sau đó mới ký app; tiếp theo là `.dmg` bằng `hdiutil` và `.zip` bằng `ditto`. Bước notarisation (`xcrun notarytool submit --wait` + `xcrun stapler staple`) chỉ chạy khi bật `MAC_NOTARIZE=1` và đọc thông tin xác thực từ biến môi trường:

| Biến môi trường | Ý nghĩa |
|---|---|
| `CODESIGN_IDENTITY` | Chuỗi định danh Developer ID, ví dụ `Developer ID Application: Nixio (ABCDE12345)` |
| `MAC_NOTARIZE` | Đặt `1` để notarise; bỏ trống để chỉ ký cục bộ |
| `APPLE_ID` | Apple ID của tài khoản developer |
| `APPLE_APP_SPECIFIC_PASSWORD` | Mật khẩu ứng dụng riêng cho `notarytool` |
| `APPLE_TEAM_ID` | Team ID 10 ký tự |

Thiếu thông tin xác thực thì lệnh dừng ngay bằng lỗi tiếng Việt (`Thiếu thông tin xác thực notarisation (APPLE_ID, …)`) thay vì đẩy lên một bản `.dmg` không notarise.

**Nhánh không ký (unsigned)**: nếu không đặt `CODESIGN_IDENTITY`, bước ký và notarisation được bỏ qua, `.app`/`.dmg`/`.zip` vẫn được tạo và ghi cảnh báo `CODESIGN_IDENTITY chưa đặt — bỏ qua bước ký`. Người dùng cuối mở bản này bằng chuột phải → **Open**, hoặc gỡ cờ cách ly một lần:

```sh
xattr -dr com.apple.quarantine /Applications/Nixio.app
```

Bật `MAC_NOTARIZE=1` mà thiếu `CODESIGN_IDENTITY` cũng dừng bằng lỗi tiếng Việt tương ứng — không có bản notarise nào được tạo từ app chưa ký.

## Tài liệu

- [Hướng dẫn dùng Trợ lý AI (Agent)](docs/agent-guide.md): chế độ, ngữ cảnh `@`, lệnh `/`, duyệt thay đổi, công cụ của Agent.
- [Nhà cung cấp & model AI](docs/providers.md): cấu hình model, khóa API Anthropic, đăng nhập ChatGPT.
- [Kiến trúc](docs/architecture.md): KTR1, ranh giới tin cậy IPC, tự lưu, native worker.
- [Đa ngôn ngữ](docs/i18n.md): thêm và kiểm tra chuỗi giao diện.
- [Bản phát hành tái lập](docs/release-reproducibility.md): đóng gói và xác minh artifact.
- [Native worker C#](native/README.md) và [quy chuẩn cho người đóng góp/AI agent](AGENTS.md).

---

## Cấu trúc mã nguồn

```text
Nixio/
├── index.html                  # Giao diện Pro Workstation: Tool Rail 44px SVG, Accordion, thanh thao tác trang, panel Lớp/QA, hộp thoại Mẫu dự án, Style guide, Webtoon/Raw Preview & AI
├── src/
│   ├── main.js                 # Điểm khởi chạy trình biên tập, phím tắt, Tool Rail, chế độ tối, so sánh kéo rèm & thông báo
│   ├── style.css               # Hệ thống giao diện Pro Workstation (Light & Dark Mode trung tính, không AI slop)
│   ├── psd-import.js           # Đọc PSD thuần (header, ghép lớp ảnh, lớp chữ → khung thoại)
│   ├── canvas.js, tools.js, box-text.js, selection.js  # Render khung thoại, viền/bóng/dọc, ôm bong bóng, uốn chữ SFX, auto-fit, căn hàng, PSD Layer Style, nhiều khung chọn
│   ├── bubble.js, webtoon.js   # Chấm/quét bong bóng thoại (RTL/LTR) & ghép dọc / cắt Webtoon thông minh dọc khoảng trống
│   ├── linter.js, terminology-graph.js, qa-review.js, style-guide.js  # QA Linter 0-token, đồ thị thuật ngữ, triage finding (5 trạng thái) & style guide theo dự án
│   ├── presets.js, templates.js, theme.js  # Mẫu dàn chữ, mẫu dự án (4 dựng sẵn + tối đa 40 mẫu người dùng, xuất/nhập JSON) & Dark/Light Mode
│   ├── cleanup.js, redraw.js   # Mặt nạ vùng xóa chữ (cửa sổ trượt) và hàng đợi redraw ưu tiên (hỗ trợ content_aware_cleanup)
│   ├── retouch.js, inpaint.js, raw-cleanup.js, image-worker.js  # Hút màu, cọ vẽ/sao chép Poisson/tẩy redraw, Inpaint/Raw Cleanup JS + Web Worker
│   ├── gemini.js, openai-compat.js, llm-retry.js, llm-response.js, translation.js  # Dịch ảnh/khung thoại Gemini & Local/OpenAI LLM, chuẩn hóa phản hồi & tự thử lại
│   ├── translation-memory.js, incremental-translation.js  # Bộ nhớ dịch exact/near, dấu vân tay đầu vào & resume chỉ khung đã cũ
│   ├── provider-registry.js, provider-bridge.js, credential-settings.js  # Registry nhà cung cấp, transport (main giữ khóa trên Desktop) & hợp đồng kho khóa
│   ├── provider-formats.js, custom-providers.js  # Chuyển đổi Anthropic Messages / Responses API & cấu hình model riêng kiểu OpenCode
│   ├── agent-context.js, agent-harness.js, agent-pipeline.js, agent-tools.js, agent-nextgen-tools.js, agent-plan.js, tool-registry.js, agent-guards.js, agent-skills.js, agent-commands.js  # Agent Harness v3 (AI Vision, SSE streaming, context budget, 75 công cụ, 16 kỹ năng, 22 lệnh nhanh)
│   ├── agent-review.js, agent-replay.js, token-accounting.js  # Duyệt từng thay đổi (diff trên bản nháp), ghi/phát lại lượt chạy & sổ token/chi phí kèm hạn mức
│   ├── web-search.js           # Client tìm kiếm web & chuẩn hóa nội dung an toàn
│   ├── notifications.js        # NotificationStore & Trung tâm Thông báo + Toast có nút hành động
│   ├── updater.js              # Kiểm tra cập nhật, nhận diện hệ thống phía web & xếp hạng/đề xuất gói cập nhật phù hợp
│   ├── project.js, history.js, web-storage.js, chat-storage.js, fonts.js, io.js, library.js, ocr.js, placement.js, native.js
│   ├── layers.js, export-presets.js  # Stack lớp mỗi trang (cleanup/retouch/text) & 5 hồ sơ xuất nền tảng với ZIP tất định
│   ├── page-selection.js, keyboard-geometry.js, compare.js, focus.js, live-region.js  # Chọn nhiều trang, điều khiển khung bằng phím, so sánh gốc, focus & live region
│   ├── i18n.js                 # Tra cứu catalogue, nội suy, dự phòng tiếng Việt & định dạng ngày theo ngôn ngữ
│   └── controllers/            # chat, dialogs, export, gestures, layers, locale, ocr, project, replay, shortcuts, tasks, translation, usage
├── desktop/
│   ├── main.cjs, preload.cjs   # Tiến trình chính Electron, CSP, IPC bảo mật & mở liên kết HTTPS ngoài
│   ├── native-worker.cjs, worker.cjs, task-queue.cjs, project-files.cjs, recovery-catalog.cjs
│   ├── credential-store.cjs, credential-ipc.cjs, provider-transport.cjs  # Kho khóa safeStorage & transport provider trong main process (không nhận URL/method/header từ renderer)
│   ├── chatgpt-auth.cjs  # Sign in with ChatGPT: OAuth PKCE loopback, xác thực ID token qua JWKS, refresh & thu hồi token
│   ├── web-search.cjs          # DuckDuckGo + Jisho + Wikipedia (DNS IP Pinning chống SSRF/DNS Rebinding & decompression bomb)
│   ├── updater.cjs, update-download.cjs, core-update.cjs, core-package.cjs, bootstrap.cjs  # Kiểm tra bản phát hành, tải & kiểm tra SHA-256, chọn gói nhẹ trong hồ sơ, khoá phiên bản lõi và tự quay về bản trước
│   ├── updater-core.mjs        # ESM dùng chung với renderer: SemVer 2.0, allowlist URL GitHub, digest, phân loại tài sản & xếp hạng gói theo nền tảng, trần 40 tệp
│   └── assets/
│       ├── icon.svg                        # Icon vector ứng dụng
│       ├── entitlements.mac.plist          # Hardened Runtime entitlements cho .app macOS
│       └── entitlements.mac.inherit.plist  # Quyền kế thừa cho helper/renderer & worker C#
├── native/                     # Lõi xử lý ảnh & lưu trữ C#/.NET 10 (KhungThoai.Redraw.csproj)
│   ├── PatchMatchInpaint.cs    # Multi-Scale Gradient-Aware SIMD PatchMatch + EM Voting + Colour Adaptation + Content-Aware Cleanup
│   ├── PoissonBlend.cs         # Multigrid SOR Poisson Seamless Blending & Seamless Clone Stamp (Parallel.For)
│   ├── RawCleanup.cs, TextureRedraw.cs, GradientRedraw.cs, NativeImaging.cs, LocalOcr.cs, ProjectStorage.cs, NativeRpc.cs
├── locales/                    # Catalogue vi/en/ja + registry (thêm ngôn ngữ = một file + một dòng)
├── docs/
│   ├── architecture.md         # Sơ đồ RPC KTR1, máy trạng thái tác vụ/phục hồi, bảng ranh giới tin cậy IPC, checklist thêm operation
│   ├── i18n.md                 # Catalogue giao diện, data-i18n, ô chọn ngôn ngữ trong **Cài đặt** & đường dẫn thêm ngôn ngữ
│   ├── model-config.md         # Tệp `model-config.json`: vị trí, định dạng, ví dụ endpoint/model, giới hạn & xử lý sự cố
│   └── release-reproducibility.md # Các đầu vào build đã pin, manifest digest & phần chưa tái lập
├── scripts/
│   ├── desktop-build.mjs       # Build native C# + Vite + @electron/packager (.app trên macOS)
│   ├── package-release.mjs     # Đóng gói .deb / .rpm / .tar.gz / .zip / Inno Setup .exe; .app, .dmg + ký & notarise macOS; manifest đầu vào tái lập
│   ├── verify-release-repro.mjs # Build hai lần & đối chiếu digest artifact (reproducible build gate)
│   ├── verify-release-upgrade.mjs # Cổng kiểm chứng nâng cấp bộ cài đặt (Fedora RPM, Debian, Windows, macOS) & gói nhẹ đã ký
│   ├── desktop-smoke.mjs       # Kiểm thử E2E Playwright cho bản Electron đóng gói (giải mã đường dẫn .app trên macOS)
│   ├── benchmark.mjs           # Đối chứng chất lượng redraw/OCR
│   ├── agent-eval.mjs          # Chấm output AI offline bằng fixture vàng (glossary, ID, tool, token)
│   ├── coverage.mjs, check-controller-coverage.mjs  # Báo cáo độ phủ & luật phủ controller/tool registry
│   ├── autosave-browser.mjs    # Harness tự lưu trên Chromium thật (Playwright + IndexedDB giả)
│   ├── visual-regression.mjs   # So khớp ảnh chụp giao diện với baseline (chỉ cập nhật khi có phê duyệt)
│   ├── check-release-notes.mjs # Kiểm tra ghi chú phát hành khớp tag & thay đổi
│   └── generate-comic-fixtures.mjs  # Sinh fixture truyện tranh cho benchmark
├── test/                       # 189 tệp test (Node.js test runner) + fixtures, eval, visual, browser
└── .github/workflows/
    ├── verify.yml              # CI Node 24 build, test C#/Node, benchmark, visual, eval & smoke test trên Linux + Windows + macOS
    └── release.yml             # CD Node 24 tự động đóng gói (.deb/.rpm/.tar.gz/.exe/.zip/.dmg), ký gói nhẹ, kiểm chứng nâng cấp bộ cài & gói nhẹ đã ký rồi mới phát hành GitHub Release khi gắn tag v*.*.*
```

---

## Hướng dẫn sử dụng công cụ

### Workspace IDE

- Thanh hoạt động bên trái mở **Dự án**, **Tìm & thay**, **Kịch bản/OCR/Dịch**, **Thuật ngữ**, **Lớp**, **Lịch sử**, **Vấn đề** và **Cài đặt**. Các tab phía trên canvas chuyển giữa những trang đã mở; đóng tab không xoá trang khỏi dự án. Kéo các đường phân cách để đổi kích thước; bố cục được nhớ trên máy.
- Mở **Bảng lệnh** bằng `Ctrl/Cmd+Shift+P` hoặc `F1`, tìm cả khi không gõ dấu, dùng phím mũi tên và `Enter` để chạy thao tác thật. Lệnh chỉ hiện khi có thể dùng trong ngữ cảnh hiện tại. Các menu **Tệp / Sửa / Xem / Ảnh / Công cụ / AI / Trợ giúp** giữ các tính năng hiện có; menu đóng bằng `Esc`, khi chọn một mục, hoặc khi bấm ra ngoài.
- Số **Chưa đặt** cạnh điều hướng trang mở thẳng lời thoại còn lại của trang và hàng chờ của chương. Chọn một câu để tạo khung trên trang đang mở; trong **Vấn đề**, chọn lỗi để quay lại trang hoặc khung tương ứng. Tiến độ và nút dừng tác vụ nằm ở **Tác vụ**.
- **Lớp & thuộc tính** ưu tiên nội dung, font, cỡ chữ, căn lề và khớp chữ khi chọn khung; bỏ chọn để làm việc với danh sách lớp. Mở các nhóm riêng khi cần chỉnh viền và bóng, nền và đuôi bong bóng, hoặc vùng vá nền.
- Thanh công cụ trên bàn vẽ giữ nhãn chữ khi cửa sổ đủ rộng và tự thu về biểu tượng (kèm tooltip) trước khi hàng bị tràn, nên không thao tác nào bị cắt mất. Thanh trạng thái bỏ nhóm số đo trang trí khi cửa sổ hẹp hơn 1180px để tên dự án, thông báo và chuông thông báo luôn đọc được.
- `Ctrl/Cmd+B` ẩn/hiện thanh bên; `Ctrl/Cmd+J` mở panel dưới; `Ctrl/Cmd+I` mở Agent; `Ctrl/Cmd+K` rồi `Z` bật chế độ tập trung, `Escape` thoát. **Cài đặt** có ô tìm kiếm và ba nhóm **Chung / AI / Giới thiệu**: chọn giao diện **Tối / Sáng / Hệ thống**, ngôn ngữ, lối tắt tới danh sách phím tắt, phiên bản và kiểm tra cập nhật, cùng toàn bộ cấu hình nhà cung cấp AI.
- Agent nằm bên phải với bốn chế độ: **Hỏi** và **Kế hoạch** chỉ đọc; **Sửa** giới hạn phạm vi đã đính kèm; **Agent** chạy công cụ nhiều bước. Gõ `@` để đính kèm trang, khung hoặc ngữ cảnh dự án. Timeline hiển thị hoạt động công cụ, lỗi/thử lại và các thay đổi có thể duyệt, hoàn tác; bấm mục thay đổi để trở về trang/khung liên quan. Gọi AI vẫn cần cấu hình nhà cung cấp hợp lệ.


### 1. Trang truyện, Webtoon, kịch bản và dàn thoại
1. Thêm tối đa **50 ảnh** `PNG`, `JPEG` hoặc `WebP` (≤ 28 MP/ảnh). Kéo thả hoặc dùng nút `↑` / `↓` để sắp xếp thứ tự trang.
   - **Nhập PSD**: chọn hoặc kéo thả tệp `.psd` (RGB hoặc xám, 8-bit, ≤ 28 MP, tính vào giới hạn 50 trang). Khi mọi lớp ảnh hiện đều là chế độ `normal`, không mặt nạ, không clipping, không hiệu ứng và không lớp điều chỉnh, Nixio tự ghép chúng (kèm độ mờ từng lớp) làm ảnh trang và tạo khung thoại cho từng lớp chữ hiện (cỡ chữ, font, màu, căn lề, xoay, chữ dọc, in đậm/nghiêng giả lấy từ PSD). PSD phức tạp hơn dùng ảnh gộp sẵn trong tệp, và khung thoại nhập vào được bật xóa chữ gốc vì chữ đã nằm trong ảnh. Lớp ẩn bị bỏ qua. Tệp PSD không được lưu trong dự án: trang giữ lại ảnh PNG đã gộp phẳng, nên muốn lấy lại lớp thì nhập lại tệp PSD. Với PSD hệ màu xám, màu chữ chưa được đọc từ tệp (ag-psd trả về giá trị xám chưa xác minh được chiều sáng/tối) nên khung nhập vào dùng màu chữ tối mặc định; đổi màu trong bảng thuộc tính nếu chữ gốc là chữ trắng.
2. Dùng nút **Ghép & Cắt Webtoon** trong cột `Trang truyện` để ghép dọc một dải trang thành ảnh cuộn dài, hoặc cắt thông minh trang Webtoon dài dọc theo khoảng trống (smart gutter slicing) mà không làm đứt khung tranh. Trên Desktop, bước đổi kích thước theo dải, ghép nền và mã hóa PNG chạy qua worker C# (`webtoon`) để giảm RAM đỉnh và tránh khóa giao diện; bước tìm khoảng trống chạy trên ảnh dò thu nhỏ ở JS (đo riêng bằng `node scripts/benchmark-webtoon.mjs`). Bản Web và worker cũ dùng Canvas.
3. Dán lời thoại hoặc bấm **Nhập bản dịch** để mở `TXT` (UTF-8), `CSV`, `DOCX`, `XLSX` hoặc JSON kịch bản của Nixio, tối đa 2 MB. Dùng tiêu đề như `Trang 1` hoặc `[anh-01.png]` để chỉ định trang. CSV/XLSX ưu tiên cột `Translation` hoặc `Bản dịch` khi tệp cũng có cột `Text`. Mỗi ô tương ứng một câu. CSV có thể dùng dấu phẩy hoặc chấm phẩy làm dấu phân cột. Ô có ngoặc kép giữ nguyên dấu phẩy, dòng mới và cặp ngoặc kép (`""`) bên trong; chữ nằm sau ngoặc kép đóng vẫn thuộc ô (ví dụ `"5" tall`), còn khoảng trắng hoặc tab giữa ngoặc kép đóng và dấu phân cột chỉ là khoảng đệm và bị bỏ qua.
4. Chọn hướng đọc và bấm **Dàn thoại lên ảnh**. Nixio dùng khung trống hoặc khung có chữ giữ chỗ, căn theo bố cục trang và chỉ quét bong bóng trên trang thiếu khung. Khung đã có lời thoại được giữ theo mặc định. Bật **Thay lời thoại trong khung đã có chữ** để thay nội dung theo thứ tự đọc, giữ vị trí, kiểu chữ và vùng xóa đã chỉnh. Câu dư vào mục **Chưa đặt** và cả lượt dàn có thể hoàn tác một lần.
5. Dùng **Xuất kịch bản** để lưu thoại ra **TXT**, **CSV (UTF-8 BOM cho Excel)** hoặc **JSON**. JSON nhập lại theo số trang và sắp khung theo hướng đọc đang chọn.
6. **Chọn nhiều trang**: `Ctrl/Cmd + bấm` để chọn từng trang, `Shift + bấm` để chọn cả dải, `Space`/`Enter` để bật tắt trang đang focus, `Ctrl/Cmd + A` khi focus danh sách để chọn cả chương và `Esc` để bỏ chọn. Thanh thao tác hàng loạt hiện số trang đã chọn cùng **Dịch**, **Nhân bản**, **↑ Lên**, **↓ Xuống**, **Xuất ZIP**, **Xoá**, **Chọn tất cả** và **Bỏ chọn**.

### 2. Dàn chữ nâng cao, điều hướng và chỉnh khung trực tiếp
- **Thao tác trực tiếp trên ảnh**:
  - Bấm **+ Khung chữ** rồi bấm/kéo trên ảnh (hoặc nhấn `Enter` khi ảnh đang lấy tiêu điểm), dùng công cụ **Chấm bong bóng tự động** (`bubble`) để bấm 1 chạm tạo khung vừa khít viền bong bóng, hoặc bấm **Quét bong bóng** để nhận diện hàng loạt toàn bộ bong bóng sáng trên trang theo thứ tự đọc RTL/LTR.
  - Chọn khung để kéo di chuyển (có **hút lưới tự động** vào tâm trang và cạnh/tâm các khung lân cận, kèm đường dẫn hướng căn thẳng; giữ `Alt` để tạm tắt), kéo **8 tay cầm co giãn** (hỗ trợ chuẩn cả khung đang xoay; khung xoay nghiêng được giữ sao cho các góc nhìn thấy không rời khỏi trang), hoặc kéo **tay cầm xoay** phía trên (giữ `Shift` để xoay theo nấc 15°). Nhấn `Esc` khi đang kéo để trả khung về vị trí trước khi kéo.
  - **Chọn nhiều khung (`Shift + bấm`)**: Kéo di chuyển cả nhóm, căn hàng 6 hướng (`Trái`, `Giữa ngang`, `Phải`, `Trên`, `Giữa dọc`, `Dưới`), chia đều khoảng cách (`Chia ngang`, `Chia dọc`), **Khớp cỡ chọn**, áp dụng mẫu, nhân bản cả nhóm (`Ctrl/Cmd+D`) hoặc xóa hàng loạt. Hoàn tác trong lúc đang chọn nhiều khung giữ nguyên nhóm đã chọn.
  - **Thu phóng 25%–400%** bằng nút `−`/`+`, `Ctrl + cuộn chuột` hoặc chuyển nhanh `Vừa trang` / `Kích thước gốc`.
  - **Kéo bàn vẽ (Pan)** bằng công cụ `Kéo bàn vẽ (Hand)`, giữ `Space + kéo` hoặc kéo chuột giữa.
  - Bấm **So sánh gốc** (phím `\`) để ẩn nhanh lớp redraw và chữ, hoặc bấm **Kéo so sánh** (phím `Shift + \`) để dùng thanh kéo rèm Before/After trực quan. Nút **☾ Tối / ☀ Sáng** trên thanh tiêu đề chuyển đổi nhanh **Chế độ tối (Dark Mode)**.
- **Tùy biến kiểu chữ & xem trước trực tiếp**:
  - Chỉnh **Nội dung**, **Font** (hỗ trợ **+ Nạp font** `.ttf`, `.otf`, `.woff`, `.woff2` từ máy và tự động lưu/khôi phục từ IndexedDB ở các lần mở sau), **Đậm / Nghiêng / IN HOA / Chữ dọc / Ôm bong bóng**, **Uốn chữ SFX** (`arc`, `arcDown`, `wave`), **Cỡ chữ**, **Giãn dòng (`0.8–2.2`)**, **Màu chữ**, **Canh chữ**, **Góc xoay**, **Viền chữ (stroke)**, **Đổ bóng (shadow)** và **Hình nền** (`Chữ nhật`, `Bầu dục`, `Bo góc`, `Bong bóng thoại`, `Bong bóng suy nghĩ`, `Bong bóng hét`) kèm **Màu nền**; bong bóng thoại/suy nghĩ có **đuôi** chỉnh bằng tay cầm trên ảnh, phím mũi tên khi tay cầm được chọn, nút hướng hoặc ô nhập % — đuôi đi theo khung khi kéo/thu/phóng/xoay. Font đóng gói sẵn: **Baloo 2** (600/800), **Patrick Hand**, **Mali** (400/600), **Be Vietnam Pro** (400/700) — bản woff2 latin/latin-ext/tiếng Việt từ Google Fonts (OFL 1.1, giấy phép trong `src/assets/fonts/`), chạy ngoại tuyến, không tải từ CDN. Mọi thay đổi đều xem trước trực tiếp trên ảnh.
  - Bấm **Khớp cỡ** hoặc **Khớp cỡ chữ cả trang** để tự chọn cỡ chữ lớn nhất không tràn khung.
  - Dùng **Nhân bản** (`Ctrl/Cmd+D`), **↑ / ↓ Lớp** (đổi thứ tự Z-index) và **Mẫu dàn chữ toàn cục** (có sẵn 4 mẫu manga cơ bản, tự lưu xuyên dự án, hỗ trợ **Xuất JSON / Nhập JSON** dùng chung trong nhóm).

### 3. Xóa chữ tự động & công cụ Retouch thủ công
- **Thanh công cụ dọc 44px (Tool Rail)**: Bám cạnh trái bàn vẽ với 11 công cụ SVG nét mảnh (Khung chữ, Kéo bàn vẽ, Chấm bong bóng, Khoanh vùng xóa, Giữ nền gốc, Thêm vùng xóa, Cọ vẽ, Sao chép nền, Tẩy chữ thông minh, Tẩy nét redraw, Hút màu), tự ẩn/hiện cỡ cọ theo ngữ cảnh.
- **Xóa chữ tự động**: Bật **Xóa chữ gốc trong khung** và chọn **Tự động** hoặc **Nền tranh phức tạp**. Desktop dùng PatchMatch C#. Web dùng inpaint cục bộ cho vùng nhỏ, giữ nét vẽ cắt qua mép và xóa cả viền khử răng cưa quanh chữ. Web giữ nguyên nền quá nhiều họa tiết để bạn chọn vùng bằng cọ Inpaint. Vùng vượt ngân sách của Worker dùng bộ ước lượng nền giấy. Nixio dùng lại các vùng xóa chưa đổi. Chỉnh cọ, độ nới hoặc làm mềm mặt nạ sẽ dùng lại nền đã dựng trong bộ đệm thay vì xử lý lại ảnh nguồn. Dùng **Khoanh vùng xóa** để tách vùng xóa khỏi vị trí khung chữ; dùng **Cọ giữ nền gốc** và **Cọ thêm vùng xóa** để tô mặt nạ; bấm **Đặt lại vùng xóa** để quay về mặc định.
- **Vẽ che, sao chép nền & làm sạch raw**:
  - **Hút màu (`eyedropper`)**: Bấm vào ảnh để lấy mã màu RGB chính xác cho cọ vẽ (`Shift + bấm` để đổi màu chữ khung đang chọn).
  - **Cọ vẽ che chữ (`paint`)**: Tô màu và độ đục tùy chỉnh trực tiếp lên lớp redraw.
  - **Cọ sao chép nền (`clone`)**: Giữ `Alt + bấm` vào vùng nền/screentone sạch để đặt điểm nguồn, sau đó kéo tô lên chữ cần che. Bật **Hòa biên (Poisson)** trên Desktop để tự động khớp sáng/chuyển sắc biên mượt như Healing Brush.
  - **Cọ tẩy chữ thông minh (`inpaint`)**: Tô trực tiếp lên chữ nằm trên nền tranh phức tạp không lặp (áo, kính màu, tóc, phong cảnh). Trên **Desktop**, lõi **C# Multi-Scale Gradient-Aware SIMD PatchMatch + EM Voting + Colour Adaptation + Poisson Seamless Blending** ([native/PatchMatchInpaint.cs](native/PatchMatchInpaint.cs), [native/PoissonBlend.cs](native/PoissonBlend.cs)) tái tạo kết cấu và giữ liền mạch nét vẽ; trên **Web**, tự động dùng fallback JS Fast-Marching + exemplar ([src/inpaint.js](src/inpaint.js)) — hoàn toàn không chạm điểm ảnh ngoài nét cọ và tự giữ kết quả qua Undo/Redo & xuất tệp.
  - **Cọ tẩy nét redraw (`retouch-erase`)**: Xóa cục bộ nét vẽ/inpaint bị lem lên nét nhân vật.
  - **Chỉnh tông ảnh** (menu **Ảnh → Chỉnh tông ảnh**) bổ sung **Levels/Gamma** (điểm đen 0–254, điểm trắng 1–255 phải lớn hơn điểm đen, Gamma 0,1–10), **Độ sáng / tương phản** (−100–100) và **Ngưỡng đen trắng** (0–255, tính theo độ chói), cùng **Ngưỡng tự động (Otsu)** tự tách mực/giấy theo histogram của từng trang; ảnh phẳng hoặc không có pixel hiện dùng ngưỡng dự phòng 128. Ngưỡng Otsu được tính lại trên ảnh đầy đủ khi áp dụng, vì vậy xem trước thu nhỏ chỉ mang tính tham khảo; vẫn có tương phản tự động, thang xám và đảo màu. Xem trước nhỏ dùng bảng tra JavaScript; khi áp dụng ảnh đầy đủ, Desktop tự dùng C# cho histogram/Otsu từ 4 MP, các phép LUT nhẹ và Web dùng Worker, giữ alpha và không sửa RGB của pixel trong suốt. Xem trước thu nhỏ luôn tính lại từ ảnh trước chỉnh; **Xem ảnh trước chỉnh** chỉ đổi phần xem trước, **Đặt lại thông số** đưa hiệu ứng đang chọn về thông số mặc định. Áp dụng xử lý ảnh nền ở độ phân giải đầy đủ, giữ nguyên lớp chữ/nét cọ và tạo một mốc Undo/Redo. Có thể chọn **Lấy lại ảnh gốc** trong phiên biên tập; tệp dự án và bản tự lưu chỉ giữ ảnh sau chỉnh, vì vậy cần giữ file scan nguồn. Các phép chỉnh tông lấy cảm hứng từ Photoshop/PhotoCraft, không nhúng SDK của hai sản phẩm.
  - **Tự chọn engine xử lý ảnh**: các đường tăng tốc được nối trực tiếp vào thao tác hiện có, không cần bật cài đặt riêng. Desktop dùng C# cho median, feather, đũa thần, tăng nét, ngưỡng thích ứng và dò bong bóng; histogram/Otsu từ 4 MP cũng dùng C#. Các phép LUT nhẹ dùng Worker để tránh chi phí RPC. Native thiếu/cũ/lỗi chuyển sang Worker; Web tự dùng Worker. Một client Worker dùng chung cho Raw, chỉnh tông, mask, dò bong bóng và nhập PSD, giữ nguyên bộ đệm đầu vào, chuyển bộ đệm kết quả bằng transferable và thay Worker khi lỗi/timeout. Môi trường không hỗ trợ Worker vẫn có đường JS dự phòng. Parser `ag-psd` và ghép lớp PSD chạy trong Worker, chỉ trả ảnh nền và metadata khung thoại; không thay parser hay định dạng dự án.
  - **Curves và Posterize** nằm trong **Ảnh → Chỉnh tông ảnh**. Curves chỉnh đầu ra ở ba mức 64, 128 và 192, nối tuyến tính các điểm và giữ hai đầu 0/255. Dùng để tách mực, sắc xám và nền giấy. Posterize giảm còn 2–255 bậc mỗi kênh để tạo mảng màu phẳng. Cả hai giữ alpha, hỗ trợ xem trước, áp dụng nhiều trang và Undo chung. Trợ lý có thể xem ảnh thử bằng `inspect_page_image` với `toneMode` rồi gợi ý thông số cho editor.
  - **Tăng nét & giấy scan lệch sáng**: trong **Ảnh → Chỉnh tông ảnh**, chọn **Làm nét có ngưỡng** (Unsharp) (mức tăng 0–300%, ngưỡng nhiễu 0–64) hoặc **Ngưỡng thích ứng (Sauvola)** (hệ số 0.05–0.5), cùng bán kính vùng lân cận 1–32 px. Thuật toán cửa sổ trượt giữ bộ nhớ phụ theo chiều rộng ảnh, bảo toàn alpha và RGB ẩn. Xem trước thu nhỏ chỉ để tham khảo; khi áp dụng dùng ảnh đầy đủ, hỗ trợ nhóm trang, Dừng và Undo chung như các hiệu ứng khác.
  - **Dò bong bóng nền**: chấm từng bong bóng hoặc quét trang dùng ảnh dò cạnh dài tối đa 640 px. C# xử lý flood-fill, lọc và loại vùng trùng; JS dùng chung quy tắc thứ tự đọc cho tối đa 24 vùng. Web chạy cùng thuật toán trong Worker; kết quả cũ bị bỏ khi trang/ảnh/dự án đã đổi.
  - **Chỉnh tông nhiều trang**: đánh dấu trang trong danh sách, mở **Ảnh → Chỉnh tông ảnh**, chọn hiệu ứng rồi đổi **Phạm vi áp dụng** thành **Các trang đã chọn trong danh sách**. Nhóm trang được chốt khi mở hộp thoại và xử lý theo thứ tự chương; xem trước chỉ hiển thị trang đang mở. Mọi hiệu ứng dùng cùng thông số cho nhóm, còn Otsu/tương phản tự động tự tính theo từng ảnh. Tiến độ hiển thị số trang đã hoàn tất. **Dừng xử lý** hoặc `Esc` yêu cầu dừng và đợi thao tác ảnh hiện tại kết thúc; kết quả chưa áp dụng bị bỏ, trang đã hoàn tất được giữ. Lỗi hoặc nguồn ảnh/dự án thay đổi cũng dừng lượt xử lý. Một mốc Undo/Redo chung phục hồi các trang đã chỉnh; lượt chưa chỉnh được trang nào không tạo mốc. Mỗi thời điểm chỉ mã hoá/giải mã một trang.
  - **Làm sạch raw (Xem trước 60fps / Cả chương)**: Mở hộp thoại **Làm sạch ảnh Raw** để kéo ngưỡng cân bằng trắng giấy scan, khử nhiễu JPEG giữ screentone và tăng sắc nét nhẹ với xem trước trực quan theo thời gian thực trước khi áp dụng cho trang đang mở hoặc hàng loạt cả chương (chạy đa luồng C# trên Desktop, chạy nền trên **Web Worker** ở bản Web, hoàn tác 1 bước bằng `Ctrl+Z`). Thanh **Khử lốm đốm** (bán kính 0–3, mặc định tắt) chạy lọc median hình đĩa để xoá chấm bụi scan: tích hợp ngay trong `clean_raw` C# trên Desktop, trong Worker trên Web. Worker C# cũ chưa hỗ trợ median sẽ dùng Worker Web dự phòng, không lọc lại hai lần.
  - **Đũa thần (Magic Wand)**: chọn công cụ Đũa thần rồi bấm vào khung đang chọn để giữ nền gốc cho vùng cùng màu (Alt+bấm để thêm lại vào vùng xóa, Shift+bấm để đảo vùng chọn trong khung làm sạch). Công cụ có dung sai 0–255 và chế độ liền kề. Vùng được chọn lại trên ảnh mỗi khi vẽ mặt nạ, chỉ trong khung làm sạch của khung thoại. Ô **Làm mềm biên** (0–32 px, mặc định 0 = giữ nguyên kết quả cũ) làm mờ Gauss mép vùng xóa để hoà vào trang. Thuật toán chuyển thể sạch từ PhotoCraft (MIT/Apache-2.0). Desktop dùng kernel C# cho đũa thần và feather; Web chạy kernel trong Worker, giữ nguyên thứ tự nét cọ và phép ghép alpha Canvas.
  - Bấm **Hoàn tác nét cọ** để bỏ nét cọ gần nhất hoặc **Xóa nét vẽ tay** để xóa toàn bộ nét retouch của trang hiện tại; cả hai bỏ qua nét nằm trong lớp đã khoá và báo lý do khi không còn nét nào sửa được. Bitmap retouch được cache cho một trang với tối đa 8 lớp và tổng cộng 12 triệu pixel. Nét cọ được lưu gọn dạng vector trong `.khungthoai` (v2, tự nâng lên v3 khi có bộ nhớ dịch/mẫu và v4 khi có lớp hoặc quyết định QA) và gộp tự động vào lớp `Nền đã xóa chữ` khi xuất PNG/PSD/ZIP.
- Panel **Lớp** ở cột phải là stack thật của từng trang, ghép từ dưới lên (nền → cọ → chữ): mỗi lớp có bật/tắt hiện, độ đục, đổi tên, đổi thứ tự, khoá/mở khoá, nhân bản lớp cọ và xóa; danh sách **Nét cọ** cho phép chọn, ẩn, xóa từng nét hoặc chuyển một nét sang lớp cọ khác thay vì xóa cả loạt. Một lớp đang khoá giữ nguyên tên, độ đục, thứ tự, vị trí và các nét cọ của nó — chỉ nút khoá còn bấm được — và chỉ lớp cọ mới nhân bản được vì lớp nền/lớp chữ vẽ chung cả trang. Phép đổi chỗ di chuyển cả hai đầu nên lớp kề cũng không đẩy được lớp đang khoá: nút lên/xuống hướng về phía lớp khoá bị tắt và thao tác bị từ chối mà không ghi Undo. Renderer ghép đúng thứ tự lớp, tệp xuất bỏ lớp đang ẩn và giữ nguyên thứ tự đó; bấm **Lấy lại ảnh gốc** để trả trang về ảnh quét trước khi làm sạch raw mà không cần `Ctrl+Z`.

### 4. Tìm & thay thế, hoàn tác và phím tắt
- Mở **Tìm & thay** (`Ctrl/Cmd+H` hoặc `Ctrl/Cmd+F`) để tìm kiếm/thay thế xuyên suốt chương (hỗ trợ phân biệt hoa/thường, khớp nguyên từ Unicode, gồm cả câu chưa đặt, tự bảo vệ không làm rỗng hoàn toàn nội dung khung).
- Lịch sử **Hoàn tác / Làm lại** giữ tối đa 40 thao tác trong phiên (tự gom chuỗi giữ phím mũi tên và gom trọn 1 lượt sửa của Trợ lý AI thành 1 mốc Hoàn tác).
- **Tự làm truyện** trong menu **Tệp** và màn hình biên tập trống. Chọn mẫu hoặc trang trắng, thêm tối đa 12 khung, kéo để di chuyển và kéo góc dưới phải để đổi cỡ. Thả ảnh PNG/JPEG/WebP vào một khung hoặc chọn tệp, rồi đổi zoom và kéo ảnh bên trong khung. Các ô vị trí/kích thước cũng thao tác được bằng bàn phím. **Tệp → Sửa khung truyện…** mở lại bố cục để chỉnh tiếp. Lưu bố cục dựng lại nền từ ảnh khung, giữ nguyên vị trí thoại/nét cọ và tạo một bước Undo. Tệp v5 giữ cả nền PNG để xuất và ảnh khung để chỉnh tiếp (tối đa 16 MiB mỗi ảnh, 64 MiB mỗi trang).
- **Ảnh → Cắt và nắn trang…** dùng cho scan trước khi dàn thoại, retouch hoặc dịch. Kéo góc để cắt chữ nhật hay nắn bốn góc, xoay phải 90°, kéo đường tham chiếu hoặc nhập góc cân thẳng. Xem kết quả thu nhỏ trước khi áp dụng. Ảnh đầy đủ được xử lý bằng C# trên Desktop theo cài đặt engine và đi qua Web Worker trên Web. Áp dụng tạo một bước Undo. Nixio chặn phép đổi hình học khi đã có khung thoại hoặc nét retouch để giữ tọa độ.
- **Cài đặt** mở cửa sổ lớn bằng nút bánh răng trên thanh đầu trang/Agent hoặc `Ctrl/Cmd+,`, có tìm kiếm xuyên 5 nhóm **Chung / Biên tập / Xử lý ảnh / AI / Giới thiệu**, điều hướng bàn phím và `Esc` để đóng. Các phần ngôn ngữ, giao diện, phím tắt, cập nhật, khóa API, model/nhà cung cấp và cấu hình Agent nằm trong cùng cửa sổ.
- **Cá nhân hóa** áp dụng ngay và nhớ trên thiết bị: cỡ giao diện Mặc định/Lớn, bàn vẽ chấm/trơn, cỡ cọ mặc định 1–200, hệ số zoom khi giữ Ctrl/Cmd và cuộn 1.05–1.35, dung sai dò bong bóng 0–255 và lề trong 0–0.2. **Engine bộ lọc và dò vùng** mặc định Tự động (dùng C# khi phù hợp), có thể chọn Web Worker cho chỉnh tông, nắn trang, feather, đũa thần và bong bóng; Raw/OCR giữ đường xử lý đang có. Khởi động lại vẫn dùng lựa chọn đã lưu. **Đặt lại cá nhân hóa** chỉ trả các tùy chỉnh này về mặc định; khi kho bị chặn, tùy chỉnh vẫn áp dụng trong phiên và giao diện báo chưa lưu được.
- Thêm model hay endpoint mới bằng tệp `model-config.json` (hoặc khối JSON trong **Cài đặt → AI → Model & nhà cung cấp tùy chỉnh**): danh mục dùng chung cho bản dịch và Agent, tối đa 16 nhà cung cấp × 40 model, có **Nhập/Xuất JSON** và **Khôi phục mặc định**. Khóa API không nằm trong tệp. Xem [docs/model-config.md](docs/model-config.md).
- **Lịch sử thao tác có tên** (`Ctrl/Cmd + Shift + H`): mỗi mốc là một câu tiếng Việt cụ thể kèm giờ (`Làm sạch raw trang 1`, `Dịch trang 3`, `Đẩy khung bằng phím`), gõ không dấu vẫn tìm được (`lam sach` khớp "Làm sạch…"), dùng `↑`/`↓` để chọn mốc và `Enter` để nhảy — nhảy lùi vẫn giữ nguyên phần **Làm lại**, còn nút **Về mốc cũ nhất** đưa về trạng thái trước thao tác cũ nhất còn lưu. Một phiên sửa khung hoặc một đợt đẩy khung bằng phím chỉ chiếm đúng một mốc.

| Phím tắt | Tác dụng |
|---|---|
| `Ctrl / Cmd + ,` | Mở cửa sổ Cài đặt |
| `Ctrl / Cmd + Z` | Hoàn tác |
| `Ctrl / Cmd + Shift + Z` hoặc `Ctrl + Y` | Làm lại |
| `Ctrl / Cmd + Shift + H` | Mở lịch sử thao tác có tên (tìm & nhảy tới mốc) |
| `Ctrl / Cmd + D` | Nhân bản khung đang chọn |
| `Ctrl / Cmd + H` (hoặc `F`) | Mở hộp thoại Tìm & thay thế |
| `Ctrl + Cuộn chuột` | Thu phóng bàn vẽ (25%–400%) |
| Giữ `Space` + Kéo / Chuột giữa | Kéo bàn vẽ (Pan) |
| `\` | Bật / tắt so sánh ảnh gốc |
| `Shift + \` | Bật / tắt thanh kéo so sánh gốc (Before/After) |
| `Shift` + Kéo tay cầm xoay | Xoay khung theo nấc 15° |
| `Shift` + Bấm khung | Chọn nhiều khung để kéo nhóm / căn hàng |
| `Alt` + Kéo khung | Tạm tắt hút lưới tự động |
| `Alt` + Bấm (khi chọn Cọ sao chép nền) | Đặt điểm nguồn sao chép |
| `G` | Mở nhóm ô **Hình học** của khung đang chọn (chỉ khi không gõ trong ô nhập) |
| Phím mũi tên (khi chọn khung) | Dịch khung 1 px (giữ `Shift`: 10 px), tự hút lưới trừ khi giữ `Alt`; dùng được cả khi tiêu điểm đang ở bàn vẽ. Khi chưa chọn khung, mũi tên trái/phải tại bàn vẽ chuyển trang theo hướng đọc |
| Phím mũi tên khi focus tay cầm co giãn | Đổi kích thước khung 1 px (`Shift`: 10 px) |
| Phím mũi tên khi focus tay cầm xoay | Xoay 15° (`Shift`: 45°) |
| `Esc` | Huỷ thao tác phím đang chạy và trả khung về trước khi bắt đầu; hủy lượt kéo chuột đang dở; huỷ chọn nhiều trang |
| `Ctrl / Cmd + A` (khi focus danh sách trang) | Chọn cả chương cho thanh thao tác hàng loạt |
| `Space` (khi focus một trang trong danh sách) | Chọn / bỏ chọn trang đó |
| `Delete` / `Backspace` | Xóa khung (hoặc nhóm khung) đang chọn |
| `Enter` (khi focus bàn vẽ) | Đặt khung chữ ở giữa trang |
| `?` | Mở bảng phím tắt |

Các phím biên tập (`Ctrl/Cmd+Z`/`Y`, `Ctrl/Cmd+D`, `Delete`/`Backspace`, phím mũi tên, giữ `Space`, `\`, `G`) chỉ tác động khi màn hình biên tập đang hiển thị: trong **Thư viện** chúng không chạm tới khung hay lịch sử của dự án đang mở, còn các phím toàn cục (tìm & thay, lịch sử thao tác, `?`, `Esc` bỏ chọn trang) vẫn dùng được. `Space` khi focus tiêu đề của một nhóm thu gọn (ví dụ **Vị trí & kích thước**) bật/tắt nhóm đó theo mặc định trình duyệt thay vì kích hoạt chế độ kéo bàn vẽ.

### 5. Dịch ảnh & khung thoại bằng Gemini / Local LLM, OCR cục bộ & Trợ lý AI Harness v3

- **Cài đặt → AI → CLI cục bộ** tự tìm `codex`, `claude` và `agy` trên Desktop. Nút **Hiện vị trí** mở thư mục của tệp tìm được. Cài đặt, xác thực và chạy lệnh thực hiện trong công cụ chính thức. Gửi yêu cầu AI từ Nixio dùng các nhà cung cấp API đã cấu hình trong mục AI. [Codex CLI](https://learn.chatgpt.com/docs/codex/cli) · [Claude Code](https://code.claude.com/docs/en/setup) · [Google Antigravity](https://antigravity.google/docs/getting-started/)
- **Anthropic API, gói ChatGPT & model riêng**: chọn **Anthropic API (Claude)** để dùng khóa Anthropic Console (Claude Sonnet/Opus/Fable/Haiku 5.x), hoặc **ChatGPT** để bấm **Tiếp tục với ChatGPT** và dùng gói ChatGPT qua luồng *Sign in with ChatGPT* chính thức (OAuth PKCE trên `127.0.0.1`, token chỉ nằm ở main process trong kho bảo mật, chỉ gọi `/v1/responses`). Với OpenAI-compatible có thể dán khối `provider` giống `opencode.json` (tối đa 24 nhà cung cấp × 64 model, khóa không bao giờ nằm trong JSON). Nixio không có đăng nhập tài khoản Claude vì Anthropic không cho ứng dụng bên thứ ba dùng gói Claude Free/Pro/Max. Chi tiết: [docs/providers.md](docs/providers.md).
- **Gemini API & OpenAI-compatible / Local LLM**: Mở **Dịch ảnh & LLM (Gemini / Local)**, chọn **Gemini API** hoặc **OpenAI-compatible / Local LLM** (có cấu hình sẵn cho **Ollama** `http://localhost:11434/v1`, **LM Studio** `http://localhost:1234/v1`, **OpenRouter**, **OpenAI** hoặc server **Hy-MT2 Manga / vLLM** cục bộ; chỉ cho phép HTTPS hoặc HTTP loopback `localhost`/`127.0.0.1` và **không bao giờ lưu API key vào `.khungthoai`**). Trên **Desktop**, khóa được gửi một chiều vào kho khóa hệ điều hành (`safeStorage`): renderer chỉ nhận trạng thái `đã lưu/chưa lưu`, còn main process tự dựng request và tự đính khóa — không có đường đọc lại, không nhận URL/method/header từ renderer. Trên **Web** không có kho khóa hệ điều hành, nên khóa chỉ sống trong phiên làm việc hiện tại và mất khi tải lại trang (khóa cũ từng lưu dạng văn bản thuần được chuyển vào kho hoặc xóa khỏi `localStorage`).
  - **Dịch các khung chữ đang có**: Dịch trực tiếp các khung đã OCR cục bộ bằng Tesseract (hoặc tạo thủ công) mà **không cần model Vision** — tương thích hoàn toàn với các model dịch chữ thuần như Hy-MT2 Manga, Qwen2.5, Llama, Gemma.
  - **Dịch trang đang mở / Dịch cả lượt / Tiếp tục dịch chương / Ghép nghĩa kịch bản**: Hỗ trợ ngữ cảnh qua trang và **Bảng thuật ngữ** (`từ gốc = từ dịch`, kèm chỉ thị `@alias`/`@variant`/`@pos`/`@keep`/`@prefer`/`@forbid` và quan hệ `@broader`/`@narrower`/`@related`/`@conflict`). [Tài liệu Gemini](https://ai.google.dev/api/generate-content)
  - **Bộ nhớ dịch & dịch tăng dần**: mỗi cặp đã dịch được lưu kèm văn bản nguồn, cặp ngôn ngữ, phiên bản glossary, trang và kiểu khung; lần sau tra **khớp chính xác** rồi **khớp gần** (bỏ dấu tiếng Việt, ngưỡng 0.8). Cặp do người dùng duyệt được tự áp, cặp do máy dịch chỉ hiện gợi ý để chọn. **Tiếp tục dịch chương** dựa trên dấu vân tay đầu vào (`text + ngôn ngữ + glossary + kiểu khung`) nên chỉ gửi những khung đã cũ, bỏ qua trang đã xong và giữ nguyên kết quả đã đặt. Một khung đã dịch luôn được gửi lại bằng **dòng gốc** mà lần dịch trước đã ghi lại (không phải bản dịch đang hiển thị), kể cả khi nó cũ vì đổi thuật ngữ, đổi ghi chú hay ảnh trang; khung chỉ còn tên giữ chỗ (`Thoại 1`…) không bao giờ được gửi đi. Đổi thuật ngữ qua **biệt danh** (`@alias`) hay đổi chỉ thị `@keep`/`@forbid`/`@variant`/`@prefer` cũng làm cũ đúng những khung nhắc tới thuật ngữ đó.
- **OCR trên máy (Desktop)**: Sau khi cài Tesseract cùng gói ngôn ngữ, dùng mục **OCR trên máy** để tiền xử lý (phóng lớn bilinear 1×–3×, giảm nhiễu, xoay 0/90/180/270°), chọn chế độ chữ dọc Nhật (`jpn_vert`), gom dòng gần nhau và kiểm tra/chỉnh sửa trong cửa sổ duyệt kết quả kèm ảnh cắt và độ tin cậy trước khi **Đặt lên trang**. Xem chi tiết cấu hình trong [native/README.md](native/README.md).
- **Trợ lý AI · Agent Harness v3, AI Vision & Web Search**: Bấm nút **Trợ lý AI** trên thanh tiêu đề để mở khung chat agent đa bước (dùng chung cấu hình **Gemini**, **Local/OpenAI LLM**, **Anthropic** hoặc **ChatGPT** ở cột trái):
  - **Thanh model trong khung chat**: chọn **Gemini** hoặc endpoint đã lưu, thêm/sửa endpoint (tên, Base URL, model, khóa API — trên Desktop khóa nằm trong kho `safeStorage` của main process, không bao giờ vào `localStorage`) và chọn mức **Effort** cho lượt kế tiếp (mặc định không gửi trường nào; tối đa 12 endpoint).
  - **AI Vision (`inspect_page_image`)**: Cho phép AI Agent soi trực tiếp vùng ảnh trang truyện đa phương thức (Gemini `inlineData` & OpenAI `image_url`) để kiểm tra biểu cảm, SFX, ngữ cảnh tranh và tự động tỉa ảnh đính kèm cũ khi nén ngữ cảnh.
  - **Glossary & QA Linter 0-token (`lint_chapter_qa`)**: Rà tức thì toàn chương (không tốn token LLM) để phát hiện chữ chưa dịch, lệch từ điển thuật ngữ (alias/biến thể/dạng bị cấm/xung đột xưng hô), placeholder còn sót, lỗi dấu câu (hỗ trợ tự sửa `autoFixPunctuation`), đồng thời gắn trực tiếp vào bước rà trước khi xuất (**Export Preflight**).
  - **SSE Token & Reasoning Streaming**: Hiển thị câu trả lời và suy luận (`reasoning_content` / `thought`) theo thời gian thực ngay khi sinh ra cho cả Gemini và OpenAI-compat/DeepSeek-R1/Qwen. Nếu API tương thích OpenAI kết thúc mà chưa trả nội dung, suy luận hay lời gọi công cụ, trợ lý tự thử lại trong giới hạn số lần và ngân sách của lượt chat. Với DeepSeek Flash/V4, yêu cầu tiếp theo trong cùng lượt giữ nguyên phần suy luận của lời gọi công cụ.
  - **Mức suy luận AI** trong **Cài đặt** có mức theo model, thấp, vừa và cao. Thiết lập được nhớ trên thiết bị, áp dụng cho chat và nén lịch sử bằng AI trên các model Gemini, OpenAI suy luận, GPT-OSS và DeepSeek Flash/V4 tương thích.
  - **Đo ngân sách ngữ cảnh thực tế (`Context Budget Meter`) & Tự nén thông minh**: Đọc token thực từ API (kèm bộ ước lượng dự phòng), hiển thị % ngữ cảnh với cảnh báo màu, tự tỉa kết quả công cụ cũ (`retainHeadTailText`, `pruneOldToolResults`) và hỗ trợ nén tức thì hoặc tóm tắt bằng LLM (`/compact ai`). Với nén xác định (không dùng LLM), mốc tóm tắt chỉ được tạo khi giữ được ít nhất một chi tiết và ngắn hơn đúng phần đã gộp; lịch sử quá ngắn hoặc không đủ chỗ cho chi tiết được giữ nguyên. Tóm tắt bằng LLM (`/compact ai`) không có bảo đảm giảm số ký tự này.
  - **Gom 1 mốc Undo cho cả lượt AI + Thẻ tóm tắt Diff**: Mọi thao tác sửa trong 1 lượt AI được gom thành 1 mốc Hoàn tác duy nhất kèm thẻ xem nhanh khung thêm/sửa/xóa và nút **Hoàn tác cả lượt AI này**.
  - **Duyệt từng thay đổi & Ghi–phát lại lượt chạy**: **Duyệt từng thay đổi của AI** (mặc định bật) cho thẻ review liệt kê từng khung thêm/sửa/xoá kèm ô chọn riêng, **Chấp nhận tất cả** / **Áp dụng mục đã chọn** / **Từ chối tất cả**; phần được duyệt vẫn chỉ chiếm một mốc Hoàn tác. Mỗi lượt chạy được ghi có giới hạn (lời nhắc, quyết định của model, công cụ kèm tham số và kết quả, token/chi phí, thời gian), khóa API/header nhạy cảm được ẩn trước khi lưu; `/replay [id|latest]` phát lại đúng chuỗi công cụ mà **không gọi nhà cung cấp và không chạy lại công cụ**, và xuất được bản ghi ra JSON.
  - **Bộ công cụ Web Search an toàn (`web_search`, `fetch_url`) & Web-Taint Write Gate**: Trên Desktop tự động tra miễn phí qua **DuckDuckGo + Jisho.org + Wikipedia** với **DNS IP Pinning** chống SSRF/DNS rebinding và giới hạn chống decompression bomb; ngay khi lượt chat đọc nội dung web không đáng tin, mọi công cụ ghi tự động yêu cầu người dùng phê duyệt.
  - **57 công cụ biên tập và kiểm tra** được liệt kê trong [hướng dẫn Agent](docs/agent-guide.md). Mỗi công cụ khai báo schema và quyền. Công cụ đọc có thể chạy song song trong giới hạn của Harness, còn công cụ sửa chạy tuần tự để duyệt thay đổi.
  - **Công cụ kịch bản theo DeepSeek Harness** lọc và phân trang tên trang, đọc từng đoạn kịch bản với câu nguồn đã lưu, và thay đúng một đoạn khớp trong khung thoại. Sửa kịch bản đi qua quyền biên tập, duyệt thay đổi và cơ chế hoàn tác hiện có. Kết quả công cụ tràn sang kho `recall_output` chỉ thuộc về dự án đã đọc nó: mở dự án khác là kho được xóa.
  - **Dàn lời thoại chưa đặt** dùng `/letter` trên trang đang mở hoặc `/letter trang 5` để chỉ định trang. Agent xem vị trí trên canvas và đề xuất đặt từng câu. Khi bạn chấp nhận, khung mới được tạo và câu được chuyển khỏi hàng chờ trong cùng một thao tác có thể hoàn tác.
  - **Kế toán token & chi phí**: bảng **Kế toán token & chi phí** trong panel chat ghi token thật từ API cho từng lượt (kèm ước lượng khi provider không trả), cho nhập giá USD/1M token theo từng model, tổng hợp theo model/phiên/trang, cảnh báo khi chạm % hạn mức (mặc định 80%) và **chặn gọi khi vượt hạn mức** kèm thông báo rõ; model chưa nhập giá vẫn được đếm token nhưng ghi “chưa đặt giá”.
- **Kiểm tra cập nhật & Trung tâm Thông báo**:
  - Bấm **Cập nhật** trên thanh tiêu đề (hoặc để app tự kiểm tra âm thầm 24 giờ/lần khi khởi động) để so sánh SemVer 2.0 với GitHub Releases (`wiothemilo-lang/Nixio`), xem ghi chú phát hành, danh sách tệp tải và tùy chọn **Bỏ qua bản này**.
  - Trên Desktop, nút chính tải gói phù hợp hệ điều hành và kiến trúc. Nixio tải vào tệp tạm, kiểm tra kích thước và SHA-256 từ GitHub Releases rồi mới công bố gói. Một dòng tiến độ duy nhất chuyển từ **đang tải** sang **đang xác minh** rồi **đang sao lưu**; phần trăm chỉ hiện khi có số liệu thật, bước không có phần trăm dùng thanh tiến độ không xác định. Bạn có thể đóng hộp thoại để tiếp tục làm việc, mở lại mục **Cập nhật** để xem tiến độ, **Tiếp tục tải trong nền** hoặc hủy khi còn đang tải; không nhánh nào tự khởi động lại Nixio.
  - Trên Windows, macOS và Linux (x64 hoặc arm64), nút chính ở đầu hộp thoại là **Cập nhật và khởi động lại**. Một lần bấm chạy trọn tải → xác minh → sao lưu → khởi động lại, không hỏi lại lần hai. Bật **Tự tải bản nhẹ tương thích khi khởi động** nếu muốn Nixio tự tải gói đã xác minh khi phát hiện phiên bản mới; tùy chọn mặc định tắt và chỉ chuẩn bị bản cập nhật. Khi tải xong, Nixio thông báo **Sẵn sàng khởi động lại** và chờ bạn chọn **Khởi động lại để cập nhật**. Nixio giữ Electron, gói OCR và ứng dụng đã cài. Bản cập nhật chỉ thay mã ứng dụng và bộ xử lý ảnh trong hồ sơ người dùng.
  - Gói nhẹ phải khớp chữ ký Ed25519 của khoá phát hành đã commit (`desktop/release-key.pub`) ngoài SHA-256: bản bị thay byte, ký bằng khoá khác hoặc không có chữ ký thì Nixio chỉ mở thư mục cài đặt và nói rõ lý do.
  - Nixio sao lưu cả thay đổi chưa lưu thủ công và đối chiếu lại SHA-256 của bản sao ngay trước khi cho phép cập nhật, kể cả khi tệp bị sửa mà giữ nguyên kích thước. Ứng dụng mở lại dự án từ bản sao sau khi khởi động lại và tự quay về bản chạy được nếu bản mới khởi động lỗi. Nếu mở lại dự án thất bại, ứng dụng cảnh báo và giữ yêu cầu phục hồi để thử lại ở lần khởi động tiếp theo. Dùng **Cập nhật → Sao lưu và quay về phiên bản trước** để quay lại thủ công, kể cả khi mạng bị ngắt.
  - Nút **Kiểm tra lại** thử lại ngay khi mất mạng hoặc cần làm mới kết quả. Lỗi được phân biệt rõ: mất mạng khi kiểm tra, tải hoặc xác minh thất bại, và sao lưu thất bại. Ứng dụng giữ nguyên cửa sổ và đưa hành động kế tiếp — **Thử lại cập nhật** hoặc **Thử lại sao lưu**; bản tải đã xác minh được giữ lại để thử sao lưu mà không phải tải lại. Trong khi chờ hủy, nút Hủy tạm khóa. Khôi phục dự án từ backup khi mở app vẫn chạy nếu truy vấn khả năng quay lui thất bại. Nếu cập nhật nhẹ chưa khả dụng, hộp thoại giải thích lý do (ví dụ Electron thay đổi hoặc thiếu gói nhẹ có chữ ký) và mở mục **Bộ cài đặt đầy đủ** với các gói đã xác minh phù hợp máy đang chạy. Khi tải gói Linux (`.rpm`, `.deb`, `.tar.gz`), hộp thoại hiển thị sẵn lệnh cài đặt/nâng cấp (ví dụ `sudo dnf upgrade ./nixio-….rpm`) kèm nút sao chép 1 chạm.
  - Bản đầu tiên hỗ trợ cập nhật nhẹ cần được cài bằng gói đầy đủ; bản thay Electron (hoặc thay bộ OCR đi kèm) hiển thị lý do và nút tải bộ cài đầy đủ. Sau khi tải, Nixio sao lưu dự án rồi mở thư mục chứa bộ cài — không tự chạy bộ cài. Nếu sao lưu không thành công, bản cài đã tải vẫn được giữ và bạn có thể thử lại hoặc chỉ mở thư mục; hãy lưu dự án và đóng Nixio trước khi tự cài. Sau cập nhật nhẹ, trình quản lý gói của hệ điều hành vẫn ghi phiên bản của gói đã cài. Phiên bản thực tế hiển thị trong Nixio.
  - **Trung tâm Thông báo** (nút **Thông báo** có huy hiệu chưa đọc + toast góc dưới phải tự ẩn, tạm dừng khi rê chuột): Tự động cảnh báo **khung tràn chữ** kèm nút 1 chạm **Khớp cỡ cả trang**, **nhắc lưu dự án** khi có nhiều chỉnh sửa chưa lưu ra tệp `.khungthoai`, báo hoàn tất xuất/dịch hàng loạt, báo chỉnh sửa của Trợ lý AI kèm nút **Hoàn tác**, phát hiện mất/có lại kết nối mạng và nhắc bản tự lưu phục hồi.

### 6. Dự án `.khungthoai`, tự lưu và xuất tệp
- **Lưu / Mở dự án**: Phiên biên tập được mở khóa khi bước dọn phiên đọc gặp lỗi, đồng thời giữ lỗi đọc ban đầu để chẩn đoán. Tệp `.khungthoai` là một header nhị phân (`KHUNGTHOAI\n` + độ dài manifest) bọc manifest JSON và ảnh gốc. Định dạng `.khungthoai` và magic `KHUNGTHOAI` được giữ nguyên để mở lại dự án cũ; đây là định danh kỹ thuật của định dạng, không phải tên thương hiệu. Bản ghi **v2** lưu ảnh gốc, mã dự án phục hồi, thứ tự trang, kịch bản, khung thoại (kiểu chữ nâng cao, viền, đổ bóng, font tùy chỉnh, vùng xóa, nét cọ), nét retouch (`paint`, `clone`, `inpaint`), mẫu dàn chữ, bảng thuật ngữ và tiến độ dịch; **v3** thêm bộ nhớ dịch và `templateId`; **v4** thêm stack lớp của từng trang và quyết định QA triage. Tệp chỉ khai báo đúng phiên bản nó cần, nên bản cũ vẫn mở được tệp không dùng tính năng mới, còn app hiện tại đọc tương thích ngược **v1–v6**. Bố cục khung truyện dùng v5 và nối ảnh nguồn của từng khung ngay sau ảnh nền của trang tương ứng; hình nền bong bóng (đuôi thoại/suy nghĩ) dùng **v6**.
- **Tự lưu phục hồi**:
  - *Bản Web*: Tự lưu phiên hiện tại vào IndexedDB mỗi 20 giây khi có thay đổi và khi ẩn/rời tab. Mỗi bản lưu ghi kèm mã dự án, số hiệu chỉnh sửa, thời điểm và tab đã ghi, và **mỗi page instance sở hữu một slot riêng**: lưu lại chỉ thay slot của chính nó, không bao giờ dọn bản của tab khác, nên hai tab mở hai dự án khác nhau — hoặc cùng một dự án với nội dung lệch nhau, kể cả tab nhân bản chia sẻ `sessionStorage` — đều giữ được bản riêng thay vì ghi đè lẫn nhau. Kho giữ tối đa 8 bản và 3 bản mỗi dự án; khi đã đầy, lần lưu mới bị từ chối kèm hướng dẫn bỏ bớt một bản cũ, các bản đã có vẫn nguyên và phiên hiện tại tiếp tục ở trạng thái chưa lưu. Danh sách **Bản tự lưu trên trình duyệt** hiển thị từng bản (tên tệp, số trang, thời điểm, bản cũ/phiên khác) để chọn đúng bản rồi **Khôi phục bản đã chọn** hoặc **Bỏ bản đã chọn**; bản ghi cũ `latest` của phiên bản trước và font đã nạp được chuyển đổi, giữ nguyên.
  - *Bản Desktop*: **Dự án gần đây và phục hồi** liệt kê từng dự án (các nút mở và khôi phục theo ngôn ngữ giao diện) cùng tối đa 10 mốc tự lưu gần nhất, 3 bản sao lưu riêng (có nút **Tạo bản sao lưu ngay** để tạo mốc được kiểm tra SHA-256 bất cứ lúc nào). Có thể khôi phục bản `.bak` cạnh tệp gốc, kể cả khi tệp chính bị mất. Nếu tệp chính được lưu và bản sao mới không ghi được, ứng dụng báo rằng bản sao cũ vẫn được giữ. Trạng thái **Còn thay đổi chưa lưu** phản ánh việc lưu tệp thủ công.
  - *Đóng app*: Chỉ thoát ngay khi thay đổi hiện tại đã nằm trong tệp hoặc một bản tự lưu đọc lại được. Nếu worker C# còn đang khởi động hoặc thiếu, app ghi bản tự lưu trình duyệt dự phòng, xác nhận đúng bản ghi của số hiệu chỉnh sửa hiện tại rồi mới đóng; sửa tiếp trong lúc đang ghi thì bản mới nhất được ghi lại. Khi không ghi được bản nào (kho đầy, trình duyệt chặn, tác vụ chưa xong), app hỏi rõ trước khi bỏ thay đổi và giữ cửa sổ mở nếu người dùng hủy. Lưu dự án thủ công không xóa bản tự lưu nào, và thao tác tải tệp không được tính là đã lưu.
- **Rà trước khi xuất & Xuất tệp**: Kiểm tra font thiếu/lỗi trên đúng các trang được chọn, câu chưa đặt, chữ tràn khung, trang lỗi/chưa dịch xong trước khi xuất **PNG**, **PSD chữ** (tách `Ảnh gốc`, `Nền đã xóa chữ`, nhóm `Thoại` chỉnh sửa được kèm Photoshop Layer Style `stroke`/`dropShadow` — xem [ag-psd](https://github.com/Agamnentzar/ag-psd#updating-text-layers); từng lớp trong nhóm `Thoại` mang đúng độ đục của lớp chữ nên ghép lại PSD cho ra đúng ảnh canvas, kể cả khi nhiều khung chồng nhau), **PSD ảnh**, hoặc **ZIP cả lượt**. Nếu phát hiện chữ phải dùng font dự phòng, hộp thoại cho chọn rõ **Quay lại xử lý font** hoặc **Tiếp tục xuất**; riêng **PSD có lớp chữ** luôn nhắc rằng máy mở tệp PSD cần cài sẵn các font đã dùng để giữ nguyên cách dàn chữ. Các tác vụ OCR, tiền xử lý và mã hóa PNG hiển thị tiến độ trong bảng **Tác vụ** kèm nút **Hủy** trên worker ảnh tách biệt.
- **Bàn giao dự án dùng font riêng**: Tệp `.khungthoai` chỉ lưu **tên font** dự án tham chiếu (giữ nguyên tương thích v1–v6), còn tệp font tự nạp được lưu cục bộ trên máy qua IndexedDB. Khi bàn giao cho máy khác, hãy gửi kèm tệp `.khungthoai` cùng các tệp font riêng (`.ttf`/`.otf`/`.woff`/`.woff2`). Khi mở dự án trên máy mới, tên font vẫn giữ nguyên trong ô chọn và bảng **Vấn đề** sẽ gom cảnh báo theo từng font (số trang, số khung, bấm để nhảy tới đúng khung). Bấm **Nạp lại font** và chọn tệp font cục bộ (không cần trùng tên tệp): sau khi `FontFace` nạp thành công, Nixio lưu font vào kho cục bộ theo đúng tên dự án đang dùng, vẽ lại canvas và tự kiểm tra lại tràn chữ bằng font thật.
- **Bàn giao dự án dùng model riêng**: Dự án lưu trên máy có model Gemini tùy chỉnh trong danh mục vẫn **mở được** trên máy chỉ có danh mục mặc định. Mã model được giữ nguyên trong ô chọn với nhãn “không có trong danh mục máy này”, và lưu lại ghi đúng mã đó nên nội dung không đổi sau khi mở–lưu–mở lại; danh mục cục bộ không bị ghi tự động. Trước khi gửi yêu cầu AI (Dịch, Trợ lý AI), người dùng phải chọn một model mà danh mục máy này liệt kê — ô chọn hiện model không khả dụng sẽ chặn lượt gửi kèm thông báo. Nếu danh mục nạp lại sau khi mở và đã có model đó, nhãn trở lại bình thường; nếu danh mục bỏ model đang dùng, mã model được giữ lại dưới dạng không khả dụng thay vì bị xóa âm thầm. Các thiết lập có tập giá trị cố định (hướng đọc, ngôn ngữ nguồn/đích, hồ sơ xuất) vẫn từ chối giá trị ngoài tập khi mở tệp.
- **QA Triage trong hộp thoại Rà trước khi xuất**: mỗi finding có mã do linter gắn và một dấu vân tay văn bản của khung, nên quyết định không "dính" sang khung khác khi khung bị xoá; bảng lọc theo trạng thái (**Chờ xử lý**, **Chấp nhận**, **Bỏ qua**, **Đã sửa**, **Báo sai**), mức độ, trang và loại. Quyết định lưu vào dự án v4 nên lần rà sau không nhắc lại — và một lượt rà không dựng được nền dọn chữ của trang nào đó (`incompleteCleanup`) không bao giờ tự ý gỡ quyết định cũ, vì phép kiểm tra pixel của trang đó chưa chạy; chỉ lượt rà hoàn chỉnh đủ dữ kiện mới gỡ quyết định của lỗi đã thật sự biến mất. Bấm **Vẫn xuất** khi cảnh báo còn mở sẽ ghi lại quyết định đó thay vì bỏ qua âm thầm. Bảng cũng chạy các quy tắc của **hướng dẫn phong cách** (dấu ngoặc, viết hoa, SFX) cùng với kiểm tra thuật ngữ, và nút **Áp dụng & tiếp** sửa đúng từ sai ngay trong câu rồi giữ nguyên phần còn lại của lời thoại. Trang còn finding chưa xử lý được đánh dấu **Cần duyệt** trong danh sách trang và thanh trạng thái.
- **Chưa đặt**: lượt dịch cả trang hay ghép kịch bản chỉ thay thế những dòng nó vừa đọc; các dòng chưa đặt do OCR cục bộ hoặc do một lần ghép trước để lại vẫn ở lại trong hàng chờ.
- **Hồ sơ xuất theo nền tảng**: chọn trong hộp thoại xuất — **Bản gốc** (PNG, giữ khổ), **NAVER WEBTOON** (800×2000, JPEG .92), **KakaoPage** (720×2000, lề 40/0/40/0), **Tapas** (940×1500, JPEG .9), **WEBTOON Canvas** (800×1600, PNG). App chia mảnh đúng chiều cao, chèn lề an toàn, ghi `manifest.json` mô tả hồ sơ/khổ/nguồn và nén ZIP với tem thời gian cố định để cùng đầu vào cho ra tệp **tất định byte-for-byte**. Trên Desktop, hộp thoại lưu của hệ điều hành chọn đích và worker C# ghi từng mảnh vào ZIP tạm, kiểm tra manifest rồi mới thay tệp đích. Tên, thứ tự và bytes ảnh dùng chung với Web. Web và worker cũ dùng JSZip. Có thể đo riêng bước ghi ZIP trên Linux bằng `node scripts/benchmark-profile-zip.mjs`.

### 7. Mẫu dự án, phong cách dịch, trợ năng & đa ngôn ngữ
- **Mẫu dự án** (**Tệp → Mẫu dự án…**): 4 mẫu dựng sẵn — **Manga trắng đen (Nhật → Việt)**, **Manhwa (Hàn → Anh)**, **4-koma (Nhật → Việt)** và **Webtoon dọc (cắt dải)** — cộng tối đa **40 mẫu người dùng**. Một mẫu gói hướng đọc, model, ngôn ngữ nguồn/đích, ghi chú dịch, glossary, mẫu dàn chữ, font và định dạng xuất; **không bao giờ chứa kịch bản** vì đó là nội dung trang. Có thể áp dụng cho dự án đang mở, tạo dự án mới từ mẫu, lưu thiết lập hiện tại thành mẫu, đổi tên/ghi đè/xoá và **xuất/nhập JSON** để chia sẻ trong nhóm.
- **Hướng dẫn phong cách dịch của dự án** (nút **Hướng dẫn phong cách…**): 6 nhóm quy tắc — giọng điệu/văn phong, xưng hô & đại từ, kiểu dấu ngoặc kép, cách viết hoa, xử lý SFX và ghi chú tự do. Quy tắc lưu cùng tệp dự án, tự chèn vào mọi lượt dịch và được **QA Linter 0-token** dùng để bắt dấu ngoặc sai quy tắc; công cụ `check_style_guide` cho Trợ lý AI rà cùng lúc. Quy tắc dấu ngoặc, viết hoa và SFX cũng nằm trong bảng **Rà trước khi xuất** và bảng **Vấn đề** dưới dạng finding có thể duyệt như finding thuật ngữ.
- **Đa ngôn ngữ**: ô chọn ngôn ngữ trong **Cài đặt** đổi giữa **Tiếng Việt / English / 日本語** ngay lập tức (1198 khoá, dự phòng tiếng Việt, ngày giờ theo locale `vi-VN`/`en-GB`/`ja-JP`) và lưu lựa chọn trong `localStorage`. Thêm ngôn ngữ mới chỉ cần một tệp `locales/<mã>.js` + một dòng trong `locales/index.js`; test parity đọc chính `index.html` nên markup và catalogue không thể lệch. Xem [docs/i18n.md](docs/i18n.md).
- **Trợ năng**: live region công bố thông báo trạng thái cho trình đọc màn hình, nút/ô nhập có `aria-label`/`data-i18n-aria-label`, và focus được giữ qua mỗi lần dựng lại danh sách nhờ `data-focus-key` (không nhảy về đầu trang).

---

## Thư viện chương

Danh mục được đọc theo lần chọn tệp mới nhất. Trong lúc đọc, các thao tác trên danh mục đang chờ được khóa. Nếu đổi dự án khi tải chương, Nixio từ chối nhập các trang vào dự án mới.


**AI tìm truyện raw** nhận URL HTTPS công khai của danh mục do nguồn được phép cung cấp, cùng tên truyện, thể loại hoặc ngôn ngữ cần tìm. Xác nhận quyền tải, rồi chọn **Tìm và đề xuất**. Nixio tìm theo tên miền nguồn bằng máy tìm kiếm trong cấu hình Trợ lý AI và dùng model chat đã chọn để xếp hạng danh mục. Khi model chưa sẵn sàng, Thư viện hiện kết quả khớp theo tên, thẻ và kết quả tìm kiếm. Trên Web, cấu hình Tavily hoặc SearXNG cho tìm kiếm ngoài Wikipedia.

Danh mục trực tuyến dùng cấu trúc `series → chapters → pages` bên dưới. Nó có thể khai báo thêm `url` của truyện, `language`, `tags`, `description` và `license`. Đường dẫn tương đối tính từ URL danh mục. Thêm `imageOrigins` ở cấp gốc khi nguồn sử dụng CDN (ví dụ `["https://cdn.example.com"]`). Nixio hiển thị nguồn, máy chủ ảnh, số trang và giấy phép do nguồn khai báo trước khi người dùng chọn xem hoặc tải.

Danh mục và ảnh cần hỗ trợ CORS. Tải ảnh theo thứ tự khai báo, từ 1 đến 50 trang PNG, JPEG hoặc WebP, giới hạn 12 MiB mỗi ảnh và 128 MiB mỗi chương. Chức năng này dùng danh mục do nguồn công bố. Muốn dùng một trang chỉ có HTML, cần tích hợp riêng theo cách truy cập mà nguồn đó cho phép.

Nhập tệp JSON trỏ đến kho ảnh HTTPS hoặc cùng nguồn (hỗ trợ tìm kiếm tiếng Việt không dấu theo tên và tên khác):

```json
{
  "series": [
    {
      "title": "Truyện mẫu",
      "aliases": ["Sample comic"],
      "chapters": [
        {
          "title": "Chương 1",
          "pages": ["https://example.com/comic/01.png", "https://example.com/comic/02.png"]
        }
      ]
    }
  ]
}
```

Chọn truyện và chương để đọc, chuyển ảnh vào trình biên tập hoặc tải ảnh thành ZIP. Máy chủ ảnh cần bật CORS cho thao tác **Đưa vào biên tập** và **Tải ảnh ZIP** khi khác nguồn.

---

## Kiểm thử & CI/CD

Chạy toàn bộ bộ test bằng Node.js 22.12+:

```sh
npm test                 # Node báo số bài đạt và bỏ qua theo môi trường
node scripts/chapter-browser.mjs  # Chạy sau npm run build với Chromium của Playwright
node scripts/chapter-perf.mjs     # Đo thao tác trên chương tổng hợp bằng Chromium
npm run test:coverage    # Báo cáo độ phủ + luật phủ controller/tool registry
npm run test:autosave    # Harness tự lưu trên Chromium thật (Playwright + IndexedDB giả)
npm run test:visual      # So khớp ảnh chụp giao diện với baseline đã commit
npm run test:desktop -- --packaged   # Smoke test Electron đóng gói (Playwright)
node scripts/settings-tools-browser.mjs   # Cửa sổ Settings, tùy chỉnh, công cụ ảnh và Undo
node scripts/image-processing-browser.mjs # Worker Web thật: mask, chỉnh tông, Undo
node scripts/benchmark-filters.mjs   # Đo kernel JS và C# qua KTR1, có đối chiếu pixel
node scripts/benchmark-webtoon.mjs   # Đo riêng bước tìm khoảng trống (JS vs C#) và ghép dải C# so với giữ toàn bộ buffer
npm run eval:agent       # Chấm output AI offline bằng fixture vàng
```

- **CI (`.github/workflows/verify.yml`)**: Chạy trên GitHub Actions Node 24 (`ubuntu-latest`, `windows-latest` và `macos-15`), thực thi bộ unit/integration test có worker C#, đo độ phủ (`npm run test:coverage`), chạy harness tự lưu trên Chromium thật (`npm run test:autosave`), bộ đối chứng chất lượng ảnh/OCR (`npm run benchmark -- --output artifacts/benchmark.json`), so khớp baseline giao diện biên tập/thư viện trên Linux (`npm run test:visual`), chấm output AI offline bằng fixture vàng (`npm run eval:agent -- --output artifacts/agent-eval.json`, chạy tuần tự sau bước visual) và kiểm thử luồng Electron đóng gói bằng Playwright (`npm run test:desktop -- --packaged`). Xem [nguồn và cách bổ sung mẫu ảnh](test/fixtures/comic/README.md), [quy trình baseline giao diện](test/visual/README.md) và [fixture đánh giá AI](test/eval/fixtures/README.md).
- **CD (`.github/workflows/release.yml`)**: Khi đẩy tag `v*.*.*` (hoặc chạy tay qua `workflow_dispatch`), tự động build, giữ nguyên smoke-test bản đóng gói trên Linux, Windows & macOS, đóng gói `.deb`, `.rpm`, `.tar.gz`, `.exe` (Inno Setup 6), `.zip`, `.app` + `.dmg`, đối chiếu tái lập Linux, ký `.nxupdate` và lập `SHA256SUMS.txt` ở bước `stage-release`, chạy các cổng nâng cấp từ bản ổn định trước đó lên bản ứng viên (Fedora RPM với người dùng thường trong container sạch, Debian `.deb` + áp dụng/quay lui đúng gói `.nxupdate` đã ký, Windows Setup `.exe`, macOS `.dmg`) kèm bảo toàn dữ liệu dự án mẫu, rồi mới đối chiếu lại `SHA256SUMS.txt` và xuất bản GitHub Release.

159 tệp test trong `test/`:
- `placement.test.js` & `ocr.test.js`: Chuẩn hóa tọa độ OCR, gom dòng dọc/ngang và quy tắc ghép khung.
- `io.test.js`: Nhận diện MIME, đọc DOCX/XLSX và gom nhóm thoại.
- `psd-import.test.js`: Kiểm tra header PSD (chữ ký, 16-bit, CMYK, quá 28 MP), ghép lớp ảnh bằng PSD ghi/đọc thật qua `ag-psd`, ánh xạ lớp chữ sang khung thoại, lớp ẩn, ngắt dòng và đường lui về ảnh gộp.
- `gemini.test.js` & `openai-compat.test.js`: Suy luận MIME ảnh, lọc `<think>`/JSON, tự thử lại `withLlmRetry`, dịch ảnh/khung chữ cho Gemini và OpenAI-compatible/Local LLM, xác thực endpoint chống HTTP từ xa không an toàn.
- `canvas.test.js`, `tools.test.js`, `photocraft-pro.test.js`, `presets-theme.test.js`, `webtoon.test.js` & `native-webtoon.test.js`: Dàn chữ (stroke, đổ bóng, dọc, hình nền, ôm bong bóng bầu dục, uốn chữ SFX, auto-fit, PSD Layer Style), làm sạch ảnh raw (kể cả `strength: 0` & pixel trong suốt), cọ tẩy nét redraw, mẫu dàn chữ toàn cục JSON I/O, Dark/Light Mode, ghép dọc & cắt thông minh Webtoon dọc khoảng trống (cả nhánh C# theo dải không vết nối và fallback Canvas), co giãn 8 tay cầm, hút lưới, căn hàng/chia đều, xoay, nhân bản, lớp Z-index, tìm & thay thế, xuất kịch bản.
- `page-tone.test.js` & `page-tone-controller.test.js`: Levels/Gamma, sáng–tương phản, ngưỡng đen trắng, giữ alpha, validation, xem trước không cộng dồn, hủy/đặt lại, áp dụng đầy đủ độ phân giải, ngưỡng Otsu tối ưu phương sai giữa lớp, xử lý đúng nhóm trang theo thứ tự chương, dừng/lỗi giữa chừng, Undo/Redo chung và bỏ kết quả khi dự án/ảnh nguồn đã đổi.
- `image-processing.test.js`, `native-filters.test.js` & `raw-native-routing.test.js`: Worker thật cho tone/mask/median/PSD, timeout và lỗi truyền tin, native fallback, parity JS/C# từng byte (alpha, biên, Gamma, Otsu, đũa thần), bảo đảm median chỉ chạy một lần trong đường C# và operation lỗi không làm hỏng stream.
- `native-tools.test.js`, `bubble-processing.test.js` & `personal-preferences.test.js`: parity C#/JS cho Sauvola, Unsharp và bong bóng, đường native/Worker/fallback, cá nhân hóa lưu lại/khôi phục mặc định và lưu trữ bị chặn.
- `settings-controller.test.js` & `scripts/settings-tools-browser.mjs`: cửa sổ Cài đặt, focus, tìm kiếm xuyên nhóm, phím tắt, giao diện 320–1440 px và áp dụng công cụ ảnh qua UI thật.
- `scan-geometry.test.js` & `page-edit-controllers.test.js`: Xoay/cắt/nắn đúng pixel, JS/C# khớp, giữ alpha, Undo hình học và lưu layout theo một thao tác.
- `bubble.test.js`: Tự nhận diện bong bóng thoại đơn & quét hàng loạt bong bóng theo thứ tự đọc RTL/LTR.
- `retouch.test.js`, `retouch-export.test.js`, `inpaint.test.js` & `cleanup.test.js`: Hút màu, cọ paint/clone/seamless-clone/erase, giữ kết quả inpaint & seamless clone qua Undo/Xuất, Inpaint JS fallback không chạm ngoài mặt nạ, cache lớp retouch và thuật toán nới/thu mặt nạ cửa sổ trượt.
- `project.test.js`, `recovery-catalog.test.js`, `task-queue.test.js` & `workflow.test.js`: Lưu/mở `.khungthoai` v1–v5 (manifest chỉ khai báo phiên bản cần dùng), danh mục phục hồi theo dự án, hàng đợi tác vụ có hủy và khôi phục lỗi worker, lịch sử Undo/Redo, đồng bộ `translationNotes`/skill và tiếp tục dịch chương.
- `redraw.test.js`, `native-redraw.test.js`, `native-processing.test.js` & `benchmark.test.js`: Hàng đợi redraw, phục hồi screentone/gradient, PatchMatch SIMD + Poisson seamless inpaint, `seamless_clone` & `content_aware_cleanup` C#, làm sạch raw C# đa luồng, mặt nạ, PNG/ZIP, lưu tệp nguyên tử và benchmark chất lượng từ worker C# (tự động kích hoạt sau khi chạy `npm run desktop:native`).
- `agent-harness.test.js`, `agent-context.test.js`, `harness-pro.test.js`, `linter-vision.test.js`, `terminology-graph.test.js`, `web-search.test.js`, `updater.test.js`, `notifications.test.js`, `release-packaging.test.js` & `release-macos.test.js`: Pipeline Harness song song/tuần tự, AI Vision (`inspect_page_image`) & tỉa ảnh đính kèm cũ, đồ thị thuật ngữ (alias/biến thể/dạng cấm/quan hệ, resolver, migration glossary phẳng) & QA Linter 0-token (`lint_chapter_qa`), SSE streaming (Gemini & OpenAI/DeepSeek-R1), `Context Budget Meter`, turn box diffs, Web-Taint Write Gate, DNS IP Pinning chống SSRF/decompression bomb, nén lịch sử, chống lặp công cụ, tự thử lại LLM, hồ sơ kỹ năng, lệnh nhanh slash, `ask_user`, Plan Mode, Todo list, kiểm tra cập nhật SemVer, Trung tâm Thông báo, sinh cấu hình đóng gói `.deb`/`.rpm`/Inno Setup `.exe` và cấu hình macOS (`.app`/`.dmg`/`.zip` cho arm64 & x64, entitlements Hardened Runtime khớp tệp đã commit, lỗi tiếng Việt khi thiếu thông tin notarisation, quy ước tên tệp phát hành).
- `visual-diff.test.js` & `scripts/visual-regression.mjs`: So khớp ảnh chụp biên tập Sáng/Tối và Thư viện với baseline PNG đã commit trên Linux, ngưỡng sai lệch theo nền tảng, artifact diff trong CI và lệnh cập nhật baseline chỉ dành cho người vận hành (`VISUAL_BASELINE_APPROVAL=1`, từ chối chạy trong CI).
- `test/eval/agent-eval.test.js` & `scripts/agent-eval.mjs`: Chấm output AI hoàn toàn offline bằng corpus fixture vàng có version (`test/eval/fixtures/`), tái dùng parser, translation routing, `runAgentTurn` và `lintChapter` thật với provider giả lập cùng stub tool registry: tuân glossary, độ phủ ID, precision/recall/thứ tự tool, số bước và token/case (nhãn simulated); chặn mọi endpoint ngoài fixture và làm CI đỏ khi regression.
- `layers.test.js`, `layer-controller.test.js`, `layer-project.test.js` & `layer-render.test.js`: Stack lớp từng trang (giới hạn 24, mặc định `cleanup`/`retouch`/`text`, nét cọ thuộc lớp), panel bật/tắt/độ đục/đổi thứ tự, khoá lớp từ chối mọi thay đổi kể cả với nét cọ bên trong, chỉ lớp cọ nhân bản được, luật chọn đường xuất native khi stack vẽ một lần mỗi loại, lưu–mở v4 và renderer bỏ lớp đang ẩn khi xuất.
- `profile-zip.test.js`: Tương đương nội dung ZIP C#/JSZip, ngày cố định, xác thực manifest, dọn tệp tạm khi lỗi và hủy hộp thoại lưu.
- `export-presets.test.js`: 5 hồ sơ nền tảng, chia mảnh theo chiều cao, lề an toàn, `manifest.json`, tem thời gian cố định và ZIP tất định; từ chối tham số ngoài giới hạn (khổ tối thiểu 320, mảnh 200, chất lượng .5–1).
- `qa-review.test.js` & `style-guide.test.js`: Triage 5 trạng thái (`open`/`accepted`/`ignored`/`fixed`/`false-positive`), dấu vân tay văn bản của khung, giới hạn 2000 quyết định, ghi đè khi “Vẫn xuất”; 6 nhóm quy tắc phong cách, tự chèn vào prompt và linter dấu ngoặc.
- `translation-memory.test.js` & `incremental-translation.test.js`: Khớp chính xác/gần (bỏ dấu tiếng Việt, ngưỡng 0.8), chỉ tự áp cặp đã duyệt, prune theo giới hạn 4000; dấu vân tay đầu vào, danh sách khung cũ, resume và áp kết quả đã lưu.
- `token-accounting.test.js`, `agent-usage.test.js` & `usage-providers.test.js`: Sổ token/chi phí, bảng giá do người dùng nhập, cảnh báo 80%, cổng chặn khi vượt hạn mức, model thiếu giá ghi “chưa đặt giá”, tổng hợp theo model/phiên/trang.
- `agent-review.test.js`, `agent-replay.test.js`, `replay-panel.test.js` & `agent-commands.test.js`: Diff trên bản nháp, áp/từ chối từng thay đổi; ghi lượt có giới hạn và ẩn khóa/header; phát lại không gọi provider và không chạy lại công cụ; `/replay`, `/qc`, `/compact`.
- `provider-registry.test.js`, `provider-bridge.test.js`, `provider-transport.test.js`, `provider-desktop-wiring.test.js`, `credential-store.test.js`, `credential-ipc.test.js`, `credential-settings.test.js` & `credential-settings-wiring.test.js`: Registry nhà cung cấp, transport dựng request ở main process, kho `safeStorage` (handle hợp lệ, tối đa 8 KiB), hợp đồng khóa ghi-một-chiều và trạng thái trên UI.
- `templates.test.js` & `project-templates.test.js`: 4 mẫu dựng sẵn, validate không chứa kịch bản, giới hạn 40 mẫu, áp dụng/tạo dự án mới và JSON round-trip.
- `page-selection.test.js` & `multi-select.test.js`: Chọn dải/toggle, `Ctrl+A` trong danh sách trang, di chuyển nhóm, nhân bản trang và thanh thao tác hàng loạt.
- `i18n.test.js`: Parity 3 catalogue (1086 khoá), nội suy, fallback tiếng Việt, markup `index.html` khớp catalogue và đổi ngôn ngữ không tải lại.
- `accessibility.test.js`, `focus.test.js`, `live-region-wiring.test.js`, `shortcuts.test.js` & `keyboard-geometry.test.js`: `aria-label`/live region, giữ focus qua lần dựng lại, phím tắt và điều khiển hình học khung hoàn toàn bằng bàn phím.
- `native-framing.test.js` & `native-negotiation.test.js`: Khung KTR1 (magic, độ dài LE, giới hạn meta/payload) và thương lượng khoảng protocol kèm mã lỗi `NATIVE_PROTOCOL_INCOMPATIBLE`.
- `release-notes.test.js`, `release-reproducible.test.js`, `release-workflow.test.js` & `ci-gates.test.js`: Ghi chú phát hành khớp tag, digest tái lập, workflow CD và cổng CI (coverage, visual, eval).
- `preload.test.js` & `desktop-smoke.test.js`: Bề mặt preload (chỉ kênh trong allowlist) và smoke test Electron đóng gói.

Bộ lọc rank trong pipeline ảnh Desktop dùng C# cho median/min/max/percentile với vùng mẫu disc/square/diamond và bán kính 0–16 px. Ảnh từ 65.536 pixel dùng native; vùng nhỏ và tùy chọn Web Worker dùng JS. Kernel median của Làm sạch raw dùng chung triển khai này. `node scripts/benchmark-filters.mjs` kiểm tra khớp pixel trước khi đo JS và C# qua KTR1, gồm chi phí stdio và mẫu RSS của Node/worker.

Chỉnh hình scan chặn xem trước và áp dụng khi góc nhập rỗng hoặc vượt phạm vi, cho phép thao tác tiếp sau khi sửa góc hợp lệ. Khi các lượt refresh tài khoản ChatGPT chạy đồng thời, trạng thái và danh sách model chỉ nhận kết quả của lượt refresh mới nhất.
