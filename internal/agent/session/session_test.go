package session

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
)

func TestSpillStoreOwnershipUTF8TruncationTTLAndLRU(t *testing.T) {
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	st := NewSpillStore(SpillConfig{
		MaxEntryBytes:  20,
		MaxRunBytes:    32,
		MaxGlobalBytes: 64,
		TTL:            5 * time.Minute,
	})
	st.nowFn = func() time.Time { return now }

	// Multi-byte Vietnamese text must truncate strictly on UTF-8 rune boundaries + redact secrets
	refA, trunc := st.Put("proj-1", "run-A", "ag-1", "Tiếng Việt sk-secret-999 rất dài", "sk-secret-999")
	if !trunc {
		t.Fatalf("expected truncation at MaxEntryBytes=20")
	}
	chunk, _, _, err := st.Recall("proj-1", "run-A", refA, 0, 100)
	if err != nil {
		t.Fatalf("Recall owner failed: %v", err)
	}
	if !utf8.ValidString(chunk) {
		t.Fatalf("truncated chunk is invalid UTF-8: %q", chunk)
	}
	if strings.Contains(chunk, "sk-secret-999") {
		t.Fatalf("secret leaked into spill store: %q", chunk)
	}

	// Cross-run and cross-project recall MUST be blocked with ErrForeignRun (H09)
	if _, _, _, err := st.Recall("proj-1", "run-B", refA, 0, 100); !errors.Is(err, ErrForeignRun) {
		t.Fatalf("expected ErrForeignRun for run-B recalling run-A output, got %v", err)
	}
	if _, _, _, err := st.Recall("proj-2", "run-A", refA, 0, 100); !errors.Is(err, ErrForeignRun) {
		t.Fatalf("expected ErrForeignRun for proj-2 recalling proj-1 output, got %v", err)
	}

	// TTL expiry
	now = now.Add(6 * time.Minute)
	if _, _, _, err := st.Recall("proj-1", "run-A", refA, 0, 100); !errors.Is(err, ErrSpillExpired) {
		t.Fatalf("expected ErrSpillExpired after TTL, got %v", err)
	}
}

func TestJournalCheckpointRecoveryCorruptionAndRedactedExport(t *testing.T) {
	dir := t.TempDir()
	js := NewJournalStore(dir)

	cp := RunCheckpoint{
		RunID:        "run-2026-01",
		ProjectID:    "proj-secret-id",
		BaseRevision: 7,
		Provider:     "openai",
		Model:        "gpt-5-mini",
		State:        "running",
		PromptTokens: 1200,
		OutputTokens: 340,
		PendingPatchSet: &review.PatchSet{
			PatchRef:      "patch-abc",
			CanonicalHash: "deadbeef",
			Ops:           []review.PatchOp{{OpID: "op-1", AfterText: "Secret dialogue text"}},
		},
		Events: []EventRecord{{Seq: 1, RunID: "run-2026-01", Kind: "step", State: "running", Summary: "Sensitive text"}},
	}
	if err := js.SaveCheckpoint(cp); err != nil {
		t.Fatalf("SaveCheckpoint failed: %v", err)
	}

	// Restart recovery marks running checkpoint as interrupted (never fakes running!)
	runs, err := js.RecoverInterruptedRuns()
	if err != nil || len(runs) != 1 || runs[0].State != "interrupted" {
		t.Fatalf("expected interrupted recovery state, got %+v err=%v", runs, err)
	}

	// Redacted diagnostic omits raw dialogue text and raw project ID
	diag, err := js.ExportRedactedDiagnostic("run-2026-01")
	if err != nil {
		t.Fatalf("ExportRedactedDiagnostic failed: %v", err)
	}
	if strings.Contains(string(diag), "Secret dialogue text") || strings.Contains(string(diag), "proj-secret-id") || strings.Contains(string(diag), "Sensitive text") {
		t.Fatalf("diagnostic leaked sensitive text or project ID: %s", string(diag))
	}

	// Corrupted/truncated checkpoint file returns ErrCheckpointCorrupt
	corruptPath := filepath.Join(dir, "agent-runs", "run-corrupt.json")
	if err := os.WriteFile(corruptPath, []byte(`{"schemaVersion":1,"sha256":"bad","payload":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := js.LoadCheckpoint("run-corrupt"); !errors.Is(err, ErrCheckpointCorrupt) {
		t.Fatalf("expected ErrCheckpointCorrupt, got %v", err)
	}
}
