# Sổ hợp đồng

[API được kiểm bằng AST](api-contracts.json) giữ signature, tag và các hằng hoặc mã lỗi ở ranh giới đã chọn. Khi cần điều chỉnh, ghi hành vi cũ, consumer, cách di trú và rollback trước khi sửa giá trị mong đợi. Dùng `go run ./cmd/archguard signature internal/document Engine.ApplyAt` để xem định nghĩa đang có. Ý nghĩa dữ liệu được kiểm bằng các ca thật sau đây.

Hợp đồng được thiết kế để tiếp tục mở rộng trong tương lai: trường mới phải là field tùy chọn hoặc đi kèm version/schema, bản cũ vẫn đọc được tệp mới (bỏ qua phần chưa biết), và mỗi giá trị mới có đường di trú cùng rollback ghi kèm. Chỉ tăng version khi định dạng thực sự cần — xem [AGENTS.md §3.1](../../AGENTS.md).

| Hợp đồng | Bằng chứng | Khi đổi |
|---|---|---|
| KHUNGTHOAI v1–v6, offset, layer mặc định và artwork | TestProjectReadsEverySupportedVersion, TestKhungThoai50PagesAtomicBackupLazyAndLegacyJSInterop, test ProjectStorage legacy | Đọc lại bản cũ bằng cả hai runtime, chỉ tăng version nếu định dạng thực sự cần. |
| Ghi nguyên tử có backup | TestAtomicSaveRegularMetadataStagingFailurePreventsReplacement, TestAtomicSaveNonregularMetadataPreventsReplacement, TestAtomicSaveWindowsBackupSharingFailurePreservesBothFiles | Đích hiện có có metadata không thông thường bị từ chối trước thay tệp; lỗi staging giữ nguyên primary và backup. Không đổi schema hay API, không cần di trú. Revert bản sửa khôi phục nhánh bỏ qua backup không an toàn. |
| Đổi chương, hủy, revision, dirty, Undo | TestDirtyChapterTransitionsPreserveTheChosenVersion, TestApplyAtRejectsStaleScopes, TestSavedBoundary và TestPageWorkReopen | Kiểm tra stale ticket, bản sao lưu, history và lỗi. |
| PNG, ZIP và hồ sơ xuất | TestP0A2ExportPNGAndZIPContainCompositedLettering, TestZipCancelPreservesDestination, TestZipReproducibilityPreservesPayloadAndTimestamp | Kiểm tra profile, tên, thứ tự, kích cỡ, checksum và tệp cũ sau lỗi. |
| KTR1 framing v1 và worker lỗi hoặc thiếu | TestProtocolNegotiationRules, TestLiveCSharpWorkerCapabilitiesFiltersRedrawAndOCR, TestP1A7LiveKTR1WorkerOCRInboxAndRedrawStudio | Phiên bản khung đổi đồng bộ cả C#, Go và JS. Kiểm tra operation thực. |
| Provider wire, usage và kết thúc stream | TestProviderTurnReplaysMatchingToolResult, các kịch bản SSE và transport legacy | Giữ tương quan tool ID, replay, delta, usage và lỗi trên cùng đường chạy. |
| Tool names/args, permission modes và lỗi | TestComposedHarnessV4PreservesToolContract giữ 84 tên, tham số và quyền từ main 9cdc00a, TestMultiAgent24GoldenScenariosAndNegativeMetaTest, TestScopedCrewChildUsesAssignedNoncurrentPageWithoutLeakingOthers, TestScopedCrewChildQueriesSharedGlossaryBeyondInitialContext, npm run eval:agent, [runtime](../agent-runtime.md) | Đối chiếu catalogue, mode, scope, review và trạng thái tool không sẵn sàng. `query_terminology` chỉ đọc thuật ngữ chung trong Settings khi tác vụ bị giới hạn theo trang; không đọc trang khác hoặc TM. |
| i18n và cấu hình | `internal/i18n` tests, `test/i18n.test.js`, [i18n](../i18n.md) | Cập nhật catalog và màn hình thực, giữ khóa khi có consumer. |
| G02/F11, phạm vi thuật ngữ và lựa chọn bản dịch | `TestTerminologyDifferential*`, `TestTerminologyReview*`, `TestTerminologyWorkbench*`, `TestF11*` | Giữ nguyên schema `.khungthoai`/TM. Key được tính lại theo oracle JS, không viết lại TM khi tra cứu. Rollback lát cắt thuật ngữ khôi phục hành vi cũ, dữ liệu đã lưu vẫn đọc được; chi tiết ở [G02/F11](../go-first-terminology.md). |
| desktop-v1 (Rust shell ↔ Go core) | `contracts/desktop-v1/` fixtures; `go test -race ./internal/ipc ./internal/desktopapi`; `cargo test -p nixio-protocol -p nixio-core-client` với core thật | Thêm field/method tùy chọn giữ major 1 và thêm capability; đổi layout frame hoặc nghĩa lỗi thì tăng major. Shell từ chối core khác major; rollback bằng cách dùng lại core major 1 cũ. |
| Manifest cập nhật và chữ ký | TestCommittedReleaseKeyParsesAndSignedStagingRehearsal, test updater legacy, [release](../release-reproducibility.md) | Kiểm tra stage, apply, xác nhận khỏe, rollback và lỗi signature theo format hiện tại. |


Fixture `test/fixtures/image-mime-parity.json` kiểm tra cùng ngữ nghĩa MIME qua Node và Go. WebP được giữ nguyên bytes trong .khungthoai và giải mã sang PNG có alpha. Bản fixture WebP là ảnh tổng hợp 8 × 6. Version schema và wire format giữ nguyên.
