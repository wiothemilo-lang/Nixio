package storage

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
)

func handoffFontDir(t *testing.T, dir string) string {
	t.Helper()
	abs, err := filepath.Abs(dir)
	if err != nil {
		t.Fatal(err)
	}
	real, err := filepath.EvalSymlinks(abs)
	if err != nil {
		t.Fatal(err)
	}
	return real
}

func TestHandoffFontNamesAndRepositoryPins(t *testing.T) {
	families := []string{"Patrick Hand", "Be Vietnam Pro", "Mali", "Baloo 2"}
	all := HandoffFontNames(families)
	if len(all) != 25 || !slices.IsSorted(all) || !slices.Equal(all, HandoffFontNames([]string{"Mali", "Baloo 2", "Be Vietnam Pro", "Patrick Hand", "Mali", "Arial"})) {
		t.Fatal("expected 25 distinct sorted resources independent of order")
	}
	if len(HandoffFontNames(nil)) != 0 || len(HandoffFontNames([]string{"mali", "Mali ", "Mali, Arial", "../Mali", "Arial", "mali-OFL.txt"})) != 0 {
		t.Fatal("unexpected family alias")
	}
	for _, tc := range []struct {
		family, prefix, notice string
		count                  int
	}{
		{"Baloo 2", "baloo-2-", "baloo2-OFL.txt", 7},
		{"Be Vietnam Pro", "be-vietnam-pro-", "bevietnampro-OFL.txt", 7},
		{"Mali", "mali-", "mali-OFL.txt", 7},
		{"Patrick Hand", "patrick-hand-", "patrickhand-OFL.txt", 4},
	} {
		names := HandoffFontNames([]string{tc.family})
		if len(names) != tc.count || !slices.Contains(names, tc.notice) {
			t.Fatal(tc.family)
		}
		for _, name := range names {
			if name != tc.notice && (!strings.HasPrefix(name, tc.prefix) || !handoffFontAsset.MatchString(name)) {
				t.Fatal(name)
			}
		}
	}
	dir := handoffFontDir(t, "../../src/assets/fonts")
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != len(all) {
		t.Fatalf("resource inventory drift: %d, %v", len(entries), err)
	}
	load := BundledHandoffFonts(dir)
	total := 0
	for i, entry := range entries {
		if all[i] != entry.Name() {
			t.Fatalf("resource drift: %s", entry.Name())
		}
		data, err := load(t.Context(), all[i])
		if err != nil || len(data) == 0 || len(data) > HandoffAssetLimit {
			t.Fatalf("resource drift: %s, %v", all[i], err)
		}
		if handoffFontAsset.MatchString(all[i]) && !bytes.HasPrefix(data, []byte("wOF2")) || handoffFontOFL.MatchString(all[i]) && !bytes.Contains(data, []byte("SIL Open Font License, Version 1.1")) {
			t.Fatal(all[i])
		}
		total += len(data)
	}
	if total != 324670 {
		t.Fatalf("font bytes: %d", total)
	}
}

func TestHandoffFontLoaderFailsClosed(t *testing.T) {
	ctx := t.Context()
	const name = "mali-OFL.txt"
	repo := handoffFontDir(t, "../../src/assets/fonts")
	load := BundledHandoffFonts(repo)
	reject := func(fn HandoffAssetLoader, asset string) {
		t.Helper()
		if b, err := fn(ctx, asset); b != nil || err != ErrInvalidHandoff {
			t.Fatalf("expected fixed failure, got %d bytes, %T", len(b), err)
		}
	}
	for _, asset := range []string{"", "fonts.json", "../fonts/" + name, `..\fonts\` + name, filepath.Join(repo, name), "MALI-OFL.txt", name + "\x00", "mali-700-latin.woff2"} {
		reject(load, asset)
	}
	for _, dir := range []string{"", ".", "../../src/assets/fonts", repo + string(filepath.Separator) + ".." + string(filepath.Separator) + "fonts"} {
		reject(BundledHandoffFonts(dir), name)
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if b, err := load(canceled, name); b != nil || !errors.Is(err, context.Canceled) {
		t.Fatal("lost cancellation")
	}
	dir := handoffFontDir(t, t.TempDir())
	local := BundledHandoffFonts(dir)
	for _, asset := range []string{name, "mali-400-latin.woff2"} {
		reject(local, asset)
		data, err := load(ctx, asset)
		if err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(dir, asset)
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		if got, err := local(ctx, asset); err != nil || !bytes.Equal(got, data) {
			t.Fatal("valid copy rejected")
		}
		data[0] ^= 1
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		reject(local, asset)
		if err := os.Truncate(path, HandoffAssetLimit+1); err != nil {
			t.Fatal(err)
		}
		reject(local, asset)
	}
}

func TestHandoffFontRejectsSymlinks(t *testing.T) {
	dir := handoffFontDir(t, t.TempDir())
	const name = "mali-OFL.txt"
	real := filepath.Join(dir, "real")
	if err := os.Mkdir(real, 0700); err != nil {
		t.Fatal(err)
	}
	data, err := BundledHandoffFonts(handoffFontDir(t, "../../src/assets/fonts"))(t.Context(), name)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(real, name), data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(real, "fonts"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(real, "fonts", name), data, 0600); err != nil {
		t.Fatal(err)
	}
	reject := func(t *testing.T, root string) {
		t.Helper()
		if b, err := BundledHandoffFonts(root)(t.Context(), name); b != nil || err != ErrInvalidHandoff {
			t.Fatal("followed symlink")
		}
	}
	if runtime.GOOS == "windows" {
		t.Run("junction", func(t *testing.T) {
			// Directory junctions do not require SeCreateSymbolicLinkPrivilege.
			shell := filepath.Join(os.Getenv("SystemRoot"), "System32", "cmd.exe")
			if !filepath.IsAbs(shell) {
				t.Fatal("missing Windows system root")
			}
			cmd := exec.Command(shell, "/d", "/c", "mklink", "/J", "junction", "real")
			cmd.Dir = dir
			if err := cmd.Run(); err != nil {
				t.Fatal(err)
			}
			reject(t, filepath.Join(dir, "junction"))
			reject(t, filepath.Join(dir, "junction", "fonts"))
		})
	}
	t.Run("file and directory", func(t *testing.T) {
		link := filepath.Join(dir, "alias")
		if err := os.Symlink(real, link); err != nil {
			const privilegeNotHeld = syscall.Errno(1314)
			if runtime.GOOS == "windows" && (errors.Is(err, privilegeNotHeld) || errors.Is(err, os.ErrPermission)) {
				t.Skip("Windows symlink permission unavailable")
			}
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join(real, name), filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
		reject(t, link)
		reject(t, filepath.Join(link, "fonts"))
		reject(t, dir)
	})
}

func TestHandoffFontFullBackupAndInventoryOnly(t *testing.T) {
	ctx := t.Context()
	p, _ := buildMultiPageProject(t, 1)
	script, err := HandoffScript(p)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "backup.zip")
	opts := HandoffOptions{Kind: "backup", Extras: HandoffExtras{
		Script: script, QA: []byte(`{"open":0,"total":1}`),
		Series: []byte(`{"version":1,"id":"aaaa1111-bbbb-4ccc-8ddd-eeeeeeeeeeee","title":"Demo","source":"Japanese","target":"Vietnamese","direction":"rtl","glossary":"","typography":"","notes":"","summary":"","characters":[]}`),
		Fonts:  []byte(`[{"family":"Mali","state":"loaded","source":"bundled"}]`),
	}, LoadAsset: func(context.Context, string) ([]byte, error) {
		t.Fatal("inventory triggered resource access")
		return nil, ErrInvalidHandoff
	}}
	if _, err := WriteHandoffAtomic(ctx, path, p, opts); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadHandoff(ctx, path, opts.LoadAsset); err != nil {
		t.Fatal(err)
	}
	opts.AssetNames = HandoffFontNames([]string{"Mali", "Patrick Hand", "Baloo 2", "Be Vietnam Pro"})
	opts.LoadAsset = BundledHandoffFonts(handoffFontDir(t, "../../src/assets/fonts"))
	m, err := WriteHandoffAtomic(ctx, path, p, opts)
	if err != nil {
		t.Fatal(err)
	}
	if len(m.Records) != 30 {
		t.Fatal(len(m.Records))
	}
	if _, err := ReadHandoff(ctx, path, opts.LoadAsset); err != nil {
		t.Fatal(err)
	}
	z, err := zip.OpenReader(path)
	if err != nil {
		t.Fatal(err)
	}
	defer z.Close()
	if len(z.File) != 31 || len(z.File) > handoffMaxEntries {
		t.Fatal(len(z.File))
	}
	manifest := z.File[len(z.File)-1]
	if manifest.Name != HandoffManifestName || manifest.UncompressedSize64 > HandoffManifestLimit {
		t.Fatal("invalid manifest")
	}
	t.Logf("entries=%d/%d manifest=%d/%d", len(z.File), handoffMaxEntries, manifest.UncompressedSize64, HandoffManifestLimit)
}
