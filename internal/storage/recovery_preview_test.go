package storage

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"image"
	"image/gif"
	"image/jpeg"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func previewFixture(t *testing.T, update bool) (*RecoveryCatalog, domain.Project, string, string) {
	t.Helper()
	c := NewRecoveryCatalog(t.TempDir())
	p, _ := buildMultiPageProject(t, 2)
	p.Pages[0].ComicLayout = &domain.ComicLayout{Width: 1200, Height: 1800, Panels: []domain.ComicPanel{{Width: 100, Height: 100, Artwork: &domain.ArtworkMeta{Name: "art.png", Type: "image/png", Payload: makeTestPNG(t, 10, 11, 13)}}}}
	id, path, err := c.Prepare(p.ProjectID, update)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := WriteProjectAtomic(path, p, "", false); err != nil {
		t.Fatal(err)
	}
	return c, p, id, path
}

func TestRecoveryPreviewAndDetachedCopy(t *testing.T) {
	c, p, id, path := previewFixture(t, true)
	before := projectFileBytes(t, path)
	v, err := c.PreviewSnapshot(t.Context(), p.ProjectID, id)
	if err != nil || v.ProjectID != p.ProjectID || v.SnapshotID != id || v.Kind != "update" || v.UpdatedAt != c.lastTimestamp || v.Size != int64(len(before)) || v.SHA256 != shaHex(before) || v.PageCount != 2 || v.Version != 6 {
		t.Fatalf("preview: %+v %v", v, err)
	}
	b, err := json.Marshal(v)
	if err != nil || bytes.Contains(b, []byte(filepath.Base(filepath.Dir(c.rootDir)))) || len(b) > 512 {
		t.Fatal("preview exposed local data")
	}
	copy, err := c.OpenSnapshotCopy(t.Context(), v)
	if err != nil || !domain.IsUUID(copy.ProjectID) || copy.ProjectID == p.ProjectID || len(copy.Pages) != 2 {
		t.Fatalf("copy: %v", err)
	}
	for i, pg := range copy.Pages {
		if pg.ImageOffset != 0 || !bytes.Equal(pg.ImageBytes, p.Pages[i].ImageBytes) || pg.Boxes[0].Text != p.Pages[i].Boxes[0].Text {
			t.Fatal("copy lost page data or retained a file offset")
		}
	}
	if !bytes.Equal(copy.Pages[0].ComicLayout.Panels[0].Artwork.Payload, p.Pages[0].ComicLayout.Panels[0].Artwork.Payload) {
		t.Fatal("lost panel artwork")
	}
	copy.Pages[0].ImageBytes[0] ^= 1
	entries, err := os.ReadDir(filepath.Dir(path))
	if err != nil || len(entries) != 1 || !bytes.Equal(projectFileBytes(t, path), before) {
		t.Fatal("recovery modified catalog files")
	}
}

func TestRecoveryOriginalRequiresAnUnchangedManualFileAndCatalogBinding(t *testing.T) {
	c, p, id, _ := previewFixture(t, false)
	path := filepath.Join(t.TempDir(), "first.khungthoai")
	if _, err := WriteProjectAtomic(path, p, "", false); err != nil {
		t.Fatal(err)
	}
	if err := c.Committed(p.ProjectID, "book", path, false); err != nil {
		t.Fatal(err)
	}
	initial := projectFileBytes(t, path)
	v, source, err := c.PreviewOriginal(t.Context(), p.ProjectID)
	if err != nil || source != path || v.Kind != "original" || v.SnapshotID != "" || v.SHA256 != shaHex(initial) || v.PageCount != len(p.Pages) {
		t.Fatalf("original: %+v %v", v, err)
	}
	if raw, err := json.Marshal(v); err != nil || bytes.Contains(raw, []byte(filepath.Base(path))) {
		t.Fatal("original path in display data")
	}
	if got, err := c.OpenOriginal(t.Context(), v); err != nil || got.ProjectID != p.ProjectID || !bytes.Equal(got.Pages[0].ImageBytes, p.Pages[0].ImageBytes) {
		t.Fatalf("original was not preserved: %v", err)
	}
	snapshot, err := c.PreviewSnapshot(t.Context(), p.ProjectID, id)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.OpenOriginal(t.Context(), snapshot); !errors.Is(err, ErrRecoveryChanged) {
		t.Fatal("snapshot opened with a save destination", err)
	}
	if _, err := c.OpenSnapshotCopy(t.Context(), v); err == nil {
		t.Fatal("original accepted as a snapshot")
	}
	otherPath := filepath.Join(t.TempDir(), "other.khungthoai")
	if err := os.WriteFile(otherPath, initial, 0600); err != nil {
		t.Fatal(err)
	}
	if err := c.Committed(p.ProjectID, "book", otherPath, false); err != nil {
		t.Fatal(err)
	}
	if _, err := c.OpenOriginal(t.Context(), v); !errors.Is(err, ErrRecoveryChanged) {
		t.Fatal("changed manual path accepted despite identical bytes", err)
	}
	if !bytes.Equal(initial, projectFileBytes(t, path)) || !bytes.Equal(initial, projectFileBytes(t, otherPath)) {
		t.Fatal("checking the original modified a file")
	}
}

func TestRecoveryWriteStagesOnlyReadableSnapshotsAndRespectsPinnedSpace(t *testing.T) {
	c, p, id, first := previewFixture(t, false)
	initial := projectFileBytes(t, first)
	if err := c.SetPinned(p.ProjectID, id, true); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Dir(first)
	assertUnchanged := func() {
		t.Helper()
		files, err := os.ReadDir(dir)
		if err != nil || len(files) != 2 || !bytes.Equal(initial, projectFileBytes(t, first)) {
			t.Fatalf("left a partial snapshot or damaged a pin: %v %v", files, err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	if got, err := c.SaveSnapshot(&cancelOnRead{Context: ctx, cancel: cancel, remaining: 4}, p, "A", ""); !errors.Is(err, context.Canceled) || got != "" {
		t.Fatal("published after mid-write cancellation", err)
	}
	assertUnchanged()
	for _, budget := range []int64{int64(len(initial) - 1), int64(2*len(initial) - 1)} {
		c.autosaveBytes = budget
		if got, err := c.SaveSnapshot(t.Context(), p, "A", ""); !errors.Is(err, ErrRecoveryQuotaExceeded) || got != "" {
			t.Fatal("exceeded storage budget", err)
		}
		assertUnchanged()
	}
	c.autosaveBytes = int64(len(initial) * 2)
	good, err := c.SaveSnapshot(t.Context(), p, "A", "")
	if err != nil || good == id || !bytes.Equal(initial, projectFileBytes(t, filepath.Join(dir, good))) {
		t.Fatal("exact budget write", err)
	}
	if _, err := c.PreviewSnapshot(t.Context(), p.ProjectID, good); err != nil {
		t.Fatal(err)
	}
	next, err := c.SaveSnapshot(t.Context(), p, "A", "")
	if err != nil || next == good || !bytes.Equal(initial, projectFileBytes(t, first)) {
		t.Fatal("failed to rotate the unpinned snapshot", err)
	}
	rows, err := c.List()
	if err != nil || len(rows) != 1 || len(rows[0].Snapshots) != 2 || rows[0].Snapshots[0].ID != next || !rows[0].Snapshots[1].Pinned {
		t.Fatalf("rotation failed: %+v %v", rows, err)
	}
}

func TestRecoveryPreviewImageBoundaries(t *testing.T) {
	c, p, id, path := previewFixture(t, false)
	var jpg, single bytes.Buffer
	img := image.NewGray(image.Rect(0, 0, 4, 5))
	if err := jpeg.Encode(&jpg, img, nil); err != nil {
		t.Fatal(err)
	}
	if err := gif.Encode(&single, img, nil); err != nil {
		t.Fatal(err)
	}
	p.Pages[0].Type, p.Pages[0].ImageBytes = "image/jpeg", jpg.Bytes()
	p.Pages[1].Type, p.Pages[1].ImageBytes = "image/gif", single.Bytes()
	if _, err := WriteProjectAtomic(path, p, "", false); err != nil {
		t.Fatal(err)
	}
	if _, err := c.PreviewSnapshot(t.Context(), p.ProjectID, id); err != nil {
		t.Errorf("valid JPEG and single GIF: %v", err)
	}
	p.Pages[1].Type, p.Pages[1].ImageBytes = "image/png", append(makeTestPNG(t, 5, 5, 2), 1, 2, 3)
	if _, err := WriteProjectAtomic(path, p, "", false); err != nil {
		t.Fatal(err)
	}
	if _, err := c.PreviewSnapshot(t.Context(), p.ProjectID, id); err != domain.ErrInvalidProject {
		t.Errorf("PNG with trailing bytes: %v", err)
	}
}

func TestRecoveryPreviewWebPHeader(t *testing.T) {
	// A single lossless pixel, with and without an extended canvas header.
	pixel, err := base64.StdEncoding.DecodeString("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==")
	if err != nil {
		t.Fatal(err)
	}
	extended := append(bytes.Clone(pixel[:12]), []byte("VP8X\x0a\x00\x00\x00")...)
	extended = append(extended, make([]byte, 10)...)
	extended = append(extended, pixel[12:]...)
	binary.LittleEndian.PutUint32(extended[4:], uint32(len(extended)-8))
	for _, b := range [][]byte{pixel, extended} {
		if err := checkRecoveryWebP(b, 1, 1); err != nil {
			t.Fatal(err)
		}
		if err := checkRecoveryWebP(b, 1, 2); err != domain.ErrInvalidProject {
			t.Fatal("accepted mismatched frame")
		}
	}
	// The outer canvas remains one pixel. The encoded frame exceeds the budget.
	const dim = 6000 - 1
	binary.LittleEndian.PutUint32(extended[39:], dim|dim<<14)
	if err := checkRecoveryWebP(extended, 1, 1); err != ErrRecoveryQuotaExceeded {
		t.Fatalf("frame preflight: %v", err)
	}
}

func TestRecoveryPreviewRejectsChangedSnapshot(t *testing.T) {
	c, p, id, path := previewFixture(t, false)
	v, err := c.PreviewSnapshot(t.Context(), p.ProjectID, id)
	if err != nil {
		t.Fatal(err)
	}
	assertChanged := func(ticket RecoveryPreview) {
		t.Helper()
		if got, err := c.OpenSnapshotCopy(t.Context(), ticket); !errors.Is(err, ErrRecoveryChanged) || got.Pages != nil {
			t.Fatalf("accepted stale approval: %v", err)
		}
	}
	forged := v
	forged.SHA256 = strings.Repeat("0", 64)
	assertChanged(forged)
	assertChanged(RecoveryPreview{})
	encoded, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var replay RecoveryPreview
	if err := json.Unmarshal(encoded, &replay); err != nil {
		t.Fatal(err)
	}
	assertChanged(replay)
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	before := projectFileBytes(t, path)
	after := bytes.Replace(before, []byte("Trang 1"), []byte("Trang X"), 1)
	if bytes.Equal(before, after) {
		t.Fatal("fixture missing text")
	}
	if err := os.WriteFile(path, after, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	assertChanged(v)
	fresh, err := c.PreviewSnapshot(t.Context(), p.ProjectID, id)
	if err != nil || fresh.SHA256 != shaHex(after) {
		t.Fatalf("replacement should be independently valid: %v", err)
	}
	if _, err := WriteProjectAtomic(path, p, "", false); err != nil {
		t.Fatal(err)
	}
	assertChanged(fresh)
}

func TestRecoveryPreviewInvalidBodies(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(*domain.Project)
		want   error
	}{
		{"wrong project", func(p *domain.Project) { p.ProjectID = newCatalogUUID() }, ErrRecoveryMismatch},
		{"truncated image with valid declared length", func(p *domain.Project) { b := p.Pages[1].ImageBytes; p.Pages[1].ImageBytes = b[:len(b)-12] }, domain.ErrInvalidProject},
		{"wrong MIME", func(p *domain.Project) { p.Pages[1].Type = "image/jpeg" }, domain.ErrInvalidProject},
		{"damaged panel", func(p *domain.Project) {
			a := p.Pages[0].ComicLayout.Panels[0].Artwork
			a.Payload[len(a.Payload)-1] ^= 1
		}, domain.ErrInvalidProject},
		{"pixel quota", func(p *domain.Project) { p.Pages[0].ImageBytes = pngWithDimensions(p.Pages[0].ImageBytes, 6000, 6000) }, ErrRecoveryQuotaExceeded},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, p, id, path := previewFixture(t, false)
			pid := p.ProjectID
			tc.change(&p)
			if _, err := WriteProjectAtomic(path, p, "", false); err != nil {
				t.Fatal(err)
			}
			if v, err := c.PreviewSnapshot(t.Context(), pid, id); !errors.Is(err, tc.want) || v != (RecoveryPreview{}) {
				t.Fatalf("got %v, want %v", err, tc.want)
			}
		})
	}
	c, p, id, path := previewFixture(t, false)
	data := projectFileBytes(t, path)
	invalidJSON := bytes.Clone(data)
	invalidJSON[domain.ProjectHeaderSize] = '!'
	for _, bad := range [][]byte{data[:len(data)-1], invalidJSON, flipByte(data, domain.ProjectHeaderSize), append(bytes.Clone(data), 0)} {
		if err := os.WriteFile(path, bad, 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := c.PreviewSnapshot(t.Context(), p.ProjectID, id); !errors.Is(err, domain.ErrInvalidProject) {
			t.Fatalf("corrupt container: %v", err)
		}
	}
}

func TestRecoveryPreviewGuardsAndCancellation(t *testing.T) {
	c, p, id, path := previewFixture(t, false)
	for _, bad := range []string{"", "../" + id, "nested/" + id, `nested\` + id, path, "1-" + strings.Repeat("-", 36) + domain.ProjectExtension, "999999999999999999999-" + newCatalogUUID() + domain.ProjectExtension} {
		if _, err := c.PreviewSnapshot(t.Context(), p.ProjectID, bad); err != ErrRecoveryUnsafePath {
			t.Fatalf("unsafe snapshot returned %v", err)
		}
	}
	if _, err := c.PreviewSnapshot(t.Context(), "../"+p.ProjectID, id); err != ErrRecoveryUnsafePath {
		t.Fatal(err)
	}
	if _, err := c.PreviewSnapshot(t.Context(), newCatalogUUID(), id); err != ErrRecoveryUnavailable {
		t.Fatalf("unexpected missing file error: %v", err)
	}
	v, err := c.PreviewSnapshot(t.Context(), p.ProjectID, id)
	if err != nil {
		t.Fatal(err)
	}
	c.autosaveBytes = v.Size - 1
	if _, err := c.PreviewSnapshot(t.Context(), p.ProjectID, id); err != ErrRecoveryQuotaExceeded {
		t.Fatal(err)
	}
	if _, err := c.OpenSnapshotCopy(t.Context(), v); err != ErrRecoveryQuotaExceeded {
		t.Fatal(err)
	}
	c.autosaveBytes = v.Size
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	if _, err := c.PreviewSnapshot(&cancelOnRead{Context: ctx, cancel: cancel, remaining: 5}, p.ProjectID, id); !errors.Is(err, context.Canceled) {
		t.Fatalf("mid-read cancellation: %v", err)
	}
	if got, err := c.OpenSnapshotCopy(ctx, v); !errors.Is(err, context.Canceled) || got.Pages != nil {
		t.Fatalf("canceled copy: %v", err)
	}
}

func TestRecoveryPreviewRejectsLinkedProject(t *testing.T) {
	c, p, id, path := previewFixture(t, false)
	alias := newCatalogUUID()
	if runtime.GOOS == "windows" {
		cmd := exec.Command(filepath.Join(os.Getenv("SystemRoot"), "System32", "cmd.exe"), "/d", "/c", "mklink", "/J", alias, p.ProjectID)
		cmd.Dir = c.rootDir
		if err := cmd.Run(); err != nil {
			t.Fatal(err)
		}
	} else {
		if err := os.Symlink(filepath.Dir(path), filepath.Join(c.rootDir, alias)); err != nil {
			t.Fatal(err)
		}
		link := "1-" + newCatalogUUID() + domain.ProjectExtension
		if err := os.Symlink(path, filepath.Join(filepath.Dir(path), link)); err != nil {
			t.Fatal(err)
		}
		if _, err := c.PreviewSnapshot(t.Context(), p.ProjectID, link); err != ErrRecoveryUnsafePath {
			t.Fatal(err)
		}
	}
	if _, err := c.PreviewSnapshot(t.Context(), alias, id); err != ErrRecoveryUnsafePath {
		t.Fatalf("linked folder: %v", err)
	}
}
