package appcore

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

func TestProviderSettingsRestoredOnWire(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Model  string
			Effort string `json:"reasoning_effort"`
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil || r.URL.Path != "/custom/v1/chat/completions" || body.Model != "gpt-5-mini" || body.Effort != "medium" {
			t.Error("selection lost on wire")
		}
		calls.Add(1)
		fmt.Fprint(w, `{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"OK"}}]}`)
	}))
	defer srv.Close()
	dir := t.TempDir()
	p := provider.SelectionProfile{ID: "p", Name: "Local", Provider: provider.ProviderOpenAI, Endpoint: srv.URL + "/custom/v1", Model: "gpt-5-mini", Effort: "medium"}
	if err := provider.NewSelectionStore(dir).Save(provider.SelectionSettings{Version: provider.SelectionVersion, ActiveID: p.ID, Profiles: []provider.SelectionProfile{p}}); err != nil {
		t.Fatal(err)
	}
	c := NewController(Options{UserDataDir: dir, Vault: provider.NewMemoryVault(true)})
	defer c.Shutdown()
	if cfg := c.AIConfig(); cfg.Provider != p.Provider || cfg.Endpoint != p.Endpoint || cfg.Model != p.Model || cfg.Effort != p.Effort {
		t.Fatal("startup ignored saved provider")
	}
	if _, err := c.OpenNewProject(makeTestChapter(t, "11111111-1111-4111-8111-111111111111", "ch1", "Hello"), true); err != nil {
		t.Fatal(err)
	}
	if _, err := c.SendAIMessage(t.Context(), "Inspect", " "); err != nil || calls.Load() != 1 {
		t.Fatalf("send: %v calls=%d", err, calls.Load())
	}
}

func TestProviderSettingsCommitFailureAndVaultScope(t *testing.T) {
	dir := t.TempDir()
	c := NewController(Options{UserDataDir: dir, Vault: provider.NewMemoryVault(true)})
	defer c.Shutdown()
	base, err := c.ProviderSettings()
	if err != nil {
		t.Fatal(err)
	}
	p := provider.SelectionProfile{ID: "p", Name: "Local", Provider: provider.ProviderOpenAI, Endpoint: "http://localhost:11434/v1", Model: "custom:7b"}
	next := provider.SelectionSettings{Version: provider.SelectionVersion, ActiveID: p.ID, Profiles: []provider.SelectionProfile{p}}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if !errors.Is(c.SaveProviderSettings(ctx, base, next), context.Canceled) {
		t.Fatal("canceled save accepted")
	}
	if err := c.SaveProviderSettings(t.Context(), base, next); err != nil {
		t.Fatal(err)
	}
	before := c.AIConfig()
	other := p
	other.Endpoint = "http://localhost:1234/v1"
	changed := next
	changed.Profiles = []provider.SelectionProfile{other}
	if !errors.Is(c.SaveProviderSettings(t.Context(), base, changed), provider.ErrSelectionChanged) {
		t.Fatal("stale draft accepted")
	}
	file := filepath.Join(dir, "native-provider-selection.json")
	if err := os.Chmod(file, 0400); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(file, 0600)
	if !errors.Is(c.SaveProviderSettings(t.Context(), next, changed), provider.ErrSelectionWrite) || c.AIConfig() != before {
		t.Fatal("failed save changed live selection")
	}
	if err := c.StoreProviderKey(p, "fake-test-value"); err != nil {
		t.Fatal(err)
	}
	if ok, err := c.ProviderHasKey(p); !ok || err != nil {
		t.Fatal("missing credential")
	}
	if ok, err := c.ProviderHasKey(other); ok || err != nil {
		t.Fatal("credential crossed endpoints")
	}
	if data, err := os.ReadFile(file); err != nil || strings.Contains(string(data), "fake-test-value") || !strings.Contains(string(data), p.Endpoint) {
		t.Fatal("unexpected persisted settings")
	}
}

func TestProviderSettingsDamagedNeverDefaults(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "native-provider-selection.json"), []byte(`{"version":99}`), 0600); err != nil {
		t.Fatal(err)
	}
	c := NewController(Options{UserDataDir: dir, Vault: provider.NewMemoryVault(true)})
	defer c.Shutdown()
	if c.AIConfig().Provider != "" {
		t.Fatal("damaged settings silently selected a provider")
	}
	if _, err := c.SendAIMessageAsync(context.Background(), "Inspect", ""); !errors.Is(err, provider.ErrSelectionInvalid) {
		t.Fatalf("unsafe send: %v", err)
	}
}

func TestProviderSettingsExplicitEmptyDoesNotSelectDefault(t *testing.T) {
	dir := t.TempDir()
	empty := provider.SelectionSettings{Version: provider.SelectionVersion, Profiles: []provider.SelectionProfile{}}
	if err := provider.NewSelectionStore(dir).Save(empty); err != nil {
		t.Fatal(err)
	}
	c := NewController(Options{UserDataDir: dir, Vault: provider.NewMemoryVault(true)})
	defer c.Shutdown()
	if c.AIConfig().Provider != "" {
		t.Fatal("explicitly empty settings selected a provider")
	}
}
