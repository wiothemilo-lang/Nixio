# Model & nhà cung cấp tùy chỉnh (`model-config.json`)

Nixio đọc danh mục nhà cung cấp và model từ một tệp JSON do người dùng tự sửa. Danh mục này nuôi
**ô chọn model trong Cài đặt** và **ô chọn model của Trợ lý AI**, nên thêm một model ở đây là thêm
được cho cả bản dịch lẫn Agent — giống cách `opencode.json` khai báo `provider`/`models`.

Tệp **không chứa khóa API**. Khóa nằm trong kho bảo mật của hệ điều hành (`safeStorage`) và được gắn
với đúng Base URL, nên tệp có thể chép sang máy khác, đưa vào git hoặc chia sẻ trong nhóm.

## 1. Vị trí tệp

| Nền tảng | Đường dẫn |
|---|---|
| Linux | `~/.config/khung-thoai/model-config.json` |
| macOS | `~/Library/Application Support/khung-thoai/model-config.json` |
| Windows | `%APPDATA%\khung-thoai\model-config.json` |

Đó là `app.getPath("userData")` cộng `model-config.json`; renderer không bao giờ thấy đường dẫn,
main process đọc/ghi hộ qua kênh `khung-thoai:config-read` / `khung-thoai:config-write` (đều bọc
`trusted()` và nằm trong allowlist của `desktop/main.cjs`).

Trên bản **Web** (không có `window.khungThoaiDesktop`) danh mục nằm trong `localStorage` khoá
`khung-thoai-model-config`; nút **Xuất JSON** / **Nhập JSON** dùng để mang cấu hình qua lại.

## 2. Sửa trong ứng dụng

**Cài đặt → AI → Model & nhà cung cấp tùy chỉnh**:

1. Chọn nhà cung cấp trong danh mục, chọn hoặc gõ tên model.
2. **Áp dụng cho Dịch & Trợ lý AI** — ghi thẳng vào các ô nhà cung cấp / Base URL / model mà cả bản
   dịch lẫn Agent đang đọc, nên hai bên không thể lệch nhau.
3. Sửa trực tiếp khối JSON nếu cần, rồi **Lưu cấu hình**.
4. **Nhập JSON** / **Xuất JSON** để chuyển cấu hình; **Khôi phục mặc định** nạp lại danh mục dựng sẵn
   (chỉ ghi ra tệp khi bấm Lưu).

Bạn cũng có thể dán hoặc nhập JSON kiểu OpenCode. Xem [các trường được hỗ trợ](providers.md#2-thêm-model-riêng-kiểu-opencode).

Sửa tệp bằng trình soạn thảo bên ngoài thì bấm **Nạp lại từ tệp** (hoặc mở lại ứng dụng) để đọc bản mới.
Không có kênh tự theo dõi tệp: danh mục chỉ được đọc khi khởi động và khi bấm nút này.

Khi lưu, tệp luôn được ghi lại ở dạng chuẩn tắc: trường lạ bị bỏ, mục hỏng bị loại, thứ tự giữ
nguyên. Ghi dùng tệp tạm rồi `rename` trong cùng thư mục, quyền `0600`, nên một lần ghi lỗi không làm
mất danh mục cũ.

## 3. Định dạng (version 1)

```json
{
  "version": 1,
  "providers": [
    {
      "id": "ollama",
      "label": "Ollama nội bộ",
      "type": "openai",
      "baseUrl": "http://localhost:11434/v1",
      "models": ["qwen2.5:7b", { "id": "hy-mt2-manga" }],
      "defaultModel": "qwen2.5:7b"
    },
    {
      "id": "gemini",
      "label": "Gemini",
      "type": "gemini",
      "models": ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite"],
      "defaultModel": "gemini-3.1-flash-lite"
    }
  ]
}
```

| Trường | Bắt buộc | Ý nghĩa |
|---|---|---|
| `version` | không (mặc định 1) | Chỉ nhận `1`; giá trị khác bị từ chối để không đọc nhầm định dạng tương lai. |
| `providers[].id` | có | Định danh, tự chuẩn hoá thành slug (`[a-z0-9._-]`), không trùng nhau. |
| `providers[].label` | không | Tên hiển thị; thiếu thì dùng `id`. |
| `providers[].type` | không | `"openai"` (mặc định) cho endpoint tương thích OpenAI, `"gemini"` cho endpoint Gemini cố định. |
| `providers[].baseUrl` | có với `openai` | HTTPS, hoặc HTTP chỉ với `localhost` / `127.0.0.1` / `[::1]`; không userinfo, query, fragment. |
| `providers[].models` | không | Danh sách tên model; nhận cả chuỗi và object `{ "id"… }` / `{ "name"… }`. |
| `providers[].defaultModel` | không | Phải nằm trong `models`; nếu không, phần tử đầu tiên được dùng. |

Giới hạn cứng: **16 nhà cung cấp**, **40 model mỗi nhà cung cấp**, **256 KiB** cho cả tệp. Mục hỏng
(Base URL sai, thiếu `id`/`label`, `id` trùng) bị loại riêng lẻ, các mục còn lại vẫn dùng được.

`type: "gemini"` bỏ qua `baseUrl` và chỉ bổ sung tên model vào ô chọn Gemini của dự án.

## 4. Ví dụ

### Máy chủ nội bộ (Ollama, LM Studio, vLLM)

```json
{
  "version": 1,
  "providers": [
    {
      "id": "lmstudio",
      "label": "LM Studio nội bộ",
      "baseUrl": "http://localhost:1234/v1",
      "models": ["hy-mt2-manga", "qwen2.5:7b", "llama3.1:8b"],
      "defaultModel": "hy-mt2-manga"
    }
  ]
}
```

Máy chủ nội bộ thường không cần khóa: lưu model rồi bấm **Áp dụng**, để trống ô khóa.

### Dịch vụ HTTPS (OpenRouter, DeepSeek, gateway công ty)

```json
{
  "version": 1,
  "providers": [
    {
      "id": "openrouter",
      "label": "OpenRouter",
      "baseUrl": "https://openrouter.ai/api/v1",
      "models": ["google/gemini-2.5-flash", "deepseek/deepseek-v4-flash"],
      "defaultModel": "deepseek/deepseek-v4-flash"
    }
  ]
}
```

1. Áp dụng nhà cung cấp.
2. Dán khóa vào ô **API Key** của mục *Nhà cung cấp AI & khóa API* và bấm **Lưu khóa** — khóa được
   gắn với đúng Base URL đó, nên hai danh mục dùng chung URL sẽ dùng chung khóa và xoá danh mục
   không xoá khóa.

### Thêm model Gemini mới

```json
{
  "version": 1,
  "providers": [
    { "id": "gemini", "label": "Gemini", "type": "gemini", "models": ["gemini-3.1-flash-lite", "gemini-4-flash"] }
  ]
}
```

Model lạ vẫn gửi được: `auto` rơi về cặp model ổn định, còn một tên cụ thể được gửi nguyên văn.

## 5. Ranh giới & bảo mật

- Renderer chỉ gửi/nhận **chuỗi JSON**; main process kiểm `trusted()` trước khi đọc/ghi, không nhận path.
- Tệp không chứa khóa, header hay token; mọi lỗi trả về là mã cố định (`MODEL_CONFIG_WRITE_FAILED`,
  `MODEL_CONFIG_TOO_LARGE`) để không lộ stack hay đường dẫn.
- `baseUrl` phải qua cùng bộ kiểm của transport provider: HTTPS công khai, hoặc HTTP loopback.
- Tệp chỉ là danh mục: chọn model xong vẫn phải bấm **Áp dụng** thì lựa chọn mới vào phiên làm việc.

## 6. Sự cố thường gặp

| Hiện tượng | Nguyên nhân | Cách xử lý |
|---|---|---|
| Báo `JSON không hợp lệ` | Thiếu/thừa dấu phẩy, ngoặc | Sửa theo mục 3, hoặc **Khôi phục mặc định**. |
| `Danh mục phải có ít nhất một nhà cung cấp hợp lệ` | Mọi mục bị loại | Kiểm `id`, `label`, `baseUrl`. |
| Nhà cung cấp biến mất sau khi lưu | `baseUrl` sai kiểu (ftp, http không phải loopback, có query) | Dùng HTTPS, hoặc `http://localhost:<cổng>/v1`. |
| `Tệp cấu hình quá lớn` | Vượt 256 KiB | Bớt model, hoặc tách thành nhiều nhà cung cấp có ít model hơn. |
| Gọi API báo thiếu khóa | Chưa lưu khóa cho Base URL đó | Dán khóa và **Lưu khóa** ở mục nhà cung cấp. |
| Trình duyệt mất danh mục sau khi tải lại | Bản Web lưu trong `localStorage` của chính profile | **Xuất JSON** để sao lưu; bản desktop lưu ra tệp. |
