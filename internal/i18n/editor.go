package i18n

// Each new row requires all three translations. The merged catalogues use
// the same T lookup and fallback rules as the rest of the native editor.
type translation struct{ vi, en, ja string }

func withEditorMessages(c map[Locale]map[string]string) map[Locale]map[string]string {
	addSearchMessages(editorMessages)
	addProviderMessages(editorMessages)
	for _, group := range []map[string]translation{editorMessages, reviewInboxMessages, sessionMessages, recoveryMessages, terminologyMessages} {
		for key, values := range group {
			if _, exists := c[LocaleVI][key]; exists {
				panic("duplicate native editor message: " + key)
			}
			c[LocaleVI][key], c[LocaleEN][key], c[LocaleJA][key] = values.vi, values.en, values.ja
		}
	}
	return c
}

var editorMessages = map[string]translation{
	"handoff.title":         {"Gói bàn giao ngoại tuyến", "Portable Handoff", "オフラインで受け渡し"},
	"handoff.incoming":      {"Nhận gói", "Receive", "受け取る"},
	"handoff.outgoing":      {"Đóng gói chương", "Pack chapter", "章をまとめる"},
	"handoff.path":          {"Đường dẫn đến gói ZIP…", "Path to a handoff ZIP…", "受け取った ZIP のパス…"},
	"handoff.dest":          {"Đường dẫn tệp mới (%s)…", "New file path (%s)…", "新しいファイルのパス（%s）…"},
	"handoff.verify":        {"Kiểm tra ZIP", "Verify ZIP", "ZIP を検証"},
	"handoff.verified":      {"%s · %d trang · Đã kiểm tra SHA-256 và CRC của %d tệp", "%s · %d pages · Verified SHA-256 and CRC for %d files", "%s · %d ページ · %d ファイルの SHA-256 と CRC を検証済み"},
	"handoff.help":          {"Chọn gói ZIP của Nixio để kiểm tra. Bạn có thể lưu riêng từng tệp hoặc mở bản sao của chương.", "Verify a Nixio ZIP to save individual files or open a copy of the chapter.", "Nixio の ZIP を検証すると、ファイルを個別に保存したり、章のコピーを開いたりできます。"},
	"handoff.empty":         {"Mở chương trước khi đóng gói. Bạn vẫn có thể nhận gói tại đây.", "Open a chapter to pack it. You can still receive a ZIP here.", "章を開いてからまとめてください。ZIP の受け取りはここで行えます。"},
	"handoff.copy":          {"Mở bản sao", "Open a copy", "コピーを開く"},
	"handoff.save":          {"Lưu tệp đã chọn", "Save selected file", "選択したファイルを保存"},
	"handoff.saved":         {"Đã lưu %s", "Saved %s", "%s を保存しました"},
	"handoff.pack":          {"Tạo ZIP", "Create ZIP", "ZIP を作成"},
	"handoff.changed":       {"Gói đã đổi. Hủy thao tác mở và kiểm tra lại ZIP.", "The package changed. Cancel opening and verify the ZIP again.", "内容が変わりました。開く操作をキャンセルし、ZIP を再度検証してください。"},
	"handoff.invalid":       {"Không xác minh được dữ liệu hoặc tài nguyên phông chữ. Kiểm tra gói và thư mục fonts của Nixio.", "Could not verify the data or font resources. Check the package and Nixio’s fonts folder.", "データまたはフォントを検証できません。ZIP と Nixio の fonts フォルダーを確認してください。"},
	"handoff.exists":        {"Tệp đã tồn tại. Hãy chọn tên mới.", "That file already exists. Choose a new name.", "同名のファイルがあります。別の名前を選んでください。"},
	"handoff.no_fonts":      {"Chương này không dùng phông đi kèm. Bỏ chọn WOFF2 / OFL để tiếp tục.", "This chapter uses no bundled fonts. Clear WOFF2 / OFL to continue.", "同梱フォントが使われていません。WOFF2 / OFL の選択を解除してください。"},
	"handoff.options":       {"Luôn kèm chapter.khungthoai. Chọn thêm nội dung bên dưới. Không kèm tác vụ dịch, ngữ cảnh nhà cung cấp hoặc hồ sơ bộ truyện.", "Includes chapter.khungthoai and the items you select below. Translation jobs, provider context and series profiles are excluded.", "chapter.khungthoai と下で選択した項目が含まれます。翻訳ジョブ、プロバイダーのコンテキスト、シリーズ情報は含まれません。"},
	"handoff.script":        {"Kịch bản · script.json", "Dialogue · script.json", "台本 · script.json"},
	"handoff.qa":            {"Kết quả kiểm tra chương · qa.json", "Chapter checks · qa.json", "章のチェック結果 · qa.json"},
	"handoff.fonts":         {"Danh sách phông · fonts.json", "Font inventory · fonts.json", "フォント一覧 · fonts.json"},
	"handoff.bundles":       {"Phông đi kèm đang dùng và giấy phép · WOFF2 / OFL", "Used bundled fonts and licenses · WOFF2 / OFL", "使用中の同梱フォントとライセンス · WOFF2 / OFL"},
	"handoff.translator":    {"Biên dịch", "Translator", "翻訳"},
	"handoff.redrawer":      {"Vẽ lại", "Redrawer", "描き直し"},
	"handoff.letterer":      {"Dàn chữ", "Letterer", "写植"},
	"handoff.reviewer":      {"Hiệu đính", "Reviewer", "校正"},
	"handoff.backup":        {"Sao lưu", "Backup", "バックアップ"},
	"chapter.browse":        {"Chọn tệp…", "Browse…", "参照…"},
	"chapter.picker_failed": {"Không mở được hộp chọn tệp. Hãy nhập đường dẫn.", "File picker unavailable. Enter a path.", "ファイルを選択できません。パスを入力してください。"},
	"chapter.busy":          {"Đang xử lý…", "Working…", "処理中…"},
	"chapter.failed":        {"Không mở được chương. Kiểm tra tệp và quyền truy cập.", "Could not open this chapter. Check the file and access permissions.", "章を開けません。ファイルとアクセス権を確認してください。"},
	"chapter.save_failed":   {"Không lưu được chương. Kiểm tra quyền ghi và dung lượng đĩa.", "Could not save. Check write access and available space.", "保存できません。書き込み権限と空き容量を確認してください。"},
	"chapter.save_hint":     {"Bản mới sẽ được lưu trong thư mục saves của Nixio.", "A new copy will be saved in Nixio’s saves folder.", "新しいコピーは Nixio の saves フォルダーに保存されます。"},
	"chapter.saved":         {"Đã lưu v%d: %s", "Saved v%d: %s", "保存しました v%d：%s"},
	"import.title":          {"Sắp xếp trang cho chương mới", "Build a chapter", "新しい章のページを整理"},
	"import.choose":         {"Chọn ảnh hoặc tệp ZIP", "Choose images or ZIP files", "画像または ZIP ファイルを選択"},
	"import.hint":           {"Thư mục, ảnh hoặc tệp ZIP…", "Folder, image or ZIP path…", "フォルダー、画像、ZIP のパス…"},
	"import.scan":           {"Quét trang", "Scan pages", "ページを確認"},
	"import.help":           {"Nhập đường dẫn rồi quét trang. Chọn từng ảnh để xem trước, bỏ qua hoặc đổi vị trí.", "Enter a path and scan pages. Select an image to preview, skip or reorder it.", "パスを入力し、ページを確認してください。画像を選ぶとプレビュー、除外、並べ替えができます。"},
	"import.count":          {"Đã chọn %d/%d trang · %d cảnh báo", "%d of %d pages selected · %d warnings", "%d/%d ページを選択中 · 警告 %d 件"},
	"import.changed":        {"Nguồn đã đổi. Quét lại trước khi tạo chương.", "Source changed. Scan again before creating the chapter.", "元ファイルが変わりました。もう一度確認してください。"},
	"import.rescan":         {"Đường dẫn đã đổi. Hãy quét lại.", "Path changed. Scan the new location.", "パスが変わりました。もう一度確認してください。"},
	"import.limit":          {"Nguồn vượt giới hạn an toàn. Hãy chia thành thư mục nhỏ hơn.", "Import limit exceeded. Use smaller folders or archives.", "読み込み上限を超えました。フォルダーや ZIP を分割してください。"},
	"import.empty":          {"Không tìm thấy ảnh hợp lệ.", "No readable images found.", "読み込める画像がありません。"},
	"import.unreadable":     {"Không đọc được tệp", "Cannot read file", "読み取り不可"},
	"import.unsupported":    {"Định dạng chưa hỗ trợ", "Unsupported format", "未対応の形式"},
	"import.oversized":      {"Ảnh trống hoặc quá lớn", "Empty or oversized image", "空またはサイズ超過の画像"},
	"import.invalid_zip":    {"Không đọc được tệp ZIP", "Invalid ZIP file", "無効な ZIP ファイル"},
	"import.unsafe":         {"Đã bỏ qua tên hoặc liên kết không an toàn", "Unsafe name or link skipped", "安全でない名前またはリンクを除外しました"},
	"import.corrupt":        {"Ảnh bị lỗi. Hãy bỏ qua hoặc thay tệp.", "Damaged image. Skip it or replace the file.", "壊れた画像です。除外または置き換えてください。"},
	"import.duplicate":      {"Ảnh trùng", "Duplicate", "重複"},
	"import.split":          {"Tối đa %d trang mỗi chương. Chọn một phần hoặc bỏ bớt trang.", "Limit: %d pages per chapter. Select a part or skip more pages.", "1 章は最大 %d ページです。分割範囲を選ぶか、ページを除外してください。"},
	"import.select_part":    {"Chọn phần (tổng %d)", "Choose part (%d total)", "範囲を選択（全 %d 部）"},
	"import.part":           {"Chỉ phần %d/%d", "Only part %d of %d", "第 %d 部のみ（全 %d 部）"},
	"import.reverse":        {"Đảo thứ tự", "Reverse order", "逆順"},
	"import.rtl":            {"Phải → trái", "Right to left", "右から左"},
	"import.ltr":            {"Trái → phải", "Left to right", "左から右"},
	"import.earlier":        {"Lên", "Move up", "上へ"},
	"import.later":          {"Xuống", "Move down", "下へ"},
	"import.skipped":        {"Đã bỏ qua", "Skipped", "除外"},
	"import.skip":           {"Bỏ qua", "Skip page", "除外する"},
	"import.keep":           {"Giữ trang", "Keep page", "含める"},
	"import.create":         {"Tạo chương", "Create chapter", "章を作成"},
	"import.done":           {"Đã nhập %d trang", "Imported %d pages", "%d ページを読み込みました"},
}
