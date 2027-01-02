package i18n

func addSearchMessages(m map[string]translation) {
	for key, value := range map[string]translation{
		"search.title":        {"Tìm và thay thế", "Find and replace", "検索と置換"},
		"search.find":         {"Nội dung cần tìm", "Find text", "検索する文字列"},
		"search.replacement":  {"Thay bằng (để trống để xóa)", "Replace with (leave empty to delete)", "置換後の文字列（空欄で削除）"},
		"search.translation":  {"Bản dịch", "Translation", "訳文"},
		"search.source":       {"Nguồn", "Source", "原文"},
		"search.notes":        {"Ghi chú", "Notes", "メモ"},
		"search.regex":        {"Regex (RE2)", "Regex (RE2)", "正規表現（RE2）"},
		"search.case":         {"Phân biệt hoa thường", "Match case", "大文字と小文字を区別"},
		"search.preview":      {"Xem trước", "Preview", "プレビュー"},
		"search.apply":        {"Thay các khung đã chọn", "Replace selected frames", "選択したコマを置換"},
		"search.help":         {"Chọn trường cần tìm rồi xem trước. Nội dung thay thế được chèn nguyên văn.", "Choose a field and preview. Replacement text is inserted literally.", "対象を選んでプレビューしてください。置換後の文字列は入力どおりに挿入されます。"},
		"search.refresh":      {"Đã đổi tiêu chí. Hãy xem trước lại.", "Search criteria changed. Preview again.", "検索条件が変わりました。もう一度プレビューしてください。"},
		"search.none":         {"Không có khung khớp.", "No matching frames.", "一致するコマがありません。"},
		"search.count":        {"Đã chọn %d/%d khung", "%d/%d frames selected", "%d/%d コマを選択中"},
		"search.locked_count": {"Bỏ qua %d khung trên lớp chữ bị khóa.", "Skipped %d frames on locked text layers.", "テキストレイヤーがロックされたコマ %d 件を除外しました。"},
		"search.row":          {"Trang %d · Khung %d · %d khớp", "Page %d · Frame %d · %d matches", "%d ページ · コマ %d · %d 件一致"},
		"search.before":       {"Trước: %s", "Before: %s", "置換前：%s"},
		"search.after":        {"Sau: %s", "After: %s", "置換後：%s"},
		"search.empty":        {"(trống)", "(empty)", "（空欄）"},
		"search.invalid":      {"Nhập nội dung tìm hợp lệ. Biểu thức chính quy phải theo cú pháp RE2.", "Enter a valid search pattern. Regular expressions use RE2 syntax.", "有効な検索パターンを入力してください。正規表現は RE2 構文に対応しています。"},
		"search.limit":        {"Vượt giới hạn tìm hoặc thay thế. Hãy rút ngắn văn bản hoặc thu hẹp mẫu tìm.", "Search or replacement limit reached. Shorten the text or narrow the pattern.", "検索または置換の上限に達しました。文字列を短くするか、検索条件を絞ってください。"},
		"search.invalid_text": {"Có văn bản UTF-8 không hợp lệ.", "Some text is not valid UTF-8.", "無効な UTF-8 の文字列があります。"},
		"search.locked":       {"Lớp chữ đã bị khóa. Hãy xem trước lại.", "The text layer is locked. Preview again.", "テキストレイヤーがロックされています。もう一度プレビューしてください。"},
		"search.failed":       {"Không thể tìm hoặc thay thế. Hãy xem trước lại.", "Could not find or replace text. Preview again.", "検索または置換できませんでした。もう一度プレビューしてください。"},
		"search.applied":      {"Đã thay thế văn bản. Có thể hoàn tác trong một bước.", "Text replaced. Undo in one step.", "文字列を置換しました。1 回の操作で元に戻せます。"},
		"search.unchanged":    {"Văn bản không thay đổi.", "Text was unchanged.", "文字列に変更はありません。"},
	} {
		if _, exists := m[key]; exists {
			panic("duplicate native search message: " + key)
		}
		m[key] = value
	}
}
