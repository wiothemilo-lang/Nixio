package ui

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gioui.org/io/key"
	"github.com/wiothemilo-lang/Nixio/internal/i18n"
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
