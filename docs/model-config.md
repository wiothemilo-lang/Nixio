# Model & nhà cung cấp tùy chỉnh (`model-config.json`)

Dịch và Agent dùng chung danh mục nhưng có thể chọn model khác nhau. Để thêm một model mà không sửa JSON, xem [hướng dẫn bắt đầu](providers.md). Để tạo tệp, sao chép [ví dụ gateway và Ollama](../model-config.example.json) và dùng [JSON Schema v1](../model-config.schema.json) để kiểm tra trong trình soạn thảo.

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

## 2. Nhập, sửa và khôi phục

Trong **Cài đặt → AI → Model & nhà cung cấp tùy chỉnh**, chọn **Thêm model** hoặc **Sửa nhà cung cấp và model** để giữ các mục khác. Base URL là thuộc tính của cả nhà cung cấp: sửa nó sẽ đổi đích của mọi model trong nhóm đó.

Mở **Chỉnh sửa và nhập/xuất JSON** để thao tác với cả danh mục:

1. **Xuất JSON** để sao lưu trước. Nixio kiểm tra nội dung ô soạn thảo rồi xuất bản chuẩn hóa v1, kể cả khi đầu vào là OpenCode.
2. **Nhập JSON** từ tệp sẽ lưu ngay; nếu dán JSON, bấm **Lưu cấu hình**. Cả hai đều **thay thế toàn bộ danh mục**, không gộp. Một mục sai làm hủy lần nhập. Trường bị bỏ qua có thể mất khi xuất lại; đọc cảnh báo trước khi dùng bản mới.
3. Chọn nhà cung cấp và model, bấm **Dùng cho Dịch** hoặc mở `/models` trong Agent. `preferredProvider` và `defaultModel` chỉ chọn sẵn trong danh mục, không tự đổi model của hội thoại.
4. **Nạp lại từ tệp** bỏ thay đổi chưa lưu và đọc lại bản đã lưu. **Khôi phục mặc định** đưa danh mục dựng sẵn trở lại; bấm **Lưu cấu hình** để ghi đè bản lưu.

## 3. JSON v1 và phần OpenCode được hỗ trợ

Nên viết đúng schema v1. Trình nhập còn đọc được tệp cũ (chẳng hạn thiếu `version` hoặc dùng `name` thay cho `label`). OpenCode là định dạng **chỉ nhập** cho gateway Chat Completions, không phải môi trường chạy OpenCode.

| Nội dung | Nixio v1 | OpenCode → Nixio |
|---|---|---|
| Gốc | `version: 1`, `providers` là mảng | `providers` là object với `settings`; dạng cũ `provider` với `options`. Không trộn hai dạng. |
| Nhà cung cấp | `id` duy nhất (tối đa 40 ký tự thường, số, dấu chấm, gạch dưới, gạch nối; không bắt đầu/kết thúc bằng gạch nối), `label` tối đa 48 ký tự | Khóa object là ID (tối đa 32 ký tự, bắt đầu bằng chữ thường hoặc số, sau đó cho phép thêm `_`, `-`); `name` là nhãn. |
| Giao thức | `type: "openai"` bắt buộc có `baseUrl`; `type: "gemini"` dùng đích Google cố định, không ghi URL | `settings.baseURL` hoặc `options.baseURL` (cũng nhận `baseUrl`). Nếu có `npm`, chỉ nhận `@ai-sdk/openai-compatible` và `@ai-sdk/openai`; `package` còn nhận `@opencode/ai/providers/openai-compatible`. Không tải gói. |
| Model | `models` là mảng chuỗi ID hoặc object có `id`, tùy chọn `name` để hiển thị và `apiId` để gửi | `models` là object không rỗng. Khóa là ID trong danh mục; `name` là tên hiển thị; `modelID` hoặc `id` là ID gửi đi, theo thứ tự ưu tiên. |
| Chọn sẵn | `preferredProvider` ở gốc, `defaultModel` trong nhà cung cấp; phải trỏ đến ID có thật | `model: "providerId/modelId"` ở gốc, dùng ID danh mục kể cả khi ID có dấu `/`. |
| Công cụ, ảnh, stream | `toolCalling`, `vision`, `streaming` là boolean | `capabilities.tools`, `capabilities.input` (có `"image"`), `capabilities.streaming`; nếu thiếu lần lượt đọc `tool_call`, `modalities.input`, `streaming`. |
| Token | `context`, `output`: số nguyên dương; đầu ra không vượt cửa sổ ngữ cảnh | `limit.context`, `limit.output` |
| Suy luận | `variants`: tập con không lặp của `low`, `medium`, `high`; `defaultVariant` phải thuộc tập đó | Đọc `capabilities.reasoning.effort` và `variants` (mảng hoặc object), gồm cả `settings.reasoningEffort` trong từng biến thể. Bỏ biến thể bị tắt hoặc mức lạ. `reasoning: false` trong `capabilities` tắt các mức. |
| Mức mặc định | Bỏ `defaultVariant` để nhà cung cấp quyết định | `defaultVariant` hoặc `settings.reasoningEffort` / `options.reasoningEffort` ở model nếu hợp lệ. |
| Ngoài phạm vi | Schema không cho phép trường khác. Trình nhập có thể cảnh báo và bỏ trường lạ. | Không chạy plugin, lệnh, cấu hình agent hay chuyển tiếp tùy ý tham số, header hoặc nội dung yêu cầu. Trường bí mật khiến cả tệp bị từ chối. |

Giới hạn: 1–16 nhà cung cấp, tối đa 40 model mỗi nhà cung cấp. ID model, tên hiển thị và ID API dài 1–128 ký tự, không có ký tự điều khiển hoặc khoảng trắng ở hai đầu. ID model phải duy nhất **trong một nhà cung cấp**. Nếu thiếu `apiId`, Nixio gửi `id`. Cùng ID ở hai gateway vẫn là hai lựa chọn khác nhau. Tệp Desktop tối đa 256 KiB; đầu vào OpenCode tối đa 65.536 ký tự sau khi bỏ khoảng trắng hai đầu.

## 4. Ví dụ

### Gateway HTTPS (Nixio v1)

Thay miền ví dụ và `apiId` bằng thông tin dịch vụ cấp. Đừng thêm `/chat/completions` vào Base URL.

```json
{
  "version": 1,
  "preferredProvider": "studio",
  "providers": [{
    "id": "studio",
    "label": "Studio",
    "type": "openai",
    "baseUrl": "https://gateway.example.com/v1",
    "defaultModel": "editor",
    "models": [{
      "id": "editor",
      "name": "Biên tập",
      "apiId": "vendor/model-name",
      "toolCalling": true,
      "vision": true,
      "streaming": true,
      "context": 128000,
      "output": 8192,
      "variants": ["low", "high"],
      "defaultVariant": "low"
    }]
  }]
}
```

### Ollama cục bộ (Nixio v1)

Ví dụ chỉ dùng văn bản. Chạy máy chủ và cài model trước; đổi ID nếu tên model trên máy khác. Với LM Studio, dùng URL máy chủ của bạn, thường là `http://localhost:1234/v1`.

```json
{
  "version": 1,
  "providers": [{
    "id": "ollama",
    "label": "Ollama",
    "type": "openai",
    "baseUrl": "http://localhost:11434/v1",
    "models": [
      { "id": "qwen2.5:7b", "toolCalling": false, "vision": false, "variants": [] }
    ]
  }]
}
```

### Nhập từ OpenCode

```json
{
  "model": "studio/editor",
  "providers": {
    "studio": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "https://gateway.example.com/v1" },
      "models": {
        "editor": {
          "modelID": "vendor/model-name",
          "capabilities": { "tools": true, "input": ["text", "image"] },
          "limit": { "context": 128000, "output": 8192 },
          "variants": [{ "id": "low" }, { "id": "high" }],
          "settings": { "reasoningEffort": "low" }
        }
      }
    }
  }
}
```

## 5. Bảo mật và xử lý lỗi

- Chỉ nhập địa chỉ tin cậy: lời nhắc, văn bản dự án và có thể cả ảnh sẽ đến máy chủ đó. Dùng HTTPS; HTTP chỉ cho `localhost`, `127.0.0.1` hoặc `[::1]`. Không dùng thông tin đăng nhập trong URL, query hay fragment.
- Danh mục là văn bản thường. Không đặt bí mật trong tên, đường dẫn hay trường khác. Nixio từ chối cả trường lồng như `apiKey`, `token`, `authorization`, `headers`, `password` và tham chiếu `{env:…}`, `{file:…}`, `${NAME}`. Không có nội suy. Kiểm tra địa chỉ nội bộ trước khi chia sẻ bản xuất.
- Nhập khóa riêng trong biểu mẫu. Khóa OpenAI-compatible gắn với Base URL đã chuẩn hóa, không theo nhãn. Đổi đường dẫn hoặc máy chủ thì kiểm tra lại khóa. Desktop giữ khóa ở tiến trình chính; Web chỉ giữ trong phiên.
- Lỗi nhập chỉ đến vị trí như `$.providers[0].models[1].defaultVariant`: kiểm tra mục thứ hai của nhà cung cấp đầu tiên. Dùng JSON thuần, không chú thích hoặc dấu phẩy cuối. Kiểm tra ID trùng, mức mặc định, kiểu boolean, giới hạn và cấu trúc mảng/object. Nếu không ghi được, kiểm tra kích thước tệp, quyền ghi hoặc dung lượng lưu trữ của trình duyệt.
- Lưu danh mục không thử kết nối. Xem [lỗi khi gọi API](providers.md#5-xử-lý-sự-cố) và [cách Agent chọn model thực thi](agent-guide.md#10-chọn-model-và-nhà-cung-cấp).
