# Nhà cung cấp & model AI

Tài liệu này hướng dẫn chọn nhà cung cấp model cho **Dịch ảnh / khung thoại** và **Trợ lý AI (Agent)**, tự khai báo model của nhà cung cấp bên ngoài theo kiểu `opencode.json`, dùng khóa API Anthropic và đăng nhập bằng gói ChatGPT.

Hướng dẫn này mô tả mã nguồn hiện tại. Bản phát hành v1.4.4 chưa hỗ trợ Anthropic, đăng nhập ChatGPT hoặc nhập cấu hình kiểu OpenCode.

Mọi cấu hình nằm ở menu **AI → Cấu hình nhà cung cấp AI** (hoặc **Cài đặt → Nhà cung cấp AI & khóa API**). Dịch và Agent dùng chung danh mục. Agent mặc định theo Dịch, nhưng bạn có thể chọn riêng cho từng hội thoại.

## 1. Bốn nguồn có sẵn

| Nguồn (ô **Nguồn dịch**) | Xác thực | Endpoint | Ghi chú |
|---|---|---|---|
| **Gemini API** | Khóa API Google AI Studio | Cố định `generativelanguage.googleapis.com` | Model: Tự động, 3.1 Flash-Lite, 3.5 Flash-Lite |
| **OpenAI-compatible / Local LLM** | Khóa API tùy chọn (trống với máy chủ cục bộ) | Base URL bạn nhập | Ollama, LM Studio, OpenRouter, OpenAI, vLLM, Hy-MT2… và mọi model khai báo trong [cấu hình riêng](#2-thêm-model-riêng-kiểu-opencode) |
| **Anthropic API (Claude)** | Khóa API Anthropic Console | Cố định `api.anthropic.com/v1/messages` | Claude Sonnet 5.5 (mặc định), Opus 5.5, Fable 5.2, Haiku 5.5 |
| **ChatGPT (đăng nhập bằng gói ChatGPT)** | Đăng nhập OAuth, chỉ bản Desktop | Cố định `api.openai.com/v1/responses` | Danh sách model lấy theo tài khoản sau khi đăng nhập |

Trên bản **Desktop**, khóa API và token đăng nhập được mã hóa bằng kho bảo mật của hệ điều hành (Electron `safeStorage`) và chỉ tiến trình chính đọc được. Giao diện chỉ gửi đi khóa vừa nhập rồi xóa ô nhập; không có cách nào đọc lại khóa. Trên bản **Web**, khóa chỉ nằm trong phiên làm việc và mất khi tải lại trang; đăng nhập ChatGPT không có trên bản Web.

## 2. Thêm model riêng (kiểu OpenCode)

### Bắt đầu nhanh, không cần JSON

1. Mở **Cài đặt → AI → Model & nhà cung cấp tùy chỉnh → Thêm model**. Chọn nhà cung cấp đã có hoặc **Gateway mới**.
2. Với gateway công ty, nhập Base URL do quản trị viên cấp (ví dụ `https://gateway.example.com/v1`), ID nhà cung cấp `studio` và ID model `editor`. Nếu máy chủ chỉ biết tên `vendor/model-name`, điền tên đó vào **ID gửi tới API**. Với Ollama đã chạy trên máy, dùng `http://localhost:11434/v1` và đúng tên model đã cài, chẳng hạn `qwen2.5:7b`.
3. Điền khóa ở **Khóa API** nếu cần. Để trống để giữ khóa hiện có tại địa chỉ đó. Chỉ bật khả năng mà máy chủ hỗ trợ; nếu chưa rõ, giữ **Tự động**. Bấm **Lưu model**. Nếu danh mục đã lưu nhưng lưu khóa thất bại, nhập lại khóa cho đúng địa chỉ, không cần tạo lại model.
4. Chọn **Dùng cho Dịch** để đổi cấu hình dịch. Để thử riêng trong Agent, mở `Ctrl/Cmd+I`, gõ `/models` và chọn model vừa thêm.
5. Chọn **mức suy luận** cạnh tên model (ví dụ **Cao** nếu được hỗ trợ), hoặc giữ **Theo model**. Nhắn “Chỉ trả lời OK” và kiểm tra dòng **Đã dùng**. Nhãn xác thực trong danh sách không phải phép thử kết nối; một lượt chat có thể tính phí.

Muốn cấu hình nhiều model? **Xuất JSON** trước khi nhập vì thao tác nhập sẽ thay thế toàn bộ danh mục. Xem [bảng ánh xạ v1/OpenCode và ví dụ](model-config.md) hoặc tải [tệp mẫu](../model-config.example.json). Tệp chỉ chứa danh mục, không chứa khóa. Đừng dán tệp có khóa, header xác thực hoặc tham chiếu biến môi trường. Kiểm tra cả tên miền và đường dẫn trước khi gửi dữ liệu dự án. Khóa OpenAI-compatible gắn với Base URL, không tự chuyển sang endpoint khác.

### Mẹo cho nhà cung cấp phổ biến

| Nhà cung cấp | `baseURL` | Ghi chú |
|---|---|---|
| OpenRouter | `https://openrouter.ai/api/v1` | Model ID dạng `hãng/model` |
| OpenAI API (trả theo token) | `https://api.openai.com/v1` | Dùng khóa API của OpenAI Platform, khác với đăng nhập ChatGPT |
| Ollama | `http://localhost:11434/v1` | Không cần khóa |
| LM Studio | `http://localhost:1234/v1` | Không cần khóa |
| vLLM / máy chủ riêng | `https://<máy-chủ>/v1` | Cần hỗ trợ `/chat/completions` |

Để Agent thao tác trên trang, chọn model hỗ trợ **gọi công cụ**. Để Agent xem ảnh bằng công cụ, model còn phải nhận ảnh. Nếu model chỉ nhận văn bản, hãy OCR cục bộ rồi dịch các khung chữ đã có.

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
| Chưa có khóa / HTTP 401 hoặc 403 | Kiểm tra khóa, quyền truy cập model và Base URL. Trên Web, nhập lại khóa sau khi tải lại trang. |
| HTTP 404 | Kiểm tra **ID gửi tới API**, đường dẫn và phiên bản API. Chỉ nhập Base URL; Nixio tự nối `/chat/completions`. |
| HTTP 400 | Kiểm tra ID, giới hạn đầu ra và hỗ trợ công cụ, stream, suy luận. Nếu máy chủ từ chối `reasoning_effort`, khai báo `variants: []`. |
| HTTP 429 | Chờ theo hạn mức của nhà cung cấp; kiểm tra quota trước khi thử lại. |
| Không kết nối được | Kiểm tra máy chủ đã chạy, cổng và HTTPS. Trên Web, kiểm tra CORS của máy chủ cho trang Nixio và chính sách trình duyệt; Desktop gửi qua tiến trình chính. |
| JSON bị từ chối hoặc có cảnh báo | Xem đường dẫn trường, bỏ bí mật và kiểm tra [định dạng hỗ trợ](model-config.md). Chọn nguồn Anthropic riêng cho Claude Messages. |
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

Chọn mức ngay cạnh model trong [ô chat](agent-guide.md#10-chọn-model-và-nhà-cung-cấp). Nixio ánh xạ mức cho từng API, không gửi nguyên object biến thể từ JSON:

- Gemini 2.5 dùng `thinkingBudget`; Gemini 3 dùng `thinkingLevel`.
- Chat Completions dùng `reasoning_effort`. Với DeepSeek Flash và V4 Flash/Pro, Thấp/Vừa/Cao tương ứng `low/high/max`.
- Claude tương thích dùng adaptive thinking và `output_config.effort`; ChatGPT dùng `reasoning.effort`.

Nếu không có mức được chọn hoặc mặc định hợp lệ, Nixio không ép mức suy luận. Khai báo mức trong danh mục không làm máy chủ tự hỗ trợ tham số đó.
