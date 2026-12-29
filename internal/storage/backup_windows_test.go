package storage

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestAtomicSaveWindowsBackupSharingFailurePreservesBothFiles(t *testing.T) {
	dir := t.TempDir()
	primary := filepath.Join(dir, "chapter.khungthoai")
	backup := primary + ".bak"
	p, _ := buildMultiPageProject(t, 1)
	for _, path := range []string{backup, primary} {
		p.Pages[0].Boxes[0].Text = filepath.Base(path)
		if _, err := WriteProjectAtomic(path, p, "", false); err != nil {
			t.Fatal(err)
		}
	}
	oldPrimary := shaHex(projectFileBytes(t, primary))
	oldBackup := shaHex(projectFileBytes(t, backup))
	name, err := syscall.UTF16PtrFromString(primary)
	if err != nil {
		t.Fatal(err)
	}
	// Permit replacement, but deny the read needed to stage the previous version.
	h, err := syscall.CreateFile(name, syscall.GENERIC_READ, syscall.FILE_SHARE_DELETE, nil, syscall.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	p.Pages[0].Boxes[0].Text = "new unsaved edit"
	result, saveErr := WriteProjectAtomic(primary, p, "", true)
	if err := syscall.CloseHandle(h); err != nil {
		t.Fatal(err)
	}
	const sharingViolation = syscall.Errno(32)
	if !errors.Is(saveErr, sharingViolation) || result != (WriteResult{}) {
		t.Errorf("expected staging failure, got result=%+v err=%v", result, saveErr)
	}
	if shaHex(projectFileBytes(t, primary)) != oldPrimary || shaHex(projectFileBytes(t, backup)) != oldBackup {
		t.Error("backup staging failure changed the primary or backup")
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 2 {
		t.Fatalf("unexpected staging files: %v, %v", entries, err)
	}
}
