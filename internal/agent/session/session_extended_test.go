package session

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestSpillStoreProjectAndRunIsolationStrict(t *testing.T) {
	st := NewSpillStore(DefaultSpillConfig())
	ref, _ := st.Put("proj-A", "run-1", "ag-1", "sensitive dialogue output")

	if chunk, _, _, err := st.Recall("proj-A", "run-1", ref, 0, 100); err != nil || chunk != "sensitive dialogue output" {
		t.Fatalf("same-owner recall failed: chunk=%q err=%v", chunk, err)
	}
	if _, _, _, err := st.Recall("proj-B", "run-1", ref, 0, 100); !errors.Is(err, ErrForeignRun) {
		t.Fatalf("cross-project recall must return ErrForeignRun, got %v", err)
	}
	if _, _, _, err := st.Recall("proj-A", "run-2", ref, 0, 100); !errors.Is(err, ErrForeignRun) {
		t.Fatalf("cross-run recall must return ErrForeignRun, got %v", err)
	}
}

func TestSpillStoreUTF8MultiByteSafeTruncationAndPaging(t *testing.T) {
	text := "Tiếng Việt có dấu 🎌 日本語テキスト 🚀"
	for maxB := 0; maxB <= len(text)+2; maxB++ {
		tr := TruncateUTF8Safely(text, maxB)
		if !utf8.ValidString(tr) {
			t.Fatalf("TruncateUTF8Safely(%d) produced invalid UTF-8: %x", maxB, []byte(tr))
		}
		if len(tr) > maxB {
			t.Fatalf("TruncateUTF8Safely(%d) exceeded byte cap: len=%d", maxB, len(tr))
		}
	}
	st := NewSpillStore(DefaultSpillConfig())
	ref, _ := st.Put("p", "r", "a", text)
	c1, total, more, err := st.Recall("p", "r", ref, 0, 10)
	if err != nil || !utf8.ValidString(c1) || !more || total != len([]rune(text)) {
		t.Fatalf("UTF-8 paging page 1 invalid: c1=%q total=%d more=%v err=%v", c1, total, more, err)
	}
}

func TestSpillStoreSecretRedactionMultipleTokens(t *testing.T) {
	st := NewSpillStore(DefaultSpillConfig())
	raw := "key1=sk-secret-alpha-12345678 and bearer=AIzaSySecretToken999999"
	ref, _ := st.Put("p", "r", "a", raw, "sk-secret-alpha-12345678", "AIzaSySecretToken999999")
	got, _, _, err := st.Recall("p", "r", ref, 0, 500)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(got, "sk-secret-alpha-12345678") || strings.Contains(got, "AIzaSySecretToken999999") {
		t.Fatalf("secret leaked in spill store: %q", got)
	}
}

func TestSpillStoreLRUEvictionAndTTLExpiry(t *testing.T) {
	cfg := SpillConfig{
		MaxEntryBytes:  1024,
		MaxRunBytes:    22,
		MaxGlobalBytes: 1024,
		TTL:            30 * time.Millisecond,
	}
	st := NewSpillStore(cfg)
	r1, _ := st.Put("p", "run-1", "a", "entry-one")
	r2, _ := st.Put("p", "run-1", "a", "entry-two")
	r3, _ := st.Put("p", "run-1", "a", "entry-three")
	if _, _, _, err := st.Recall("p", "run-1", r1, 0, 100); !errors.Is(err, ErrSpillNotFound) {
		t.Fatalf("expected LRU eviction of r1, got %v", err)
	}
	if _, _, _, err := st.Recall("p", "run-1", r2, 0, 100); err != nil {
		t.Fatalf("expected r2 present: %v", err)
	}
	if _, _, _, err := st.Recall("p", "run-1", r3, 0, 100); err != nil {
		t.Fatalf("expected r3 present: %v", err)
	}
	time.Sleep(45 * time.Millisecond)
	if _, _, _, err := st.Recall("p", "run-1", r3, 0, 100); !errors.Is(err, ErrSpillExpired) {
		t.Fatalf("expected ErrSpillExpired of r3, got %v", err)
	}
}

func TestSpillStoreRejectsNegativeOffsetAndHugeLimitClamping(t *testing.T) {
	st := NewSpillStore(DefaultSpillConfig())
	ref, _ := st.Put("p", "r", "a", "abcdef")
	chunk, total, more, err := st.Recall("p", "r", ref, -50, 9999999)
	if err != nil || chunk != "abcdef" || total != 6 || more {
		t.Fatalf("expected clamped recall of full content, got chunk=%q total=%d more=%v err=%v", chunk, total, more, err)
	}
	chunkEOF, _, moreEOF, err := st.Recall("p", "r", ref, 500, 10)
	if err != nil || chunkEOF != "" || moreEOF {
		t.Fatalf("expected empty chunk past EOF, got %q more=%v err=%v", chunkEOF, moreEOF, err)
	}
}

func TestJournalStoreAtomicSaveLoadAndIntegrityCheck(t *testing.T) {
	dir := t.TempDir()
	js := NewJournalStore(dir)
	cp := RunCheckpoint{
		RunID:        "run-atomic-01",
		ProjectID:    "proj-1",
		Provider:     "openai",
		Model:        "gpt-5",
		State:        "completed",
		PromptTokens: 120,
		OutputTokens: 45,
	}
	if err := js.SaveCheckpoint(cp); err != nil {
		t.Fatal(err)
	}
	got, err := js.LoadCheckpoint("run-atomic-01")
	if err != nil || got.PromptTokens != 120 || got.OutputTokens != 45 {
		t.Fatalf("unexpected loaded checkpoint: %+v err=%v", got, err)
	}
}

func TestJournalStoreRejectsPathTraversalRunIDs(t *testing.T) {
	js := NewJournalStore(t.TempDir())
	for _, bad := range []string{"", "../escape", "a/b", "a\\b", strings.Repeat("x", 120), "run with spaces"} {
		if err := js.SaveCheckpoint(RunCheckpoint{RunID: bad}); !errors.Is(err, ErrCheckpointCorrupt) {
			t.Fatalf("expected ErrCheckpointCorrupt for bad runID %q, got %v", bad, err)
		}
		if _, err := js.LoadCheckpoint(bad); !errors.Is(err, ErrCheckpointCorrupt) {
			t.Fatalf("expected ErrCheckpointCorrupt loading %q, got %v", bad, err)
		}
	}
}

func TestJournalStoreDetectsTamperedPayloadAndBadSchemaVersion(t *testing.T) {
	dir := t.TempDir()
	js := NewJournalStore(dir)
	if err := js.SaveCheckpoint(RunCheckpoint{RunID: "run-tamper", ProjectID: "p1", State: "completed"}); err != nil {
		t.Fatal(err)
	}
	fp := filepath.Join(dir, "agent-runs", "run-tamper.json")
	raw, _ := os.ReadFile(fp)
	tampered := strings.Replace(string(raw), "completed", "failed   ", 1)
	_ = os.WriteFile(fp, []byte(tampered), 0o600)
	if _, err := js.LoadCheckpoint("run-tamper"); !errors.Is(err, ErrCheckpointCorrupt) {
		t.Fatalf("expected SHA-256 mismatch -> ErrCheckpointCorrupt, got %v", err)
	}

	// Unsupported schema version
	badSchema, _ := json.Marshal(map[string]any{"schemaVersion": 999, "sha256": "abc", "payload": json.RawMessage(`{}`)})
	_ = os.WriteFile(fp, badSchema, 0o600)
	if _, err := js.LoadCheckpoint("run-tamper"); !errors.Is(err, ErrCheckpointCorrupt) {
		t.Fatalf("expected bad schema version -> ErrCheckpointCorrupt, got %v", err)
	}
}

func TestJournalStoreRecoverInterruptedRunsTransitionsOnlyActiveStates(t *testing.T) {
	js := NewJournalStore(t.TempDir())
	_ = js.SaveCheckpoint(RunCheckpoint{RunID: "run-active", ProjectID: "p1", State: "running"})
	_ = js.SaveCheckpoint(RunCheckpoint{RunID: "run-done", ProjectID: "p1", State: "completed"})
	_ = js.SaveCheckpoint(RunCheckpoint{RunID: "run-wait", ProjectID: "p1", State: "waiting_approval"})

	list, err := js.RecoverInterruptedRuns()
	if err != nil || len(list) != 3 {
		t.Fatalf("expected 3 checkpoints, got %d err=%v", len(list), err)
	}
	byID := map[string]RunCheckpoint{}
	for _, cp := range list {
		byID[cp.RunID] = cp
	}
	if byID["run-active"].State != "interrupted" || byID["run-wait"].State != "interrupted" {
		t.Fatalf("active runs must become interrupted: %+v", byID)
	}
	if byID["run-done"].State != "completed" {
		t.Fatalf("completed run must stay completed: %+v", byID["run-done"])
	}
}

func TestJournalStoreListProjectRunsIsStrictlyReadOnlyAndRedactedDiagnostic(t *testing.T) {
	js := NewJournalStore(t.TempDir())
	_ = js.SaveCheckpoint(RunCheckpoint{
		RunID:     "run-live",
		ProjectID: "proj-X",
		State:     "running",
		Events:    []EventRecord{{Seq: 1, RunID: "run-live", Kind: "delta", Summary: "PRIVATE DIALOGUE /home/user/secret.khungthoai"}},
	})
	_ = js.SaveCheckpoint(RunCheckpoint{RunID: "run-other", ProjectID: "proj-Y", State: "completed"})

	got, err := js.ListProjectRuns("proj-X")
	if err != nil || len(got) != 1 || got[0].State != "running" {
		t.Fatalf("ListProjectRuns must filter by project and NOT mutate running state: %+v err=%v", got, err)
	}
	diag, err := js.ExportRedactedDiagnostic("run-live")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(diag), "PRIVATE DIALOGUE") || strings.Contains(string(diag), "/home/user/secret.khungthoai") {
		t.Fatalf("ExportRedactedDiagnostic leaked summary/path: %s", string(diag))
	}
}

func TestSpillStoreLRUUsesAccessOrderAtAnEqualClockTick(t *testing.T) {
	now := time.Unix(123, 0)
	for _, budget := range []string{"per run", "global"} {
		t.Run(budget, func(t *testing.T) {
			// All writes and recalls share the same timestamp. Test both
			// insertion and the change in priority caused by a recall.
			cfg := DefaultSpillConfig()
			if budget == "per run" {
				cfg.MaxRunBytes = 10
			} else {
				cfg.MaxGlobalBytes = 10
			}
			for i := 0; i < 24; i++ {
				store := NewSpillStore(cfg)
				store.nowFn = func() time.Time { return now }
				a, _ := store.Put("p", "r", "ag", "first")
				b, _ := store.Put("p", "r", "ag", "later")
				if _, _, _, err := store.Recall("p", "r", a, 0, 5); err != nil {
					t.Fatal(err)
				}
				c, _ := store.Put("p", "r", "ag", "third")
				if _, _, _, err := store.Recall("p", "r", b, 0, 5); !errors.Is(err, ErrSpillNotFound) {
					t.Fatalf("least recently used entry was not evicted: %v", err)
				}
				for _, ref := range []string{a, c} {
					if _, _, _, err := store.Recall("p", "r", ref, 0, 5); err != nil {
						t.Fatalf("recent entry evicted: %v", err)
					}
				}
			}
		})
	}
}
