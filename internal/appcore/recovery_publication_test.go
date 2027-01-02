package appcore

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

// Run against the real consumer so image.Decode has the same codec set as
// the editor. Storage must not directly depend on x/image or render.
func TestRecoveryPreviewWebP(t *testing.T) {
	pixel, err := base64.StdEncoding.DecodeString("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==")
	if err != nil {
		t.Fatal(err)
	}
	extended := append(bytes.Clone(pixel[:12]), []byte("VP8X\x0a\x00\x00\x00")...)
	extended = append(extended, make([]byte, 10)...)
	extended = append(extended, pixel[12:]...)
	binary.LittleEndian.PutUint32(extended[4:], uint32(len(extended)-8))
	p := makeProjectFixture(t, "WebP")
	c := storage.NewRecoveryCatalog(t.TempDir())
	id, path, err := c.Prepare(p.ProjectID, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, b := range [][]byte{pixel, extended} {
		p.Pages[0].Type, p.Pages[0].ImageBytes = "image/webp", b
		if _, err := storage.WriteProjectAtomic(path, p, "", false); err != nil {
			t.Fatal(err)
		}
		v, err := c.PreviewSnapshot(t.Context(), p.ProjectID, id)
		if err != nil {
			t.Fatal(err)
		}
		got, err := c.OpenSnapshotCopy(t.Context(), v)
		if err != nil || !bytes.Equal(got.Pages[0].ImageBytes, b) {
			t.Fatalf("WebP copy: %v", err)
		}
	}
	const dim = 6000 - 1
	binary.LittleEndian.PutUint32(extended[39:], dim|dim<<14)
	if _, err := storage.WriteProjectAtomic(path, p, "", false); err != nil {
		t.Fatal(err)
	}
	if _, err := c.PreviewSnapshot(t.Context(), p.ProjectID, id); err != storage.ErrRecoveryQuotaExceeded {
		t.Fatalf("frame preflight: %v", err)
	}
}

func TestRecoveryCatalogFailureIsNotVerified(t *testing.T) {
	dir := t.TempDir()
	c := NewController(Options{UserDataDir: dir, DisableAI: true})
	t.Cleanup(c.Shutdown)
	if _, err := c.OpenNewProject(makeProjectFixture(t, "before"), false); err != nil {
		t.Fatal(err)
	}
	editFirstDialogue(t, c, "keep this edit")
	firstID, err := c.SaveRecoverySnapshot()
	if err != nil {
		t.Fatal(err)
	}
	first := c.Snapshot().State
	second := editFirstDialogue(t, c, "also keep the latest edit")
	// A directory at the metadata destination gives deterministic failure on
	// both Windows and Unix, including CI accounts with elevated file access.
	meta := filepath.Join(dir, "projects", first.ProjectID, "metadata.json")
	if err := os.Rename(meta, meta+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(meta, 0700); err != nil {
		t.Fatal(err)
	}
	id, err := c.SaveRecoverySnapshot()
	if err == nil || id != "" {
		t.Errorf("reported a verified snapshot after metadata commit failed: id=%q err=%v", id, err)
	}
	after := c.Snapshot()
	if after.State.RecoveryStatus != "failed" || after.State.RecoveredRevision != first.RecoveredRevision ||
		after.State.SavedRevision != first.SavedRevision || !after.State.Dirty || after.State.Revision != second.State.Revision ||
		after.Project.Pages[0].Boxes[0].Text != "also keep the latest edit" || c.ActivePath() != "" {
		t.Errorf("catalog failure damaged the save or recovery state: %+v", after.State)
	}
	snapshot := filepath.Join(dir, "projects", first.ProjectID, firstID)
	p, err := storage.ReadProjectFile(snapshot, false)
	if err != nil || p.ProjectID != first.ProjectID || p.Pages[0].Boxes[0].Text != "keep this edit" {
		t.Fatal("prior recovery was lost", err)
	}
}
