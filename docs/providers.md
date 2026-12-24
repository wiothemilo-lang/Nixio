# Nhà cung cấp & model AI

Tài liệu này hướng dẫn chọn nhà cung cấp model cho **Dịch ảnh / khung thoại** và **Trợ lý AI (Agent)**, tự khai báo model của nhà cung cấp bên ngoài theo kiểu `opencode.json`, dùng khóa API Anthropic và đăng nhập bằng gói ChatGPT.

Hướng dẫn này mô tả mã nguồn hiện tại. Bản phát hành v1.4.4 chưa hỗ trợ Anthropic, đăng nhập ChatGPT hoặc nhập cấu hình kiểu OpenCode.

Mọi cấu hình nằm ở menu **AI → Cấu hình nhà cung cấp AI** (hoặc **Cài đặt → Nhà cung cấp AI & khóa API**). Dịch và Agent dùng chung một lựa chọn.

## 1. Bốn nguồn có sẵn

| Nguồn (ô **Nguồn dịch**) | Xác thực | Endpoint | Ghi chú |
|---|---|---|---|
| **Gemini API** | Khóa API Google AI Studio | Cố định `generativelanguage.googleapis.com` | Model: Tự động, 3.1 Flash-Lite, 3.5 Flash-Lite |
| **OpenAI-compatible / Local LLM** | Khóa API tùy chọn (trống với máy chủ cục bộ) | Base URL bạn nhập | Ollama, LM Studio, OpenRouter, OpenAI, vLLM, Hy-MT2… và mọi model khai báo trong [cấu hình riêng](#2-thêm-model-riêng-kiểu-opencode) |
| **Anthropic API (Claude)** | Khóa API Anthropic Console | Cố định `api.anthropic.com/v1/messages` | Claude Sonnet 5.5 (mặc định), Opus 5.5, Fable 5.2, Haiku 5.5 |
| **ChatGPT (đăng nhập bằng gói ChatGPT)** | Đăng nhập OAuth, chỉ bản Desktop | Cố định `api.openai.com/v1/responses` | Danh sách model lấy theo tài khoản sau khi đăng nhập |

Trên bản **Desktop**, khóa API và token đăng nhập được mã hóa bằng kho bảo mật của hệ điều hành (Electron `safeStorage`) và chỉ tiến trình chính đọc được. Giao diện chỉ gửi đi khóa vừa nhập rồi xóa ô nhập; không có cách nào đọc lại khóa. Trên bản **Web**, khóa chỉ nằm trong phiên làm việc và mất khi tải lại trang; đăng nhập ChatGPT không có trên bản Web.

## 2. Thêm model riêng (kiểu OpenCode)

Trong **Cài đặt → AI → Model & nhà cung cấp tùy chỉnh**, dán JSON kiểu OpenCode vào ô cấu hình rồi bấm **Lưu cấu hình**, hoặc dùng **Nhập JSON**. Nixio chuyển dữ liệu sang định dạng danh mục của ứng dụng và thay thế danh mục hiện tại; dùng **Xuất JSON** trước nếu muốn giữ bản cũ.

Định dạng là tập con của khối `provider` trong [`opencode.json`](https://opencode.ai/docs/providers/), nên có thể dán lại khối bạn đang dùng với OpenCode:

```json
{
  "provider": {
    "openrouter": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "OpenRouter",
      "options": { "baseURL": "https://openrouter.ai/api/v1" },
      "models": {
        "deepseek/deepseek-v4.1-flash": { "name": "DeepSeek V4.1 Flash" },
        "moonshotai/kimi-k3": { "name": "Kimi K3" }
      }
    },
    "ollama": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Ollama",
      "options": { "baseURL": "http://localhost:11434/v1" },
      "models": { "qwen2.5:7b": { "name": "Qwen 2.5 7B" } }
    }
  },
  "model": "openrouter/deepseek/deepseek-v4.1-flash"
}
```

Sau khi lưu, chọn nhà cung cấp và model trong danh mục rồi bấm **Áp dụng cho Dịch & Trợ lý AI** để điền **Base URL** và **Tên Model**. Nếu có trường `model` ở cấp gốc, danh mục điền sẵn lựa chọn đó khi lưu; kết nối đang dùng chỉ đổi sau khi bạn bấm áp dụng.

### Các trường được đọc

| Trường | Bắt buộc | Quy tắc |
|---|---|---|
| `provider.<id>` | có | `<id>` gồm chữ thường, số, `-`, `_`, tối đa 32 ký tự; tối đa **16** nhà cung cấp |
| `npm` | không | Chỉ `@ai-sdk/openai-compatible` hoặc `@ai-sdk/openai` (API kiểu Chat Completions). Với Claude hãy dùng nguồn **Anthropic API** |
| `name` | không | Tên hiển thị, tối đa 48 ký tự; mặc định là `<id>` |
| `options.baseURL` | có | HTTPS, hoặc HTTP chỉ với `localhost` / `127.0.0.1` / `[::1]`; không kèm query, fragment hay user:pass. Nixio gọi `<baseURL>/chat/completions` |
| `models.<model-id>` | có (≥ 1) | Model ID gửi nguyên văn tới nhà cung cấp, 1–128 ký tự; tối đa **40** model mỗi nhà cung cấp |
| `model` | không | `"<provider-id>/<model-id>"`, phải khớp một model đã khai báo |

Các trường khác của OpenCode (`models.<model-id>.name`, `limit`, `modalities`, `$schema`…) được bỏ qua. Cả tệp tối đa 64 KiB.

### Khóa API không bao giờ nằm trong cấu hình

Danh mục được lưu dạng văn bản thường (tệp `model-config.json` trên Desktop, bộ nhớ cục bộ trên Web), nên khi nhập JSON kiểu OpenCode, Nixio **từ chối** cấu hình có trường trông như bí mật ở bất kỳ cấp nào: `apiKey`, `api_key`, `key`, `token`, `secret`, `password`, `authorization`, `headers`. Cú pháp `{env:...}` của OpenCode cũng bị từ chối. Thông báo lỗi chỉ nêu đường dẫn trường, không lặp lại giá trị.

Để thêm khóa: áp dụng model từ danh mục, nhập khóa ở ô **API Key**, bấm **Lưu khóa**. Khóa gắn với đúng Base URL đó; đổi sang Base URL khác thì khóa cũ không được gửi đi.

### Mẹo cho nhà cung cấp phổ biến

| Nhà cung cấp | `baseURL` | Ghi chú |
|---|---|---|
| OpenRouter | `https://openrouter.ai/api/v1` | Model ID dạng `hãng/model` |
| OpenAI API (trả theo token) | `https://api.openai.com/v1` | Dùng khóa API của OpenAI Platform, khác với đăng nhập ChatGPT |
| Ollama | `http://localhost:11434/v1` | Không cần khóa |
| LM Studio | `http://localhost:1234/v1` | Không cần khóa |
| vLLM / máy chủ riêng | `https://<máy-chủ>/v1` | Cần hỗ trợ `/chat/completions` |

Agent cần model hỗ trợ **gọi công cụ (tool calling)**; model không hỗ trợ vẫn dịch được nhưng Agent sẽ trả lời mà không sửa được trang. Agent có đọc ảnh trang khi model hỗ trợ ảnh đầu vào. Trong khung nhập Agent, bộ chọn model có tìm kiếm, ghim yêu thích và huy hiệu khả năng (`Tools`, `Think`); ô **Mức suy luận** chỉ hiển thị khi nhà cung cấp và model đang chọn thực sự hỗ trợ (`src/reasoning-effort.js`).

## 3. Anthropic (Claude) bằng khóa API

1. Tạo khóa ở [Anthropic Console](https://platform.claude.com/) (API tính phí theo token, tách biệt với gói Claude Pro/Max).
2. Chọn nguồn **Anthropic API (Claude)**, dán khóa vào **Khóa API Anthropic**, bấm **Lưu khóa**.
3. Chọn model. Danh sách theo [trang model của Anthropic](https://platform.claude.com/docs/en/about-claude/models/overview) (đối chiếu ngày 01/12/2026): `claude-sonnet-5-5` (mặc định), `claude-opus-5-5`, `claude-fable-5-2`, `claude-haiku-5-5`.

Nixio gọi Messages API (`anthropic-version: 2023-06-01`), hỗ trợ streaming, gọi công cụ, ảnh đầu vào và giữ nguyên khối suy luận (thinking) khi Agent gọi công cụ nhiều bước.

**Vì sao không có “Đăng nhập tài khoản Claude”?** Chính sách của Anthropic không cho ứng dụng bên thứ ba cho người dùng đăng nhập Claude.ai hoặc dùng thông tin đăng nhập của gói Claude Free/Pro/Max thay họ ([Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)). Nixio vì vậy chỉ hỗ trợ khóa API chính thức.

## 4. Đăng nhập bằng gói ChatGPT (Desktop)

Tính năng dùng luồng **Sign in with ChatGPT** chính thức dành cho ứng dụng mã nguồn mở ([tài liệu OpenAI](https://developers.openai.com/siwc/token-sharing-open-source)). Các yêu cầu AI đủ điều kiện trong Nixio sẽ tính vào gói ChatGPT (hoặc credit) của bạn; Nixio không thu phí.

1. Chọn nguồn **ChatGPT (đăng nhập bằng gói ChatGPT)**, bấm **Tiếp tục với ChatGPT**.
2. Trình duyệt mặc định mở trang đăng nhập của OpenAI. Đăng nhập, đặt tên và cho phép ứng dụng **Nixio** dùng gói ChatGPT.
3. Trình duyệt quay về `http://127.0.0.1:<cổng>/auth/callback` (máy của bạn) và báo hoàn tất; có thể đóng tab đó.
4. Quay lại Nixio, chọn **Model** trong danh sách lấy theo tài khoản. Lần đầu Nixio hiện thông báo “Bạn đang dùng gói ChatGPT”; nút **Quản lý mức dùng** mở [cài đặt mức dùng ChatGPT](https://chatgpt.com/settings/usage).

Cách Nixio xử lý đăng nhập (đều ở tiến trình chính, không qua giao diện):

- PKCE `S256`, `state` và `nonce` mới cho mỗi lần; cổng callback chỉ nghe trên `127.0.0.1` và bỏ qua mọi yêu cầu sai `state`; hết hạn sau 5 phút, có nút hủy.
- Lần đầu đăng ký bằng `client_id=dynamic_agent_client` với `agent_name_hint=Nixio`; các lần đăng nhập lại dùng `client_id` đã được cấp. Mỗi máy có một `ext_agent_host_id` dạng `urn:uuid:…` cố định.
- ID token được kiểm chữ ký theo JWKS của OpenAI, kiểm `iss`, `aud`, `exp`, `nonce`. Quyền `chatgpt.tokens.use.direct` phải có trong scope được cấp; nếu bạn không cho phép, Nixio vẫn giữ đăng nhập nhưng không gửi yêu cầu nào và gợi ý cấp quyền lại hoặc dùng khóa API khác.
- Token (access, refresh, ID) được mã hóa bằng kho bảo mật hệ điều hành trong thư mục riêng `oauth-sessions`, không vào bộ nhớ trình duyệt, log hay giao diện. Access token được làm mới trước khi hết hạn 5 phút, mỗi lần chỉ một yêu cầu làm mới.
- Suy luận chỉ gọi `POST https://api.openai.com/v1/responses` với `store: false`, `stream: true`; chỉ coi là thành công khi nhận `response.completed`. Không dùng endpoint nội bộ `backend-api` của ChatGPT.
- **Đăng xuất** thu hồi refresh token qua `revocation_endpoint` của OpenAI (thử lại tối đa 3 lần), rồi xóa phiên trên máy. Nếu không xác nhận được việc thu hồi, Nixio báo để bạn ngắt kết nối ứng dụng trong cài đặt ChatGPT. Thông tin đăng ký ứng dụng (không chứa token) được giữ lại để đăng nhập lại cùng tài khoản.

Giới hạn hiện tại (bản xem trước của OpenAI):

- Chỉ bản Desktop. Công cụ của Agent được gửi trong một namespace `nixio` theo yêu cầu của route này.
- Khi chạm giới hạn, Nixio dừng và dẫn tới **Quản lý mức dùng**; Nixio không tự chuyển sang cách tính phí khác.
- Nixio hiện giữ một tài khoản ChatGPT trên mỗi hồ sơ ứng dụng. Nếu trình duyệt đang dùng tài khoản khác, hãy chọn lại đúng tài khoản đã đăng ký.
- OpenAI không báo cho Nixio khi bạn ngắt kết nối trong cài đặt ChatGPT; lần gọi kế tiếp sẽ yêu cầu đăng nhập lại.

## 5. Xử lý sự cố

| Thông báo | Cách xử lý |
|---|---|
| `Chưa có khóa API … trong kho bảo mật` | Lưu lại khóa cho đúng nguồn (và đúng Base URL với OpenAI-compatible) |
| `Đã từ chối $.provider.x.options.apiKey…` | Bỏ khóa/token/header khỏi JSON; lưu khóa ở ô API Key |
| `… phải là HTTPS, hoặc HTTP với localhost…` | Sửa `options.baseURL`; HTTP chỉ dùng cho máy chủ cục bộ |
| `Nixio chỉ hỗ trợ @ai-sdk/openai-compatible…` | Nhà cung cấp không theo chuẩn Chat Completions; Claude dùng nguồn Anthropic |
| `Anthropic trả lỗi 401` | Khóa sai hoặc đã thu hồi; tạo khóa mới ở Console |
| `Chưa đăng nhập ChatGPT` / `Phiên ChatGPT đã hết hạn…` | Bấm **Tiếp tục với ChatGPT** |
| `Lần đăng nhập này chưa cho phép dùng gói ChatGPT` | Bấm **Tiếp tục với ChatGPT** và cho phép dùng gói |
| `Đã chạm giới hạn dùng gói ChatGPT` | Mở **Quản lý mức dùng**, chờ hoặc đổi sang nguồn khác |
| `Không mở được cổng nhận phản hồi đăng nhập…` | Tường lửa/chương trình khác chặn `127.0.0.1`; thử lại sau khi đóng chương trình đó |

## 6. Dành cho người phát triển

| Thành phần | Tệp |
|---|---|
| Registry provider, bước gọi Agent, hoàn tất văn bản cho dịch | `src/provider-registry.js` |
| Chuyển đổi luồng hội thoại sang Anthropic Messages / Responses và giải mã stream | `src/provider-formats.js` |
| Cấu hình JSON kiểu OpenCode | `src/custom-providers.js`, `src/model-config.js`, `src/controllers/settings-models.js` |
| Đăng nhập ChatGPT (OAuth, JWKS, refresh, thu hồi, danh sách model) | `desktop/chatgpt-auth.cjs` |
| Transport ở main (đích cố định, header, redact) | `desktop/provider-transport.cjs` |
| Kênh IPC | `chatgpt-status`, `chatgpt-sign-in`, `chatgpt-cancel`, `chatgpt-sign-out`, `chatgpt-models` (chỉ trả trạng thái và tên model) |

Renderer chỉ gửi `provider` (`gemini`, `openai`, `anthropic`, `chatgpt`), `operation` (`generateContent`/`streamGenerateContent`, `chat.completions`, `messages`, `responses`), payload và — chỉ với `openai` — Base URL. Main tự dựng URL và header, đọc khóa hoặc token và redact mọi dạng phản chiếu trong phản hồi.

### Mức suy luận trong Agent

Trong **Cài đặt → AI → Model & suy luận**, chọn **Theo model**, **Thấp**, **Vừa** hoặc **Cao**. Harness dùng mức này cho lượt chat và nén lịch sử bằng AI. Gemini áp dụng cấu hình theo model thực sự được gọi, kể cả model tùy chọn và fallback tự động. Model Gemini 3 Pro chỉ có Thấp/Cao nên Vừa dùng Cao. Model OpenAI-compatible có hỗ trợ dùng trường `reasoning_effort` theo nhà cung cấp. Claude tương thích dùng adaptive thinking với `output_config.effort`, còn model suy luận trên luồng ChatGPT dùng `reasoning.effort`. Model không nhận trường effort dùng mức mặc định của provider.
