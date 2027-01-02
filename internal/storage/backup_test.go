package storage

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestAtomicSaveRegularMetadataStagingFailurePreventsReplacement(t *testing.T) {
	fixture, p := newAtomicBackupFixture(t)
	const sharingViolation = syscall.Errno(32)
	stageErr := &os.PathError{Op: "open", Path: fixture.primary, Err: sharingViolation}
	fileIO := projectAtomicFileIO()
	statCalls, stageCalls, renameCalls := 0, 0, 0
	fileIO.stat = func(path string) (os.FileInfo, error) {
		statCalls++
		if path != fixture.primary {
			t.Errorf("unexpected stat path: %q", path)
		}
		info, err := os.Stat(path)
		if err == nil && !info.Mode().IsRegular() {
			t.Errorf("expected regular metadata, got %v", info.Mode())
		}
		return info, err
	}
	fileIO.stageBackup = func(src, dst string) error {
		stageCalls++
		if src != fixture.primary || filepath.Dir(dst) != fixture.dir ||
			!strings.HasPrefix(dst, fixture.primary+".") || !strings.HasSuffix(dst, ".bak.tmp") {
			t.Errorf("unexpected backup staging paths: %q -> %q", src, dst)
		}
		return stageErr
	}
	fileIO.rename = func(src, dst string) error {
		renameCalls++
		return os.Rename(src, dst)
	}

	result, saveErr := writeProjectAtomicWithIO(fixture.primary, p, "", true, fileIO)
	if !errors.Is(saveErr, stageErr) || !errors.Is(saveErr, sharingViolation) || result != (WriteResult{}) {
		t.Errorf("expected wrapped staging error 32 and zero result, got result=%+v err=%v", result, saveErr)
	}
	if statCalls != 1 || stageCalls != 1 || renameCalls != 0 {
		t.Errorf("unexpected IO calls: stat=%d stage=%d rename=%d", statCalls, stageCalls, renameCalls)
	}
	fixture.assertUnchanged(t)
}

func TestAtomicSaveNonregularMetadataPreventsReplacement(t *testing.T) {
	for _, mode := range []os.FileMode{
		os.ModeIrregular,
		os.ModeDir,
		os.ModeNamedPipe,
		os.ModeSocket,
		os.ModeDevice,
		os.ModeDevice | os.ModeCharDevice,
		os.ModeSymlink,
	} {
		t.Run(mode.String(), func(t *testing.T) {
			fixture, p := newAtomicBackupFixture(t)
			fileIO := projectAtomicFileIO()
			statCalls, stageCalls, renameCalls := 0, 0, 0
			fileIO.stat = func(path string) (os.FileInfo, error) {
				statCalls++
				if path != fixture.primary {
					t.Errorf("unexpected stat path: %q", path)
				}
				info, err := os.Stat(path)
				if err != nil {
					return nil, err
				}
				// Keep real files so an unintended replacement is observable on every OS.
				return atomicBackupFileInfo{FileInfo: info, mode: mode | info.Mode().Perm()}, nil
			}
			fileIO.stageBackup = func(src, dst string) error {
				stageCalls++
				return copyFileAtomicStage(src, dst)
			}
			fileIO.rename = func(src, dst string) error {
				renameCalls++
				return os.Rename(src, dst)
			}

			result, saveErr := writeProjectAtomicWithIO(fixture.primary, p, "", true, fileIO)
			if saveErr == nil || result != (WriteResult{}) {
				t.Errorf("expected rejection and zero result for mode %v, got result=%+v err=%v", mode, result, saveErr)
			}
			if statCalls != 1 || stageCalls != 0 || renameCalls != 0 {
				t.Errorf("unexpected IO calls: stat=%d stage=%d rename=%d", statCalls, stageCalls, renameCalls)
			}
			fixture.assertUnchanged(t)
		})
	}
}

type atomicBackupFileInfo struct {
	os.FileInfo
	mode os.FileMode
}

func (info atomicBackupFileInfo) Mode() os.FileMode { return info.mode }
func (info atomicBackupFileInfo) IsDir() bool       { return info.mode.IsDir() }

type atomicBackupFixture struct {
	dir, primary, backup    string
	primaryHash, backupHash string
	primaryInfo, backupInfo os.FileInfo
}

func newAtomicBackupFixture(t *testing.T) (atomicBackupFixture, domain.Project) {
	t.Helper()
	fixture := atomicBackupFixture{dir: t.TempDir()}
	fixture.primary = filepath.Join(fixture.dir, "chapter.khungthoai")
	fixture.backup = fixture.primary + ".bak"
	p, _ := buildMultiPageProject(t, 1)
	for _, path := range []string{fixture.backup, fixture.primary} {
		p.Pages[0].Boxes[0].Text = filepath.Base(path)
		if _, err := WriteProjectAtomic(path, p, "", false); err != nil {
			t.Fatal(err)
		}
	}
	fixture.primaryHash = shaHex(projectFileBytes(t, fixture.primary))
	fixture.backupHash = shaHex(projectFileBytes(t, fixture.backup))
	fixture.primaryInfo = atomicBackupFileIdentity(t, fixture.primary)
	fixture.backupInfo = atomicBackupFileIdentity(t, fixture.backup)
	p.Pages[0].Boxes[0].Text = "new unsaved edit"
	return fixture, p
}

func atomicBackupFileIdentity(t *testing.T, path string) os.FileInfo {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	// File.Stat captures Windows identity from the handle before a save can retarget the path.
	info, statErr := f.Stat()
	closeErr := f.Close()
	if statErr != nil || closeErr != nil {
		t.Fatalf("capture file identity: stat=%v close=%v", statErr, closeErr)
	}
	return info
}

func (fixture atomicBackupFixture) assertUnchanged(t *testing.T) {
	t.Helper()
	for _, file := range []struct {
		path string
		hash string
		info os.FileInfo
	}{
		{fixture.primary, fixture.primaryHash, fixture.primaryInfo},
		{fixture.backup, fixture.backupHash, fixture.backupInfo},
	} {
		if shaHex(projectFileBytes(t, file.path)) != file.hash {
			t.Errorf("failed save changed file bytes: %q", file.path)
		}
		info, err := os.Stat(file.path)
		if err != nil || !os.SameFile(file.info, info) {
			t.Errorf("failed save changed file identity: %q, err=%v", file.path, err)
		}
	}
	if entries, err := os.ReadDir(fixture.dir); err != nil || len(entries) != 2 {
		t.Fatalf("unexpected staging files: %v, %v", entries, err)
	}
}
