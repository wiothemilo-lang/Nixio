package ui

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"gioui.org/io/key"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/i18n"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

func newF12Journey(t *testing.T, locale i18n.Locale) *gioJourney {
	t.Helper()
	return newGioJourney(t, Config{LoadSample: true, Locale: locale, Vault: provider.NewMemoryVault(true)})
}

// B3 adopts the ArturLauche page-12 acceptance fixture from #258.
func openPage12F12(t *testing.T, j *gioJourney) document.Snapshot {
	t.Helper()
	c := j.ws.ctrl
	p := document.CloneProjectEditable(c.Snapshot().Project)
	page := p.Pages[0]
	template := page.Boxes[0]
	p.Pages = nil
	for n := 1; n <= 13; n++ {
		pg := page
		pg.ID = fmt.Sprintf("p%d", n)
		pg.ExchangeID = fmt.Sprintf("11111111-1111-4111-8111-%012d", n)
		pg.Name = fmt.Sprintf("%02d.png", n)
		pg.Boxes = []domain.Box{}
		p.Pages = append(p.Pages, pg)
	}
	p.CurrentPage = 11
	for i, text := range []string{"お前はもう逃げられないぞ、覚悟しろよ", "俺は絶対に諦めない、必ず勝つんだからな", "本当にそれでいいのか、よく考えてみろよ", "私は選択されていない", "次のページは変わらない"} {
		b := template
		b.ID, b.ExchangeID = fmt.Sprintf("b%d", i+1), fmt.Sprintf("22222222-2222-4222-8222-%012d", i+1)
		b.Text, b.Size, b.Color = text, float64(24+i), fmt.Sprintf("#%06d", 111111+i)
		b.Rect = domain.Rect{X: .05 + float64(i%4)*.22, Y: .1, W: .2, H: .07}
		idx := 11
		if i == 4 {
			idx++
		}
		p.Pages[idx].Boxes = append(p.Pages[idx].Boxes, b)
	}
	s, err := c.OpenNewProject(*p, true)
	if err != nil {
		t.Fatal(err)
	}
	j.frame()
	return s
}

func mockF12(t *testing.T, j *gioJourney, before document.Snapshot, edits map[string][]string, effort string) {
	t.Helper()
	var mu sync.Mutex
	seen := make(map[string]bool)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Model  string `json:"model"`
			Effort string `json:"reasoning_effort"`
		}
		err := json.NewDecoder(r.Body).Decode(&body)
		texts, ok := edits[body.Model]
		if err != nil || !ok || r.URL.Path != "/v1/chat/completions" || body.Effort != effort {
			t.Errorf("unexpected fixture request: path=%s model=%q effort=%q err=%v", r.URL.Path, body.Model, body.Effort, err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		first := !seen[body.Model]
		seen[body.Model] = true
		mu.Unlock()
		message := map[string]any{"role": "assistant", "content": "Done"}
		finishReason := "stop"
		if first {
			var calls []map[string]any
			for i, text := range texts {
				box := before.Project.Pages[11].Boxes[i]
				args, _ := json.Marshal(map[string]any{"boxId": document.BoxKey(box), "text": text, "size": box.Size})
				calls = append(calls, map[string]any{"id": fmt.Sprintf("call-%d", i), "type": "function", "function": map[string]any{"name": "update_box", "arguments": string(args)}})
			}
			message["content"], message["tool_calls"], finishReason = nil, calls, "tool_calls"
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"finish_reason": finishReason, "message": message}}})
	}))
	t.Cleanup(srv.Close)
	// Follow #259 from the visible profile and model to the real request body.
	ws := j.ws
	initial := ws.ctrl.AIConfig()
	j.click(t, ws.t("menu.chat"))
	j.click(t, ws.t("provider.title"))
	j.waitDialog(t)
	m := ws.providerSettings
	if m == nil || !m.loaded {
		t.Fatal("settings failed to open")
	}
	j.click(t, ws.t("provider.new"))
	for range provider.ProviderCatalog {
		if m.profile().Provider == provider.ProviderOpenAI {
			break
		}
		j.click(t, ws.t("provider.switch")+string(m.profile().Provider))
	}
	m.name.SetText("Page 12")
	m.model.SetText("gpt-5-mini")
	m.endpoint.SetText(srv.URL + "/v1")
	j.frame()
	if effort != "" {
		j.click(t, ws.t("provider.effort")+ws.t("provider.effort."))
	}
	chosen := m.profile()
	if chosen.Effort != effort || chosen.Provider != provider.ProviderOpenAI || initial != ws.ctrl.AIConfig() {
		t.Fatal("incorrect profile draft or premature switch")
	}
	j.click(t, ws.t("provider.apply"))
	j.waitDialog(t)
	settings, err := ws.ctrl.ProviderSettings()
	active, ok := settings.Active()
	cfg := ws.ctrl.AIConfig()
	if err != nil || !ok || active != chosen || cfg.Provider != active.Provider || cfg.Model != active.Model || cfg.Endpoint != active.Endpoint || cfg.Effort != active.Effort {
		t.Fatal("the chosen profile, persisted selection and runtime differ")
	}
	if !strings.Contains(j.text(), active.Model) || !strings.Contains(j.text(), ws.t("provider.effort."+effort)) {
		t.Fatal("the dock did not show the active model and effort")
	}
}

func waitF12(t *testing.T, c *appcore.Controller) appcore.ReviewChanges {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
		if pending := c.ReviewInboxBatches(); len(pending) == 1 {
			_, changes, err := c.OpenReviewDraft(pending[0].BatchID)
			if err != nil {
				t.Fatal(err)
			}
			return changes
		}
	}
	t.Fatalf("mock run did not stage a review: %+v", c.ActiveRunSummary())
	return appcore.ReviewChanges{}
}

func stageF12(t *testing.T, j *gioJourney) (document.Snapshot, []string) {
	t.Helper()
	before := openPage12F12(t, j)
	texts := []string{"お前、覚悟しろ", "俺は諦めない", "それでいいのか？"}
	mockF12(t, j, before, map[string][]string{"gpt-5-mini": texts}, "low")
	if _, err := j.ws.ctrl.StartCrewAsync(t.Context(), "translate", []string{document.PageKey(before.Project.Pages[11])}); err != nil {
		t.Fatal(err)
	}
	waitF12(t, j.ws.ctrl)
	j.click(t, j.ws.t("menu.chat"))
	return before, texts
}

func openF12(t *testing.T, j *gioJourney) {
	t.Helper()
	j.press("K", key.ModShortcut)
	j.ws.paletteEditor.SetText("review inbox")
	j.frame()
	if !strings.Contains(j.text(), "AI Review Inbox") && !strings.Contains(j.text(), "review inbox") {
		t.Fatalf("queued review cannot be opened from the command palette: %s", j.text())
	}
	j.click(t, "AI Review Inbox")
}

func TestF12GioStaleQueueDecision(t *testing.T) {
	for _, action := range []string{"Accept selected", "Reject proposal"} {
		t.Run(action, func(t *testing.T) {
			j := newF12Journey(t, i18n.LocaleEN)
			before, _ := stageF12(t, j)
			openF12(t, j)
			c := j.ws.ctrl
			b := c.ReviewInboxBatches()[0]
			_, changes, err := c.OpenReviewDraft(b.BatchID)
			if err != nil || !c.ToggleReviewOp(b.BatchID, changes.Ops[0].OpID) {
				t.Fatal("could not update the queue decision")
			}
			j.click(t, action)
			pending := c.ReviewInboxBatches()
			if j.ws.statusMsg != j.ws.t("review.stale") || len(pending) != 1 || pending[0].Accepted != 2 || !reflect.DeepEqual(before, c.Snapshot()) {
				t.Fatal("a stale inbox decision affected the current proposal or chapter")
			}
		})
	}
}

func TestF12GioConflictAlternatives(t *testing.T) {
	j := newF12Journey(t, i18n.LocaleEN)
	before := openPage12F12(t, j)
	c := j.ws.ctrl
	mockF12(t, j, before, map[string][]string{"gpt-5-mini": {"第一案"}, "gpt-5": {"第二案"}}, "")
	j.click(t, j.ws.t("menu.chat"))
	if _, err := c.StartTranslationDuelAsync(t.Context(), 11, "openai", "gpt-5-mini", "openai", "gpt-5"); err != nil {
		t.Fatal(err)
	}
	patch := waitF12(t, c)
	if len(patch.Conflicts) != 1 || len(patch.Conflicts[0].Alternatives) != 2 {
		t.Fatal("expected two conflicting edits of the same hunk")
	}
	openF12(t, j)
	j.click(t, "Choose option 1 · Dialogue text")
	j.click(t, "Choose option 2 · Dialogue text")
	if !strings.Contains(j.text(), "1 changes selected") {
		t.Fatal("only one alternative may be selected")
	}
	j.click(t, "Accept selected")
	want := document.CloneProjectEditable(before.Project)
	want.Pages[11].Boxes[0].Text = patch.Conflicts[0].Alternatives[1].AfterText
	if got := c.Snapshot(); !reflect.DeepEqual(want, got.Project) || got.State.Revision != before.State.Revision+1 {
		t.Fatal("accept did not apply precisely the chosen alternative")
	}
}

func TestF12B3GioPage12(t *testing.T) {
	j := newF12Journey(t, i18n.LocaleEN)
	before, texts := stageF12(t, j)
	openF12(t, j)
	changes := waitF12(t, j.ws.ctrl)
	if len(changes.Ops) != 3 || changes.Ops[0].Provenance.AgentID == "" {
		t.Fatal("expected three proposals with agent provenance")
	}
	for _, s := range []string{"Stage: Translation", "translator", "translate-01", changes.Ops[0].Provenance.AgentID, texts[0], texts[1], texts[2]} {
		if !strings.Contains(j.text(), s) {
			t.Fatalf("missing review data %q in %s", s, j.text())
		}
	}
	j.click(t, "Page 12 · Frame 3")
	if !reflect.DeepEqual(j.ws.ctrl.Snapshot().Project, before.Project) {
		t.Fatal("review selection edited the chapter")
	}
	switched, err := j.ws.ctrl.SelectPage(12)
	if err != nil {
		t.Fatal(err)
	}
	j.frame()
	j.click(t, "Accept selected")
	want := document.CloneProjectEditable(switched.Project)
	want.Pages[11].Boxes[0].Text, want.Pages[11].Boxes[1].Text = texts[0], texts[1]
	got := j.ws.ctrl.Snapshot()
	if !reflect.DeepEqual(got.Project, want) || got.State.Revision != switched.State.Revision+1 {
		t.Fatal("accept did not change exactly the two chosen page-12 frames")
	}
	j.press("Z", key.ModShortcut)
	if got := j.ws.ctrl.Snapshot(); got.CanUndo || !reflect.DeepEqual(got.Project, switched.Project) {
		t.Fatal("one Undo did not restore both frames")
	}
}

func TestF12ChatFilterCancelAndReject(t *testing.T) {
	j := newF12Journey(t, i18n.LocaleEN)
	before, texts := stageF12(t, j)
	c := j.ws.ctrl
	j.click(t, "AI Chat")
	j.click(t, "Review AI changes")
	j.ws.reviewInbox.filter.SetText(texts[2])
	j.frame()
	if strings.Contains(j.text(), texts[0]) || !strings.Contains(j.text(), texts[2]) {
		t.Fatalf("filter did not isolate the matching hunk: %s", j.text())
	}
	j.click(t, "Page 12 · Frame 3")
	if !strings.Contains(j.text(), "2 changes selected") {
		t.Fatal("filter removed hidden selections")
	}
	j.ws.reviewInbox.filter.SetText("no matching dialogue here")
	j.frame()
	if !strings.Contains(j.text(), "No changes match this filter.") {
		t.Fatal("missing no-results state")
	}
	j.press(key.NameEscape, 0)
	if j.ws.reviewInbox != nil || len(c.ReviewInboxBatches()) != 1 || c.ReviewInboxBatches()[0].Accepted != 3 {
		t.Fatal("cancel changed the pending proposal")
	}
	j.click(t, "Review AI changes")
	j.click(t, "Reject proposal")
	if len(c.ReviewInboxBatches()) != 0 || !reflect.DeepEqual(before, c.Snapshot()) {
		t.Fatal("rejection left a proposal or changed the document/history")
	}
	openF12(t, j)
	if !strings.Contains(j.text(), "No proposals are waiting for this chapter.") {
		t.Fatal("missing empty inbox state")
	}
}

func TestF12GioProtectsManualEditsAndLocks(t *testing.T) {
	for _, locked := range []bool{false, true} {
		t.Run(fmt.Sprintf("locked=%t", locked), func(t *testing.T) {
			j := newF12Journey(t, i18n.LocaleEN)
			before, texts := stageF12(t, j)
			openF12(t, j)
			c := j.ws.ctrl
			_, edited, err := c.ApplyEdit(before.State, document.FuncCommand{Fn: func(p *domain.Project) error {
				page := &p.Pages[11]
				page.Boxes[0].Text = "手動編集"
				if locked {
					page.Layers = domain.DefaultLayers()
					for i := range page.Layers {
						if page.Layers[i].Kind == domain.LayerText {
							page.Layers[i].Locked = true
						}
					}
				}
				return nil
			}})
			if err != nil {
				t.Fatal(err)
			}
			j.frame()
			if !strings.Contains(j.text(), "The chapter has changed.") {
				t.Fatal("missing revision warning")
			}
			j.click(t, "Accept selected")
			want := document.CloneProjectEditable(edited.Project)
			revision, status := edited.State.Revision, "Applied 0 · Skipped 3"
			if !locked {
				want.Pages[11].Boxes[1].Text, want.Pages[11].Boxes[2].Text = texts[1], texts[2]
				revision++
				status = "Applied 2 · Skipped 1"
			}
			if got := c.Snapshot(); !reflect.DeepEqual(want, got.Project) || got.State.Revision != revision || !strings.Contains(j.text(), status) {
				t.Fatalf("unexpected result: revision=%d, status=%s", got.State.Revision, j.ws.statusMsg)
			}
		})
	}
}

func TestF12GioInvalidatesClosedAndReopenedChapter(t *testing.T) {
	for _, closeChapter := range []bool{true, false} {
		t.Run(fmt.Sprintf("close=%t", closeChapter), func(t *testing.T) {
			j := newF12Journey(t, i18n.LocaleEN)
			before, _ := stageF12(t, j)
			openF12(t, j)
			c := j.ws.ctrl
			draft := j.ws.reviewInbox.draft
			var err error
			if closeChapter {
				_, err = c.CloseDocument(true)
			} else {
				_, err = c.OpenNewProject(*before.Project, true)
			}
			if err != nil {
				t.Fatal(err)
			}
			current := c.Snapshot()
			j.frame()
			if _, err = c.AcceptReviewDraft(draft, nil, nil); err != domain.ErrStaleRevision || c.RejectReviewDraft(draft) {
				t.Fatal("obsolete inbox can still decide a proposal")
			}
			if j.ws.reviewInbox != nil || len(c.ReviewInboxBatches()) != 0 || !reflect.DeepEqual(current, c.Snapshot()) {
				t.Fatal("old chapter review survived the document transition")
			}
		})
	}
}

func TestF12GioLocales(t *testing.T) {
	for _, tc := range []struct {
		locale                i18n.Locale
		title, accept, source string
	}{
		{i18n.LocaleVI, "Hộp duyệt đề xuất AI", "Chấp nhận mục đã chọn", "Công đoạn: Dịch"},
		{i18n.LocaleEN, "AI Review Inbox", "Accept selected", "Stage: Translation"},
		{i18n.LocaleJA, "AI 提案のレビュー", "選択した変更を承認", "工程：翻訳"},
	} {
		t.Run(string(tc.locale), func(t *testing.T) {
			j := newF12Journey(t, tc.locale)
			stageF12(t, j)
			j.press("K", key.ModShortcut)
			j.ws.paletteEditor.SetText("review inbox")
			j.frame()
			j.click(t, tc.title)
			for _, label := range []string{tc.title, tc.accept, tc.source} {
				if !strings.Contains(j.text(), label) {
					t.Fatalf("missing localized label %q", label)
				}
			}
		})
	}
}
