package i18n

import "strings"

type Locale string

const (
	LocaleVI Locale = "vi"
	LocaleEN Locale = "en"
	LocaleJA Locale = "ja"
)

var SupportedLocales = []Locale{LocaleVI, LocaleEN, LocaleJA}

var catalogues = map[Locale]map[string]string{
	LocaleVI: {
		"app.title":              "Nixio — Xưởng biên tập truyện tranh (Go Native)",
		"menu.open":              "Mở",
		"menu.import":            "Thêm ảnh",
		"menu.save":              "Lưu",
		"menu.export_png":        "Xuất PNG",
		"menu.export_zip":        "Xuất ZIP",
		"menu.sample":            "Truyện mẫu",
		"menu.undo":              "Hoàn tác",
		"menu.redo":              "Làm lại",
		"menu.compare":           "So sánh",
		"menu.redraw":            "Xoá chữ C#",
		"menu.ocr":               "OCR",
		"menu.theme_dark":        "Tối",
		"menu.theme_light":       "Sáng",
		"menu.chat":              "Trợ lý AI",
		"menu.palette":           "Bảng lệnh",
		"tab.pages":              "Trang",
		"tab.layers":             "Lớp",
		"tab.readiness":          "Sẵn sàng",
		"tab.creative":           "Xưởng sáng tạo",
		"panel.inspector":        "Thuộc tính khung",
		"panel.chat":             "Trợ lý AI (Harness v3)",
		"inspector.text":         "Nội dung thoại",
		"inspector.font_size":    "Cỡ chữ",
		"inspector.shape":        "Hình bong bóng",
		"inspector.apply":        "Áp dụng",
		"inspector.add_box":      "+ Thêm khung",
		"inspector.delete_box":   "Xoá khung",
		"inspector.no_selection": "Chọn một khung thoại trên bàn vẽ để chỉnh sửa.",
		"chat.placeholder":       "Yêu cầu Trợ lý AI (đề xuất trên bản nháp, 1 Hoàn tác)...",
		"chat.send":              "Gửi",
		"chat.stop":              "Dừng",
		"chat.apply_review":      "Áp dụng đề xuất (1 Hoàn tác)",
		"chat.reject_review":     "Từ chối",
		"chat.provider":          "Nguồn",
		"chat.effort":            "Suy luận",
		"onboarding.title":       "Bắt đầu với Nixio Native",
		"onboarding.subtitle":    "Mở tệp .khungthoai, thêm ảnh trang truyện hoặc thử ngay truyện mẫu ngoại tuyến (không cần tài khoản hay khoá API).",
		"onboarding.try_sample":  "Thử với truyện mẫu",
		"status.saved":           "Đã lưu",
		"status.dirty":           "Chưa lưu",
		"status.worker_ready":    "Worker C#: Sẵn sàng",
		"status.worker_missing":  "Worker C#: Chưa biên dịch",
		"dialog.close_title":     "Còn thay đổi chưa lưu",
		"dialog.close_body":      "Bạn muốn lưu dự án trước khi đóng cửa sổ?",
		"dialog.save_close":      "Lưu & Đóng",
		"dialog.discard_close":   "Bỏ thay đổi",
		"dialog.cancel":          "Hủy",
		"readiness.blockers":     "Chặn xuất: {count}",
		"readiness.warnings":     "Cảnh báo: {count}",
		"readiness.unknowns":     "Chưa đo: {count}",
		"layer.visible":          "Hiện",
		"layer.hidden":           "Ẩn",
		"layer.locked":           "Khoá",
		"layer.unlocked":         "Mở",
	},
	LocaleEN: {
		"app.title":              "Nixio — Comic Production Workstation (Go Native)",
		"menu.open":              "Open",
		"menu.import":            "Import",
		"menu.save":              "Save",
		"menu.export_png":        "Export PNG",
		"menu.export_zip":        "Export ZIP",
		"menu.sample":            "Sample",
		"menu.undo":              "Undo",
		"menu.redo":              "Redo",
		"menu.compare":           "Compare",
		"menu.redraw":            "C# Redraw",
		"menu.ocr":               "OCR",
		"menu.theme_dark":        "Dark",
		"menu.theme_light":       "Light",
		"menu.chat":              "AI Chat",
		"menu.palette":           "Commands",
		"tab.pages":              "Pages",
		"tab.layers":             "Layers",
		"tab.readiness":          "Readiness",
		"tab.creative":           "Creative Lab",
		"panel.inspector":        "Box Inspector",
		"panel.chat":             "AI Assistant (Harness v3)",
		"inspector.text":         "Dialogue text",
		"inspector.font_size":    "Font size",
		"inspector.shape":        "Balloon shape",
		"inspector.apply":        "Apply",
		"inspector.add_box":      "+ Add Box",
		"inspector.delete_box":   "Delete Box",
		"inspector.no_selection": "Select a dialogue box on the canvas to edit.",
		"chat.placeholder":       "Ask AI Assistant (staged draft review, 1 Undo)...",
		"chat.send":              "Send",
		"chat.stop":              "Stop",
		"chat.apply_review":      "Apply Proposal (1 Undo)",
		"chat.reject_review":     "Reject",
		"chat.provider":          "Provider",
		"chat.effort":            "Effort",
		"onboarding.title":       "Get Started with Nixio Native",
		"onboarding.subtitle":    "Open a .khungthoai project, import manga pages, or explore the offline sample (no account or API key required).",
		"onboarding.try_sample":  "Try Offline Sample",
		"status.saved":           "Saved",
		"status.dirty":           "Unsaved",
		"status.worker_ready":    "C# Worker: Ready",
		"status.worker_missing":  "C# Worker: Not built",
		"dialog.close_title":     "Unsaved Changes",
		"dialog.close_body":      "Save project changes before closing the window?",
		"dialog.save_close":      "Save & Close",
		"dialog.discard_close":   "Discard",
		"dialog.cancel":          "Cancel",
		"readiness.blockers":     "Blockers: {count}",
		"readiness.warnings":     "Warnings: {count}",
		"readiness.unknowns":     "Unmeasured: {count}",
		"layer.visible":          "Show",
		"layer.hidden":           "Hide",
		"layer.locked":           "Lock",
		"layer.unlocked":         "Open",
	},
	LocaleJA: {
		"app.title":              "Nixio — コミック編集ワークステーション (Go Native)",
		"menu.open":              "開く",
		"menu.import":            "画像追加",
		"menu.save":              "保存",
		"menu.export_png":        "PNG出力",
		"menu.export_zip":        "ZIP出力",
		"menu.sample":            "サンプル",
		"menu.undo":              "元に戻す",
		"menu.redo":              "やり直す",
		"menu.compare":           "比較",
		"menu.redraw":            "C#修復",
		"menu.ocr":               "OCR",
		"menu.theme_dark":        "ダーク",
		"menu.theme_light":       "ライト",
		"menu.chat":              "AIチャット",
		"menu.palette":           "コマンド",
		"tab.pages":              "ページ",
		"tab.layers":             "レイヤー",
		"tab.readiness":          "準備状況",
		"tab.creative":           "創作ラボ",
		"panel.inspector":        "枠プロパティ",
		"panel.chat":             "AIアシスタント (Harness v3)",
		"inspector.text":         "セリフ本文",
		"inspector.font_size":    "文字サイズ",
		"inspector.shape":        "吹き出し形",
		"inspector.apply":        "適用",
		"inspector.add_box":      "+ 枠追加",
		"inspector.delete_box":   "枠削除",
		"inspector.no_selection": "キャンバス上のセリフ枠を選択してください。",
		"chat.placeholder":       "AIに依頼（下書きレビュー・1回で元に戻せます）...",
		"chat.send":              "送信",
		"chat.stop":              "停止",
		"chat.apply_review":      "提案を適用 (1 Undo)",
		"chat.reject_review":     "却下",
		"chat.provider":          "プロバイダ",
		"chat.effort":            "推論強度",
		"onboarding.title":       "Nixio Native を始める",
		"onboarding.subtitle":    ".khungthoai を開くか画像を追加、またはオフラインサンプルをお試しください（アカウント・APIキー不要）。",
		"onboarding.try_sample":  "サンプルを開く",
		"status.saved":           "保存済み",
		"status.dirty":           "未保存",
		"status.worker_ready":    "C#ワーカー: 準備完了",
		"status.worker_missing":  "C#ワーカー: 未ビルド",
		"dialog.close_title":     "未保存の変更があります",
		"dialog.close_body":      "ウィンドウを閉じる前に保存しますか？",
		"dialog.save_close":      "保存して閉じる",
		"dialog.discard_close":   "破棄して閉じる",
		"dialog.cancel":          "キャンセル",
		"readiness.blockers":     "ブロッカー: {count}",
		"readiness.warnings":     "警告: {count}",
		"readiness.unknowns":     "未計測: {count}",
		"layer.visible":          "表示",
		"layer.hidden":           "非表示",
		"layer.locked":           "ロック",
		"layer.unlocked":         "解除",
	},
}

// T resolves a UI string key for the selected locale, falling back to Vietnamese (canonical default).
func T(locale Locale, key string, params ...string) string {
	cat, ok := catalogues[locale]
	if !ok {
		cat = catalogues[LocaleVI]
	}
	val, ok := cat[key]
	if !ok {
		val = catalogues[LocaleVI][key]
		if val == "" {
			val = key
		}
	}
	for i := 0; i+1 < len(params); i += 2 {
		val = strings.ReplaceAll(val, "{"+params[i]+"}", params[i+1])
	}
	return val
}

func ParseLocale(s string) Locale {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "en":
		return LocaleEN
	case "ja":
		return LocaleJA
	default:
		return LocaleVI
	}
}
