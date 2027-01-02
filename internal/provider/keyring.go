package provider

import (
	"context"
	"encoding/base64"
	"errors"
	"strings"
	"sync"
	"time"
)

const (
	keyringServiceName = "nixio.provider.secret"
	keyringPayloadB64  = "b64:"
)

// keyringBackend abstracts OS-native credential storage (macOS Keychain, Windows Credential Manager,
// Linux Freedesktop Secret Service). Implementations must never store plaintext files on disk
// and must never pass secret bytes via command-line arguments.
type keyringBackend interface {
	Name() string
	Probe(ctx context.Context) error
	Set(ctx context.Context, account, payload string) error
	Get(ctx context.Context, account string) (string, error)
	Delete(ctx context.Context, account string) error
}

// OSKeyringVault implements SecretVault backed by the operating system's native credential store.
// It caches scope presence booleans (never secret bytes) so high-frequency UI rendering can read Status without I/O.
type OSKeyringVault struct {
	mu      sync.RWMutex
	backend keyringBackend
	present map[string]bool
	probed  bool
	avail   bool
}

// NewOSKeyringVault probes the host OS keyring and returns a ready OSKeyringVault or ErrKeyringUnavailable.
func NewOSKeyringVault() (*OSKeyringVault, error) {
	return NewOSKeyringVaultWithBackend(newPlatformKeyringBackend())
}

// NewOSKeyringVaultWithBackend constructs an OSKeyringVault over a specific backend (used by tests & platform init).
func NewOSKeyringVaultWithBackend(backend keyringBackend) (*OSKeyringVault, error) {
	if backend == nil {
		return nil, ErrKeyringUnavailable
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := backend.Probe(ctx); err != nil {
		return nil, ErrKeyringUnavailable
	}
	return &OSKeyringVault{
		backend: backend,
		present: make(map[string]bool),
		probed:  true,
		avail:   true,
	}, nil
}

// NewDefaultVault returns a native OS keyring vault when available on the host OS,
// or falls back honestly to a session-only MemoryVault (RAM only; never plaintext disk).
func NewDefaultVault() SecretVault {
	if v, err := NewOSKeyringVault(); err == nil {
		return v
	}
	return NewMemoryVault(true)
}

func (v *OSKeyringVault) Available() bool {
	v.mu.RLock()
	defer v.mu.RUnlock()
	return v.avail
}

func (v *OSKeyringVault) Mode() VaultMode {
	if !v.Available() {
		return VaultModeUnavailable
	}
	return VaultModeOSKeyring
}

func (v *OSKeyringVault) BackendName() string {
	if v.backend == nil {
		return "none"
	}
	return v.backend.Name()
}

func (v *OSKeyringVault) Status(scope string) CredentialStatus {
	handle := ScopeHandle(scope)
	v.mu.RLock()
	avail := v.avail
	has, known := v.present[handle]
	v.mu.RUnlock()

	if avail && !known {
		ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
		_, err := v.backend.Get(ctx, handle)
		cancel()
		v.mu.Lock()
		// A concurrent Save or Remove supersedes this probe. A transient
		// backend failure is not evidence that the credential is missing.
		if current, ok := v.present[handle]; ok {
			has = current
		} else if err == nil || errors.Is(err, ErrCredentialMissing) {
			has = err == nil
			v.present[handle] = has
		} else {
			// A failed probe applies to this status read only. Keep the OS
			// backend selected and allow the next check to query it again.
			avail = false
		}
		v.mu.Unlock()
	}

	return CredentialStatus{
		Scope:       scope,
		Handle:      handle,
		HasSecret:   avail && has,
		Available:   avail,
		StorageMode: v.Mode(),
	}
}

func (v *OSKeyringVault) Save(scope, secret string) error {
	if !v.Available() {
		return ErrKeyringUnavailable
	}
	secret = strings.TrimSpace(secret)
	if secret == "" {
		return ErrCredentialMissing
	}
	handle := ScopeHandle(scope)
	encoded := keyringPayloadB64 + base64.StdEncoding.EncodeToString([]byte(secret))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := v.backend.Set(ctx, handle, encoded); err != nil {
		return ErrKeyringUnavailable
	}
	v.mu.Lock()
	v.present[handle] = true
	v.mu.Unlock()
	return nil
}

func (v *OSKeyringVault) Get(scope string) (string, error) {
	if !v.Available() {
		return "", ErrKeyringUnavailable
	}
	handle := ScopeHandle(scope)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	raw, err := v.backend.Get(ctx, handle)
	if err != nil {
		if errors.Is(err, ErrCredentialMissing) {
			v.mu.Lock()
			v.present[handle] = false
			v.mu.Unlock()
			return "", ErrCredentialMissing
		}
		return "", ErrKeyringUnavailable
	}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", ErrCredentialMissing
	}
	if strings.HasPrefix(raw, keyringPayloadB64) {
		dec, derr := base64.StdEncoding.DecodeString(strings.TrimPrefix(raw, keyringPayloadB64))
		if derr != nil || len(dec) == 0 {
			return "", ErrCredentialMissing
		}
		raw = string(dec)
	}
	v.mu.Lock()
	v.present[handle] = true
	v.mu.Unlock()
	return raw, nil
}

func (v *OSKeyringVault) Remove(scope string) error {
	if !v.Available() {
		return ErrKeyringUnavailable
	}
	handle := ScopeHandle(scope)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := v.backend.Delete(ctx, handle); err != nil && !errors.Is(err, ErrCredentialMissing) {
		return ErrKeyringUnavailable
	}
	v.mu.Lock()
	v.present[handle] = false
	v.mu.Unlock()
	return nil
}
