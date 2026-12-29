package appcore

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

// Serialize read/compare/save/publication across controllers using the same local file.
var providerSettingsMu sync.Mutex

func (c *Controller) ProviderSettings() (provider.SelectionSettings, error) {
	cfg, _, err := c.readProviderSettings()
	return cfg, err
}

func (c *Controller) readProviderSettings() (provider.SelectionSettings, bool, error) {
	empty := provider.SelectionSettings{Version: provider.SelectionVersion, Profiles: []provider.SelectionProfile{}}
	if !filepath.IsAbs(c.UserDataDir) || strings.HasPrefix(c.UserDataDir, `\\`) || strings.HasPrefix(c.UserDataDir, "//") {
		return provider.SelectionSettings{}, false, provider.ErrSelectionUnsafe
	}
	if _, err := os.Lstat(c.UserDataDir); errors.Is(err, os.ErrNotExist) {
		return empty, false, nil
	}
	settings, err := provider.NewSelectionStore(c.UserDataDir).Load()
	if errors.Is(err, provider.ErrSelectionMissing) {
		return empty, false, nil
	}
	return settings, true, err
}

func (c *Controller) PreviewProviderCatalog() ([]provider.SelectionCatalogEntry, error) {
	return provider.NewSelectionStore(c.UserDataDir).ReadElectronCatalog()
}

// A missing file is first launch. An unreadable file must never route work
// to a default provider. Keep unsupported selections visible for repair.
func (c *Controller) restoreProviderSettings() {
	cfg, exists, err := c.readProviderSettings()
	p, ok := cfg.Active()
	if err == nil && !exists {
		return
	}
	if !ok {
		p = provider.SelectionProfile{}
	}
	c.publishProvider(p)
}

func (c *Controller) publishProvider(p provider.SelectionProfile) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.aiCfg.Provider, c.aiCfg.Model, c.aiCfg.Effort = p.Provider, p.Model, p.Effort
	// Fixed providers ignore Endpoint. Keep the previous custom base URL in
	// memory for the next edit without putting it into a fixed profile.
	if p.Provider == provider.ProviderOpenAI {
		c.aiCfg.Endpoint = p.Endpoint
	}
}

func providerRunError(cfg AIConfig) error {
	if cfg.Provider == "" {
		return provider.ErrSelectionInvalid
	}
	if cfg.Provider == provider.ProviderChatGPT {
		return provider.ErrInvalidOperation
	}
	if cfg.Provider == provider.ProviderOpenAI {
		if strings.TrimSpace(cfg.Model) == "" || len(cfg.Model) > provider.SelectionModelLimit {
			return provider.ErrInvalidModel
		}
		_, err := provider.CanonicalizeEndpoint(cfg.Endpoint)
		return err
	}
	if !provider.ResolveModelCapabilities(cfg.Provider, cfg.Model).Known {
		return provider.ErrInvalidModel
	}
	return nil
}

// SaveProviderSettings accepts a detached draft and its original snapshot.
// Cancellation can stop admission; after the commit starts disk and live state
// must agree even if the dialog has already been dismissed.
func (c *Controller) SaveProviderSettings(ctx context.Context, base, next provider.SelectionSettings) error {
	if err := next.Validate(); err != nil {
		return err
	}
	p, ok := next.Active()
	if !ok {
		return provider.ErrSelectionInvalid
	}
	providerSettingsMu.Lock()
	defer providerSettingsMu.Unlock()
	current, err := c.ProviderSettings()
	if err != nil {
		return err
	}
	if current.Version != base.Version || current.ActiveID != base.ActiveID || !slices.Equal(current.Profiles, base.Profiles) {
		return provider.ErrSelectionChanged
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := os.MkdirAll(c.UserDataDir, 0700); err != nil {
		return provider.ErrSelectionWrite
	}
	if err := provider.NewSelectionStore(c.UserDataDir).Save(next); err != nil {
		return err
	}
	c.publishProvider(p)
	return nil
}

// Keep credential scope derivation and all vault operations outside Gio.
func credentialScope(p provider.SelectionProfile) (string, error) {
	if p.Status() == provider.SelectionInvalid {
		return "", provider.ErrSelectionInvalid
	}
	switch p.Provider {
	case provider.ProviderGemini, provider.ProviderAnthropic:
		return string(p.Provider), nil
	case provider.ProviderOpenAI:
		ep, err := provider.CanonicalizeEndpoint(p.Endpoint)
		return ep.Scope, err
	default:
		return "", provider.ErrInvalidOperation
	}
}

func (c *Controller) ProviderHasKey(p provider.SelectionProfile) (bool, error) {
	scope, err := credentialScope(p)
	if err != nil {
		return false, err
	}
	if c.Vault == nil {
		return false, provider.ErrKeyringUnavailable
	}
	status := c.Vault.Status(scope)
	if !status.Available {
		return false, provider.ErrKeyringUnavailable
	}
	return status.HasSecret, nil
}

func (c *Controller) StoreProviderKey(p provider.SelectionProfile, key string) error {
	scope, err := credentialScope(p)
	if err != nil {
		return err
	}
	if c.Vault == nil || len(key) > 4096 || strings.TrimSpace(key) == "" || strings.ContainsAny(key, "\r\n") {
		return provider.ErrCredentialMissing
	}
	if c.Vault.Save(scope, strings.TrimSpace(key)) != nil {
		return provider.ErrKeyringUnavailable
	}
	return nil
}
