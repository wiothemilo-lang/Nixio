package render

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/image/font/gofont/goregular"
	"golang.org/x/image/font/opentype"
)

func newTestFontBank() *fontBank {
	return &fontBank{
		loadedByPath: make(map[string]*opentype.Font),
		knownFonts:   make(map[string]bool),
	}
}

func TestEnvFontPathsLoadsRegularFontFromFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "TestSans.ttf")
	if err := os.WriteFile(path, goregular.TTF, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(fontPathEnv, path)
	fb := newTestFontBank()
	fb.ensureLoaded(nil)
	if fb.regular == nil {
		t.Fatal("regular font was not loaded")
	}
	if fb.regularName != path {
		t.Fatalf("regularName = %q, want %q", fb.regularName, path)
	}
}

func TestEnvFontPathsScansDirectoryAndIgnoresMissing(t *testing.T) {
	dir := t.TempDir()
	sub := filepath.Join(dir, "fonts")
	if err := os.Mkdir(sub, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(sub, "TestSans.ttf")
	if err := os.WriteFile(path, goregular.TTF, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sub, "notes.txt"), []byte("ignore"), 0o600); err != nil {
		t.Fatal(err)
	}
	missing := filepath.Join(dir, "missing.ttf")
	t.Setenv(fontPathEnv, missing+string(os.PathListSeparator)+sub)
	fb := newTestFontBank()
	fb.ensureLoaded(nil)
	if fb.regular == nil {
		t.Fatal("regular font was not loaded")
	}
	if fb.regularName != path {
		t.Fatalf("regularName = %q, want %q", fb.regularName, path)
	}
}

func TestEnvFontPathsDirectoryPrefersRegularFaceOverBold(t *testing.T) {
	dir := t.TempDir()
	regular := filepath.Join(dir, "TestSans.ttf")
	bold := filepath.Join(dir, "TestSans-Bold.ttf")
	if err := os.WriteFile(regular, goregular.TTF, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bold, goregular.TTF, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(fontPathEnv, dir)
	fb := newTestFontBank()
	fb.ensureLoaded(nil)
	if fb.regularName != regular {
		t.Fatalf("regularName = %q, want %q", fb.regularName, regular)
	}
	if fb.boldName != bold {
		t.Fatalf("boldName = %q, want %q", fb.boldName, bold)
	}
}

func TestEnvFontPathsUsesBoldWhenNamedBold(t *testing.T) {
	dir := t.TempDir()
	regular := filepath.Join(dir, "TestSans.ttf")
	bold := filepath.Join(dir, "TestSans-Bold.ttf")
	if err := os.WriteFile(regular, goregular.TTF, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bold, goregular.TTF, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(fontPathEnv, regular+string(os.PathListSeparator)+bold)
	fb := newTestFontBank()
	fb.ensureLoaded(nil)
	if fb.boldName != bold {
		t.Fatalf("boldName = %q, want %q", fb.boldName, bold)
	}
}
