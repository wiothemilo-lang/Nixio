package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/ui"
)

func TestSmokeConfigIsolatesProfileAndInitialFile(t *testing.T) {
	dir := t.TempDir()
	ordinary := ui.Config{UserDataDir: filepath.Join(dir, "session"), InitialFile: filepath.Join(dir, "chapter.khungthoai")}
	active := ordinary
	active.E2ESmokeDir = filepath.Join(dir, "artifacts")
	if err := isolateSmokeProfile(&active); err != nil {
		t.Fatal(err)
	}
	if active.AfterClose == nil {
		t.Fatal("missing smoke profile cleanup")
	}
	t.Cleanup(active.AfterClose)
	if active.UserDataDir == ordinary.UserDataDir || active.InitialFile != "" || active.E2ESmokeDir != filepath.Join(dir, "artifacts") {
		t.Fatalf("smoke would read user state or lost output location: %q, %q", active.UserDataDir, active.InitialFile)
	}
	if _, err := os.Stat(active.UserDataDir); err != nil {
		t.Fatal(err)
	}
	active.AfterClose()
	if _, err := os.Stat(active.UserDataDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("isolated profile still exists: %v", err)
	}
	if err := isolateSmokeProfile(&ordinary); err != nil || ordinary.AfterClose != nil || filepath.Base(ordinary.UserDataDir) != "session" || filepath.Base(ordinary.InitialFile) != "chapter.khungthoai" {
		t.Fatalf("ordinary startup changed: %+v, %v", ordinary, err)
	}
}
