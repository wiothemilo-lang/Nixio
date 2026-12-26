package storage

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// Build the wire format without the production writer, which always chooses
// the minimum writable version and would silently turn a v1 fixture into v2.
func assembleProject(t *testing.T, manifest domain.Project, payloads ...[]byte) []byte {
	t.Helper()
	body, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	out := make([]byte, domain.ProjectHeaderSize)
	copy(out, domain.ProjectMagic)
	binary.LittleEndian.PutUint32(out[len(domain.ProjectMagic):], uint32(len(body)))
	out = append(out, body...)
	for _, payload := range payloads {
		out = append(out, payload...)
	}
	return out
}

func TestProjectReadsEverySupportedVersion(t *testing.T) {
	for version := 1; version <= 6; version++ {
		for _, lazy := range []bool{false, true} {
			t.Run(fmt.Sprintf("v%d/lazy=%t", version, lazy), func(t *testing.T) {
				p, _ := buildMultiPageProject(t, 2)
				p.Version = version
				p.CurrentPage = 1
				for i := range p.Pages {
					p.Pages[i].Boxes[0].FillShape = "rect"
				}
				first := &p.Pages[0]
				var art []byte
				if version >= 3 {
					p.TemplateID = "manga-default"
				}
				if version >= 4 {
					first.Layers = domain.DefaultLayers()
					first.Layers[2].Locked = true
					first.Layers[2].Opacity = .5
				}
				if version >= 5 {
					art = makeTestPNG(t, 9, 5, 91)
					first.ComicLayout = &domain.ComicLayout{Width: 1200, Height: 1800, Panels: []domain.ComicPanel{{
						X: 50, Y: 60, Width: 400, Height: 450,
						Artwork: &domain.ArtworkMeta{Name: "挿絵.png", Type: "image/png", Size: int64(len(art))},
					}}}
				}
				if version >= 6 {
					first.Boxes[0].FillShape = "thought"
					first.Boxes[0].Text = "Tiếng Việt\n日本語"
					tail := 47.0
					first.Boxes[0].TailX = &tail
				}
				raw := assembleProject(t, p, first.ImageBytes, art, p.Pages[1].ImageBytes)
				path := filepath.Join(t.TempDir(), "chương.khungthoai")
				if err := os.WriteFile(path, raw, 0600); err != nil {
					t.Fatal(err)
				}
				got, err := ReadProjectFile(path, lazy)
				if err != nil {
					t.Fatal(err)
				}
				if got.Version != version || got.ProjectID != p.ProjectID || len(got.Pages) != 2 || got.CurrentPage != 1 || got.TemplateID != p.TemplateID {
					t.Fatalf("project metadata lost for v%d: %+v", version, got)
				}
				for i, page := range got.Pages {
					want := p.Pages[i]
					if page.ExchangeID != want.ExchangeID || page.Boxes[0].ExchangeID != want.Boxes[0].ExchangeID || page.Boxes[0].Text != want.Boxes[0].Text {
						t.Fatalf("page %d lost its identity or dialogue", i)
					}
					scan := page.ImageBytes
					if lazy {
						if len(scan) != 0 {
							t.Fatal("lazy open loaded image bytes")
						}
						scan, err = ReadPageBytes(path, page.ImageOffset, page.Size)
						if err != nil {
							t.Fatal(err)
						}
					}
					if !bytes.Equal(scan, want.ImageBytes) {
						t.Fatalf("page %d did not resolve to its own scan", i)
					}
				}
				if version >= 4 {
					layer := got.Pages[0].Layers[2]
					if layer.Kind != domain.LayerText || !layer.Locked || layer.Opacity != .5 {
						t.Fatalf("layer settings changed: %+v", layer)
					}
				}
				if version >= 5 {
					panel := got.Pages[0].ComicLayout.Panels[0]
					if panel.X != 50 || panel.Height != 450 || panel.Artwork.Name != "挿絵.png" || panel.Artwork.Size != int64(len(art)) {
						t.Fatalf("layout metadata lost: %+v", panel)
					}
					if lazy {
						if len(panel.Artwork.Payload) != 0 {
							t.Fatal("lazy open loaded panel artwork")
						}
					} else if !bytes.Equal(panel.Artwork.Payload, art) {
						t.Fatal("artwork bytes were confused with another scan")
					}
				}
				if version >= 6 {
					box := got.Pages[0].Boxes[0]
					if box.FillShape != "thought" || box.TailX == nil || *box.TailX != 47 {
						t.Fatalf("balloon shape or tail changed: %+v", box.Style)
					}
				}
			})
		}
	}
}

func TestProjectRejectsBrokenContainerBeforeReturningPartialPages(t *testing.T) {
	p, _ := buildMultiPageProject(t, 2)
	p.Version = 6
	payload := bytes.Join([][]byte{p.Pages[0].ImageBytes, p.Pages[1].ImageBytes}, nil)
	modified := func(edit func(*domain.Project)) []byte {
		pages := append([]domain.Page(nil), p.Pages...)
		project := p
		project.Pages = pages
		edit(&project)
		return assembleProject(t, project, payload)
	}
	raw := assembleProject(t, p, payload)
	headLen := domain.ProjectHeaderSize
	headerWithLength := func(n uint32) []byte {
		data := bytes.Clone(raw)
		binary.LittleEndian.PutUint32(data[len(domain.ProjectMagic):headLen], n)
		return data
	}
	invalidJSON := bytes.Clone(raw)
	invalidJSON[headLen] = '['
	malformedUTF8 := bytes.Clone(raw)
	malformedUTF8[headLen+2] = 0xff
	for _, tc := range []struct {
		name string
		data []byte
		err  error
	}{
		{"empty", nil, domain.ErrInvalidProject},
		{"partial length word", raw[:headLen-1], domain.ErrInvalidProject},
		{"wrong signature", flipByte(raw, 0), domain.ErrInvalidProject},
		{"zero length manifest", headerWithLength(0), domain.ErrInvalidProject},
		{"manifest above limit", headerWithLength(domain.ManifestLimit + 1), domain.ErrInvalidProject},
		{"truncated manifest", raw[:headLen+5], domain.ErrInvalidProject},
		{"malformed JSON", invalidJSON, domain.ErrInvalidProject},
		{"malformed UTF-8", malformedUTF8, domain.ErrInvalidProject},
		{"version before v1", modified(func(p *domain.Project) { p.Version = 0 }), domain.ErrInvalidProject},
		{"unrecognized future version", modified(func(p *domain.Project) { p.Version = 7 }), domain.ErrUnsupportedVersion},
		{"missing page collection", modified(func(p *domain.Project) { p.Pages = nil }), domain.ErrInvalidProject},
		{"misdeclared second scan size", modified(func(p *domain.Project) { p.Pages[1].Size++ }), domain.ErrInvalidProject},
		{"duplicate page identity", modified(func(p *domain.Project) { p.Pages[1].ExchangeID = p.Pages[0].ExchangeID }), domain.ErrInvalidProject},
		{"absent final scan byte", raw[:len(raw)-1], domain.ErrInvalidProject},
		{"trailing data after final scan", append(bytes.Clone(raw), 0), domain.ErrInvalidProject},
	} {
		for _, lazy := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/lazy=%t", tc.name, lazy), func(t *testing.T) {
				got, err := ReadProject(bytes.NewReader(tc.data), int64(len(tc.data)), lazy)
				if !errors.Is(err, tc.err) || len(got.Pages) != 0 {
					t.Fatalf("wanted %v with no partial project, got %v with %d pages", tc.err, err, len(got.Pages))
				}
			})
		}
	}
}

func TestAtomicSaveKeepsPrimaryAndBackupWhenLazySourceChanges(t *testing.T) {
	for _, tc := range []struct {
		name     string
		missing  int64
		samePath bool
	}{
		{"source loses its last byte", 1, false},
		{"source loses entire last scan", 0, false},
		{"saving over the shortened source", 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			dest := filepath.Join(dir, "chapter.khungthoai")
			source := filepath.Join(dir, "source.khungthoai")
			if tc.samePath {
				source = dest
			}
			p, _ := buildMultiPageProject(t, 2)
			if _, err := WriteProjectAtomic(source, p, "", false); err != nil {
				t.Fatal(err)
			}
			lazy, err := ReadProjectFile(source, true)
			if err != nil {
				t.Fatal(err)
			}
			end := lazy.Pages[1].ImageOffset + lazy.Pages[1].Size
			missing := tc.missing
			if missing == 0 {
				missing = lazy.Pages[1].Size
			}
			if err := os.Truncate(source, end-missing); err != nil {
				t.Fatal(err)
			}
			if !tc.samePath {
				if _, err := WriteProjectAtomic(dest, p, "", false); err != nil {
					t.Fatal(err)
				}
			}
			backup := dest + ".bak"
			backupProject, _ := buildMultiPageProject(t, 1)
			backupProject.Pages[0].Boxes[0].Text = "previous saved revision"
			if _, err := WriteProjectAtomic(backup, backupProject, "", false); err != nil {
				t.Fatal(err)
			}
			before := projectFileBytes(t, dest)
			priorBackup := projectFileBytes(t, backup)
			lazy.Pages[0].Boxes[0].Text = "edited dialogue"
			if _, err := WriteProjectAtomic(dest, lazy, source, true); !errors.Is(err, io.EOF) {
				t.Errorf("expected EOF for a short page payload, got %v", err)
			}
			if !bytes.Equal(projectFileBytes(t, dest), before) || !bytes.Equal(projectFileBytes(t, backup), priorBackup) {
				t.Error("a failed save replaced the destination or its backup")
			}
			leftovers, err := filepath.Glob(filepath.Join(dir, "*.tmp"))
			if err != nil || len(leftovers) != 0 {
				t.Fatalf("left temporary artifacts: %v, %v", leftovers, err)
			}
		})
	}
}

func projectFileBytes(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}
