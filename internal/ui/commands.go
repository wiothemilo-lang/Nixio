package ui

import (
	"strings"
	"unicode"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// CommandEntry is a single action registered in the unified CommandRegistry (Wave B.1 & D08).
// Used identically by Header, Toolbar, Keyboard Shortcuts, and Searchable Command Palette.
type CommandEntry struct {
	ID       string
	LabelKey string
	Shortcut string
	Aliases  []string // Vietnamese (no diacritics), English, Japanese search aliases
	Enabled  func(ws *Workstation) (bool, string)
	Run      func(ws *Workstation)
}

func foldText(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range strings.ToLower(s) {
		switch r {
		case 'đ':
			b.WriteByte('d')
		case 'à', 'á', 'ả', 'ã', 'ạ', 'ă', 'ằ', 'ắ', 'ẳ', 'ẵ', 'ặ', 'â', 'ầ', 'ấ', 'ẩ', 'ẫ', 'ậ':
			b.WriteByte('a')
		case 'è', 'é', 'ẻ', 'ẽ', 'ẹ', 'ê', 'ề', 'ế', 'ể', 'ễ', 'ệ':
			b.WriteByte('e')
		case 'ì', 'í', 'ỉ', 'ĩ', 'ị':
			b.WriteByte('i')
		case 'ò', 'ó', 'ỏ', 'õ', 'ọ', 'ô', 'ồ', 'ố', 'ổ', 'ỗ', 'ộ', 'ơ', 'ờ', 'ớ', 'ở', 'ỡ', 'ợ':
			b.WriteByte('o')
		case 'ù', 'ú', 'ủ', 'ũ', 'ụ', 'ư', 'ừ', 'ứ', 'ử', 'ữ', 'ự':
			b.WriteByte('u')
		case 'ỳ', 'ý', 'ỷ', 'ỹ', 'ỵ':
			b.WriteByte('y')
		default:
			if !unicode.Is(unicode.Mn, r) {
				b.WriteRune(r)
			}
		}
	}
	return b.String()
}

func hasActivePage(ws *Workstation) (bool, string) {
	snap := ws.ctrl.Snapshot()
	if snap.Project == nil || len(snap.Project.Pages) == 0 {
		return false, "Chưa mở trang truyện nào — hãy tạo chương mới hoặc mở truyện mẫu."
	}
	return true, ""
}

func hasUnlockedTextLayer(ws *Workstation) (bool, string) {
	ok, reason := hasActivePage(ws)
	if !ok {
		return false, reason
	}
	snap := ws.ctrl.Snapshot()
	pg := ws.currentPage(snap)
	if pg != nil && domain.IsLayerKindLocked(pg, domain.LayerText) {
		return false, "Lớp chữ đang bị khoá — mở khoá ở tab Lớp để chỉnh sửa."
	}
	return true, ""
}

func toolCommand(id, shortcut, mode string) CommandEntry {
	return CommandEntry{ID: "tool." + id, LabelKey: "tool." + id, Shortcut: shortcut, Enabled: hasActivePage, Run: func(ws *Workstation) { ws.canvas.cancelGesture(); ws.canvas.Tool = mode; ws.showPalette = false }}
}

func buildCommandRegistry() []CommandEntry {
	return []CommandEntry{
		sessionManagerCommand(),
		toolCommand("select", "V", ""), toolCommand("text", "T", "text"), toolCommand("paint", "P", "paint"), toolCommand("erase", "E", "erase"),
		{
			ID: "file.sample", LabelKey: "menu.sample", Shortcut: "",
			Aliases: []string{"truyen mau", "sample", "demo", "hoc thu"},
			Enabled: func(ws *Workstation) (bool, string) { return true, "" },
			Run:     func(ws *Workstation) { ws.actionOpenSample() },
		},
		{
			ID: "file.home", LabelKey: "menu.home", Shortcut: "",
			Aliases: []string{"trang chu", "home", "dong du an", "close"},
			Enabled: func(ws *Workstation) (bool, string) {
				if ws.ctrl.DocKind() == appcore.DocNone {
					return false, "Bạn đang ở Trang chủ."
				}
				return true, ""
			},
			Run: func(ws *Workstation) { ws.actionCloseToHome() },
		},
		{
			ID: "file.import", LabelKey: "menu.new_chapter", Shortcut: "Ctrl+I",
			Aliases: []string{"import", "nhap anh", "zip", "chapter builder", "画像を読み込む"},
			Enabled: func(ws *Workstation) (bool, string) { return true, "" },
			Run:     func(ws *Workstation) { ws.openImportDialog("") },
		},
		{
			ID: "file.handoff", LabelKey: "handoff.title", Shortcut: "Ctrl+Shift+H",
			Aliases: []string{"handoff", "ban giao", "portable", "zip", "受け渡し"},
			Enabled: func(ws *Workstation) (bool, string) { return true, "" },
			Run:     func(ws *Workstation) { ws.openHandoffDialog() },
		},
		{
			ID: "file.recovery", LabelKey: "recovery.title", Shortcut: "Ctrl+Shift+R",
			Aliases: []string{"khoi phuc", "phuc hoi", "recovery", "snapshot", "復元"},
			Enabled: func(ws *Workstation) (bool, string) { return true, "" },
			Run:     func(ws *Workstation) { ws.openRecoveryCenter() },
		},
		{
			ID: "file.save", LabelKey: "menu.save", Shortcut: "Ctrl+S",
			Aliases: []string{"luu", "save", "khungthoai"},
			Enabled: hasActivePage,
			Run:     func(ws *Workstation) { ws.actionSave("") },
		},
		{
			ID: "file.export", LabelKey: "menu.export", Shortcut: "Ctrl+E",
			Aliases: []string{"xuat truyen", "xuat tep", "export", "png", "zip"},
			Enabled: hasActivePage,
			Run:     func(ws *Workstation) { ws.showExportDlg = true; ws.showPalette = false },
		},
		{
			ID: "edit.terminology", LabelKey: "term.title", Shortcut: "Ctrl+Shift+G",
			Aliases: []string{"thuat ngu", "glossary", "terminology", "honorific", "用語"},
			Enabled: func(ws *Workstation) (bool, string) {
				if ws.ctrl.DocKind() == appcore.DocNone {
					return false, ws.t("memory.empty")
				}
				return true, ""
			},
			Run: func(ws *Workstation) { ws.openTerminology() },
		},
		{
			ID: "edit.search_replace", LabelKey: "search.title", Shortcut: "Ctrl+H",
			Aliases: []string{"tim thay", "find replace", "search", "検索", "置換"},
			Enabled: func(ws *Workstation) (bool, string) {
				if ws.ctrl.DocKind() == appcore.DocNone {
					return false, ws.t("memory.empty")
				}
				return true, ""
			},
			Run: func(ws *Workstation) { ws.openSearchDialog() },
		},
		{
			ID: "edit.undo", LabelKey: "menu.undo", Shortcut: "Ctrl+Z",
			Aliases: []string{"hoan tac", "undo"},
			Enabled: func(ws *Workstation) (bool, string) {
				if !ws.ctrl.Snapshot().CanUndo {
					return false, "Chưa có thao tác nào để hoàn tác."
				}
				return true, ""
			},
			Run: func(ws *Workstation) { ws.actionUndo() },
		},
		{
			ID: "edit.redo", LabelKey: "menu.redo", Shortcut: "Ctrl+Y",
			Aliases: []string{"lam lai", "redo"},
			Enabled: func(ws *Workstation) (bool, string) {
				if !ws.ctrl.Snapshot().CanRedo {
					return false, "Chưa có thao tác nào để làm lại."
				}
				return true, ""
			},
			Run: func(ws *Workstation) { ws.actionRedo() },
		},
		{
			ID: "box.add", LabelKey: "inspector.add_box", Shortcut: "B",
			Aliases: []string{"them khung", "add box", "tao thoai", "dan chu"},
			Enabled: hasUnlockedTextLayer,
			Run:     func(ws *Workstation) { ws.actionAddBox() },
		},
		{
			ID: "worker.ocr", LabelKey: "menu.ocr", Shortcut: "O",
			Aliases: []string{"ocr", "nhan dien chu", "quet chu", "mo anh"},
			Enabled: func(ws *Workstation) (bool, string) {
				if ok, why := hasActivePage(ws); !ok {
					return false, why
				}
				if !ws.ctrl.WorkerStatus().Ready {
					return false, "Worker C# KTR1 chưa sẵn sàng (cần biên dịch KhungThoai.Redraw + Tesseract)."
				}
				return true, ""
			},
			Run: func(ws *Workstation) { ws.actionRunOCR() },
		},
		{
			ID: "worker.redraw", LabelKey: "menu.redraw", Shortcut: "",
			Aliases: []string{"xoa chu", "redraw", "lam sach", "inpaint", "retouch"},
			Enabled: func(ws *Workstation) (bool, string) {
				if ok, why := hasActivePage(ws); !ok {
					return false, why
				}
				if !ws.ctrl.WorkerStatus().Ready {
					return false, "Worker C# KTR1 chưa sẵn sàng."
				}
				return true, ""
			},
			Run: func(ws *Workstation) { ws.actionPreviewRedraw("redraw") },
		},
		{
			ID: "view.compare", LabelKey: "menu.compare", Shortcut: "C",
			Aliases: []string{"so sanh", "compare", "truoc sau"},
			Enabled: hasActivePage,
			Run:     func(ws *Workstation) { ws.canvas.CompareOriginal = !ws.canvas.CompareOriginal },
		},
		{
			ID: "qa.check", LabelKey: "menu.qa", Shortcut: "",
			Aliases: []string{"kiem tra chuong", "qa", "preflight", "check", "proof"},
			Enabled: hasActivePage,
			Run:     func(ws *Workstation) { ws.leftTab = 2; ws.leftCollapsed = false; ws.flowStep = 3 },
		},
		{
			ID: "review.inbox", LabelKey: "review.title",
			Aliases: []string{"review inbox", "duyet de xuat ai", "レビュー"},
			Enabled: hasActivePage,
			Run:     func(ws *Workstation) { ws.openReviewInbox() },
		},
		{
			ID: "ai.settings", LabelKey: "provider.title",
			Aliases: []string{"provider", "model", "reasoning", "ho so ai", "cai dat ai", "モデル"},
			Enabled: func(ws *Workstation) (bool, string) {
				if ws.cfg.DisableAI {
					return false, ws.t("provider.unavailable")
				}
				return true, ""
			},
			Run: func(ws *Workstation) { ws.openProviderDialog() },
		},
		{
			ID: "view.chat", LabelKey: "menu.chat", Shortcut: "",
			Aliases: []string{"tro ly ai", "chat", "ai", "assistant"},
			Enabled: func(ws *Workstation) (bool, string) { return true, "" },
			Run:     func(ws *Workstation) { ws.showChat = !ws.showChat },
		},
		{
			ID: "view.mode", LabelKey: "menu.mode_pro", Shortcut: "",
			Aliases: []string{"che do chuyen sau", "pro", "beginner", "co ban"},
			Enabled: func(ws *Workstation) (bool, string) { return true, "" },
			Run:     func(ws *Workstation) { ws.proMode = !ws.proMode },
		},
		{
			ID: "script.import", LabelKey: "menu.script_import", Shortcut: "",
			Aliases: []string{"nhap loi thoai", "script", "csv", "json", "kich ban", "dialogue import", "merge"},
			Enabled: hasActivePage,
			Run:     func(ws *Workstation) { ws.openScriptWizard() },
		},
		{
			ID: "dialogue.focus", LabelKey: "menu.focus_mode", Shortcut: "",
			Aliases: []string{"tap trung thoai", "duyet thoai", "focus mode", "dich thoai", "dialogue review"},
			Enabled: hasActivePage,
			Run:     func(ws *Workstation) { ws.openFocusMode() },
		},
		{
			ID: "view.health", LabelKey: "menu.health", Shortcut: "",
			Aliases: []string{"suc khoe du an", "health", "diagnostics", "ram", "worker"},
			Enabled: func(ws *Workstation) (bool, string) { return true, "" },
			Run:     func(ws *Workstation) { ws.showHealthDlg = true; ws.showPalette = false },
		},
	}
}

// FilterCommands performs diacritic-insensitive fuzzy search over labels, IDs, shortcuts, and multilingual aliases (D08).
func (ws *Workstation) FilterCommands(query string) []CommandEntry {
	q := foldText(strings.TrimSpace(query))
	if q == "" {
		return ws.commands
	}
	var out []CommandEntry
	for _, cmd := range ws.commands {
		hay := foldText(ws.t(cmd.LabelKey) + " " + cmd.ID + " " + cmd.Shortcut + " " + strings.Join(cmd.Aliases, " "))
		if strings.Contains(hay, q) {
			out = append(out, cmd)
		}
	}
	return out
}

// ExecuteCommandByID invokes a command from the single canonical registry, reporting disabled reasons honestly.
func (ws *Workstation) ExecuteCommandByID(id string) bool {
	for _, cmd := range ws.commands {
		if cmd.ID == id {
			if ok, reason := cmd.Enabled(ws); !ok {
				ws.statusMsg = reason
				return false
			}
			cmd.Run(ws)
			return true
		}
	}
	return false
}
