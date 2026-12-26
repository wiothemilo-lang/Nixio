package appcore

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

func editFirstDialogue(t *testing.T, c *Controller, text string) document.Snapshot {
	t.Helper()
	before := c.Engine.Snapshot()
	id := document.BoxKey(before.Project.Pages[0].Boxes[0])
	_, after, err := c.Engine.ApplyAt(before.State, document.UpdateBoxTextCommand{PageIndex: 0, BoxID: id, Text: text})
	if err != nil || !after.State.Dirty {
		t.Fatalf("could not create an unsaved edit: %v", err)
	}
	return after
}

func readProjectFixtureFile(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func writeChapterFixture(t *testing.T, path string, p domain.Project) {
	t.Helper()
	if _, err := storage.WriteProjectAtomic(path, p, "", false); err != nil {
		t.Fatal(err)
	}
}

func TestDirtyChapterTransitionsPreserveTheChosenVersion(t *testing.T) {
	for _, action := range []struct {
		name, kind string
		result     DocumentKind
	}{
		{"close chapter", "close", DocNone},
		{"open saved chapter", "open_file", DocFile},
		{"open practice sample", "open_sample", DocSamplePractice},
		{"create new chapter", "new_project", DocNewUnsaved},
	} {
		for _, decision := range []string{"cancel", "discard", "save first"} {
			t.Run(action.name+"/"+decision, func(t *testing.T) {
				dir := t.TempDir()
				c := NewController(Options{UserDataDir: filepath.Join(dir, "data")})
				t.Cleanup(c.Shutdown)
				oldPath, newPath := filepath.Join(dir, "active.khungthoai"), filepath.Join(dir, "next.khungthoai")
				oldProject, nextProject := makeProjectFixture(t, "last saved"), makeProjectFixture(t, "next chapter")
				writeChapterFixture(t, oldPath, oldProject)
				writeChapterFixture(t, newPath, nextProject)
				oldBytes, newBytes := readProjectFixtureFile(t, oldPath), readProjectFixtureFile(t, newPath)
				if _, err := c.OpenFile(oldPath, false); err != nil {
					t.Fatal(err)
				}
				before := editFirstDialogue(t, c, "unsaved edit")
				var promptErr error
				switch action.result {
				case DocNone:
					_, promptErr = c.CloseDocument(false)
				case DocFile:
					_, promptErr = c.OpenFile(newPath, false)
				case DocSamplePractice:
					_, promptErr = c.OpenSample(nextProject, false)
				case DocNewUnsaved:
					_, promptErr = c.OpenNewProject(nextProject, false)
				}
				prompt := c.PendingTransition()
				if !errors.Is(promptErr, ErrNeedsConfirmation) || prompt == nil || prompt.Kind != action.kind {
					t.Fatalf("incorrect dirty guard for %s: %+v, %v", action.kind, prompt, promptErr)
				}
				if !reflect.DeepEqual(c.Engine.Snapshot(), before) || c.ActivePath() != oldPath {
					t.Fatal("showing the confirmation changed the active document")
				}
				if decision == "cancel" {
					c.CancelTransition()
					if !reflect.DeepEqual(c.Engine.Snapshot(), before) || c.ActivePath() != oldPath || c.DocKind() != DocFile {
						t.Fatal("cancel lost the unsaved edit, history, or path")
					}
				} else {
					resolved, err := c.ResolveTransition(decision == "save first", "")
					if err != nil {
						t.Fatal(err)
					}
					wantPath := ""
					if action.result == DocFile {
						wantPath = newPath
					}
					if resolved.State.Dirty || resolved.State.Generation == before.State.Generation || resolved.CanUndo || c.DocKind() != action.result || c.ActivePath() != wantPath {
						t.Fatalf("incorrect session after transition: %+v, kind=%s, path=%q", resolved.State, c.DocKind(), c.ActivePath())
					}
					if action.result == DocNone {
						if len(resolved.Project.Pages) != 0 {
							t.Fatal("close left pages in the active document")
						}
					} else if resolved.Project.ProjectID != nextProject.ProjectID || resolved.Project.Pages[0].Boxes[0].Text != "next chapter" {
						t.Fatal("transition loaded the wrong chapter")
					}
				}
				if c.PendingTransition() != nil {
					t.Fatal("resolved prompt remained active")
				}
				if decision == "save first" {
					saved, err := storage.ReadProjectFile(oldPath, false)
					if err != nil || saved.ProjectID != oldProject.ProjectID || saved.Pages[0].Boxes[0].Text != "unsaved edit" {
						t.Fatalf("did not save the edit to the original chapter: %v", err)
					}
					if !bytes.Equal(readProjectFixtureFile(t, oldPath+".bak"), oldBytes) {
						t.Fatal("backup does not contain the previous saved bytes")
					}
				} else if !bytes.Equal(readProjectFixtureFile(t, oldPath), oldBytes) {
					t.Fatal("cancel or discard changed the original file")
				}
				if !bytes.Equal(readProjectFixtureFile(t, newPath), newBytes) {
					t.Fatal("transition changed the destination chapter")
				}
			})
		}
	}
}

func TestTransitionRemainsPendingAfterSaveFailure(t *testing.T) {
	for _, tc := range []struct {
		name, firstDest string
		wantErr         error
	}{
		{"new chapter requires a destination", "", ErrSaveDestinationRequired},
		{"destination is a directory", "blocked", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			c := NewController(Options{UserDataDir: filepath.Join(dir, "data")})
			t.Cleanup(c.Shutdown)
			project := makeProjectFixture(t, "initial")
			if _, err := c.OpenNewProject(project, false); err != nil {
				t.Fatal(err)
			}
			before := editFirstDialogue(t, c, "keep me")
			if _, err := c.CloseDocument(false); !errors.Is(err, ErrNeedsConfirmation) {
				t.Fatalf("expected close confirmation, got %v", err)
			}
			firstDest := tc.firstDest
			if firstDest != "" {
				firstDest = filepath.Join(dir, firstDest)
				if err := os.Mkdir(firstDest, 0700); err != nil {
					t.Fatal(err)
				}
			}
			_, err := c.ResolveTransition(true, firstDest)
			if err == nil || (tc.wantErr != nil && !errors.Is(err, tc.wantErr)) {
				t.Fatalf("expected save failure, got %v", err)
			}
			if c.PendingTransition() == nil || c.PendingTransition().Kind != "close" || !reflect.DeepEqual(c.Engine.Snapshot(), before) || c.ActivePath() != "" {
				t.Fatal("failed save lost the pending transition or the unsaved edit")
			}
			retry := filepath.Join(dir, "saved-on-retry.khungthoai")
			if _, err := c.ResolveTransition(true, retry); err != nil {
				t.Fatal(err)
			}
			got, err := storage.ReadProjectFile(retry, false)
			if err != nil || got.ProjectID != project.ProjectID || got.Pages[0].Boxes[0].Text != "keep me" || c.PendingTransition() != nil || c.DocKind() != DocNone {
				t.Fatalf("retry did not preserve and close the chapter: %v", err)
			}
		})
	}
}

func TestRecoverySnapshotsPreserveUnsavedDialogue(t *testing.T) {
	for _, source := range []string{"new unsaved chapter", "saved chapter with later edits"} {
		t.Run(source, func(t *testing.T) {
			dir := t.TempDir()
			c := NewController(Options{UserDataDir: filepath.Join(dir, "data")})
			t.Cleanup(c.Shutdown)
			project := makeProjectFixture(t, "initial")
			if _, err := c.OpenNewProject(project, false); err != nil {
				t.Fatal(err)
			}
			var original []byte
			activePath := ""
			if source == "saved chapter with later edits" {
				activePath = filepath.Join(dir, "saved.khungthoai")
				if _, err := c.SaveProject(activePath); err != nil {
					t.Fatal(err)
				}
				original = readProjectFixtureFile(t, activePath)
			}
			for _, text := range []string{"autosaved dialogue", "more unsaved dialogue"} {
				edited := editFirstDialogue(t, c, text)
				id, err := c.SaveRecoverySnapshot()
				if err != nil {
					t.Fatal(err)
				}
				state := c.Engine.Snapshot().State
				if state.RecoveryStatus != "verified" || state.RecoveredRevision != edited.State.Revision || state.SavedRevision != edited.State.SavedRevision || !state.Dirty || c.ActivePath() != activePath {
					t.Fatalf("autosave altered the manual save state: %+v", state)
				}
				path, err := c.Catalog.Resolve(project.ProjectID, id, false)
				if err != nil {
					t.Fatal(err)
				}
				recovered, err := storage.ReadProjectFile(path, false)
				if err != nil || recovered.ProjectID != project.ProjectID || recovered.Pages[0].Boxes[0].Text != text || !bytes.Equal(recovered.Pages[0].ImageBytes, project.Pages[0].ImageBytes) {
					t.Fatalf("recovery snapshot lost the source image or unsaved dialogue: %v", err)
				}
			}
			if original != nil && !bytes.Equal(readProjectFixtureFile(t, activePath), original) {
				t.Fatal("autosave overwrote the manually saved chapter")
			}
			list, err := c.Catalog.List()
			if err != nil || len(list) != 1 || len(list[0].Snapshots) != 2 || list[0].Snapshots[0].UpdatedAt <= list[0].Snapshots[1].UpdatedAt {
				t.Fatalf("expected two ordered snapshots in the catalog, got %+v, %v", list, err)
			}
		})
	}
}
