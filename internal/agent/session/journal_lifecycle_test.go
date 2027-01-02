package session

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestJournalRejectsRenamedCheckpointAndInterruptsPausedWork(t *testing.T) {
	dir := t.TempDir()
	j := NewJournalStore(dir)
	if err := j.SaveCheckpoint(RunCheckpoint{RunID: "run-one", ProjectID: "chapter", State: "paused"}); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "agent-runs", "run-one.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "agent-runs", "run-two.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := j.LoadCheckpoint("run-two"); !errors.Is(err, ErrCheckpointCorrupt) {
		t.Errorf("accepted a different run's payload: %v", err)
	}
	list, err := j.RecoverInterruptedRuns()
	if err != nil || len(list) != 1 || list[0].State != "interrupted" {
		t.Fatalf("paused work did not become an interrupted checkpoint: entries=%d err=%v", len(list), err)
	}
}

func TestJournalDiagnosticDoesNotEchoLegacyFreeText(t *testing.T) {
	j := NewJournalStore(t.TempDir())
	const text = "private page /local/filename"
	if err := j.SaveCheckpoint(RunCheckpoint{RunID: "run-legacy", ProjectID: "chapter", State: "canceled", Model: text, StopReason: text,
		Events: []EventRecord{{Seq: 1, Kind: "task_state", State: "failed", ErrorCode: text, AgentID: text, TaskID: text}},
	}); err != nil {
		t.Fatal(err)
	}
	diag, err := j.ExportRedactedDiagnostic("run-legacy")
	if err != nil || strings.Contains(string(diag), text) {
		t.Fatalf("diagnostics echoed arbitrary legacy fields: %v", err)
	}
}
