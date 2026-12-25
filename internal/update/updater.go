package update

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const NativeFormatVersion = "nixio-go-native-v1"

var (
	ErrUntrustedHost    = errors.New("UPDATE_UNTRUSTED_HOST")
	ErrInvalidSignature = errors.New("UPDATE_INVALID_SIGNATURE")
	ErrDigestMismatch   = errors.New("UPDATE_DIGEST_MISMATCH")
	ErrArchMismatch     = errors.New("UPDATE_ARCH_MISMATCH")
	ErrDowngradeBlocked = errors.New("UPDATE_DOWNGRADE_BLOCKED")
	ErrElectronMismatch = errors.New("UPDATE_CROSS_ELECTRON_BLOCKED")
)

var allowedGitHubHosts = map[string]bool{
	"github.com":                           true,
	"objects.githubusercontent.com":        true,
	"release-assets.githubusercontent.com": true,
	"api.github.com":                       true,
}

// SignedManifest describes a signed native Go update package (separate from Electron .nxupdate).
type SignedManifest struct {
	Format   string `json:"format"`
	Version  string `json:"version"`
	Platform string `json:"platform"`
	Arch     string `json:"arch"`
	SHA256   string `json:"sha256"`
	Size     int64  `json:"size"`
	URL      string `json:"url"`
}

// SigningPayload produces the canonical JSON bytes signed by Ed25519 (no unsigned fields).
func SigningPayload(m SignedManifest) []byte {
	b, _ := json.Marshal(struct {
		Format   string `json:"format"`
		Version  string `json:"version"`
		Platform string `json:"platform"`
		Arch     string `json:"arch"`
		SHA256   string `json:"sha256"`
	}{
		Format:   m.Format,
		Version:  m.Version,
		Platform: m.Platform,
		Arch:     m.Arch,
		SHA256:   strings.ToLower(m.SHA256),
	})
	return b
}

// ParseSPKIPublicKey decodes the base64 SPKI DER Ed25519 public key from desktop/release-key.pub.
func ParseSPKIPublicKey(base64SPKI string) (ed25519.PublicKey, error) {
	der, err := base64.StdEncoding.DecodeString(strings.TrimSpace(base64SPKI))
	if err != nil {
		return nil, err
	}
	pub, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return nil, err
	}
	edPub, ok := pub.(ed25519.PublicKey)
	if !ok {
		return nil, ErrInvalidSignature
	}
	return edPub, nil
}

// VerifySignature verifies an Ed25519 base64 signature over canonical manifest payload.
func VerifySignature(pub ed25519.PublicKey, m SignedManifest, sigBase64 string) bool {
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(sigBase64))
	if err != nil || len(sig) != ed25519.SignatureSize {
		return false
	}
	return ed25519.Verify(pub, SigningPayload(m), sig)
}

// ValidateDownloadURL enforces HTTPS + GitHub release host allowlist (no ports or credentials).
func ValidateDownloadURL(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || strings.ToLower(u.Scheme) != "https" || u.User != nil || u.Port() != "" {
		return ErrUntrustedHost
	}
	if !allowedGitHubHosts[strings.ToLower(u.Hostname())] {
		return ErrUntrustedHost
	}
	return nil
}

// CompareSemVer compares major.minor.patch strictly (returns -1, 0, +1).
func CompareSemVer(a, b string) (int, error) {
	parse := func(v string) ([3]int, error) {
		v = strings.TrimPrefix(strings.TrimSpace(v), "v")
		core := strings.SplitN(strings.SplitN(v, "+", 2)[0], "-", 2)[0]
		parts := strings.Split(core, ".")
		if len(parts) != 3 {
			return [3]int{}, fmt.Errorf("invalid semver %q", v)
		}
		var out [3]int
		for i := 0; i < 3; i++ {
			n, err := strconv.Atoi(parts[i])
			if err != nil || n < 0 {
				return [3]int{}, fmt.Errorf("invalid semver %q", v)
			}
			out[i] = n
		}
		return out, nil
	}
	va, err := parse(a)
	if err != nil {
		return 0, err
	}
	vb, err := parse(b)
	if err != nil {
		return 0, err
	}
	for i := 0; i < 3; i++ {
		if va[i] < vb[i] {
			return -1, nil
		}
		if va[i] > vb[i] {
			return 1, nil
		}
	}
	return 0, nil
}

// StageAndVerifyPackage verifies format, platform/arch, non-downgrade, signature, and SHA-256
// before atomically staging the package with a rollback marker.
func StageAndVerifyPackage(pub ed25519.PublicKey, currentVersion, hostOS, hostArch string, m SignedManifest, sigBase64 string, pkgBytes []byte, stageDir string) (string, error) {
	if m.Format != NativeFormatVersion {
		return "", ErrElectronMismatch
	}
	if m.Platform != hostOS || m.Arch != hostArch {
		return "", ErrArchMismatch
	}
	if err := ValidateDownloadURL(m.URL); err != nil {
		return "", err
	}
	cmp, err := CompareSemVer(m.Version, currentVersion)
	if err != nil || cmp <= 0 {
		return "", ErrDowngradeBlocked
	}
	if !VerifySignature(pub, m, sigBase64) {
		return "", ErrInvalidSignature
	}
	sum := sha256.Sum256(pkgBytes)
	if hex.EncodeToString(sum[:]) != strings.ToLower(m.SHA256) {
		return "", ErrDigestMismatch
	}
	if err := os.MkdirAll(stageDir, 0700); err != nil {
		return "", err
	}
	stagedPath := filepath.Join(stageDir, fmt.Sprintf("nixio-%s-%s-%s.pkg", m.Version, m.Platform, m.Arch))
	tmp := stagedPath + ".part"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return "", err
	}
	if _, err := io.Copy(f, strings.NewReader(string(pkgBytes))); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return "", err
	}
	_ = f.Sync()
	_ = f.Close()
	if err := os.Rename(tmp, stagedPath); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	// Write rollback marker pointing to previous version before any apply step.
	marker := fmt.Sprintf(`{"previousVersion":%q,"candidateVersion":%q,"staged":%q,"healthy":false}`, currentVersion, m.Version, filepath.Base(stagedPath))
	_ = os.WriteFile(filepath.Join(stageDir, "rollback-marker.json"), []byte(marker), 0600)
	return stagedPath, nil
}
