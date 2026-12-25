package storage

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	catalogUUIDRe     = regexp.MustCompile(`^[0-9a-fA-F-]{36}$`)
	catalogSnapshotRe = regexp.MustCompile(`^(?:update-)?\d+-[0-9a-fA-F-]{36}\.khungthoai$`)
)

const (
	MaxAutosaveSnapshots = 10
	MaxUpdateSnapshots   = 3
)

type CatalogMetadata struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	UpdatedAt int64  `json:"updatedAt"`
	Path      string `json:"path,omitempty"`
}

type SnapshotInfo struct {
	ID        string `json:"id"`
	UpdatedAt int64  `json:"updatedAt"`
	Size      int64  `json:"size"`
	Kind      string `json:"kind,omitempty"` // "update" for pre-update backups
}

type CatalogProjectEntry struct {
	ID        string         `json:"id"`
	Title     string         `json:"title"`
	UpdatedAt int64          `json:"updatedAt"`
	Saved     bool           `json:"saved"`
	Backup    bool           `json:"backup"`
	Snapshots []SnapshotInfo `json:"snapshots"`
}

// RecoveryCatalog manages per-project recovery snapshots under <userData>/projects/<id>/
// matching desktop/recovery-catalog.cjs invariants.
type RecoveryCatalog struct {
	mu            sync.Mutex
	rootDir       string
	lastTimestamp int64
}

func NewRecoveryCatalog(userDataDir string) *RecoveryCatalog {
	return &RecoveryCatalog{
		rootDir: filepath.Join(userDataDir, "projects"),
	}
}

func ValidCatalogProjectID(id string) bool { return catalogUUIDRe.MatchString(id) }
func ValidSnapshotID(id string) bool       { return catalogSnapshotRe.MatchString(id) }

func newCatalogUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	hx := hex.EncodeToString(b[:])
	return fmt.Sprintf("%s-%s-%s-%s-%s", hx[0:8], hx[8:12], hx[12:16], hx[16:20], hx[20:32])
}

func (c *RecoveryCatalog) folder(id string) (string, error) {
	if !ValidCatalogProjectID(id) {
		return "", errors.New("INVALID_PROJECT_ID")
	}
	return filepath.Join(c.rootDir, id), nil
}

func (c *RecoveryCatalog) readMetaLocked(id string) (CatalogMetadata, error) {
	dir, err := c.folder(id)
	if err != nil {
		return CatalogMetadata{}, err
	}
	out := CatalogMetadata{ID: id, Title: "Dự án"}
	raw, err := os.ReadFile(filepath.Join(dir, "metadata.json"))
	if err != nil {
		return out, nil
	}
	var parsed CatalogMetadata
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return out, nil
	}
	if strings.TrimSpace(parsed.Title) != "" {
		out.Title = parsed.Title
	}
	if parsed.UpdatedAt > 0 {
		out.UpdatedAt = parsed.UpdatedAt
	}
	if parsed.Path != "" && filepath.IsAbs(parsed.Path) {
		out.Path = parsed.Path
	}
	return out, nil
}

func (c *RecoveryCatalog) writeMetaAtomicLocked(id string, meta CatalogMetadata) error {
	dir, err := c.folder(id)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	meta.ID = id
	data, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	tmp := filepath.Join(dir, newCatalogUUID()+".json.tmp")
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, wErr := f.Write(data)
	sErr := f.Sync()
	cErr := f.Close()
	if wErr != nil || sErr != nil || cErr != nil {
		_ = os.Remove(tmp)
		if wErr != nil {
			return wErr
		}
		if sErr != nil {
			return sErr
		}
		return cErr
	}
	if err := os.Rename(tmp, filepath.Join(dir, "metadata.json")); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// Prepare allocates a unique snapshot target path under the project's recovery folder.
func (c *RecoveryCatalog) Prepare(projectID string, isUpdate bool) (string, string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	dir, err := c.folder(projectID)
	if err != nil {
		return "", "", err
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", "", err
	}
	now := time.Now().UnixMilli()
	if now <= c.lastTimestamp {
		now = c.lastTimestamp + 1
	}
	c.lastTimestamp = now
	prefix := ""
	if isUpdate {
		prefix = "update-"
	}
	name := fmt.Sprintf("%s%d-%s.khungthoai", prefix, now, newCatalogUUID())
	return name, filepath.Join(dir, name), nil
}

func (c *RecoveryCatalog) snapshotsLocked(projectID string) ([]SnapshotInfo, error) {
	dir, err := c.folder(projectID)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var out []SnapshotInfo
	for _, ent := range entries {
		name := ent.Name()
		if !ValidSnapshotID(name) {
			continue
		}
		info, err := ent.Info()
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			continue
		}
		isUpd := strings.HasPrefix(name, "update-")
		tsStr := strings.SplitN(strings.TrimPrefix(name, "update-"), "-", 2)[0]
		ts, _ := strconv.ParseInt(tsStr, 10, 64)
		kind := ""
		if isUpd {
			kind = "update"
		}
		out = append(out, SnapshotInfo{ID: name, UpdatedAt: ts, Size: info.Size(), Kind: kind})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt > out[j].UpdatedAt })
	return out, nil
}

// Committed updates atomic metadata.json and prunes snapshots beyond 10 (autosave) or 3 (update).
func (c *RecoveryCatalog) Committed(projectID, title, sourcePath string, isUpdate bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	meta, err := c.readMetaLocked(projectID)
	if err != nil {
		return err
	}
	if strings.TrimSpace(title) != "" {
		meta.Title = strings.TrimSpace(title)
	}
	meta.UpdatedAt = time.Now().UnixMilli()
	if sourcePath != "" && filepath.IsAbs(sourcePath) {
		meta.Path = sourcePath
	}
	if err := c.writeMetaAtomicLocked(projectID, meta); err != nil {
		return err
	}
	snaps, err := c.snapshotsLocked(projectID)
	if err != nil {
		return err
	}
	limit := MaxAutosaveSnapshots
	if isUpdate {
		limit = MaxUpdateSnapshots
	}
	dir, _ := c.folder(projectID)
	count := 0
	for _, s := range snaps {
		if (s.Kind == "update") != isUpdate {
			continue
		}
		count++
		if count > limit {
			_ = os.Remove(filepath.Join(dir, s.ID))
		}
	}
	return nil
}

func isRegularFile(p string) bool {
	if p == "" {
		return false
	}
	info, err := os.Stat(p)
	return err == nil && info.Mode().IsRegular()
}

// List returns recent projects sorted newest-first without exposing raw absolute filesystem paths.
func (c *RecoveryCatalog) List() ([]CatalogProjectEntry, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entries, err := os.ReadDir(c.rootDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var out []CatalogProjectEntry
	for _, ent := range entries {
		if !ent.IsDir() || !ValidCatalogProjectID(ent.Name()) {
			continue
		}
		id := ent.Name()
		meta, err := c.readMetaLocked(id)
		if err != nil {
			continue
		}
		snaps, _ := c.snapshotsLocked(id)
		out = append(out, CatalogProjectEntry{
			ID:        id,
			Title:     meta.Title,
			UpdatedAt: meta.UpdatedAt,
			Saved:     isRegularFile(meta.Path),
			Backup:    meta.Path != "" && isRegularFile(meta.Path+".bak"),
			Snapshots: snaps,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt > out[j].UpdatedAt })
	return out, nil
}

// Resolve validates snapshotId strictly and returns the resolved path for trusted internal IO.
func (c *RecoveryCatalog) Resolve(projectID, snapshotID string, backup bool) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	dir, err := c.folder(projectID)
	if err != nil {
		return "", err
	}
	if snapshotID != "" {
		if !ValidSnapshotID(snapshotID) {
			return "", errors.New("INVALID_SNAPSHOT_ID")
		}
		return filepath.Join(dir, snapshotID), nil
	}
	meta, err := c.readMetaLocked(projectID)
	if err != nil {
		return "", err
	}
	if meta.Path == "" {
		return "", errors.New("NO_SAVED_FILE")
	}
	if backup {
		return meta.Path + ".bak", nil
	}
	return meta.Path, nil
}
