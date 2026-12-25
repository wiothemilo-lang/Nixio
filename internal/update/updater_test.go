package update

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
)

func TestCommittedReleaseKeyParsesAndSignedStagingRehearsal(t *testing.T) {
	// Verify we can parse the real committed desktop/release-key.pub!
	repoRoot, _ := filepath.Abs("../..")
	pubRaw, err := os.ReadFile(filepath.Join(repoRoot, "desktop/release-key.pub"))
	if err != nil {
		t.Fatalf("failed reading desktop/release-key.pub: %v", err)
	}
	if _, err := ParseSPKIPublicKey(string(pubRaw)); err != nil {
		t.Fatalf("failed parsing committed Ed25519 release-key.pub: %v", err)
	}

	// Generate ephemeral test keypair for rehearsal
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pkgBytes := []byte("synthetic-native-go-update-archive-payload")
	sum := sha256.Sum256(pkgBytes)
	manifest := SignedManifest{
		Format:   NativeFormatVersion,
		Version:  "2.0.0",
		Platform: "linux",
		Arch:     "amd64",
		SHA256:   hex.EncodeToString(sum[:]),
		Size:     int64(len(pkgBytes)),
		URL:      "https://github.com/wiothemilo-lang/Nixio/releases/download/v2.0.0/nixio-2.0.0-linux-amd64.tar.gz",
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, SigningPayload(manifest)))

	stageDir := t.TempDir()
	staged, err := StageAndVerifyPackage(pub, "1.4.4", "linux", "amd64", manifest, sig, pkgBytes, stageDir)
	if err != nil {
		t.Fatalf("StageAndVerifyPackage valid failed: %v", err)
	}
	if _, err := os.Stat(staged); err != nil {
		t.Fatalf("staged package missing: %v", err)
	}
	if _, err := os.Stat(filepath.Join(stageDir, "rollback-marker.json")); err != nil {
		t.Fatalf("rollback marker missing: %v", err)
	}

	// Negative gates: wrong arch, downgrade, cross-Electron format, corrupt bytes, untrusted URL, bad sig
	if _, err := StageAndVerifyPackage(pub, "1.4.4", "linux", "arm64", manifest, sig, pkgBytes, stageDir); err != ErrArchMismatch {
		t.Fatalf("expected ErrArchMismatch, got %v", err)
	}
	if _, err := StageAndVerifyPackage(pub, "2.0.0", "linux", "amd64", manifest, sig, pkgBytes, stageDir); err != ErrDowngradeBlocked {
		t.Fatalf("expected ErrDowngradeBlocked, got %v", err)
	}
	badFmt := manifest
	badFmt.Format = "electron-nxupdate-v1"
	if _, err := StageAndVerifyPackage(pub, "1.4.4", "linux", "amd64", badFmt, sig, pkgBytes, stageDir); err != ErrElectronMismatch {
		t.Fatalf("expected ErrElectronMismatch, got %v", err)
	}
	if _, err := StageAndVerifyPackage(pub, "1.4.4", "linux", "amd64", manifest, sig, []byte("corrupt"), stageDir); err != ErrDigestMismatch {
		t.Fatalf("expected ErrDigestMismatch, got %v", err)
	}
	badURL := manifest
	badURL.URL = "https://evil.example.com/nixio.tar.gz"
	if _, err := StageAndVerifyPackage(pub, "1.4.4", "linux", "amd64", badURL, sig, pkgBytes, stageDir); err != ErrUntrustedHost {
		t.Fatalf("expected ErrUntrustedHost, got %v", err)
	}
	if _, err := StageAndVerifyPackage(pub, "1.4.4", "linux", "amd64", manifest, "AAAA", pkgBytes, stageDir); err != ErrInvalidSignature {
		t.Fatalf("expected ErrInvalidSignature, got %v", err)
	}

	// Rehearsal: atomic apply + simulated unhealthy boot -> automatic rollback restores original binary!
	targetBin := filepath.Join(t.TempDir(), "nixio")
	if err := os.WriteFile(targetBin, []byte("v1.4.4-original-binary"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := ApplyStagedBinary(stageDir, targetBin); err != nil {
		t.Fatalf("ApplyStagedBinary failed: %v", err)
	}
	gotNew, _ := os.ReadFile(targetBin)
	if string(gotNew) != string(pkgBytes) {
		t.Fatalf("expected updated bytes after apply")
	}
	rolled, err := RollbackIfUnhealthy(stageDir)
	if err != nil || !rolled {
		t.Fatalf("expected rollback on unhealthy candidate: rolled=%v err=%v", rolled, err)
	}
	gotRestored, _ := os.ReadFile(targetBin)
	if string(gotRestored) != "v1.4.4-original-binary" {
		t.Fatalf("rollback failed to restore original binary, got %q", string(gotRestored))
	}

	// Re-apply and ConfirmHealthy -> subsequent RollbackIfUnhealthy is a no-op
	if err := ApplyStagedBinary(stageDir, targetBin); err != nil {
		t.Fatal(err)
	}
	if err := ConfirmHealthy(stageDir); err != nil {
		t.Fatal(err)
	}
	if rolled2, err := RollbackIfUnhealthy(stageDir); err != nil || rolled2 {
		t.Fatalf("expected no rollback after ConfirmHealthy, got rolled=%v err=%v", rolled2, err)
	}
}
