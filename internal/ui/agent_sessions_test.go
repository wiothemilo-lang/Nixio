package ui

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"gioui.org/f32"
	"gioui.org/io/input"
	"gioui.org/io/key"
	"gioui.org/io/pointer"
	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/i18n"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

func TestSessionManagerReviewsSelectedRunAndReleasesProposal(t *testing.T) {
	j := newF12Journey(t, i18n.LocaleEN)
	before, texts := stageF12(t, j)
	c := j.ws.ctrl
	scope := c.SessionScope()
	items := c.AgentSessions(scope)
	if len(items.Review) != 1 || len(items.Live) != 0 {
		t.Fatal("expected an awaiting-review run")
	}
	run := items.Review[0]
	if j.ws.openReviewForRun("missing-run") || j.ws.hasModal() {
		t.Fatal("a missing session fell through to an unrelated proposal")
	}
	j.press("K", key.ModShortcut)
	j.ws.paletteEditor.SetText("session manager")
	j.frame()
	j.click(t, j.ws.t("sessions.title"))
	j.click(t, fmt.Sprintf(j.ws.t("sessions.item"), run.RunID, j.ws.t("sessions.state."+string(run.State))))
	if !strings.Contains(j.text(), j.ws.t("review.open")) {
		t.Fatal("the selected run has no path to review its pending proposal")
	}
	j.click(t, j.ws.t("review.open"))
	m := j.ws.reviewInbox
	if m == nil || j.ws.sessionManager != nil || m.batches[m.index].RunID != run.RunID || !strings.Contains(j.text(), texts[0]) {
		t.Fatal("review opened the wrong session")
	}
	j.click(t, j.ws.t("review.reject"))
	items = c.AgentSessions(scope)
	if len(items.Review) != 0 || len(items.Archived) != 1 || items.Archived[0].RunID != run.RunID || c.DocumentState() != before.State || j.ws.hasModal() {
		t.Fatal("rejection failed to retire the selected proposal or changed the chapter")
	}
}

func TestSessionManagerPaletteEscapeAndBackgroundIsolation(t *testing.T) {
	j := newGioJourney(t, Config{DisableAI: true, LoadSample: true, Locale: i18n.LocaleEN})
	j.click(t, "A+")
	before := j.ws.ctrl.DocumentState()
	j.press("K", key.ModShortcut)
	j.ws.paletteEditor.SetText("session manager")
	j.frame()
	j.click(t, "Agent sessions")
	if j.ws.sessionManager == nil || !strings.Contains(j.text(), "No sessions in this project") {
		t.Fatalf("missing sessions modal: %s", j.text())
	}
	j.press("Z", key.ModShortcut)
	if !j.ws.ctrl.DocumentState().SameRevision(before) {
		t.Fatal("shortcut reached the background")
	}
	j.press(key.NameEscape, 0)
	if j.ws.hasModal() {
		t.Fatal("Escape left a modal open")
	}
	j.press("Z", key.ModShortcut)
	if j.ws.ctrl.DocumentState().SameRevision(before) {
		t.Fatal("shortcut did not return to the editor")
	}
}

func TestSessionManagerOpensSavedJournalThroughRouter(t *testing.T) {
	j := newGioJourney(t, Config{LoadSample: true, Locale: i18n.LocaleEN})
	c := j.ws.ctrl
	scope := c.SessionScope()
	// Seed the persisted v1 contract without reaching through the UI facade to
	// the journal implementation. Production loading and redaction remain real.
	payload, err := json.Marshal(map[string]any{
		"runId": "saved", "projectId": scope.ProjectID, "projectGeneration": scope.Generation, "state": "interrupted",
		"events": []map[string]any{{"seq": 1, "kind": "task_state", "state": "returned", "ts": time.Now(), "summary": "private summary"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(payload)
	raw, err := json.Marshal(map[string]any{"schemaVersion": 1, "sha256": hex.EncodeToString(sum[:]), "payload": json.RawMessage(payload)})
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(j.ws.cfg.UserDataDir, "agent-runs")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "saved.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	c.RefreshRecoverableRuns()
	j.press("K", key.ModShortcut)
	j.ws.paletteEditor.SetText("session manager")
	j.frame()
	j.click(t, "Agent sessions")
	j.click(t, "saved · Interrupted")
	j.click(t, "View saved journal")
	j.waitDialog(t)
	if got := j.text(); !strings.Contains(got, "Result ready") || strings.Contains(got, "private summary") {
		t.Fatalf("journal details: %s", got)
	}
	j.click(t, "Back")
	if got := j.text(); !strings.Contains(got, "View saved journal") || strings.Contains(got, "Result ready") {
		t.Fatalf("back to session details: %s", got)
	}
}

func sessionScrollTo(t *testing.T, j *gioJourney, label string) {
	t.Helper()
	for range 12 {
		scroll := float32(120)
		for _, node := range j.router.AppendSemantics(nil) {
			matches := node.Desc.Label == label
			for _, child := range node.Children {
				matches = matches || child.Desc.Label == label
			}
			if !matches || node.Desc.Gestures&input.ClickGesture == 0 {
				continue
			}
			// Lazy lists include a partly clipped row in semantics. Bring the
			// entire button away from the fixed modal header and footer.
			bounds := node.Desc.Bounds
			if bounds.Min.Y >= 200 && bounds.Max.Y <= 500 {
				return
			}
			if bounds.Min.Y < 200 {
				scroll = -scroll
			}
		}
		j.router.Queue(pointer.Event{Kind: pointer.Scroll, Source: pointer.Mouse, Position: f32.Pt(680, 380), Scroll: f32.Pt(0, scroll)})
		j.frame()
	}
	t.Fatalf("session control %q is unreachable: %s", label, j.text())
}

func TestSessionManagerQueuesCurrentDirectionAndRetriesThroughRouter(t *testing.T) {
	for _, locale := range []i18n.Locale{i18n.LocaleVI, i18n.LocaleEN, i18n.LocaleJA} {
		t.Run(string(locale), func(t *testing.T) {
			j := newF12Journey(t, locale)
			c := j.ws.ctrl
			var requests atomic.Int32
			received := make(chan string, 1)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if requests.Add(1) == 1 {
					w.WriteHeader(http.StatusBadGateway)
					return
				}
				var body json.RawMessage
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				received <- string(body)
				w.Header().Set("Content-Type", "application/json")
				_, _ = fmt.Fprint(w, `{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"Done"}}]}`)
			}))
			t.Cleanup(srv.Close)
			cfg := c.AIConfig()
			cfg.Provider, cfg.Model, cfg.Endpoint = provider.ProviderOpenAI, "gpt-5-mini", srv.URL+"/v1"
			c.SetAIConfig(cfg)
			before := c.DocumentState()
			id, err := c.SendAIMessageAsync(t.Context(), "Inspect this page", "")
			if err != nil {
				t.Fatal(err)
			}
			scope := c.SessionScope()
			var run appcore.AgentSession
			for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
				items := c.AgentSessions(scope)
				if len(items.Live) == 1 && len(items.Live[0].Stages) == 1 && items.Live[0].Stages[0].RetryToken != "" {
					run = items.Live[0]
					break
				}
			}
			if run.RunID != id || requests.Load() != 1 {
				t.Fatalf("session did not wait after one failed request: %+v requests=%d", run, requests.Load())
			}
			j.press("K", key.ModShortcut)
			j.ws.paletteEditor.SetText("session manager")
			j.frame()
			j.click(t, j.ws.t("sessions.title"))
			j.click(t, fmt.Sprintf(j.ws.t("sessions.item"), id, j.ws.t("sessions.state."+string(run.State))))
			m := j.ws.sessionManager
			sessionScrollTo(t, j, j.ws.t("sessions.steer"))
			m.direction.SetText("old direction")
			j.router.Source().Execute(key.FocusCmd{Tag: &m.direction})
			j.frame()
			const direction = "Keep 花 and Vietnamese accents unchanged"
			j.router.Queue(key.EditEvent{Range: key.Range{Start: 0, End: m.direction.Len()}, Text: direction})
			j.click(t, j.ws.t("sessions.steer"))
			if m.direction.Text() != "" || m.message != "sessions.direction_queued" || requests.Load() != 1 {
				t.Fatalf("direction sent a request or lost current input: message=%s requests=%d text=%q current=%v", m.message, requests.Load(), m.direction.Text(), j.ws.sessionManager == m)
			}
			sessionScrollTo(t, j, j.ws.t("sessions.retry"))
			j.click(t, j.ws.t("sessions.retry"))
			select {
			case raw := <-received:
				if !strings.Contains(raw, direction) || strings.Contains(raw, "old direction") {
					t.Fatalf("provider received stale direction: %s", raw)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("retry did not reach the fixture provider")
			}
			if requests.Load() != 2 || c.DocumentState() != before {
				t.Fatalf("retry changed live data or made extra calls: requests=%d", requests.Load())
			}
			j.press(key.NameEscape, 0)
			if j.ws.sessionManager != nil {
				t.Fatal("Escape did not release the session editor")
			}
		})
	}
}
