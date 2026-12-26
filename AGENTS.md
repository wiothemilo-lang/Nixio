# AGENTS.md — Quy chuẩn làm việc cho AI agent

> Tệp này là nguồn quy ước duy nhất cho mọi agent (Claude, Codex, Cursor, Copilot…) và người đóng góp vào Nixio. Đọc hết trước khi sửa mã. Khi quy ước thay đổi, sửa tệp này trong cùng PR. README và các tài liệu khác mô tả sản phẩm; tệp này mô tả **cách làm việc**.

## 1. Đọc gì trước khi bắt tay

| Tài liệu | Đọc khi |
|---|---|
| [`README.md`](README.md) | Cần bản đồ tính năng, lệnh chạy, định dạng `.khungthoai`, hồ sơ xuất |
| [`docs/architecture.md`](docs/architecture.md) | **Bắt buộc** trước khi chạm `native/`, `desktop/`, `src/project.js`, `src/native.js`: KTR1, quy tắc phiên bản, ranh giới tin cậy IPC, máy trạng thái tự lưu |
| [`native/README.md`](native/README.md) | Trước khi thêm/sửa operation C#; xem mục *Extending the worker* |
| [`docs/i18n.md`](docs/i18n.md) | Trước khi thêm hoặc sửa bất kỳ chuỗi giao diện nào |
| [`docs/release-reproducibility.md`](docs/release-reproducibility.md) | Trước khi chạm build, đóng gói, ký phát hành |

Khảo sát tối thiểu trước khi viết dòng đầu tiên:

1. **Đồng bộ với GitHub trước khi sửa bất cứ thứ gì.** Xem `git status` trước: nếu có thay đổi chưa commit thì commit hoặc stash có chủ đích, không pull chồng lên cây đang dở. Sau đó `git switch main && git pull --ff-only origin main`; đang ở nhánh riêng thì `git fetch origin && git rebase origin/main`. Không bắt đầu từ `main` cũ, không dùng `--force`/`reset --hard` khi pull lỗi — dừng và báo.
2. `git log --oneline -5` — biết HEAD mới nhất và những commit vừa kéo về.
3. `grep`/`glob` xem code đã có chưa; ưu tiên sửa chỗ đang có hơn tạo module mới.
4. Đọc test của vùng sắp sửa — test là đặc tả hành vi hiện tại.
5. Xác định đúng vùng: logic thuần ở `src/<module>.js`, DOM/điều phối ở `src/controllers/`, IPC/main ở `desktop/`, lõi ảnh ở `native/`, chuỗi ở `locales/`.

## 2. Bất biến kiến trúc — không được phá

1. **Vanilla ES modules, không framework.** Chỉ có hai dependency runtime là `ag-psd` và `jszip`; còn lại là devDependency build/test. Không thêm dependency khi chưa được duyệt.
2. **Renderer không bao giờ thấy đường dẫn, handle native hay khóa API.** File operation đi qua kênh `project-*`, main giữ path và map sang handle; renderer chỉ nhận `id` UUID. Không thêm kênh đọc/liệt kê/xuất credential.
3. **Mọi IPC handler mới phải bọc `trusted()` và nằm trong allowlist tường minh.** Giữ nguyên `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, CSP, chặn điều hướng và mở cửa sổ.
4. **KTR1:** magic `KTR1`, header 12 byte, metadata 2 B–4 MiB, payload 0–512 MiB. Đổi framing phải bump dải protocol ở cả `native/NativeRpc.cs` và `src/native.js`; thêm operation **không** bump; operation lạ trả `ok:false` với `Unknown native operation`.
5. **Provider call do main dựng.** Renderer chỉ gửi `provider`, `operation`, `model`, `payload`, `endpoint` (chỉ với OpenAI-compatible) và `timeoutMs`; main tự dựng URL/header, đọc khóa từ kho và redact mọi dạng phản chiếu của khóa. Không log, không echo, không trả khóa về renderer.
6. **`.khungthoai`:** `KHUNGTHOAI\n` + uint32 độ dài manifest (≤ 16 MiB) + manifest JSON + ảnh. Chỉ tăng version khi thật cần (`v3`: bộ nhớ dịch + `templateId`; `v4`: layer stack + quyết định QA; `v5`: bố cục khung truyện và ảnh nguồn; `v6`: hình nền bong bóng thoại/suy nghĩ/hét kèm đuôi tương đối theo khung), luôn đọc được `v1`–`v6`, validate tập trung ở `src/project.js`. Stack lớp mặc định không ghi xuống.
7. **Ghi tệp atomic** (temp + rename cùng thư mục). ZIP xuất dùng ngày cố định `1980-01-01`; không thêm timestamp hay random vào artifact.
8. **Tự lưu:** mỗi page instance một slot; không dọn bản của tab khác; chỉ coi là "đã lưu" khi đọc lại được đúng `{projectId, generation, revision}`.
9. **i18n:** không hardcode chuỗi UI; khoá mới thêm đủ `locales/vi.js`, `en.js`, `ja.js`; markup dùng `data-i18n*`; `test/i18n.test.js` so khớp `index.html` với catalogue tiếng Việt.
10. **Giới hạn dữ liệu là hợp đồng:** layer tối đa 24, bộ nhớ dịch 4000, QA 2000, mẫu dự án 40 (+4 dựng sẵn). Nâng giới hạn phải sửa hằng số, test và README cùng lúc.
11. **Lỗi ra renderer là chuỗi cố định hoặc mã lỗi**, không kèm stack, path hay cause native.
12. **Không đổi hành vi xuất, redraw, tự lưu hay phục hồi mà không có test đi kèm.**
13. **Chuẩn hoá payload phát hành chỉ có một bản** ở `desktop/updater-core.mjs` (SemVer 2.0, allowlist host GitHub, `digest`, trần 40 tệp): main `require` file đó, renderer import nó. `src/` không được đóng gói nên module dùng chung phải nằm trong `desktop/`. Gói nhẹ chỉ được chào khi chữ ký Ed25519 khớp `desktop/release-key.pub`.

## 3. Quy ước mã

- Tệp `kebab-case.js`, named export, không default export.
- Không chấm phẩy, nháy kép, thụt 2 dấu cách, dấu phẩy cuối trong danh sách nhiều dòng.
- Comment tiếng Anh, giải thích **vì sao** hoặc bất biến, không thuật lại code.
- Hằng số giới hạn đặt tên rõ (`layerLimit`, `qaReviewEntryLimit`); object hợp đồng dùng `Object.freeze`.
- Controller nhận dependency qua một object (`setupChat({...})`), không import `src/main.js`, không giữ state ngoài `shared`.
- Chuỗi cho người dùng cuối (kể cả thông báo lỗi hiển thị) đi qua catalogue; log kỹ thuật bằng tiếng Anh.

### 3.1 Cẩn thận — không chỉ cần chạy được

Không chấp nhận mã chỉ thỏa điều kiện "chạy được với ca đang thử". Trước khi viết hoặc sửa mã, phải nghĩ tới **cục diện tương lai**: tính năng sẽ mở rộng, thêm ngôn ngữ, thêm nhà cung cấp, thêm nền tảng/runtime, dữ liệu lớn hơn, nhiều người dùng hơn, và mã sẽ bị chính bạn hoặc agent khác đọc lại sau nhiều tháng. Một thay đổi thiếu suy nghĩ về các hướng đó sẽ bị coi là cẩu thả, kể cả khi test hiện tại xanh.

**Bắt buộc cân nhắc trước khi chốt thiết kế:**

1. **Khả năng mở rộng.** Giới hạn là hằng số có tên, không rải số lạ trong code; tránh giả định ngầm về số lượng trang, khung, lớp, mục, ngôn ngữ, nhà cung cấp hay định dạng. Nếu ngày mai giới hạn tăng gấp đôi hoặc thêm một loại mới, code hiện tại có gãy chỗ nào? Chỗ nào sẽ phải sửa thì tách rõ ngay khi viết.
2. **Tương thích và di trú.** Dữ liệu đã lưu (`.khungthoai`, `model-config.json`, bộ nhớ dịch, QA, hội thoại, gói cập nhật) phải còn đọc được sau thay đổi; thêm trường thì tính tới bản cũ đọc tệp mới và bản mới đọc tệp cũ. Schema, wire format, API công khai chỉ đổi kèm version, đường di trú và rollback được ghi lại. Đổi hành vi export/redraw/autosave/recovery phải có test cũ giữ nguyên và test mới cho ca mới.
3. **Cục diện lỗi và hủy.** Nghĩ tới đầu vào rỗng/trùng/độc hại, giới hạn biên (0, tối đa, vượt tối đa), lỗi mạng/worker chết/đĩa đầy, người dùng hủy giữa chừng, hai tab hoặc hai tác vụ chạy đồng thời. Không được để lại trạng thái nửa vời hay dữ liệu mất khi lỗi; dùng ghi atomic, kiểm generation/revision và giữ dữ liệu cũ khi hủy.
4. **Tương lai nhiều nền tảng và ranh giới tin cậy.** Code mới phải chạy được ở cả đường Electron/Web kế thừa và đường Go-native khi thuộc phạm vi đó, hoặc ghi rõ chỗ chỉ một nền tảng hỗ trợ. Không nới allowlist IPC, không lộ path/handle/khóa sang renderer, không thêm dependency hay kênh mới khi chưa được duyệt.
5. **Trải nghiệm và ngôn ngữ.** Mọi chuỗi đi qua ba catalogue (`vi`, `en`, `ja`), không hardcode tiếng Việt trong logic; kiểm tra bố cục/accessibility khi thêm chuỗi hoặc màn hình mới để chuỗi dài hơn về sau không làm vỡ giao diện.
6. **Hiệu năng và chi phí.** Ước lượng chi phí với dữ liệu lớn hơn nhiều lần hiện tại (nhiều trang, chương dài, ảnh lớn, lịch sử dài); tránh vòng lặp O(n²) hoặc render lại toàn bộ chỉ để sửa một mục, tránh giữ object lớn trong bộ nhớ khi không cần.

**Dấu hiệu cẩu thả — không được làm:**

- `try/catch` rỗng, fallback im lặng hoặc trả giá trị giả để đi qua lỗi.
- Copy-paste logic thay vì dùng lại hàm/hằng số chung; nhân bản công thức đã có một nơi khác.
- Hardcode đường dẫn, tên model, số phiên bản, chuỗi tiếng Việt, kích thước hay danh sách loại trong thân hàm.
- Sửa test, nới assertion hoặc thêm skip để mã xanh; bỏ qua cảnh báo lint/type mà không ghi lý do.
- Bỏ ngỏ `TODO` ở đường chạy chính mà không có lý do, giới hạn và điều kiện xử lý trong PR.
- Thay đổi lan sang module không liên quan để tiện tay, hoặc tự ý đổi hợp đồng công khai mà không cập nhật consumer và tài liệu.

**Ghi lại khi thay đổi:** mỗi thay đổi phải nêu trong PR giả định đã chọn, các cục diện đã cân nhắc (mở rộng, tương thích, lỗi, nền tảng, hiệu năng, bảo mật), đánh đổi còn lại và cách kiểm chứng. Nếu buộc phải dùng giải pháp tạm, ghi rõ lý do, giới hạn và điều kiện gỡ trong PR và trong comment ngay tại chỗ.

## 4. Kiểm thử

Node 22.12+, `node:test` + `node:assert/strict`; tên test là câu mô tả hành vi; mỗi module có `test/<module>.test.js`.

| Chạm vào | Chạy |
|---|---|
| `src/*.js`, `locales/`, `index.html` | `npm test` |
| `src/controllers/**` | `npm test` + `npm run test:coverage` (sàn 25% dòng cho toàn bộ controller và cho từng tệp) |
| DOM/CSS/`index.html` | thêm `npm run test:visual` (chỉ nền tảng đã calibrate; không tự chạy `--update`) |
| `desktop/**` | `npm test` + `npm run test:desktop` (cần build) |
| `native/**` | `npm run desktop:native` rồi `REQUIRE_NATIVE=1 npm test`; máy thiếu .NET thì nêu rõ 47 test bị skip |
| prompt/tool agent | `npm run eval:agent` |
| pipeline ảnh | `npm run benchmark` |

- Không sửa test để test xanh; không thêm skip trừ khi môi trường thiếu (ví dụ thiếu `dotnet`) và phải nêu trong báo cáo.
- Trên máy chưa build native worker (ví dụ máy không có .NET): `npm test` = 1787 test, 1740 pass, 47 skip, 0 fail (46 test native/worker và 1 fixture benchmark; không phải test bị tắt để né lỗi). Đếm lại từ output `npm test` mỗi khi thêm test.

## 5. Commit & PR

- Nhánh `<type>/<slug>` (`feat/`, `fix/`, `docs/`, `test/`, `chore/`), không push thẳng `main`, không force push.
- Trước khi mở PR: rebase nhánh lên `origin/main` mới nhất; nếu rebase làm đổi mã thì chạy lại test ở §4.
- Commit subject tiếng Anh, thể mệnh lệnh, ≤ 72 ký tự; body nêu **vì sao** và cách kiểm chứng.
- Không commit `node_modules/`, `dist/`, `artifacts/`, `desktop-dist/`, `release-*`, `.env*`.
- PR mô tả thay đổi, ảnh hưởng, và mục **Kiểm chứng** chép lệnh cùng số liệu thật.
- Chỉ merge khi CI 3/3 xanh (`ubuntu-latest`, `windows-latest`, `macos-15`), `mergeStateStatus: CLEAN`, không review nào yêu cầu sửa; squash + xoá nhánh.
- Không tự bump version, tạo tag hay release khi chưa được yêu cầu.

## 6. Tài liệu

- Đổi hành vi → sửa `README.md` (bảng tính năng và mục liên quan) trong cùng PR.
- Mọi con số trong README phải đếm lại từ code (`grep`, output test), không chép từ tài liệu cũ.
- Thêm operation native → `native/README.md` và checklist §7 của `docs/architecture.md`.
- Thêm ngôn ngữ → `docs/i18n.md`; đổi build/release → `docs/release-reproducibility.md`.
- Release: cập nhật `package.json` (nguồn duy nhất của phiên bản, `APP_VERSION` đọc từ đó), release notes, rồi chạy `node scripts/check-release-notes.mjs`. Gói `.nxupdate` do CI ký bằng secret `NXUPDATE_SIGNING_KEY`; đổi khoá phải commit `desktop/release-key.pub` mới.

## 7. An toàn vận hành

- Trước khi xoá hay di chuyển: in absolute path và kiểm tra đúng đích; không `rm -rf` trên biến tính toán.
- Không sửa lịch sử đã push, không xoá tag hay nhánh của người khác.
- Không yêu cầu quyền sandbox cao hơn khi chưa bị chặn thật; không tắt CI/test để né lỗi.
- Báo cáo trung thực: nêu rõ phần chưa chạy được thay vì nói "all pass".

## 8. Lệch đã biết — đừng nhân bản

| Vị trí | Vấn đề | Hướng xử lý |
|---|---|---|
| `desktop/updater-core.mjs` | `APP_VERSION` đọc từ `package.json` lúc nạp (ESM dùng chung cho main & renderer, nằm ở `desktop/` vì `src/` không được đóng gói) | Không hardcode lại số phiên bản trong code; bump `package.json` + release notes |
| 46 test cần worker native + 1 fixture benchmark | Bị skip khi chưa build worker (thiếu `dotnet` hoặc chưa chạy `npm run desktop:native`) hoặc thiếu ảnh mẫu benchmark | Không coi là đã kiểm chứng native |

Đã đối chiếu tài liệu Google ngày 28/11/2026: `gemini-3.1-flash-lite` và `gemini-3.5-flash-lite` đều là model stable, không còn là lệch đã biết. Nhãn "Harness v2.5" đã được sửa thành v3 ở `src/agent-context.js` và `src/controllers/chat.js`.

## 9. Definition of done

- [ ] Đã `git pull --ff-only` từ `origin/main` trước khi bắt đầu và rebase trước khi mở PR.
- [ ] `npm test` xanh; số liệu thật được ghi lại.
- [ ] Test mới/sửa nằm cạnh hành vi, không mock quá mức.
- [ ] Không có secret, path hay handle lọt ra renderer hoặc log.
- [ ] Chuỗi UI đi qua catalogue đủ ba ngôn ngữ.
- [ ] Đã cân nhắc cục diện tương lai (mở rộng, tương thích/di trú, lỗi/hủy, nền tảng, hiệu năng, bảo mật) và ghi giả định, đánh đổi trong PR theo §3.1.
- [ ] README/docs liên quan đã cập nhật; số liệu đếm lại từ code.
- [ ] `git diff --check` sạch; không có file rác hay artifact.
- [ ] PR body có mục Kiểm chứng; CI 3/3 xanh.
- [ ] Nêu rõ phần chưa kiểm được (native, Windows, macOS…).

## 10. Ranh giới module Go

- Trước khi sửa, đọc [bản đồ module](docs/architecture/module-map.md) và kiểm tra PR đang mở, kể cả phạm vi cleanup legacy của #233. Ghi owner, invariant, đường vào, consumer và ca kiểm thử âm trong kế hoạch. Mỗi thay đổi có một owner phụ trách và phạm vi tệp rõ ràng.
- Chạy `go run ./cmd/archguard impact -base origin/main` để tìm hợp đồng và test bị ảnh hưởng. Kết quả là phạm vi kiểm tra bổ sung. CI luôn chạy đủ bộ kiểm thử.
- Mọi package Go có khai báo chính xác trong [policy.json](docs/architecture/policy.json). Dùng facade hiện có trước khi mở cạnh mới. Một ngoại lệ cần đúng hai package, owner, lý do, điều kiện loại bỏ và hạn cụ thể. Gỡ ngoại lệ khi cạnh biến mất.
- Engine giữ quyền ghi tài liệu duy nhất qua lệnh và CAS. Module render, storage, worker và provider nhận DTO hay dữ liệu chụp theo tác vụ. Widget chỉ thay đổi trên vòng lặp Gio. Thay đổi đi qua một hợp đồng có test với lỗi hoặc hủy, không dọn tràn sang owner khác.
- Chạy `go run ./cmd/archguard check`, `go test -race ./internal/architecture`, test owner và consumer. Khi API chọn lọc, schema, KTR1, quyền, i18n hoặc bundle thay đổi, xem [sổ hợp đồng](docs/architecture/compatibility.md) và ghi cách di trú cùng rollback. Giữ test cũ và cập nhật fixture theo thay đổi có chủ đích.
