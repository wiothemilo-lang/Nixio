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
	primaryInfo := atomicBackupFileIdentity(t, primary)
	backupInfo := atomicBackupFileIdentity(t, backup)
	logWindowsBackupPathIdentity(t, "primary before save", primary)
	logWindowsBackupPathIdentity(t, "backup before save", backup)
	h, closeHolder := holdWindowsBackupDeleteAccess(t, primary)
	logWindowsBackupHandleIdentity(t, "held primary before save", h)
	fileIO := projectAtomicFileIO()
	stat, stageBackup, rename := fileIO.stat, fileIO.stageBackup, fileIO.rename
	statCalls, stageAttempts, stageCompletions, renameCalls := 0, 0, 0, 0
	fileIO.stat = func(path string) (os.FileInfo, error) {
		statCalls++
		info, statErr := stat(path)
		var errno syscall.Errno
		hasErrno := errors.As(statErr, &errno)
		t.Logf("backup stat: path=%q err=%v errno=%d hasErrno=%t", path, statErr, errno, hasErrno)
		if info != nil {
			t.Logf("backup stat metadata: mode=%v modeBits=%#x raw=%#v", info.Mode(), uint32(info.Mode()), info.Sys())
		}
		return info, statErr
	}
	fileIO.stageBackup = func(src, dst string) error {
		stageAttempts++
		t.Logf("backup staging attempt: %q -> %q", src, dst)
		stageErr := stageBackup(src, dst)
		if stageErr == nil {
			stageCompletions++
		}
		var errno syscall.Errno
		hasErrno := errors.As(stageErr, &errno)
		t.Logf("backup staging result: err=%v errno=%d hasErrno=%t", stageErr, errno, hasErrno)
		return stageErr
	}
	fileIO.rename = func(src, dst string) error {
		renameCalls++
		renameErr := rename(src, dst)
		var errno syscall.Errno
		hasErrno := errors.As(renameErr, &errno)
		t.Logf("backup rename: %q -> %q err=%v errno=%d hasErrno=%t", src, dst, renameErr, errno, hasErrno)
		return renameErr
	}
	p.Pages[0].Boxes[0].Text = "new unsaved edit"
	result, saveErr := writeProjectAtomicWithIO(primary, p, "", true, fileIO)
	// Probe after the save so the original staging and rename sequence stays unchanged.
	logWindowsBackupReadProbes(t, "held after save", primary)
	t.Logf("backup IO summary: stat=%d stagingAttempts=%d stagingCompletions=%d renameCalls=%d", statCalls, stageAttempts, stageCompletions, renameCalls)
	logWindowsBackupHandleIdentity(t, "held primary after save", h)
	closeHolder()
	logWindowsBackupReadProbes(t, "after close", primary)
	logWindowsBackupPathIdentity(t, "primary after save", primary)
	logWindowsBackupPathIdentity(t, "backup after save", backup)
	const sharingViolation = syscall.Errno(32)
	if !errors.Is(saveErr, sharingViolation) || result != (WriteResult{}) {
		t.Errorf("expected staging failure, got result=%+v err=%v", result, saveErr)
	}
	if statCalls != 1 || stageAttempts != 1 || stageCompletions != 0 || renameCalls != 0 {
		t.Errorf("unexpected backup IO: stat=%d stagingAttempts=%d stagingCompletions=%d renameCalls=%d", statCalls, stageAttempts, stageCompletions, renameCalls)
	}
	if shaHex(projectFileBytes(t, primary)) != oldPrimary || shaHex(projectFileBytes(t, backup)) != oldBackup {
		t.Error("backup staging failure changed the primary or backup")
	}
	for _, file := range []struct {
		path string
		info os.FileInfo
	}{{primary, primaryInfo}, {backup, backupInfo}} {
		info, err := os.Stat(file.path)
		if err != nil || !os.SameFile(file.info, info) {
			t.Errorf("backup staging failure changed file identity: %q, err=%v", file.path, err)
		}
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 2 {
		t.Fatalf("unexpected staging files: %v, %v", entries, err)
	}
}

func holdWindowsBackupDeleteAccess(t *testing.T, path string) (syscall.Handle, func()) {
	t.Helper()
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	// Go read-only opens omit FILE_SHARE_DELETE. Holding DELETE access creates
	// the symmetric share conflict even when backup-semantics reads are allowed.
	const deleteAccess = 0x00010000
	share := uint32(syscall.FILE_SHARE_READ | syscall.FILE_SHARE_WRITE | syscall.FILE_SHARE_DELETE)
	h, err := syscall.CreateFile(name, syscall.GENERIC_READ|deleteAccess, share, nil, syscall.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	closed := false
	closeHolder := func() {
		t.Helper()
		if !closed {
			if err := syscall.CloseHandle(h); err != nil {
				t.Errorf("close backup sharing holder: %v", err)
				return
			}
			closed = true
		}
	}
	t.Cleanup(closeHolder)
	return h, closeHolder
}

func TestWindowsBackupSharingBlockerRequiresDeleteSharing(t *testing.T) {
	path := filepath.Join(t.TempDir(), "primary")
	const contents = "previous version"
	if err := os.WriteFile(path, []byte(contents), 0600); err != nil {
		t.Fatal(err)
	}
	h, closeHolder := holdWindowsBackupDeleteAccess(t, path)
	var expected syscall.ByHandleFileInformation
	if err := syscall.GetFileInformationByHandle(h, &expected); err != nil {
		t.Fatal(err)
	}
	f, openErr := os.Open(path)
	if f != nil {
		if err := f.Close(); err != nil {
			t.Errorf("close unexpectedly readable file: %v", err)
		}
	}
	if !errors.Is(openErr, syscall.Errno(32)) {
		t.Errorf("os.Open under delete-access holder must fail32: %v", openErr)
	}
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, flags := range []struct {
		name  string
		value uint32
	}{{"flags0", 0}, {"backup semantics", syscall.FILE_FLAG_BACKUP_SEMANTICS}} {
		t.Run(flags.name, func(t *testing.T) {
			for _, shareDelete := range []bool{false, true} {
				share := uint32(syscall.FILE_SHARE_READ | syscall.FILE_SHARE_WRITE)
				if shareDelete {
					share |= syscall.FILE_SHARE_DELETE
				}
				fresh, openErr := syscall.CreateFile(name, syscall.GENERIC_READ, share, nil, syscall.OPEN_EXISTING, flags.value, 0)
				if openErr != nil {
					if shareDelete || !errors.Is(openErr, syscall.Errno(32)) {
						t.Errorf("unexpected open result: shareDelete=%t err=%v", shareDelete, openErr)
					}
					continue
				}
				var actual syscall.ByHandleFileInformation
				statErr := syscall.GetFileInformationByHandle(fresh, &actual)
				var buf [1]byte
				var n uint32
				readErr := syscall.ReadFile(fresh, buf[:], &n, nil)
				closeErr := syscall.CloseHandle(fresh)
				if !shareDelete {
					t.Error("open without delete sharing unexpectedly succeeded")
				}
				if statErr != nil || actual.VolumeSerialNumber != expected.VolumeSerialNumber || actual.FileIndexHigh != expected.FileIndexHigh || actual.FileIndexLow != expected.FileIndexLow {
					t.Errorf("compatible open changed file identity: %v", statErr)
				}
				if readErr != nil || n != 1 || buf[0] != contents[0] || closeErr != nil {
					t.Errorf("compatible read/close failed: n=%d read=%v close=%v", n, readErr, closeErr)
				}
			}
		})
	}
	closeHolder()
	data, err := os.ReadFile(path)
	if err != nil || string(data) != contents {
		t.Fatalf("after-close read changed contents: %v", err)
	}
}

func logWindowsBackupReadProbes(t *testing.T, phase, path string) {
	t.Helper()
	logWindowsBackupRawReadProbe(t, phase, "CreateFile flags0", path, 0)
	logWindowsBackupRawReadProbe(t, phase, "CreateFile backup semantics", path, syscall.FILE_FLAG_BACKUP_SEMANTICS)
	const probe = "os.Open"
	f, openErr := os.Open(path)
	logWindowsBackupProbeOperation(t, phase, probe, "open", openErr)
	if openErr != nil {
		return
	}
	logWindowsBackupHandleIdentity(t, phase+" "+probe, syscall.Handle(f.Fd()))
	var buf [1]byte
	n, readErr := f.Read(buf[:])
	logWindowsBackupProbeOperation(t, phase, probe, "read", readErr)
	t.Logf("backup read probe: phase=%q probe=%q readBytes=%d", phase, probe, n)
	closeErr := f.Close()
	logWindowsBackupProbeOperation(t, phase, probe, "close", closeErr)
	if closeErr != nil {
		t.Errorf("backup read probe: phase=%q probe=%q close failed", phase, probe)
	}
}

func logWindowsBackupRawReadProbe(t *testing.T, phase, probe, path string, flags uint32) {
	t.Helper()
	name, nameErr := syscall.UTF16PtrFromString(path)
	if nameErr != nil {
		logWindowsBackupProbeOperation(t, phase, probe, "path", nameErr)
		return
	}
	h, openErr := syscall.CreateFile(name, syscall.GENERIC_READ, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE, nil, syscall.OPEN_EXISTING, flags, 0)
	logWindowsBackupProbeOperation(t, phase, probe, "open", openErr)
	if openErr != nil {
		return
	}
	logWindowsBackupHandleIdentity(t, phase+" "+probe, h)
	var buf [1]byte
	var n uint32
	readErr := syscall.ReadFile(h, buf[:], &n, nil)
	logWindowsBackupProbeOperation(t, phase, probe, "read", readErr)
	t.Logf("backup read probe: phase=%q probe=%q readBytes=%d", phase, probe, n)
	closeErr := syscall.CloseHandle(h)
	logWindowsBackupProbeOperation(t, phase, probe, "close", closeErr)
	if closeErr != nil {
		t.Errorf("backup read probe: phase=%q probe=%q close failed", phase, probe)
	}
}

func logWindowsBackupProbeOperation(t *testing.T, phase, probe, operation string, err error) {
	t.Helper()
	var errno syscall.Errno
	hasErrno := errors.As(err, &errno)
	t.Logf("backup read probe: phase=%q probe=%q operation=%q err=%v errno=%d hasErrno=%t", phase, probe, operation, err, errno, hasErrno)
}

func logWindowsBackupPathIdentity(t *testing.T, phase, path string) {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Logf("%s: path=%q openErr=%v", phase, path, err)
		return
	}
	logWindowsBackupHandleIdentity(t, phase, syscall.Handle(f.Fd()))
	if err := f.Close(); err != nil {
		t.Logf("%s: path=%q closeErr=%v", phase, path, err)
	}
}

func logWindowsBackupHandleIdentity(t *testing.T, phase string, handle syscall.Handle) {
	t.Helper()
	var info syscall.ByHandleFileInformation
	err := syscall.GetFileInformationByHandle(handle, &info)
	t.Logf("%s: volume=%#x fileIndex=%08x%08x links=%d rawAttributes=%#x err=%v", phase,
		info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow, info.NumberOfLinks, info.FileAttributes, err)
}
