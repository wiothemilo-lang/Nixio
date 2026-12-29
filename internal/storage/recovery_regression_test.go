package storage

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

type failedProjectWriter struct{ err error }

func (w failedProjectWriter) Write([]byte) (int, error) { return 0, w.err }

func TestProjectEncoderKeepsSnapshotImmutableOnWriteFailure(t *testing.T) {
	p, _ := buildMultiPageProject(t, 1)
	pg := &p.Pages[0]
	pg.ID, pg.ExchangeID, pg.Size = pg.ExchangeID, "", 0
	box := &pg.Boxes[0]
	box.ID, box.ExchangeID = box.ExchangeID, ""
	art := &domain.ArtworkMeta{Name: "panel.png", Type: "image/png", Payload: makeTestPNG(t, 10, 10, 25)}
	pg.ComicLayout = &domain.ComicLayout{Width: 1200, Height: 1800, Panels: []domain.ComicPanel{{Width: 100, Height: 100, Artwork: art}}}
	if _, _, err := EncodeProjectToWriter(failedProjectWriter{io.ErrShortWrite}, p, nil); !errors.Is(err, io.ErrShortWrite) {
		t.Fatalf("write failure: %v", err)
	}
	if pg.ExchangeID != "" || box.ExchangeID != "" || pg.Size != 0 || art.Size != 0 {
		t.Error("failed save modified snapshot metadata")
	}
	path := filepath.Join(t.TempDir(), "chapter.khungthoai")
	if _, err := WriteProjectAtomic(path, p, "", false); err != nil {
		t.Fatal(err)
	}
	got, err := ReadProjectFile(path, false)
	if err != nil {
		t.Fatal(err)
	}
	page := got.Pages[0]
	if page.ExchangeID != pg.ID || page.Boxes[0].ExchangeID != box.ID || page.Size != int64(len(pg.ImageBytes)) || page.ComicLayout.Panels[0].Artwork.Size != int64(len(art.Payload)) {
		t.Fatal("save did not derive identifiers and sizes in the written manifest")
	}
	if pg.ExchangeID != "" || box.ExchangeID != "" || pg.Size != 0 || art.Size != 0 {
		t.Error("successful save modified snapshot metadata")
	}
}

func TestRecoveryRetentionAfterClockRollbackKeepsNewSnapshot(t *testing.T) {
	for _, update := range []bool{false, true} {
		t.Run(fmt.Sprintf("update=%t", update), func(t *testing.T) {
			root := t.TempDir()
			p, _ := buildMultiPageProject(t, 1)
			first := NewRecoveryCatalog(root)
			// Simulate an earlier process whose clock was one day ahead.
			first.lastTimestamp = time.Now().Add(24 * time.Hour).UnixMilli()
			limit := MaxAutosaveSnapshots
			if update {
				limit = MaxUpdateSnapshots
			}
			var oldest string
			for i := range limit {
				_, target, err := first.Prepare(p.ProjectID, update)
				if err != nil {
					t.Fatal(err)
				}
				if i == 0 {
					oldest = target
				}
				if _, err := WriteProjectAtomic(target, p, "", false); err != nil {
					t.Fatal(err)
				}
			}
			fresh := NewRecoveryCatalog(root)
			id, target, err := fresh.Prepare(p.ProjectID, update)
			if err != nil {
				t.Fatal(err)
			}
			p.Pages[0].Boxes[0].Text = "unsaved after restart"
			if _, err := WriteProjectAtomic(target, p, "", false); err != nil {
				t.Fatal(err)
			}
			hash := shaHex(projectFileBytes(t, target))
			if err := fresh.Committed(p.ProjectID, "chapter", "", update); err != nil {
				t.Fatal(err)
			}
			list, err := fresh.List()
			if err != nil || len(list) != 1 || list[0].Saved || len(list[0].Snapshots) != limit || list[0].Snapshots[0].ID != id {
				t.Errorf("latest recovery is missing or incorrectly marked saved: %v", err)
			}
			if _, err := os.Stat(oldest); !os.IsNotExist(err) {
				t.Errorf("oldest snapshot was not pruned: %v", err)
			}
			if shaHex(projectFileBytes(t, target)) != hash {
				t.Fatal("new snapshot changed during retention")
			}
		})
	}
}

func TestRecoveryIdentityRejectsShortContainer(t *testing.T) {
	p, _ := buildMultiPageProject(t, 1)
	path := filepath.Join(t.TempDir(), "snapshot.khungthoai")
	res, err := WriteProjectAtomic(path, p, "", false)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(path, res.Bytes-1); err != nil {
		t.Fatal(err)
	}
	if id, err := ReadIdentity(path); id != nil || !errors.Is(err, domain.ErrInvalidProject) {
		t.Fatalf("truncated snapshot was reported as readable: id=%+v err=%v", id, err)
	}
}
