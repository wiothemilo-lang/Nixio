package provider

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const RedactedMarker = "[redacted]"

var (
	ErrInvalidEndpoint    = errors.New("ERR_PROVIDER_ENDPOINT")
	ErrPolicyBlocked      = errors.New("ERR_PROVIDER_POLICY")
	ErrRedirectBlocked    = errors.New("ERR_PROVIDER_REDIRECT")
	ErrKeyringUnavailable = errors.New("ERR_KEYRING_UNAVAILABLE")
	ErrCredentialMissing  = errors.New("ERR_PROVIDER_CREDENTIAL")
)

// LoopbackHosts maps allowed local inference names to pinned literal loopback IPs.
var LoopbackHosts = map[string]string{
	"localhost": "127.0.0.1",
	"127.0.0.1": "127.0.0.1",
	"::1":       "::1",
}

// CanonicalEndpoint holds a validated provider endpoint plus its opaque scope key.
type CanonicalEndpoint struct {
	RawURL     string
	Host       string
	IsLoopback bool
	Scope      string
	Handle     string // 31-char hex hash of scope; safe to expose to UI
}

// CanonicalizeEndpoint validates an OpenAI-compatible base URL:
// HTTPS required for public hosts; HTTP permitted only for loopback literals;
// rejects userinfo, query strings, fragments, and non-public IP literals.
func CanonicalizeEndpoint(raw string) (CanonicalEndpoint, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 512 {
		return CanonicalEndpoint{}, ErrInvalidEndpoint
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return CanonicalEndpoint{}, ErrInvalidEndpoint
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	_, isLoopback := LoopbackHosts[host]

	switch scheme {
	case "https":
		if !isLoopback {
			if ip := net.ParseIP(host); ip != nil && !IsPublicIP(ip) {
				return CanonicalEndpoint{}, ErrPolicyBlocked
			}
		}
	case "http":
		if !isLoopback {
			return CanonicalEndpoint{}, ErrPolicyBlocked
		}
	default:
		return CanonicalEndpoint{}, ErrInvalidEndpoint
	}

	cleanPath := strings.TrimRight(u.EscapedPath(), "/")
	u.Scheme = scheme
	u.Path = cleanPath
	u.RawPath = ""
	canonURL := u.String()
	scope := "openai:" + canonURL
	return CanonicalEndpoint{
		RawURL:     canonURL,
		Host:       host,
		IsLoopback: isLoopback,
		Scope:      scope,
		Handle:     ScopeHandle(scope),
	}, nil
}

// ScopeHandle returns the opaque 31-char hex credential handle exposed to the UI.
func ScopeHandle(scope string) string {
	sum := sha256.Sum256([]byte(scope))
	return hex.EncodeToString(sum[:])[:31]
}

// IsPublicIP returns true only for globally routable unicast IPs (blocking RFC1918, loopback, link-local, metadata, ULA, CGNAT).
func IsPublicIP(ip net.IP) bool {
	if ip == nil {
		return false
	}
	if ip4 := ip.To4(); ip4 != nil {
		if ip4.IsLoopback() || ip4.IsPrivate() || ip4.IsLinkLocalUnicast() || ip4.IsLinkLocalMulticast() ||
			ip4.IsMulticast() || ip4.IsUnspecified() || ip4[0] == 0 {
			return false
		}
		// 100.64.0.0/10 (CGNAT)
		if ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127 {
			return false
		}
		return true
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsMulticast() || ip.IsUnspecified() {
		return false
	}
	return true
}

// NewGuardedHTTPClient creates an http.Client with DNS IP pinning, SSRF blocking, and redirect revalidation.
func NewGuardedHTTPClient(allowLoopback bool, timeout time.Duration) *http.Client {
	// Match the standard library's idle pool bounds without inheriting proxy
	// settings or changing the validated dial path.
	const maxIdleConnections = 100
	const idleTimeout = 90 * time.Second
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	transport := &http.Transport{
		MaxIdleConns:    maxIdleConnections,
		IdleConnTimeout: idleTimeout,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, ErrInvalidEndpoint
			}
			lh := strings.ToLower(host)
			if pinned, ok := LoopbackHosts[lh]; ok {
				if !allowLoopback {
					return nil, ErrPolicyBlocked
				}
				return dialer.DialContext(ctx, network, net.JoinHostPort(pinned, port))
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, lh)
			if err != nil || len(ips) == 0 {
				return nil, err
			}
			for _, ipAddr := range ips {
				if !IsPublicIP(ipAddr.IP) {
					return nil, ErrPolicyBlocked
				}
			}
			// Pin to the first validated public IP so DNS rebinding cannot redirect the connection.
			return dialer.DialContext(ctx, network, net.JoinHostPort(ips[0].IP.String(), port))
		},
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 60 * time.Second,
	}
	return &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			// Provider API calls must never silently follow cross-host redirects leaking Authorization headers.
			return ErrRedirectBlocked
		},
	}
}

// RedactSecrets strips every reflection of any secret (literal, base64, base64url, URL-encoded).
func RedactSecrets(text string, secrets []string) string {
	out := text
	for _, s := range secrets {
		if len(s) < 4 {
			continue
		}
		variants := []string{
			s,
			base64.StdEncoding.EncodeToString([]byte(s)),
			base64.RawStdEncoding.EncodeToString([]byte(s)),
			base64.RawURLEncoding.EncodeToString([]byte(s)),
			url.QueryEscape(s),
			url.PathEscape(s),
		}
		for _, v := range variants {
			if len(v) >= 4 && strings.Contains(out, v) {
				out = strings.ReplaceAll(out, v, RedactedMarker)
			}
		}
	}
	return out
}

// VaultMode describes where credentials are stored so UI never misrepresents session-only RAM as an OS keyring.
type VaultMode string

const (
	VaultModeOSKeyring   VaultMode = "os-keyring"
	VaultModeSessionOnly VaultMode = "session-only"
	VaultModeUnavailable VaultMode = "unavailable"
)

// CredentialStatus is the only credential view ever exposed to UI layers (zero secret bytes).
type CredentialStatus struct {
	Scope       string    `json:"scope"`
	Handle      string    `json:"handle"`
	HasSecret   bool      `json:"hasSecret"`
	Available   bool      `json:"available"`
	StorageMode VaultMode `json:"storageMode"`
}

// SecretVault abstracts the credential storage boundary.
// Implementations MUST NOT fall back to plaintext files when OS keyring is unavailable.
type SecretVault interface {
	Available() bool
	Mode() VaultMode
	Status(scope string) CredentialStatus
	Save(scope, secret string) error
	Get(scope string) (string, error)
	Remove(scope string) error
}

// MemoryVault is an explicit session-only in-memory SecretVault (lost on exit; never writes plaintext to disk).
type MemoryVault struct {
	mu        sync.RWMutex
	available bool
	secrets   map[string]string
}

func NewMemoryVault(available bool) *MemoryVault {
	return &MemoryVault{available: available, secrets: make(map[string]string)}
}

func (v *MemoryVault) Available() bool { return v.available }

func (v *MemoryVault) Mode() VaultMode {
	if !v.available {
		return VaultModeUnavailable
	}
	return VaultModeSessionOnly
}

func (v *MemoryVault) Status(scope string) CredentialStatus {
	v.mu.RLock()
	defer v.mu.RUnlock()
	_, ok := v.secrets[scope]
	return CredentialStatus{
		Scope:       scope,
		Handle:      ScopeHandle(scope),
		HasSecret:   v.available && ok,
		Available:   v.available,
		StorageMode: v.Mode(),
	}
}

func (v *MemoryVault) Save(scope, secret string) error {
	if !v.available {
		return ErrKeyringUnavailable
	}
	secret = strings.TrimSpace(secret)
	if secret == "" {
		return ErrCredentialMissing
	}
	v.mu.Lock()
	v.secrets[scope] = secret
	v.mu.Unlock()
	return nil
}

func (v *MemoryVault) Get(scope string) (string, error) {
	if !v.available {
		return "", ErrKeyringUnavailable
	}
	v.mu.RLock()
	s, ok := v.secrets[scope]
	v.mu.RUnlock()
	if !ok || s == "" {
		return "", ErrCredentialMissing
	}
	return s, nil
}

func (v *MemoryVault) Remove(scope string) error {
	if !v.available {
		return ErrKeyringUnavailable
	}
	v.mu.Lock()
	delete(v.secrets, scope)
	v.mu.Unlock()
	return nil
}
