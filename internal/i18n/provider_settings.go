package i18n

func addProviderMessages(m map[string]translation) {
	for key, value := range map[string]translation{
		"chat.start_failed":           {"Không thể bắt đầu. Kiểm tra cài đặt AI rồi thử lại.", "Could not start. Check AI settings and try again.", "開始できませんでした。AI 設定を確認し、再試行してください。"},
		"chat.busy":                   {"Hãy chờ tác vụ đang chạy hoặc duyệt đề xuất còn chờ.", "Wait for the current run or review a pending proposal.", "実行の完了を待つか、保留中の提案を確認してください。"},
		"chat.limit":                  {"Vượt giới hạn tác nhân. Hãy chọn ít trang hơn.", "Agent limit exceeded. Select fewer pages.", "エージェント数の上限を超えました。ページ数を減らしてください。"},
		"chat.enter_request":          {"Nhập yêu cầu trước khi gửi.", "Enter a request before sending.", "送信するリクエストを入力してください。"},
		"chat.you":                    {"Bạn: %s", "You: %s", "自分: %s"},
		"chat.running":                {"AI đang chạy (%s)…", "AI running (%s)…", "AI 実行中（%s）…"},
		"provider.unavailable":        {"Chưa có cấu hình AI đang dùng.", "No active AI configuration.", "有効な AI 設定がありません。"},
		"provider.title":              {"Cài đặt AI", "AI settings", "AI 設定"},
		"provider.local":              {"Hồ sơ lưu trên máy này. Chỉ Lưu và dùng mới áp dụng lựa chọn.", "Profiles stay on this device. Choose Save & use to apply your selection.", "プロファイルはこの端末に保存されます。「保存して使う」で設定を適用します。"},
		"provider.next":               {"Hồ sơ tiếp (%d)", "Next profile (%d)", "次のプロファイル (%d)"},
		"provider.new":                {"Hồ sơ mới", "New profile", "新規プロファイル"},
		"provider.remove":             {"Xóa hồ sơ", "Remove profile", "プロファイルを削除"},
		"provider.removed":            {"Đã xóa trong bản nháp. Lưu để xác nhận.", "Removed from draft. Save to confirm.", "下書きから削除しました。保存すると確定します。"},
		"provider.name":               {"Tên hồ sơ", "Profile name", "プロファイル名"},
		"provider.switch":             {"Nhà cung cấp: ", "Provider: ", "プロバイダー: "},
		"provider.model":              {"Mã model", "Model ID", "モデル ID"},
		"provider.endpoint":           {"URL gốc API", "API base URL", "API ベース URL"},
		"provider.effort":             {"Mức suy luận: ", "Reasoning: ", "推論の強度: "},
		"provider.effort.":            {"Mặc định", "Default", "既定"},
		"provider.effort.low":         {"Thấp", "Low", "低"},
		"provider.effort.medium":      {"Vừa", "Medium", "中"},
		"provider.effort.high":        {"Cao", "High", "高"},
		"provider.ready":              {"Model có trong danh mục hỗ trợ.", "Model is listed as supported.", "対応モデルとして登録されています。"},
		"provider.unknown_model":      {"Có thể lưu mã model này. Trợ lý cần model có trong danh mục hỗ trợ để chạy.", "You can save this model ID. The assistant needs a supported model to run.", "このモデル ID は保存できます。アシスタントの実行には対応モデルが必要です。"},
		"provider.custom":             {"Model ngoài danh mục. Có thể thử với URL đã chọn.", "Model is outside the catalog. You can try it with the selected endpoint.", "カタログにないモデルです。選択した URL で試せます。"},
		"provider.unsupported_effort": {"Giữ mức suy luận đã chọn. Yêu cầu sẽ bỏ qua mức này.", "Your reasoning setting is kept. Requests will omit it.", "推論の設定は維持されますが、リクエストには含まれません。"},
		"provider.unsupported_agent":  {"Go chưa hỗ trợ Responses trong trợ lý hoặc đăng nhập OAuth.", "The Go assistant does not support Responses or OAuth sign-in.", "Go 版アシスタントは Responses と OAuth ログインに対応していません。"},
		"provider.invalid":            {"Kiểm tra tên hồ sơ, model, URL và giới hạn hồ sơ.", "Check the profile name, model, URL, and profile limit.", "プロファイル名、モデル、URL、件数の上限を確認してください。"},
		"provider.preview":            {"Xem danh mục Electron", "Preview Electron catalog", "Electron カタログを確認"},
		"provider.importError":        {"Không đọc được danh mục Electron an toàn.", "The Electron catalog could not be read safely.", "Electron カタログを安全に読み込めませんでした。"},
		"provider.more":               {"Model tiếp", "Next model", "次のモデル"},
		"provider.use":                {"Dùng cho bản nháp", "Use in draft", "下書きで使う"},
		"provider.read":               {"Không tải được cài đặt AI. Kiểm tra tệp cài đặt rồi mở lại.", "AI settings could not be loaded. Check the settings file and reopen.", "AI 設定を読み込めませんでした。設定ファイルを確認して開き直してください。"},
		"provider.write":              {"Không lưu được. Lựa chọn đang dùng vẫn giữ nguyên.", "Could not save. The active selection is unchanged.", "保存できませんでした。現在の設定は変更されていません。"},
		"provider.changed":            {"Cài đặt đã thay đổi. Đóng rồi mở lại.", "Settings changed. Close and reopen to reload.", "設定が変更されました。閉じて開き直してください。"},
		"provider.apply":              {"Lưu và dùng", "Save & use", "保存して使う"},
		"provider.saved":              {"Đã lưu lựa chọn AI.", "AI selection saved.", "AI 設定を保存しました。"},
		"provider.key":                {"Khóa API", "API key", "API キー"},
		"provider.keyHint":            {"Lưu hồ sơ rồi mở lại để cài khóa cho hồ sơ đó.", "Save the profile and reopen to manage its API key.", "プロファイルを保存して開き直すと、API キーを管理できます。"},
		"provider.check":              {"Kiểm tra khóa", "Check key", "キーを確認"},
		"provider.store":              {"Lưu khóa", "Store key", "キーを保存"},
		"provider.keyError":           {"Không thể truy cập hoặc lưu khóa.", "Could not check or store the API key.", "API キーを確認または保存できませんでした。"},
		"provider.present":            {"Đã có khóa cho cấu hình này.", "A key is stored for this configuration.", "この設定用のキーは保存されています。"},
		"provider.absent":             {"Chưa có khóa cho cấu hình này.", "No key is stored for this configuration.", "この設定用のキーは保存されていません。"},
	} {
		if _, ok := m[key]; ok {
			panic("duplicate provider message: " + key)
		}
		m[key] = value
	}
}
