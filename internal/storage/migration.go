package storage

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"time"
)

// MigrationItem describes one legacy Electron userData file eligible for non-destructive migration.
type MigrationItem struct {
	Category string `json:"category"` // "recovery_project", "model_config", "legacy_recovery"
	RelPath  string `json:"relPath"`
	Bytes    int64  `json:"bytes"`
	SHA256   string `json:"sha256"`
}

// MigrationPlan previews legacy Electron userData items without modifying source files.
// Credentials (Electron safeStorage) and browser IndexedDB snapshots are explicitly flagged
// as manual re-auth / manual export rather than claiming silent automatic conversion.
type MigrationPlan struct {
	SourceDir                   string          `json:"sourceDir"`
	TargetDir                   string          `json:"targetDir"`
	Items                       []MigrationItem `json:"items"`
	TotalBytes                  int64           `json:"totalBytes"`
	HasCredentialsNeedingReauth bool            `json:"hasCredentialsNeedingReauth"`
	HasBrowserIndexedDBNote     bool            `json:"hasBrowserIndexedDBNote"`
}

type MigrationReceipt struct {
	Version     int             `json:"version"`
	MigratedAt  string          `json:"migratedAt"`
	SourceDir   string          `json:"sourceDir"`
	CopiedCount int             `json:"copiedCount"`
	Skipped     int             `json:"skipped"`
	Verified    bool            `json:"verified"`
	Items       []MigrationItem `json:"items"`
}

func sha256File(p string) (string, int64, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

// PlanUserDataMigration inventories legacy Electron userData safely (read-only).
func PlanUserDataMigration(sourceDir, targetDir string) (MigrationPlan, error) {
	plan := MigrationPlan{
		SourceDir:               sourceDir,
		TargetDir:               targetDir,
		HasBrowserIndexedDBNote: true,
	}
	addFile := func(cat, rel string) {
		full := filepath.Join(sourceDir, rel)
		info, err := os.Stat(full)
		if err != nil || !info.Mode().IsRegular() {
			return
		}
		sum, size, err := sha256File(full)
		if err != nil {
			return
		}
		plan.Items = append(plan.Items, MigrationItem{Category: cat, RelPath: rel, Bytes: size, SHA256: sum})
		plan.TotalBytes += size
	}

	addFile("model_config", "model-config.json")
	addFile("legacy_recovery", "recovery.khungthoai")
	addFile("legacy_recovery", "recovery.khungthoai.bak")

	// Detect Electron safeStorage credentials without ever reading or exporting plaintext secrets.
	if ents, err := os.ReadDir(filepath.Join(sourceDir, "credentials")); err == nil && len(ents) > 0 {
		plan.HasCredentialsNeedingReauth = true
	}
	if ents, err := os.ReadDir(filepath.Join(sourceDir, "oauth-sessions")); err == nil && len(ents) > 0 {
		plan.HasCredentialsNeedingReauth = true
	}

	// Scan projects/<uuid>/(metadata.json|*.khungthoai)
	projRoot := filepath.Join(sourceDir, "projects")
	if dirs, err := os.ReadDir(projRoot); err == nil {
		for _, d := range dirs {
			if !d.IsDir() || !ValidCatalogProjectID(d.Name()) {
				continue
			}
			sub := filepath.Join(projRoot, d.Name())
			files, err := os.ReadDir(sub)
			if err != nil {
				continue
			}
			for _, f := range files {
				if f.IsDir() {
					continue
				}
				if f.Name() == "metadata.json" || ValidSnapshotID(f.Name()) {
					addFile("recovery_project", filepath.Join("projects", d.Name(), f.Name()))
				}
			}
		}
	}
	return plan, nil
}

// RunUserDataMigration performs an idempotent, non-destructive copy with SHA-256 verification.
// Source Electron userData is NEVER deleted or modified.
func RunUserDataMigration(plan MigrationPlan) (MigrationReceipt, error) {
	receiptPath := filepath.Join(plan.TargetDir, "migration-v1.json")
	if raw, err := os.ReadFile(receiptPath); err == nil {
		var prev MigrationReceipt
		if json.Unmarshal(raw, &prev) == nil && prev.Verified && prev.SourceDir == plan.SourceDir {
			return prev, nil
		}
	}
	if err := os.MkdirAll(plan.TargetDir, 0700); err != nil {
		return MigrationReceipt{}, err
	}
	copied, skipped := 0, 0
	for _, item := range plan.Items {
		src := filepath.Join(plan.SourceDir, item.RelPath)
		dst := filepath.Join(plan.TargetDir, item.RelPath)
		if existingSum, _, err := sha256File(dst); err == nil && existingSum == item.SHA256 {
			skipped++
			continue
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0700); err != nil {
			return MigrationReceipt{}, err
		}
		tmp := dst + "." + randomHex8() + ".tmp"
		if err := copyFileAtomicStage(src, tmp); err != nil {
			return MigrationReceipt{}, err
		}
		gotSum, _, err := sha256File(tmp)
		if err != nil || gotSum != item.SHA256 {
			_ = os.Remove(tmp)
			return MigrationReceipt{}, os.ErrInvalid
		}
		if err := os.Rename(tmp, dst); err != nil {
			_ = os.Remove(tmp)
			return MigrationReceipt{}, err
		}
		copied++
	}
	rec := MigrationReceipt{
		Version:     1,
		MigratedAt:  time.Now().UTC().Format(time.RFC3339),
		SourceDir:   plan.SourceDir,
		CopiedCount: copied,
		Skipped:     skipped,
		Verified:    true,
		Items:       plan.Items,
	}
	b, _ := json.MarshalIndent(rec, "", "  ")
	tmpRec := receiptPath + "." + randomHex8() + ".tmp"
	if err := os.WriteFile(tmpRec, b, 0600); err == nil {
		_ = os.Rename(tmpRec, receiptPath)
	}
	return rec, nil
}
