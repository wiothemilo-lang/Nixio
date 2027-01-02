package provider

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

func fixtureSelection() SelectionSettings {
	return SelectionSettings{Version: SelectionVersion, ActiveID: "local", Profiles: []SelectionProfile{
		{ID: "local", Name: "Máy riêng", Provider: ProviderOpenAI, Endpoint: "http://localhost:11434/v1", Model: "custom/model:42", Effort: "high"},
		{ID: "fixed", Name: "日本語", Provider: ProviderGemini, Model: "gemini-3.1-flash-lite", Effort: "medium"},
	}}
}
func selectionFixtureFile(t *testing.T, dir, name, raw string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(raw), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}
func assertSelectionFile(t *testing.T, path, want string) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil || string(raw) != want {
		t.Error("original file changed")
	}
}
func TestSelectionStoreRoundTripAndNoAutoImport(t *testing.T) {
	dir := t.TempDir()
	s := NewSelectionStore(dir)
	old := selectionFixtureFile(t, dir, electronFile, "invalid")
	if _, err := s.Load(); !errors.Is(err, ErrSelectionMissing) {
		t.Fatalf("first run: %v", err)
	}
	cfg := fixtureSelection()
	if err := s.Save(cfg); err != nil {
		t.Fatal(err)
	}
	got, err := s.Load()
	if err != nil || !reflect.DeepEqual(got, cfg) {
		t.Fatalf("round trip: %v", err)
	}
	got.Profiles[0].Model = "edited"
	again, err := s.Load()
	if err != nil || !reflect.DeepEqual(again, cfg) {
		t.Fatal("load shares mutable data")
	}
	assertSelectionFile(t, old, "invalid")
}
func TestSelectionStoreRefusesOverwriteOfUnrecognizedDocuments(t *testing.T) {
	const valid = `{"version":1,"activeId":"","profiles":[]}`
	for _, tc := range []struct {
		name, raw string
		want      error
	}{
		{"future", `{"version":2,"profiles":[]}`, ErrSelectionVersion},
		{"truncated", `{"version":`, ErrSelectionInvalid},
		{"extra", valid + `{}`, ErrSelectionInvalid},
		{"unknown", `{"version":1,"profiles":[],"activeId":"","next":true}`, ErrSelectionInvalid},
		{"duplicate", `{"version":2,"version":1,"profiles":[],"activeId":""}`, ErrSelectionInvalid},
		{"case", `{"Version":1,"activeId":"","profiles":[]}`, ErrSelectionInvalid},
		{"nested", `{"version":1,"activeId":"x","profiles":[{"id":"x","name":"A","provider":"gemini","model":"old","key":"dummy"}]}`, ErrSelectionInvalid},
		{"null", `{"version":1,"activeId":null,"profiles":[]}`, ErrSelectionInvalid},
		{"too-big", strings.Repeat(" ", selectionBytes+1), ErrSelectionLimit},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			s := NewSelectionStore(dir)
			path := selectionFixtureFile(t, dir, selectionFile, tc.raw)
			if cfg, err := s.Load(); !errors.Is(err, tc.want) || len(cfg.Profiles) > 0 {
				t.Errorf("load: %v", err)
			}
			if err := s.Save(fixtureSelection()); !errors.Is(err, tc.want) {
				t.Errorf("save: %v", err)
			}
			assertSelectionFile(t, path, tc.raw)
		})
	}
}
func TestSelectionStoreRejectsUnsafeFieldsBeforeWrite(t *testing.T) {
	dir := t.TempDir()
	s := NewSelectionStore(dir)
	base := fixtureSelection()
	if err := s.Save(base); err != nil {
		t.Fatal(err)
	}
	for _, edit := range []func(*SelectionProfile){
		func(p *SelectionProfile) { p.ID = "fixed" }, func(p *SelectionProfile) { p.Name = "日本語" }, func(p *SelectionProfile) { p.Name = strings.Repeat("字", 49) },
		func(p *SelectionProfile) { p.Model = "sk-test-secret" }, func(p *SelectionProfile) { p.Name = "Bearer private-fixture" }, func(p *SelectionProfile) { p.ID = "x/../y" },
		func(p *SelectionProfile) { p.Provider = "other" }, func(p *SelectionProfile) { p.Provider = ProviderGemini }, func(p *SelectionProfile) { p.Effort = "extreme" },
		func(p *SelectionProfile) { p.Endpoint = "https://example.org/v1?token=private" }, func(p *SelectionProfile) { p.Endpoint = "https://user:pass@example.org/v1" },
		func(p *SelectionProfile) { p.Endpoint = "http://example.org/v1" }, func(p *SelectionProfile) { p.Endpoint = "https://example.org/v1/sk-test-secret" },
	} {
		cfg := fixtureSelection()
		edit(&cfg.Profiles[0])
		if err := s.Save(cfg); !errors.Is(err, ErrSelectionInvalid) {
			t.Errorf("unsafe field accepted or leaked: %v", err)
		}
	}
	if got, err := s.Load(); err != nil || !reflect.DeepEqual(got, base) {
		t.Error("invalid edit replaced valid selection")
	}
}

func TestSelectionStoreStatusesAndBoundaries(t *testing.T) {
	cfg := fixtureSelection()
	active, ok := cfg.Active()
	if !ok || active.Model != "custom/model:42" || active.Status() != SelectionUnknownModel || cfg.Profiles[1].Status() != SelectionReady {
		t.Fatal("selection silently changed")
	}
	active.Model = "llama3.2"
	if active.Status() != SelectionUnsupportedEffort || active.Effort != "high" {
		t.Fatal("unsupported effort lost")
	}
	active.Endpoint = ""
	active.Provider = ProviderChatGPT
	active.Model = "gpt-5-mini"
	if active.Status() != SelectionUnsupportedAgent {
		t.Fatal("raw Responses presented as an agent")
	}
	active.Provider = ProviderGemini
	active.Model = "legacy/retired"
	if active.Status() != SelectionUnknownModel {
		t.Fatal("legacy fixed model was substituted")
	}
	cfg.ActiveID = "gone"
	if _, ok := cfg.Active(); ok || cfg.Validate() != ErrSelectionInvalid {
		t.Fatal("missing active profile fell back")
	}
	cfg.ActiveID = ""
	cfg.Profiles = []SelectionProfile{}
	for i := range SelectionProfileLimit {
		p := active
		p.ID = strings.Repeat("a", SelectionIDLimit-1) + string(rune('a'+i))
		p.Name = strings.Repeat("字", SelectionNameLimit-1) + string(rune('a'+i))
		p.Model = strings.Repeat("m", SelectionModelLimit)
		cfg.Profiles = append(cfg.Profiles, p)
	}
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	cfg.Profiles = append(cfg.Profiles, active)
	if cfg.Validate() != ErrSelectionLimit {
		t.Fatal("profile limit")
	}
}

func TestSelectionStoreAtomicFailureReadOnlyAndPermissions(t *testing.T) {
	dir := t.TempDir()
	s := NewSelectionStore(dir)
	cfg := fixtureSelection()
	if err := s.Save(cfg); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, selectionFile)
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ActiveID = "fixed"
	err = s.save(cfg, func(tmp, dest string) error {
		if filepath.Dir(tmp) != dir || dest != path {
			t.Error("not a same-directory replacement")
		}
		info, err := os.Stat(tmp)
		if err != nil || runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0 {
			t.Error("temporary permissions")
		}
		assertSelectionFile(t, path, string(before))
		return &os.PathError{Op: "rename", Path: tmp, Err: os.ErrPermission}
	})
	if err != ErrSelectionWrite || strings.Contains(err.Error(), dir) {
		t.Fatalf("unsafe error: %v", err)
	}
	assertSelectionFile(t, path, string(before))
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 {
		t.Fatal("temporary file retained")
	}
	if err := os.Chmod(path, 0400); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chmod(path, 0600); err != nil {
			t.Error(err)
		}
	})
	if err := s.Save(cfg); err != ErrSelectionWrite {
		t.Errorf("read-only save: %v", err)
	}
	assertSelectionFile(t, path, string(before))
	if err := os.Chmod(path, 0600); err != nil {
		t.Fatal(err)
	}
	if err := s.Save(cfg); err != nil {
		t.Fatal(err)
	}
	got, err := s.Load()
	if err != nil || !reflect.DeepEqual(got, cfg) {
		t.Fatal("successful atomic replacement failed")
	}
}

func TestSelectionStoreRejectsUnsafeDestination(t *testing.T) {
	if err := NewSelectionStore("").Save(fixtureSelection()); err != ErrSelectionUnsafe {
		t.Fatalf("empty root: %v", err)
	}
	dir := t.TempDir()
	s := NewSelectionStore(dir)
	if err := os.Mkdir(filepath.Join(dir, selectionFile), 0700); err != nil {
		t.Fatal(err)
	}
	if err := s.Save(fixtureSelection()); err != ErrSelectionUnsafe {
		t.Fatalf("directory destination: %v", err)
	}
	if _, err := s.Load(); err != ErrSelectionUnsafe {
		t.Fatalf("directory load: %v", err)
	}
}

func TestSelectionStoreRejectsSymlinks(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	target := selectionFixtureFile(t, outside, "target", `{"version":1,"activeId":"","profiles":[]}`)
	for _, name := range []string{selectionFile, electronFile} {
		if err := os.Symlink(target, filepath.Join(dir, name)); err != nil {
			if runtime.GOOS == "windows" {
				t.Skip("Windows symlink creation unavailable for this account")
			}
			t.Fatal(err)
		}
	}
	s := NewSelectionStore(dir)
	if _, err := s.Load(); err != ErrSelectionUnsafe {
		t.Errorf("link read: %v", err)
	}
	if err := s.Save(fixtureSelection()); err != ErrSelectionUnsafe {
		t.Errorf("link write: %v", err)
	}
	if _, err := s.ReadElectronCatalog(); err != ErrSelectionUnsafe {
		t.Errorf("link import: %v", err)
	}
	link := filepath.Join(dir, "linked-dir")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	if err := NewSelectionStore(link).Save(fixtureSelection()); err != ErrSelectionUnsafe {
		t.Errorf("linked directory: %v", err)
	}
	assertSelectionFile(t, target, `{"version":1,"activeId":"","profiles":[]}`)
}

func TestSelectionStoreExplicitElectronPreviewNeverWrites(t *testing.T) {
	dir := t.TempDir()
	s := NewSelectionStore(dir)
	const raw = `{"version":1,"providers":[{"id":"local","label":"Local","type":"openai","baseUrl":"http://localhost:11434/v1","models":["qwen2.5:7b",{"id":"old"},{"name":"alias"},{"model":"another"},"old"],"defaultModel":"old"},{"id":"gemini","label":"Gemini","type":"gemini","models":["gemini-3.1-flash-lite"]},{"id":"lmstudio","label":"LM Studio (localhost)","type":"openai","baseUrl":"http://localhost:1234/v1","models":[]}]}`
	path := selectionFixtureFile(t, dir, electronFile, raw)
	cat, err := s.ReadElectronCatalog()
	if err != nil || len(cat) != 3 || cat[0].DefaultModel != "old" || !reflect.DeepEqual(cat[0].Models, []string{"qwen2.5:7b", "old", "alias", "another"}) || cat[1].DefaultModel != "" || len(cat[2].Models) != 0 {
		t.Fatalf("preview: %v", err)
	}
	if _, err := s.Load(); err != ErrSelectionMissing {
		t.Fatal("import saved native selection")
	}
	assertSelectionFile(t, path, raw)
	for _, invalid := range []string{
		strings.Replace(raw, `"version":1`, `"version":2`, 1), strings.Replace(raw, `"id":"old"`, `"id":"old","apiKey":"private-fixture"`, 1),
		strings.Replace(raw, "http://localhost:11434/v1", "https://example.org/v1?token=private-fixture", 1), strings.Replace(raw, `"old"`, `"sk-private-fixture"`, 1),
		strings.Replace(raw, `"gemini","models"`, `"unknown","models"`, 1), strings.Replace(raw, `"defaultModel":"old"`, `"defaultModel":"unlisted"`, 1),
		`{"provider":{"custom":{"options":{"apiKey":"private-fixture"}}}}`, strings.Repeat("x", selectionBytes+1),
	} {
		selectionFixtureFile(t, dir, electronFile, invalid)
		if got, err := s.ReadElectronCatalog(); err == nil || got != nil || strings.Contains(err.Error(), "private-fixture") {
			t.Errorf("unsafe or partial import: %v", err)
		}
		assertSelectionFile(t, path, invalid)
	}
}

func TestSelectionStoreProtectsCredentialScopesAndMalformedUnicode(t *testing.T) {
	for _, endpoint := range []string{"https://example.org:99999/v1", "https://example.org/v1?", "https://example.org/v1#", "https://example.org/v1/%3Fkey", "https://example.org/token/private-fixture", "https://example.org/api-key/private-fixture"} {
		cfg := fixtureSelection()
		cfg.Profiles[0].Endpoint = endpoint
		if cfg.Validate() != ErrSelectionInvalid {
			t.Error("accepted unsafe endpoint")
		}
	}
	dir := t.TempDir()
	s := NewSelectionStore(dir)
	raw := `{"version":1,"activeId":"x","profiles":[{"id":"x","name":"A","model":"old\ud800","provider":"gemini"}]}`
	path := selectionFixtureFile(t, dir, selectionFile, raw)
	if _, err := s.Load(); err != ErrSelectionInvalid {
		t.Error("silently repaired a damaged model ID")
	}
	if err := s.Save(fixtureSelection()); err != ErrSelectionInvalid {
		t.Error("overwrote damaged model ID")
	}
	assertSelectionFile(t, path, raw)
}

func TestSelectionStoreElectronLimitsNeverTruncate(t *testing.T) {
	dir := t.TempDir()
	s := NewSelectionStore(dir)
	const entry = `{"id":"local","label":"Local","type":"openai","baseUrl":"http://localhost:11434/v1","models":["model"]}`
	for _, providers := range []string{strings.Repeat(entry+",", electronProviderLimit) + entry, strings.Replace(entry, `"model"`, strings.Repeat(`"old",`, electronModelLimit)+`"model"`, 1)} {
		selectionFixtureFile(t, dir, electronFile, `{"version":1,"providers":[`+providers+`]}`)
		if got, err := s.ReadElectronCatalog(); err != ErrSelectionLimit || got != nil {
			t.Fatalf("expected bounded import refusal: %v", err)
		}
	}
}
