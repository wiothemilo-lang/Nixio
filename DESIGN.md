# Giao diện Nixio — IDE biên tập truyện tranh

Nixio dùng bố cục **IDE**: khung làm việc lấy cảm hứng từ Cursor/VS Code (thanh tiêu đề có menu,
thanh hoạt động, thanh bên, nhóm biên tập có tab, bảng dưới, khung Trợ lý AI và thanh trạng thái),
còn bàn vẽ trang truyện luôn là trung tâm. Không gradient trang trí, không kính mờ, không thẻ lồng
nhau; phân tách bằng viền `1px`, bo `4–6px`, bóng chỉ dành cho bề mặt nổi (menu, hộp thoại, toast).

## Bố cục

```text
┌ Thanh tiêu đề 36px: logo · Tệp Sửa Xem Ảnh Công cụ AI Trợ giúp · [Trung tâm lệnh] · bố cục, giao diện, cài đặt ┐
│ Hoạt   │ Thanh bên (kéo được)   │ Tab trang · điều hướng trang            │ Trợ lý AI (kéo được, │
│ động   │  Dự án / Kịch bản & dịch│ Thanh công cụ theo ngữ cảnh (1 hàng)    │  ẩn/hiện, neo phải)  │
│ 40px   │  / Thuật ngữ / Cài đặt  │ Thanh công cụ dọc │ Bàn vẽ              │                      │
│        │ ─ Lớp & thuộc tính ─   │ Bảng dưới: Tác vụ · Vấn đề · Lịch sử    │                      │
└ Thanh trạng thái 24px: lỗi/cảnh báo · dự án · trang · trạng thái · kích thước · zoom · ngôn ngữ · AI · thông báo ┘
```

- `body` là một CSS grid duy nhất (`--header-h` / `1fr` / `--status-h`); `#editor` và `#library` cùng
  chiếm ô giữa, `#chat-panel` là cột neo bên phải. Không phần nào tự tính chiều cao theo `100dvh`.
- Thanh bên, Trợ lý AI, bảng dưới và khung Lớp & thuộc tính đổi kích thước bằng thanh kéo
  (`role="separator"`, phím mũi tên 8px, Shift 32px, Home/End), thu gọn được và lưu trong
  `localStorage` (`nixio-workspace-ui-v1`, xem `src/workspace-ui.js`). Tab trang lưu theo dự án
  (`nixio-editor-tabs-v1`), không ghi vào tệp `.khungthoai`.
- Logic bố cục thuần nằm ở `src/workbench-layout.js`; DOM và phím tắt ở
  `src/controllers/workbench.js`; trạng thái trang (chấm màu trong cây) suy ra ở `src/page-status.js`.
- **Thích ứng:** dưới `1200px` Trợ lý AI nổi đè lên bàn vẽ thay vì chiếm cột; các cột neo co về mức
  tối thiểu trước khi bàn vẽ hẹp hơn `420px`; cửa sổ thấp hơn `820px` mở bảng dưới ở trạng thái thu
  gọn; `≤ 1020px` thanh bên nổi; `≤ 640px` thanh công cụ dọc chuyển ngang (`aria-orientation`).
- **Chế độ tập trung** (`Ctrl+K Z`, thoát bằng Esc) chỉ giữ bàn vẽ, thanh công cụ dọc và thanh
  trạng thái; **Phóng to bàn vẽ** ẩn thanh bên, bảng dưới và Trợ lý AI tạm thời.

## Phím tắt của khung

| Phím | Tác dụng |
|---|---|
| `Ctrl/Cmd+B` | Ẩn/hiện thanh bên |
| `Ctrl/Cmd+J` | Ẩn/hiện bảng dưới |
| `Ctrl/Cmd+I` | Ẩn/hiện Trợ lý AI |
| `Ctrl/Cmd+Shift+E` | Mở Dự án |
| `Ctrl/Cmd+Shift+M` | Mở/đóng tab Vấn đề |
| `Ctrl/Cmd+O`, `Ctrl/Cmd+S` | Mở / lưu dự án |
| `Ctrl/Cmd+K` rồi `Z` | Chế độ tập trung |
| `Ctrl/Cmd+Shift+P` | Bảng lệnh (nút Trung tâm lệnh phát sự kiện `nixio:command-palette`) |

Các phím cũ (`Ctrl+Z/Y`, `Ctrl+H/F`, `Ctrl+Shift+H`, `\`, `?`, Space…) giữ nguyên ở
`src/controllers/shortcuts.js`.

## Token

Mọi màu, khoảng cách, cỡ chữ và bo góc đọc từ token ở đầu `src/style.css`; hai bộ token Sáng/Tối
được hiệu chỉnh riêng (Sáng không phải bản đảo màu của Tối). Chế độ **Hệ thống** theo
`prefers-color-scheme` và tự đổi khi hệ điều hành đổi (`src/theme.js`). Giao diện chỉ đổi biến CSS,
không bao giờ chạm vào điểm ảnh của trang.

| Vai trò | Token | Sáng | Tối |
|---|---|---|---|
| Khung ứng dụng (tiêu đề, hoạt động, trạng thái) | `--bg` | `#F3F3F5` | `#18181B` |
| Thanh bên, bảng | `--surface` | `#FAFAFA` | `#202023` |
| Bề mặt phụ (ô nhập, dải tab) | `--surface-2` | `#F0F0F2` | `#252528` |
| Bề mặt nổi (menu, hộp thoại) | `--surface-raised` | `#FFFFFF` | `#2C2C30` |
| Di chuột / đang chọn | `--surface-hover` / `--surface-selected` | `#E8E8EC` / `#DFE1E6` | `#303035` / `#37373D` |
| Bàn vẽ / lưới chấm | `--canvas-bg` / `--canvas-dot` | `#E6E6EA` / `#D2D2D8` | `#141416` / `#232327` |
| Viền mảnh / đậm | `--border` / `--border-strong` | `#E2E2E6` / `#CFCFD5` | `#303036` / `#414148` |
| Chữ chính / phụ / mờ | `--ink` / `--muted` / `--subtle` | `#18181B` / `#52525B` / `#66666F` | `#E4E4E7` / `#A1A1AA` / `#93939C` |
| Tiêu điểm, tay nắm, chỉ báo | `--accent` | `#3B82F6` | `#60A5FA` |
| Chữ nhấn (đạt WCAG AA) | `--accent-text` | `#1D4ED8` | `var(--accent)` |
| Hành động chính | `--action-primary` | `#2563EB` | `#2563EB` |
| Thành công / cảnh báo / lỗi | `--success` / `--warn` / `--danger` | `#15803D` / `#92400E` / `#B91C1C` | `#4ADE80` / `#FBBF24` / `#F87171` |

- Khoảng cách `--space-1…5` = `4/6/8/12/16px`; chiều cao điều khiển `--control-h-sm/--control-h`
  = `22/26px`; bo `--radius-xs/sm` = `4px`, `--radius-md` = `6px`, `--radius-lg` = `8px`.
- Cỡ chữ: `--fs-xs` 11px (tiêu đề bảng, trạng thái), `--fs-sm` 12px (menu, nút), `--fs-md` 13px
  (nội dung), `--fs-agent` 13.5px (hội thoại AI). Phông giao diện `--font-sans` (Inter → Geist → phông
  hệ thống có đủ tiếng Việt, Nhật; Hàn/Trung rơi về `system-ui`), tách biệt với phông dàn chữ trên trang.
  Mọi họ phông đều phải ghim trong `test/visual/fontconfig.conf`.
- Chữ chỉ dùng `--accent-text`, không dùng `--accent` (test `accessibility.test.js` kiểm tra tương
  phản và quy tắc này). Màu trạng thái chỉ xuất hiện ở trạng thái thật và luôn đi kèm nhãn hoặc
  tooltip, không bao giờ là tín hiệu duy nhất.
- `prefers-reduced-motion` tắt chuyển động; vòng tiêu điểm `:focus-visible` 2px `--accent` ở mọi
  điều khiển.

Nguồn: [index.html](index.html), [src/style.css](src/style.css),
[src/controllers/workbench.js](src/controllers/workbench.js),
[src/workbench-layout.js](src/workbench-layout.js). Kiến trúc tiến trình và ranh giới tin cậy:
[docs/architecture.md](docs/architecture.md).

## Kiểm chứng tích hợp

Nhánh đã được tích hợp trên `origin/main` có các tính năng tạo trang truyện, chỉnh tông ảnh và khám phá nguồn raw được phép; giữ lại toàn bộ các luồng này trong shell mới.

- `npm test`: 1.099 test, 1.072 pass, 0 fail, 27 native integration test skip khi chưa có worker đã build.
- `npm run test:coverage`: controller 79,57% (workbench 88,58%, command palette 97,55%); mọi controller vượt sàn 25%.
- `npm run build`: pass. `npm run eval:agent`: 5/5 fixture pass; đây không phải lượt gọi nhà cung cấp AI trực tiếp.
- Kiểm tra Preview tại 1280×720, 1366×768 và 1920×1080, cả Tối/Sáng: không tràn ngang trang; toolbar chuyển thành icon khi canvas hẹp. Đã kiểm tra tab đóng không xoá trang, menu bằng bàn phím và phục hồi focus, tìm lệnh không dấu, bật/tắt panel, splitter bằng bàn phím, chế độ tập trung, ba ngôn ngữ, tạo trang/chỉnh tông và chọn ngữ cảnh `@`.
- `npm run test:visual`: đạt cả 3 ảnh (editor-light, editor-dark, library), mỗi ảnh 0 pixel khác sau khi cập nhật baseline theo bố cục IDE mới đã được phê duyệt ngày 30/11/2026. Giữ nguyên ngưỡng 40 pixel với sai số mỗi kênh ±8; đã xem lại cả ba ảnh chuẩn trên Linux/Chromium 159.
- Chưa xác minh bản đóng gói Electron trên Windows/macOS và các operation native thực.
