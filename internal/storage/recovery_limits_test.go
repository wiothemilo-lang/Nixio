package storage

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
)

const limitsProjectID = "aaaaaaba-bbbb-4ccc-8ddd-eeeeeeeeeeee"

func limitsSnapshot(t *testing.T, c *RecoveryCatalog, update bool, size int) (string, string) {
	t.Helper()
	id, path, err := c.Prepare(limitsProjectID, update)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, make([]byte, size), 0600); err != nil {
		t.Fatal(err)
	}
	return id, path
}

func TestRecoveryLimitsRejectUnreadableCatalogBeforePruning(t *testing.T) {
	for _, tc := range []struct{ name, file, content string }{
		{"metadata too large", "metadata.json", `{"title":"` + strings.Repeat("x", 256<<10) + `"}`},
		{"metadata corrupt", "metadata.json", `{`},
		{"metadata directory", "metadata.json", ""},
		{"pin index corrupt", "pinned.json", `["../outside"]`},
		{"pin index oversized", "pinned.json", `[]` + strings.Repeat(" ", 256<<10)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := NewRecoveryCatalog(t.TempDir())
			_, first := limitsSnapshot(t, c, false, 10)
			for range MaxAutosaveSnapshots {
				limitsSnapshot(t, c, false, 10)
			}
			path := filepath.Join(filepath.Dir(first), tc.file)
			if tc.content == "" {
				if err := os.Mkdir(path, 0700); err != nil {
					t.Fatal(err)
				}
			} else if err := os.WriteFile(path, []byte(tc.content), 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := c.List(); err == nil {
				t.Error("List silently accepted unreadable catalog")
			}
			if _, _, err := c.Prepare(limitsProjectID, false); err == nil {
				t.Error("Prepare allowed a write into an unreadable catalog")
			}
			if err := c.Committed(limitsProjectID, "title", "", false); err == nil {
				t.Error("Committed silently accepted unreadable catalog")
			}
			if _, err := os.Stat(first); err != nil {
				t.Errorf("pruned before checking metadata and pins: %v", err)
			}
			if tc.content != "" {
				if data, err := os.ReadFile(path); err != nil || string(data) != tc.content {
					t.Error("invalid catalog was overwritten")
				}
			}
		})
	}
}

func TestRecoveryLimitsRejectOversizeWriteAndNonFileResolution(t *testing.T) {
	c := NewRecoveryCatalog(t.TempDir())
	id, path := limitsSnapshot(t, c, false, 0)
	if _, err := c.Resolve(limitsProjectID, id, false); err == nil {
		t.Error("empty snapshot resolved")
	}
	if err := c.Committed(limitsProjectID, "original", "", false); err != nil {
		t.Fatal(err)
	}
	if err := c.Committed(limitsProjectID, strings.Repeat("x", 256<<10), "", false); err == nil {
		t.Error("unbounded metadata write accepted")
	}
	if entries, err := c.List(); err != nil || len(entries) != 1 || entries[0].Title != "original" {
		t.Error("failed metadata write lost previous title")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Resolve(limitsProjectID, id, false); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("missing snapshot resolved: %v", err)
	}
}

func TestRecoveryLimitsRefuseSymlinks(t *testing.T) {
	for _, component := range []string{"root", "folder", "metadata.json", "pinned.json", "snapshot"} {
		t.Run(component, func(t *testing.T) {
			c := NewRecoveryCatalog(t.TempDir())
			dir := filepath.Join(c.rootDir, limitsProjectID)
			snap := "123-" + limitsProjectID + ".khungthoai"
			link := filepath.Join(dir, component)
			outside := t.TempDir()
			switch component {
			case "root":
				link = c.rootDir
			case "folder":
				link = dir
			default:
				if component == "snapshot" {
					link = filepath.Join(dir, snap)
				}
				outside = filepath.Join(outside, "outside")
				if err := os.WriteFile(outside, []byte(`{}`), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.MkdirAll(filepath.Dir(link), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(outside, link); err != nil {
				const privilegeNotHeld = syscall.Errno(1314)
				if runtime.GOOS == "windows" && errors.Is(err, privilegeNotHeld) {
					t.Skipf("symlink creation unavailable: %v", err)
				}
				t.Fatal(err)
			}
			if component == "root" || component == "folder" || component == "snapshot" {
				if _, _, err := c.Prepare(limitsProjectID, false); err == nil {
					t.Error("Prepare accepted linked catalog path")
				}
				if _, err := c.Resolve(limitsProjectID, snap, false); err == nil {
					t.Error("Resolve accepted linked catalog path")
				}
			}
			if err := c.Committed(limitsProjectID, "title", "", false); err == nil {
				t.Error("commit accepted linked catalog path")
			}
			if info, err := os.Lstat(link); err != nil || info.Mode()&os.ModeSymlink == 0 {
				t.Fatal("commit replaced link")
			}
		})
	}
}

func TestRecoveryLimitsSeparateBudgetsAndPersistentPins(t *testing.T) {
	base := t.TempDir()
	c := NewRecoveryCatalog(base)
	old, oldPath := limitsSnapshot(t, c, false, 4)
	update, updatePath := limitsSnapshot(t, c, true, 5)
	for _, id := range []string{old, update, update} {
		if err := c.SetPinned(limitsProjectID, id, true); err != nil {
			t.Fatal(err)
		}
	}
	if err := c.SetPinned(limitsProjectID, "../metadata.json", true); err == nil {
		t.Fatal("accepted traversal as a pin")
	}
	if err := c.SetPinned(limitsProjectID, "999-"+limitsProjectID+".khungthoai", true); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("accepted missing snapshot: %v", err)
	}
	_, disposable := limitsSnapshot(t, c, false, 6)
	_, priorUpdate := limitsSnapshot(t, c, true, 3)
	last, lastPath := limitsSnapshot(t, c, false, 6)
	lastUpdate, lastUpdatePath := limitsSnapshot(t, c, true, 5)
	other := filepath.Join(filepath.Dir(oldPath), "manual.khungthoai")
	if err := os.WriteFile(other, []byte("manual"), 0600); err != nil {
		t.Fatal(err)
	}
	c = NewRecoveryCatalog(base)
	c.autosaveBytes, c.updateBytes = 10, 10
	if err := c.Committed(limitsProjectID, "A", other, false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(disposable); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("autosave not pruned: %v", err)
	}
	if _, err := os.Stat(priorUpdate); err != nil {
		t.Errorf("autosave commit affected updates: %v", err)
	}
	if err := c.Committed(limitsProjectID, "A", "", true); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(priorUpdate); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("update not pruned: %v", err)
	}
	rows, err := c.List()
	if err != nil || len(rows) != 1 || len(rows[0].Snapshots) != 4 {
		t.Fatalf("unexpected snapshot list: %+v, %v", rows, err)
	}
	want := map[string]bool{old: true, update: true, last: false, lastUpdate: false}
	for _, s := range rows[0].Snapshots {
		if pinned, ok := want[s.ID]; !ok || pinned != s.Pinned {
			t.Fatalf("unexpected pin after restart: %+v", s)
		}
		delete(want, s.ID)
	}
	if len(want) != 0 {
		t.Fatal("missing protected snapshots")
	}
	c.autosaveBytes = 5
	if err := c.Committed(limitsProjectID, "A", "", false); !errors.Is(err, ErrRecoveryQuotaExceeded) {
		t.Fatalf("impossible budget silently accepted: %v", err)
	}
	if err := c.SetPinned(limitsProjectID, old, false); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{oldPath, updatePath, lastPath, lastUpdatePath, other} {
		if _, err := os.Stat(path); err != nil {
			t.Errorf("lost protected data: %v", err)
		}
	}
	c.autosaveBytes = 6
	if err := c.Committed(limitsProjectID, "A", "", false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(oldPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unpin did not take effect on commit: %v", err)
	}
}

func TestRecoveryLimitsCountPinnedUpdatesAndProtectManualSave(t *testing.T) {
	c := NewRecoveryCatalog(t.TempDir())
	for range MaxUpdateSnapshots {
		id, _ := limitsSnapshot(t, c, true, 1)
		if err := c.SetPinned(limitsProjectID, id, true); err != nil {
			t.Fatal(err)
		}
	}
	_, latest := limitsSnapshot(t, c, true, 1)
	if err := c.Committed(limitsProjectID, "A", "", true); !errors.Is(err, ErrRecoveryQuotaExceeded) {
		t.Fatalf("protected entries exceed count: %v", err)
	}
	if rows, err := c.List(); err != nil || len(rows) != 1 || len(rows[0].Snapshots) != MaxUpdateSnapshots+1 || rows[0].Snapshots[0].ID != filepath.Base(latest) {
		t.Fatalf("lost pinned updates or latest: %+v, %v", rows, err)
	}
	_, manual := limitsSnapshot(t, c, false, 2)
	_, newest := limitsSnapshot(t, c, false, 2)
	c.autosaveBytes = 2
	if err := c.Committed(limitsProjectID, "A", manual, false); !errors.Is(err, ErrRecoveryQuotaExceeded) {
		t.Fatalf("manual save counted as disposable: %v", err)
	}
	for _, name := range []string{manual, newest} {
		if _, err := os.Stat(name); err != nil {
			t.Fatal(err)
		}
	}
}

func TestRecoveryLimitsPruneReportsChangedFiles(t *testing.T) {
	c := NewRecoveryCatalog(t.TempDir())
	_, old := limitsSnapshot(t, c, false, 1)
	_, latest := limitsSnapshot(t, c, false, 2)
	dir, err := c.projectDir(limitsProjectID, false)
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	snaps, err := catalogSnapshots(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(old, []byte("changed"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := pruneSnapshots(dir, snaps, false, 1, 10, ""); !errors.Is(err, ErrRecoveryPrune) {
		t.Fatalf("did not report stale prune target: %v", err)
	}
	if data, err := os.ReadFile(old); err != nil || string(data) != "changed" {
		t.Fatal("changed target was deleted")
	}
	snaps, err = catalogSnapshots(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(old, old+".bak"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(old, []byte("replace"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := pruneSnapshots(dir, snaps, false, 1, 10, ""); !errors.Is(err, ErrRecoveryPrune) {
		t.Fatalf("same-size replacement not detected: %v", err)
	}
	if data, err := os.ReadFile(old); err != nil || string(data) != "replace" {
		t.Fatal("replacement was deleted")
	}
	if _, err := os.Stat(latest); err != nil {
		t.Fatal(err)
	}
}

func TestRecoveryLimitsClockRollbackAfterRestart(t *testing.T) {
	base := t.TempDir()
	c := NewRecoveryCatalog(base)
	c.lastTimestamp = 4_000_000_000_000
	_, future := limitsSnapshot(t, c, true, 1)
	c = NewRecoveryCatalog(base)
	id, _ := limitsSnapshot(t, c, false, 1)
	if !strings.HasPrefix(id, "4000000000002-") || !strings.HasPrefix(filepath.Base(future), "update-4000000000001-") {
		t.Fatal("lost timestamp floor across restart and kind change")
	}
}
