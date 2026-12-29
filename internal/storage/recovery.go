package storage

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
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
	catalogUUIDRe            = regexp.MustCompile(`^[0-9a-fA-F-]{36}$`)
	catalogSnapshotRe        = regexp.MustCompile(`^(?:update-)?\d+-[0-9a-fA-F-]{36}\.khungthoai$`)
	ErrRecoveryQuotaExceeded = errors.New("RECOVERY_QUOTA_EXCEEDED")
	ErrRecoveryUnsafePath    = errors.New("RECOVERY_UNSAFE_PATH")
	ErrRecoveryMetadata      = errors.New("RECOVERY_INVALID_METADATA")
	ErrRecoveryPrune         = errors.New("RECOVERY_PRUNE_FAILED")
)

const (
	MaxAutosaveSnapshots       = 10
	MaxUpdateSnapshots         = 3
	MaxAutosaveBytes     int64 = 2 << 30
	MaxUpdateBytes       int64 = 1 << 30
	maxCatalogJSONBytes        = 128 << 10
	metadataFile               = "metadata.json"
	pinsFile                   = "pinned.json"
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
	Pinned    bool   `json:"-"`              // Local sidecar state, outside the existing wire DTO.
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
	autosaveBytes int64
	updateBytes   int64
}

func NewRecoveryCatalog(userDataDir string) *RecoveryCatalog {
	return &RecoveryCatalog{
		rootDir:       filepath.Join(userDataDir, "projects"),
		autosaveBytes: MaxAutosaveBytes,
		updateBytes:   MaxUpdateBytes,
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

// User data is the trusted anchor. Never follow links at either catalog level.
func (c *RecoveryCatalog) openRoot(create bool) (*os.Root, error) {
	if create {
		if err := os.MkdirAll(c.rootDir, 0700); err != nil {
			return nil, err
		}
	}
	info, err := os.Lstat(c.rootDir)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, ErrRecoveryUnsafePath
	}
	root, err := os.OpenRoot(c.rootDir)
	if err != nil {
		return nil, err
	}
	if actual, err := root.Stat("."); err != nil || !os.SameFile(info, actual) {
		root.Close()
		return nil, ErrRecoveryUnsafePath
	}
	return root, nil
}

// Root.OpenRoot's Name is the relative child name, not a path suitable for
// existing consumers of Prepare and Resolve or for os.Rename.
type recoveryDir struct {
	*os.Root
	path string
}

func (c *RecoveryCatalog) projectDir(id string, create bool) (*recoveryDir, error) {
	path, err := c.folder(id)
	if err != nil {
		return nil, err
	}
	root, err := c.openRoot(create)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	if create {
		if err := root.Mkdir(id, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
			return nil, err
		}
	}
	info, err := root.Lstat(id)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, ErrRecoveryUnsafePath
	}
	dir, err := root.OpenRoot(id)
	if err != nil {
		return nil, err
	}
	if actual, err := dir.Stat("."); err != nil || !os.SameFile(info, actual) {
		dir.Close()
		return nil, ErrRecoveryUnsafePath
	}
	return &recoveryDir{Root: dir, path: path}, nil
}

// Only an absent sidecar is optional. A corrupt pin index must never be
// treated as an empty one when deciding which snapshots can be removed.
func readCatalogJSON(dir *recoveryDir, name string, dst any) error {
	info, err := dir.Lstat(name)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return ErrRecoveryUnsafePath
	}
	if info.Size() > maxCatalogJSONBytes {
		return ErrRecoveryMetadata
	}
	f, err := dir.Open(name)
	if err != nil {
		return err
	}
	defer f.Close()
	if actual, err := f.Stat(); err != nil || !os.SameFile(info, actual) {
		return ErrRecoveryUnsafePath
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxCatalogJSONBytes+1))
	if err != nil {
		return err
	}
	if len(raw) > maxCatalogJSONBytes || json.Unmarshal(raw, dst) != nil {
		return ErrRecoveryMetadata
	}
	return nil
}

func readCatalogMetadata(dir *recoveryDir, id string) (CatalogMetadata, error) {
	out := CatalogMetadata{ID: id, Title: "Dự án"}
	parsed := &CatalogMetadata{}
	if err := readCatalogJSON(dir, metadataFile, &parsed); err != nil {
		return CatalogMetadata{}, err
	}
	if parsed == nil || (parsed.ID != "" && !strings.EqualFold(parsed.ID, id)) {
		return CatalogMetadata{}, ErrRecoveryMetadata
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

func writeCatalogJSON(dir *recoveryDir, name string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if len(data) > maxCatalogJSONBytes {
		return ErrRecoveryMetadata
	}
	tmp := newCatalogUUID() + ".json.tmp"
	f, err := dir.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err = errors.Join(err, f.Sync(), f.Close()); err != nil {
		return errors.Join(err, dir.Remove(tmp))
	}
	if !dir.stillCurrent() {
		return errors.Join(ErrRecoveryUnsafePath, dir.Remove(tmp))
	}
	if err := os.Rename(filepath.Join(dir.path, tmp), filepath.Join(dir.path, name)); err != nil {
		return errors.Join(err, dir.Remove(tmp))
	}
	return nil
}

// Go 1.24 has no Root.Rename. Recheck directory identity immediately before
// the same-directory rename; cleanup always uses the pinned root.
func (dir *recoveryDir) stillCurrent() bool {
	info, statErr := os.Lstat(dir.path)
	actual, rootErr := dir.Stat(".")
	return statErr == nil && rootErr == nil && info.IsDir() && os.SameFile(info, actual)
}

// Prepare allocates a unique snapshot target path under the project's recovery folder.
func (c *RecoveryCatalog) Prepare(projectID string, isUpdate bool) (string, string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	dir, err := c.projectDir(projectID, true)
	if err != nil {
		return "", "", err
	}
	defer dir.Close()
	if _, err := readCatalogMetadata(dir, projectID); err != nil {
		return "", "", err
	}
	// A restart loses the in-process clock. If wall time moved backwards,
	// retention would otherwise prune the snapshot we just wrote as oldest.
	snapshots, err := catalogSnapshots(dir)
	if err != nil {
		return "", "", err
	}
	latest := c.lastTimestamp
	if len(snapshots) > 0 {
		latest = max(latest, snapshots[0].UpdatedAt)
	}
	if latest == math.MaxInt64 {
		return "", "", errors.New("INVALID_SNAPSHOT_TIMESTAMP")
	}
	now := time.Now().UnixMilli()
	if now <= latest {
		now = latest + 1
	}
	c.lastTimestamp = now
	prefix := ""
	if isUpdate {
		prefix = "update-"
	}
	name := fmt.Sprintf("%s%d-%s.khungthoai", prefix, now, newCatalogUUID())
	return name, filepath.Join(dir.path, name), nil
}

func catalogPins(dir *recoveryDir) (map[string]bool, error) {
	ids := []string{}
	if err := readCatalogJSON(dir, pinsFile, &ids); err != nil {
		return nil, err
	}
	if ids == nil {
		return nil, ErrRecoveryMetadata
	}
	pins := make(map[string]bool, len(ids))
	for _, id := range ids {
		if !ValidSnapshotID(id) {
			return nil, ErrRecoveryMetadata
		}
		pins[id] = true
	}
	return pins, nil
}

func snapshotFile(dir *recoveryDir, id string) (os.FileInfo, error) {
	if !ValidSnapshotID(id) {
		return nil, errors.New("INVALID_SNAPSHOT_ID")
	}
	info, err := dir.Lstat(id)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, ErrRecoveryUnsafePath
	}
	return info, nil
}

// SetPinned persists only snapshot IDs. Unpinning never removes a file; the
// next commit of its kind applies retention against the new protection set.
func (c *RecoveryCatalog) SetPinned(projectID, snapshotID string, pinned bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	dir, err := c.projectDir(projectID, false)
	if err != nil {
		return err
	}
	defer dir.Close()
	if !ValidSnapshotID(snapshotID) {
		return errors.New("INVALID_SNAPSHOT_ID")
	}
	snaps, err := catalogSnapshots(dir)
	if err != nil {
		return err
	}
	// Match the actual directory entry spelling even on case-insensitive
	// filesystems; an alias in the pin index would not protect the real ID.
	ids := make([]string, 0, len(snaps))
	found := false
	for _, s := range snaps {
		if s.ID == snapshotID {
			if s.Pinned == pinned {
				return nil
			}
			found, s.Pinned = true, pinned
		}
		if s.Pinned {
			ids = append(ids, s.ID)
		}
	}
	if !found {
		return fs.ErrNotExist
	}
	sort.Strings(ids)
	return writeCatalogJSON(dir, pinsFile, ids)
}

type catalogSnapshot struct {
	SnapshotInfo
	file os.FileInfo
}

func catalogSnapshots(dir *recoveryDir) ([]catalogSnapshot, error) {
	pins, err := catalogPins(dir)
	if err != nil {
		return nil, err
	}
	entries, err := fs.ReadDir(dir.FS(), ".")
	if err != nil {
		return nil, err
	}
	var out []catalogSnapshot
	for _, ent := range entries {
		name := ent.Name()
		if !ValidSnapshotID(name) {
			continue
		}
		info, err := snapshotFile(dir, name)
		if err != nil {
			return nil, err
		}
		if info.Size() == 0 {
			continue
		}
		isUpd := strings.HasPrefix(name, "update-")
		tsStr := strings.SplitN(strings.TrimPrefix(name, "update-"), "-", 2)[0]
		ts, err := strconv.ParseInt(tsStr, 10, 64)
		if err != nil {
			return nil, errors.New("INVALID_SNAPSHOT_TIMESTAMP")
		}
		kind := ""
		if isUpd {
			kind = "update"
		}
		out = append(out, catalogSnapshot{
			SnapshotInfo: SnapshotInfo{ID: name, UpdatedAt: ts, Size: info.Size(), Kind: kind, Pinned: pins[name]},
			file:         info,
		})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].UpdatedAt > out[j].UpdatedAt })
	return out, nil
}

// Committed publishes metadata before enforcing the count and byte limits for
// one kind. ErrRecoveryQuotaExceeded means protected files alone exceed a limit.
func (c *RecoveryCatalog) Committed(projectID, title, sourcePath string, isUpdate bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.committedLocked(projectID, title, sourcePath, isUpdate)
}

func (c *RecoveryCatalog) committedLocked(projectID, title, sourcePath string, isUpdate bool) error {
	dir, err := c.projectDir(projectID, true)
	if err != nil {
		return err
	}
	defer dir.Close()
	meta, err := readCatalogMetadata(dir, projectID)
	if err != nil {
		return err
	}
	if len(title) > maxCatalogJSONBytes || len(sourcePath) > maxCatalogJSONBytes {
		return ErrRecoveryMetadata
	}
	if strings.TrimSpace(title) != "" {
		meta.Title = strings.TrimSpace(title)
	}
	meta.UpdatedAt = time.Now().UnixMilli()
	if sourcePath != "" && filepath.IsAbs(sourcePath) {
		meta.Path = sourcePath
	}
	snaps, err := catalogSnapshots(dir)
	if err != nil {
		return err
	}
	if err := writeCatalogJSON(dir, metadataFile, meta); err != nil {
		return err
	}
	limit, budget := MaxAutosaveSnapshots, c.autosaveBytes
	if isUpdate {
		limit, budget = MaxUpdateSnapshots, c.updateBytes
	}
	return pruneSnapshots(dir, snaps, isUpdate, limit, budget, meta.Path)
}

func reserveSnapshots(dir *recoveryDir, snaps []catalogSnapshot, update bool, slots int, budget int64, savedPath string) (int, int64, []catalogSnapshot) {
	// Reserve all protected entries first. They can be older than an otherwise
	// eligible candidate. A manual save inside the catalog is never disposable.
	var candidates []catalogSnapshot
	latest := true
	for _, s := range snaps {
		if (s.Kind == "update") != update {
			continue
		}
		if latest || s.Pinned || strings.EqualFold(filepath.Join(dir.path, s.ID), filepath.Clean(savedPath)) {
			latest = false
			slots--
			if s.Size > budget {
				budget = -1
			} else {
				budget -= s.Size
			}
		} else {
			candidates = append(candidates, s)
		}
	}
	return slots, budget, candidates
}

func pruneSnapshots(dir *recoveryDir, snaps []catalogSnapshot, update bool, slots int, budget int64, savedPath string) error {
	slots, budget, candidates := reserveSnapshots(dir, snaps, update, slots, budget, savedPath)
	var quotaErr error
	if slots < 0 || budget < 0 {
		quotaErr = ErrRecoveryQuotaExceeded
	}
	for _, s := range candidates {
		if slots > 0 && budget >= s.Size {
			slots--
			budget -= s.Size
			continue
		}
		info, err := snapshotFile(dir, s.ID)
		if err != nil {
			return errors.Join(ErrRecoveryPrune, quotaErr, err)
		}
		if !os.SameFile(info, s.file) || info.Size() != s.Size || !info.ModTime().Equal(s.file.ModTime()) {
			return errors.Join(ErrRecoveryPrune, quotaErr, ErrRecoveryUnsafePath)
		}
		if err := dir.Remove(s.ID); err != nil {
			return errors.Join(ErrRecoveryPrune, quotaErr, err)
		}
	}
	return quotaErr
}

func isRegularFile(p string) bool {
	if p == "" {
		return false
	}
	info, err := os.Lstat(p)
	return err == nil && info.Mode().IsRegular()
}

// List returns healthy projects newest-first. A partial result includes an
// error for unreadable projects. Entries never expose absolute paths.
func (c *RecoveryCatalog) List() ([]CatalogProjectEntry, error) {
	return c.ListContext(context.Background())
}

// ListContext runs off the UI loop. Cancellation discards the partial list;
// an unreadable project still allows the user to recover healthy neighbors.
func (c *RecoveryCatalog) ListContext(ctx context.Context) ([]CatalogProjectEntry, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	root, err := c.openRoot(false)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	defer root.Close()
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return nil, err
	}
	var out []CatalogProjectEntry
	var listErr error
	for _, ent := range entries {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if !ValidCatalogProjectID(ent.Name()) {
			continue
		}
		id := ent.Name()
		dir, err := c.projectDir(id, false)
		if err != nil {
			listErr = errors.Join(listErr, err)
			continue
		}
		meta, metaErr := readCatalogMetadata(dir, id)
		snaps, snapErr := catalogSnapshots(dir)
		dir.Close()
		if metaErr != nil || snapErr != nil {
			listErr = errors.Join(listErr, metaErr, snapErr)
			continue
		}
		var snapshots []SnapshotInfo
		for _, s := range snaps {
			snapshots = append(snapshots, s.SnapshotInfo)
		}
		out = append(out, CatalogProjectEntry{
			ID:        id,
			Title:     meta.Title,
			UpdatedAt: meta.UpdatedAt,
			Saved:     isRegularFile(meta.Path),
			Backup:    meta.Path != "" && isRegularFile(meta.Path+".bak"),
			Snapshots: snapshots,
		})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].UpdatedAt > out[j].UpdatedAt })
	return out, listErr
}

// Resolve validates snapshotId strictly and returns the resolved path for trusted internal IO.
func (c *RecoveryCatalog) Resolve(projectID, snapshotID string, backup bool) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	dir, err := c.projectDir(projectID, false)
	if err != nil {
		return "", err
	}
	defer dir.Close()
	if snapshotID != "" {
		info, err := snapshotFile(dir, snapshotID)
		if err != nil {
			return "", err
		}
		if info.Size() == 0 {
			return "", ErrRecoveryUnsafePath
		}
		return filepath.Join(dir.path, snapshotID), nil
	}
	meta, err := readCatalogMetadata(dir, projectID)
	if err != nil {
		return "", err
	}
	if meta.Path == "" {
		return "", errors.New("NO_SAVED_FILE")
	}
	if backup {
		meta.Path += ".bak"
	}
	if !isRegularFile(meta.Path) {
		return "", errors.New("NO_SAVED_FILE")
	}
	return meta.Path, nil
}
