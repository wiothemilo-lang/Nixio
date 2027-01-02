package ui

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"gioui.org/io/key"
	"github.com/wiothemilo-lang/Nixio/internal/i18n"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

func TestProviderSettingsLoadsAfterCanceledDialogDrains(t *testing.T) {
	for _, reopen := range []bool{false, true} {
		t.Run(fmt.Sprintf("reopen_pending_%t", reopen), func(t *testing.T) {
			j := newGioJourney(t, Config{DisableAI: true, Locale: i18n.LocaleEN, Vault: provider.NewMemoryVault(true)})
			ws := j.ws
			before := ws.ctrl.AIConfig()
			started, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			unblock := func() { once.Do(func() { close(release) }) }
			t.Cleanup(unblock)
			published := false
			startDialogTask(ws, func(ctx context.Context) (struct{}, error) {
				close(started)
				<-release
				return struct{}{}, ctx.Err()
			}, func(struct{}, error) { published = true })
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("dialog worker did not start")
			}
			oldTask := ws.dialogTask
			ws.dismissModal()
			ws.openProviderDialog()
			first := ws.providerSettings
			j.frame()
			if ws.dialogTask != oldTask || first.loaded {
				t.Fatal("initialization overlapped a canceled task that is still running")
			}
			if reopen {
				j.press(key.NameEscape, 0)
				ws.openProviderDialog()
				j.frame()
			}
			current := ws.providerSettings
			unblock()
			finishF06(t, j)
			finishF06(t, j)
			if current == nil || ws.providerSettings != current || !current.loaded || current.failed || current.message != "" || current.key == nil {
				t.Fatalf("settings did not initialize after the canceled task drained: %s", j.text())
			}
			if published || reopen && first.loaded || ws.ctrl.AIConfig() != before {
				t.Fatal("a canceled dialog published stale state or changed the live selection")
			}
		})
	}
}

func TestProviderSettingsReopenDiscardsCompletedInitialization(t *testing.T) {
	dir := t.TempDir()
	p := provider.SelectionProfile{ID: "first", Name: "First", Provider: provider.ProviderGemini, Model: "gemini-3.5-flash"}
	cfg := provider.SelectionSettings{Version: provider.SelectionVersion, ActiveID: p.ID, Profiles: []provider.SelectionProfile{p}}
	store := provider.NewSelectionStore(dir)
	if err := store.Save(cfg); err != nil {
		t.Fatal(err)
	}
	j := newGioJourney(t, Config{DisableAI: true, UserDataDir: dir, Locale: i18n.LocaleEN, Vault: provider.NewMemoryVault(true)})
	ws := j.ws
	ws.openProviderDialog()
	old := ws.providerSettings
	task := ws.dialogTask
	if task == nil {
		t.Fatal("initialization was not scheduled")
	}
	// Hold the terminal result until Escape has retired the owning dialog.
	select {
	case err := <-task.done:
		if err != nil {
			t.Fatalf("initialization failed: %v", err)
		}
		ready := make(chan error, 1)
		ready <- err
		close(ready)
		task.done = ready
	case <-time.After(5 * time.Second):
		t.Fatal("initialization did not finish")
	}
	ws.dismissModal()
	p.ID, p.Name = "second", "Second"
	cfg.ActiveID, cfg.Profiles[0] = p.ID, p
	if err := store.Save(cfg); err != nil {
		t.Fatal(err)
	}
	ws.openProviderDialog()
	current := ws.providerSettings
	j.frame()
	finishF06(t, j)
	if old.loaded || old.key != nil || current == old || !current.loaded || current.failed || current.profile() != p {
		t.Fatalf("reopened settings published a stale result or failed to load the new snapshot: %s", j.text())
	}
}

func TestProviderSettingsReadFailureDoesNotRetryAutomatically(t *testing.T) {
	dir := t.TempDir()
	j := newGioJourney(t, Config{DisableAI: true, UserDataDir: dir, Locale: i18n.LocaleEN, Vault: provider.NewMemoryVault(true)})
	store := provider.NewSelectionStore(dir)
	if err := store.Save(provider.SelectionSettings{Version: provider.SelectionVersion, Profiles: []provider.SelectionProfile{}}); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "native-provider-selection.json")
	valid, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("invalid JSON"), 0600); err != nil {
		t.Fatal(err)
	}
	j.ws.openProviderDialog()
	j.frame()
	finishF06(t, j)
	m := j.ws.providerSettings
	if m.loaded || !m.failed || m.message != j.ws.t("provider.read") {
		t.Fatalf("permanent read failure was not explained: %s", j.text())
	}
	if err := os.WriteFile(path, valid, 0600); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		j.frame()
		if j.ws.dialogTask != nil || m.loaded || !m.failed || m.message != j.ws.t("provider.read") {
			t.Fatal("permanent initialization failure triggered an automatic retry")
		}
	}
	j.press(key.NameEscape, 0)
	j.ws.openProviderDialog()
	j.frame()
	finishF06(t, j)
	if !j.ws.providerSettings.loaded || j.ws.providerSettings.failed {
		t.Fatal("explicit reopening did not retry initialization")
	}
}

func TestProviderSettingsCancelAndExplainUnsupportedSelection(t *testing.T) {
	for _, loc := range i18n.SupportedLocales {
		t.Run(string(loc), func(t *testing.T) {
			j := newGioJourney(t, Config{Locale: loc, LoadSample: true, Vault: provider.NewMemoryVault(true)})
			j.scale = 1.25
			ws := j.ws
			before := ws.ctrl.AIConfig()
			j.press("K", key.ModShortcut)
			ws.paletteEditor.SetText("ai.settings")
			j.frame()
			j.click(t, ws.t("provider.title"))
			j.waitDialog(t)
			if ws.providerSettings == nil || !ws.providerSettings.loaded {
				t.Fatal("settings did not load")
			}
			ws.providerSettings.model.SetText("old-unlisted-model")
			j.frame()
			if !strings.Contains(j.text(), ws.t("provider.unknown_model")) {
				t.Fatal("no compatibility warning")
			}
			j.press(key.NameEscape, 0)
			if ws.hasModal() || ws.ctrl.AIConfig() != before {
				t.Fatal("cancel changed active configuration")
			}
			cfg := before
			cfg.Model = "old-unlisted-model"
			ws.ctrl.SetAIConfig(cfg)
			ws.chatEditor.SetText("Inspect")
			ws.actionSendChatAsync()
			if ws.statusMsg != ws.t("provider.unknown_model") || ws.ctrl.AIConfig() != cfg || ws.ctrl.ActiveRunID() != "" {
				t.Fatalf("unsupported selection was sent, silently replaced or unexplained: %q", ws.statusMsg)
			}
		})
	}
}

func TestProviderSettingsDockNeverCyclesLive(t *testing.T) {
	j := newGioJourney(t, Config{Locale: i18n.LocaleEN, LoadSample: true, Vault: provider.NewMemoryVault(true)})
	j.ws.showChat = true
	j.frame()
	before := j.ws.ctrl.AIConfig()
	j.ws.btnProvider.Click()
	j.frame()
	if !j.ws.hasModal() || j.ws.ctrl.AIConfig() != before {
		t.Fatal("opening settings cycled the live provider or failed to open a modal")
	}
}

func TestAgentDockBoundsFailedSubmissionsAndPendingDisplayLines(t *testing.T) {
	j := newGioJourney(t, Config{Locale: i18n.LocaleEN, Vault: provider.NewMemoryVault(true)})
	ws := j.ws
	for i := range 150 {
		ws.chatEditor.SetText("Please inspect")
		ws.actionSendChatAsync()
		ws.pushAsyncChatLine(ws.ctrl.ActiveRunID(), fmt.Sprint(i), "", "")
	}
	if len(ws.chatLog) > 120 || len(ws.pendingChatLines) > 120 || ws.chatEditor.Text() != "Please inspect" {
		t.Fatalf("after refused admission: log=%d queued=%d request kept=%v", len(ws.chatLog), len(ws.pendingChatLines), ws.chatEditor.Len() != 0)
	}
	ws.drainAsyncEvents()
	if len(ws.chatLog) != 120 || ws.chatLog[0] != "30" || ws.chatLog[119] != "149" || ws.pendingChatLines != nil {
		t.Fatal("queue was not drained in order")
	}
	for range 25 {
		ws.pushAsyncChatLine(ws.ctrl.ActiveRunID(), strings.Repeat("猫", 30000), "", "")
	}
	ws.drainAsyncEvents()
	if len(ws.chatLog) != 16 || !strings.HasSuffix(ws.chatLog[0], "…") || len(strings.Join(ws.chatLog, "")) > 1<<20 {
		t.Fatal("large display lines exceeded their byte budget")
	}
	if len(strings.Join(ws.chatLog, "\n")) != chatByteLimit-1 {
		t.Fatal("the transcript should keep all complete lines that fit")
	}
	for _, line := range ws.chatLog {
		if line != strings.Repeat("猫", 21844)+"…" {
			t.Fatal("a truncated line split a UTF-8 sequence or lost its suffix")
		}
	}
	if _, err := ws.ctrl.OpenSample(BuildOfflineSampleProject(), true); err != nil {
		t.Fatal(err)
	}
	ws.pushAsyncChatLine("retired-run", "foreign answer", "stale", "")
	ws.drainAsyncEvents()
	if len(ws.chatLog) != 0 || ws.statusMsg == "stale" {
		t.Fatal("another chapter received a prior chat transcript or delayed reply")
	}
}

func settleProvider(t *testing.T, j *gioJourney) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for j.ws.dialogTask != nil {
		if time.Now().After(deadline) {
			t.Fatal("provider dialog task timed out")
		}
		j.frame()
	}
	j.frame()
}

func TestProviderSettingsPreviewDraftSaveAndSend(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var b map[string]any
		if json.NewDecoder(r.Body).Decode(&b) != nil || b["model"] != "local/custom:7b" || r.URL.Path != "/local/v1/chat/completions" || b["reasoning_effort"] != nil {
			t.Error("wrong custom request")
		}
		calls.Add(1)
		fmt.Fprint(w, `{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"OK"}}]}`)
	}))
	defer srv.Close()
	dir := t.TempDir()
	raw := fmt.Sprintf(`{"version":1,"providers":[{"id":"local","label":"Local","type":"openai","baseUrl":%q,"models":["local/custom:7b"]}]}`, srv.URL+"/local/v1")
	catalog := filepath.Join(dir, "model-config.json")
	if err := os.WriteFile(catalog, []byte(raw), 0600); err != nil {
		t.Fatal(err)
	}
	j := newGioJourney(t, Config{UserDataDir: dir, Locale: i18n.LocaleEN, LoadSample: true, Vault: provider.NewMemoryVault(true)})
	j.ws.showChat = true
	j.frame()
	before := j.ws.ctrl.AIConfig()
	j.click(t, j.ws.t("provider.title"))
	settleProvider(t, j)
	m := j.ws.providerSettings
	if m == nil || !m.loaded || len(m.choices) != 0 {
		t.Fatal("unexpected initial draft")
	}
	j.click(t, j.ws.t("provider.preview"))
	settleProvider(t, j)
	if len(m.choices) != 1 || m.profile().Provider != before.Provider {
		t.Fatal("preview modified draft or failed")
	}
	j.click(t, j.ws.t("provider.use"))
	if m.profile().Model != "local/custom:7b" || before != j.ws.ctrl.AIConfig() {
		t.Fatal("draft changed live selection")
	}
	if _, err := os.Stat(filepath.Join(dir, "native-provider-selection.json")); !os.IsNotExist(err) {
		t.Fatal("premature write")
	}
	j.click(t, j.ws.t("provider.apply"))
	settleProvider(t, j)
	cfg := j.ws.ctrl.AIConfig()
	if j.ws.providerSettings != nil || cfg.Model != "local/custom:7b" || cfg.Provider != provider.ProviderOpenAI || cfg.Endpoint != srv.URL+"/local/v1" {
		t.Fatal("selection did not commit")
	}
	if data, err := os.ReadFile(catalog); err != nil || string(data) != raw {
		t.Fatal("Electron catalog modified")
	}
	if _, err := j.ws.ctrl.SendAIMessage(t.Context(), "Inspect", ""); err != nil || calls.Load() != 1 {
		t.Fatalf("send: %v calls=%d", err, calls.Load())
	}
}

func TestProviderSettingsProviderRoundTripKeepsDraft(t *testing.T) {
	dir := t.TempDir()
	p := provider.SelectionProfile{ID: "p", Name: "Local", Provider: provider.ProviderOpenAI, Endpoint: "http://localhost:1234/base/v1", Model: "gpt-5-mini", Effort: "medium"}
	settings := provider.SelectionSettings{Version: provider.SelectionVersion, ActiveID: p.ID, Profiles: []provider.SelectionProfile{p}}
	if err := provider.NewSelectionStore(dir).Save(settings); err != nil {
		t.Fatal(err)
	}
	j := newGioJourney(t, Config{UserDataDir: dir, Locale: i18n.LocaleEN, LoadSample: true, Vault: provider.NewMemoryVault(true)})
	j.ws.showChat = true
	j.frame()
	before := j.ws.ctrl.AIConfig()
	j.click(t, j.ws.t("provider.title"))
	settleProvider(t, j)
	m := j.ws.providerSettings
	m.key.SetText("fake-secret-never-carried")
	for range provider.ProviderCatalog {
		j.click(t, j.ws.t("provider.switch")+string(m.profile().Provider))
	}
	if m.profile() != p || m.key.Len() != 0 || j.ws.ctrl.AIConfig() != before {
		t.Fatal("switching provider lost settings, retained the key, or changed live configuration")
	}
}
