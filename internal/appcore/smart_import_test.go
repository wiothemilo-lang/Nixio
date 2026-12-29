package appcore

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"image"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// Uncompressed PNGs allow same-length replacements with different pixels.
func importFixturePNG(t testing.TB, side int, seed byte) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, side, side))
	for i := range img.Pix {
		img.Pix[i] = byte(i) + seed
	}
	var out bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.NoCompression}
	if err := enc.Encode(&out, img); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func writeImportFixture(t testing.TB, path string, raw []byte) {
	t.Helper()
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
}

func importFixtureZIP(t testing.TB, raw []byte, names ...string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, name := range names {
		w, err := zw.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(raw); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

const importDuplicateCount = 100

func importDuplicates(t testing.TB) (string, []byte) {
	t.Helper()
	dir := t.TempDir()
	raw := importFixturePNG(t, 64, 1)
	for i := 0; i <= importDuplicateCount; i++ {
		writeImportFixture(t, filepath.Join(dir, fmt.Sprintf("頁%d.png", i)), raw)
	}
	return dir, raw
}

func importPayloadBytes(plan SmartImportPlan) int {
	total := 0
	for _, item := range plan.Items {
		total += cap(item.Bytes)
	}
	return total
}

func TestSmartImportPlanReleasesPayloadAndCanKeepDuplicate(t *testing.T) {
	dir, raw := importDuplicates(t)
	plan, err := PlanSmartImport([]string{dir})
	if err != nil || len(plan.Items) != importDuplicateCount+1 {
		t.Fatalf("items=%d err=%v", len(plan.Items), err)
	}
	hash := sha256Hex(raw)
	for i, item := range plan.Items {
		if item.Name != fmt.Sprintf("頁%d.png", i) || item.Hash != hash || item.Size != int64(len(raw)) || item.Skip != (i != 0) {
			t.Fatalf("wrong metadata or selection at %d", i)
		}
		if i > 0 && (item.DuplicateOf != plan.Items[0].Name || item.Warning == "") {
			t.Fatalf("missing duplicate warning at %d", i)
		}
	}
	if held := importPayloadBytes(plan); held != 0 {
		t.Errorf("plan retained %d payload bytes for %d inputs of %d bytes each", held, len(plan.Items), len(raw))
	}
	plan.Items[10].Skip = false
	proj, err := BuildProjectFromImport(plan, "rtl", true)
	if err != nil || len(proj.Pages) != 2 || proj.Pages[0].Name != "頁10.png" || proj.Pages[1].Name != "頁0.png" {
		t.Fatalf("explicit selection or reversal lost: pages=%d err=%v", len(proj.Pages), err)
	}
	for _, page := range proj.Pages {
		if !bytes.Equal(page.ImageBytes, raw) {
			t.Fatal("original pixels or encoding changed")
		}
	}
}

func TestSmartImportRejectsChangedSourceWithoutPartialProject(t *testing.T) {
	for _, ext := range []string{".png", ".zip"} {
		t.Run(ext, func(t *testing.T) {
			dir := t.TempDir()
			writeImportFixture(t, filepath.Join(dir, "1.png"), importFixturePNG(t, 8, 1))
			path := filepath.Join(dir, "2#章"+ext)
			asset := func(seed byte) []byte {
				raw := importFixturePNG(t, 8, seed)
				if ext == ".zip" {
					return importFixtureZIP(t, raw, "章/2#頁.png")
				}
				return raw
			}
			before, after := asset(2), asset(3)
			if len(before) != len(after) || bytes.Equal(before, after) {
				t.Fatal("invalid replacement fixture")
			}
			writeImportFixture(t, path, before)
			original, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			plan, err := PlanSmartImport([]string{dir})
			if err != nil || len(plan.Items) != 2 || plan.Items[1].Skip {
				t.Fatalf("items=%d err=%v", len(plan.Items), err)
			}
			if _, err := BuildProjectFromImport(plan, "ltr", false); err != nil {
				t.Fatalf("unchanged source rejected: %v", err)
			}
			writeImportFixture(t, path, after)
			// A timestamp/size-only check must not pass this replacement.
			if err := os.Chtimes(path, original.ModTime(), original.ModTime()); err != nil {
				t.Fatal(err)
			}
			proj, err := BuildProjectFromImport(plan, "ltr", false)
			if !errors.Is(err, ErrImportSourceChanged) || len(proj.Pages) != 0 {
				t.Fatalf("changed source accepted: pages=%d err=%v", len(proj.Pages), err)
			}
			plan.Items[1].Skip = true
			if proj, err := BuildProjectFromImport(plan, "ltr", false); err != nil || len(proj.Pages) != 1 {
				t.Fatalf("skipped source blocked valid selection: %v", err)
			}
		})
	}
}

func TestSmartImportRequiresExplicitSplit(t *testing.T) {
	dir := t.TempDir()
	for i := 0; i <= domain.ProjectPageLimit; i++ {
		writeImportFixture(t, filepath.Join(dir, fmt.Sprintf("%d.png", i)), importFixturePNG(t, 4, byte(i)))
	}
	plan, err := PlanSmartImport([]string{dir})
	if err != nil || len(plan.Items) != domain.ProjectPageLimit+1 {
		t.Fatalf("items=%d err=%v", len(plan.Items), err)
	}
	if len(plan.Warnings) == 0 {
		t.Error("missing chapter split warning")
	}
	if proj, err := BuildProjectFromImport(plan, "rtl", true); !errors.Is(err, ErrImportPageLimit) || len(proj.Pages) != 0 {
		t.Errorf("silently truncated chapter: pages=%d err=%v", len(proj.Pages), err)
	}
	plan.Items[0].Skip = true
	proj, err := BuildProjectFromImport(plan, "rtl", true)
	if err != nil || len(proj.Pages) != domain.ProjectPageLimit || proj.Pages[0].Name != plan.Items[domain.ProjectPageLimit].Name {
		t.Fatalf("explicit subset failed: pages=%d err=%v", len(proj.Pages), err)
	}
}

func TestSmartImportRejectsOversizedImageHeader(t *testing.T) {
	raw := perfPNG()
	// Preserve a valid IHDR checksum without allocating the claimed bitmap.
	binary.BigEndian.PutUint32(raw[16:20], 12000)
	binary.BigEndian.PutUint32(raw[20:24], 12000)
	binary.BigEndian.PutUint32(raw[29:33], crc32.ChecksumIEEE(raw[12:29]))
	if _, err := png.DecodeConfig(bytes.NewReader(raw)); err != nil {
		t.Fatalf("fixture must pass header decoding: %v", err)
	}
	path := filepath.Join(t.TempDir(), "large.png")
	writeImportFixture(t, path, raw)
	plan, err := PlanSmartImport([]string{path})
	if err != nil || len(plan.Items) != 0 || len(plan.Warnings) == 0 {
		t.Fatalf("oversized header: items=%d warnings=%d err=%v", len(plan.Items), len(plan.Warnings), err)
	}
}

func TestSmartImportBlocksUnsafeArchiveMembers(t *testing.T) {
	path := filepath.Join(t.TempDir(), "chapter.zip")
	writeImportFixture(t, path, importFixtureZIP(t, perfPNG(), "../escape.png", `C:\章\page.png`, `chapter\page.png`, "valid/頁.png"))
	plan, err := PlanSmartImport([]string{path})
	if err != nil || len(plan.Items) != 1 || plan.Items[0].Name != "頁.png" || len(plan.Warnings) == 0 {
		t.Fatalf("unsafe ZIP: items=%d warnings=%d err=%v", len(plan.Items), len(plan.Warnings), err)
	}
}

func TestSmartImportEnforcesSmallBudgetsBeforeAcceptingChapter(t *testing.T) {
	dir := t.TempDir()
	raw := importFixturePNG(t, 8, 7)
	archive := importFixtureZIP(t, raw, "2.png", "3.png")
	paths := []string{filepath.Join(dir, "1.png"), filepath.Join(dir, "pages.zip")}
	writeImportFixture(t, paths[0], raw)
	writeImportFixture(t, paths[1], archive)
	limits := importLimits{entries: 4, imageBytes: int64(len(raw)), sourceBytes: int64(len(raw) + len(archive)), expandedBytes: int64(3 * len(raw)), pixels: 3 * 8 * 8}
	plan, err := planSmartImport(t.Context(), paths, limits)
	if err != nil || len(plan.Items) != 3 || len(plan.Warnings) != 0 {
		t.Fatalf("boundary: items=%d warnings=%v err=%v", len(plan.Items), plan.Warnings, err)
	}
	for name, lower := range map[string]func(*importLimits){
		"entry count": func(l *importLimits) { l.entries-- },
		"compressed":  func(l *importLimits) { l.sourceBytes-- },
		"expanded":    func(l *importLimits) { l.expandedBytes-- },
		"pixels":      func(l *importLimits) { l.pixels-- },
	} {
		t.Run(name, func(t *testing.T) {
			l := limits
			lower(&l)
			plan, err := planSmartImport(t.Context(), paths, l)
			if !errors.Is(err, ErrImportLimit) || len(plan.Items) != 0 {
				t.Fatalf("partial plan after budget failure: items=%d err=%v", len(plan.Items), err)
			}
		})
	}
	limits.imageBytes--
	plan, err = planSmartImport(t.Context(), paths, limits)
	if err != nil || len(plan.Items) != 0 || !slices.Equal(plan.Warnings, []string{ImportOversized, ImportOversized, ImportOversized}) {
		t.Fatalf("per-entry guard: items=%d warnings=%v err=%v", len(plan.Items), plan.Warnings, err)
	}
}

func TestSmartImportRejectsBadArchiveMetadataCRCAndDuplicateNames(t *testing.T) {
	raw := perfPNG()
	path := filepath.Join(t.TempDir(), "archive.zip")
	archive := importFixtureZIP(t, raw, "page.png")
	central := bytes.LastIndex(archive, []byte("PK\x01\x02"))
	for _, tc := range []struct {
		name    string
		edit    func([]byte)
		warning string
	}{
		{"checksum", func(data []byte) { data[bytes.Index(data, raw)+len(raw)-1] ^= 1 }, ImportCorrupt},
		{"missing checksum", func(data []byte) {
			clear(data[central+8 : central+10])
			clear(data[central+16 : central+20])
		}, ImportCorrupt},
		{"truncated directory", func(data []byte) { data[central] ^= 1 }, ImportInvalidZIP},
		{"false count", func(data []byte) { clear(data[len(data)-14 : len(data)-10]) }, ImportInvalidZIP},
		{"compressed size", func(data []byte) { binary.LittleEndian.PutUint32(data[central+20:], uint32(len(data)+1)) }, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			data := bytes.Clone(archive)
			tc.edit(data)
			writeImportFixture(t, path, data)
			plan, err := PlanSmartImport([]string{path})
			if len(plan.Items) != 0 {
				t.Fatal("bad ZIP accepted")
			}
			if tc.warning == "" {
				if !errors.Is(err, ErrImportLimit) {
					t.Fatalf("expected budget failure, got %v", err)
				}
			} else if err != nil || !slices.Equal(plan.Warnings, []string{tc.warning}) {
				t.Fatalf("warnings=%v err=%v", plan.Warnings, err)
			}
		})
	}
	writeImportFixture(t, path, importFixtureZIP(t, raw, "頁.png", "頁.PNG", "ok.png"))
	plan, err := PlanSmartImport([]string{path})
	if err != nil || len(plan.Items) != 1 || plan.Items[0].Name != "ok.png" || !slices.Equal(plan.Warnings, []string{ImportUnsafe, ImportUnsafe}) {
		t.Fatalf("duplicate names: items=%d warnings=%v err=%v", len(plan.Items), plan.Warnings, err)
	}
}

type cancelImportReader struct {
	r      io.Reader
	cancel context.CancelFunc
}

func (r cancelImportReader) Read(b []byte) (int, error) {
	n, err := r.r.Read(b)
	r.cancel()
	return n, err
}

func TestSmartImportCancellationAndGrowth(t *testing.T) {
	raw := importFixturePNG(t, 128, 3)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	p := importPlanner{ctx: ctx, left: defaultImportLimits()}
	r := bytes.NewReader(raw)
	err := p.inspect(importSource{}, "p.png", int64(len(raw)), cancelImportReader{r, cancel})
	if !errors.Is(err, context.Canceled) || len(p.plan.Items) != 0 || r.Len() == 0 {
		t.Fatalf("did not stop mid-read: unread=%d items=%d err=%v", r.Len(), len(p.plan.Items), err)
	}
	if plan, err := PlanSmartImportContext(ctx, nil); !errors.Is(err, context.Canceled) || len(plan.Items) != 0 {
		t.Fatalf("plan: %v", err)
	}
	if proj, err := BuildProjectFromImportContext(ctx, SmartImportPlan{}, "rtl", false); !errors.Is(err, context.Canceled) || len(proj.Pages) != 0 {
		t.Fatalf("build: %v", err)
	}
	if img, err := PreviewImportCandidateContext(ctx, ImportCandidate{}); !errors.Is(err, context.Canceled) || img != nil {
		t.Fatalf("preview: %v", err)
	}
	p = importPlanner{ctx: t.Context(), left: defaultImportLimits()}
	r.Reset(append(bytes.Clone(raw), 1, 2, 3))
	err = p.inspect(importSource{}, "p.png", int64(len(raw)), r)
	if err != nil || r.Len() != 2 || len(p.plan.Items) != 0 || !slices.Equal(p.plan.Warnings, []string{ImportCorrupt}) {
		t.Fatalf("expected a single growth probe: unread=%d plan=%+v err=%v", r.Len(), p.plan, err)
	}
}

func TestSmartImportPreviewAlphaAndTruncatedPayload(t *testing.T) {
	raw, err := os.ReadFile("testdata/cyan.webp")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	archive := filepath.Join(dir, "images.zip")
	writeImportFixture(t, archive, importFixtureZIP(t, raw, "第１０頁.webp", "第２頁.webp"))
	path := filepath.Join(dir, "第３頁.png")
	writeImportFixture(t, path, importFixturePNG(t, 8, 9))
	plan, err := PlanSmartImport([]string{dir})
	if err != nil || len(plan.Items) != 3 || plan.Items[0].Name != "第２頁.webp" || !plan.Items[2].Skip {
		t.Fatalf("unexpected order: %+v err=%v", plan, err)
	}
	thumb, err := PreviewImportCandidateContext(t.Context(), plan.Items[2])
	if err != nil || thumb.Bounds() != image.Rect(0, 0, 8, 6) || thumb.NRGBAAt(0, 0).A != 0 || thumb.NRGBAAt(4, 3).A != 255 {
		t.Fatalf("bad WebP preview: %v", err)
	}
	plan.Items[2].Skip = false
	plan.Items[2], plan.Items[0] = plan.Items[0], plan.Items[2]
	proj, err := BuildProjectFromImportContext(t.Context(), plan, "rtl", false)
	if err != nil || len(proj.Pages) != 3 {
		t.Fatalf("build: %v", err)
	}
	for i, page := range proj.Pages {
		if page.Name != plan.Items[i].Name || sha256Hex(page.ImageBytes) != plan.Items[i].Hash {
			t.Fatalf("reordered wrong page at %d", i)
		}
	}
	writeImportFixture(t, path, perfPNG()[:40])
	if thumb, err := PreviewImportCandidateContext(t.Context(), plan.Items[1]); !errors.Is(err, ErrImportSourceChanged) || thumb != nil {
		t.Fatalf("preview trusted changed source: %v", err)
	}
	truncated, err := PlanSmartImport([]string{path})
	if err != nil || len(truncated.Items) != 1 {
		t.Fatalf("expected a readable header, got %+v err=%v", truncated, err)
	}
	if proj, err := BuildProjectFromImport(truncated, "rtl", false); !errors.Is(err, ErrImportCorrupt) || len(proj.Pages) != 0 {
		t.Fatalf("truncated image accepted: %v", err)
	}
}

func TestSmartImportDeflatePreviewUsesDetectedFormatAndCapsOutput(t *testing.T) {
	var archive bytes.Buffer
	zw := zip.NewWriter(&archive)
	w, err := zw.Create("頁/1.jpg")
	if err != nil {
		t.Fatal(err)
	}
	raw := importFixturePNG(t, importPreviewEdge+1, 13)
	if _, err := w.Write(raw); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "compressed.zip")
	writeImportFixture(t, path, archive.Bytes())
	plan, err := PlanSmartImportContext(t.Context(), []string{path})
	if err != nil || len(plan.Items) != 1 || plan.Items[0].MIME != "image/png" {
		t.Fatalf("expected actual MIME: %+v %v", plan, err)
	}
	thumb, err := PreviewImportCandidateContext(t.Context(), plan.Items[0])
	if err != nil || thumb.Bounds() != image.Rect(0, 0, importPreviewEdge, importPreviewEdge) {
		t.Fatalf("bad preview bounds: %v", err)
	}
	proj, err := BuildProjectFromImport(plan, "rtl", false)
	if err != nil || len(proj.Pages) != 1 || !bytes.Equal(proj.Pages[0].ImageBytes, raw) {
		t.Fatalf("deflated page changed: %v", err)
	}
}

func TestPageWorkerRejectsOversizedEdgeBeforeDecode(t *testing.T) {
	var raw bytes.Buffer
	if err := png.Encode(&raw, image.NewGray(image.Rect(0, 0, domain.RasterDimensionLimit+1, 1))); err != nil {
		t.Fatal(err)
	}
	if image, _, _, err := decodeImageToNRGBA(raw.Bytes()); err == nil || image != nil {
		t.Fatal("worker accepted an image rejected by import and canvas")
	}
}

func BenchmarkSmartImportPlan(b *testing.B) {
	b.Run("Duplicates", func(b *testing.B) {
		dir, raw := importDuplicates(b)
		paths := []string{dir}
		b.ReportAllocs()
		var held int
		for b.Loop() {
			plan, err := PlanSmartImport(paths)
			if err != nil || len(plan.Items) != importDuplicateCount+1 {
				b.Fatalf("items=%d err=%v", len(plan.Items), err)
			}
			held = importPayloadBytes(plan)
		}
		b.ReportMetric(float64(len(raw)*(importDuplicateCount+1)), "source-B/op")
		b.ReportMetric(float64(held), "retained-B/op")
	})
	b.Run("OversizedFile", func(b *testing.B) {
		path := filepath.Join(b.TempDir(), "oversize.png")
		writeImportFixture(b, path, nil)
		const size = (32 << 20) + 1
		if err := os.Truncate(path, size); err != nil {
			b.Fatal(err)
		}
		paths := []string{path}
		b.ReportAllocs()
		for b.Loop() {
			plan, err := PlanSmartImport(paths)
			if err != nil || len(plan.Items) != 0 || len(plan.Warnings) == 0 {
				b.Fatalf("items=%d warnings=%d err=%v", len(plan.Items), len(plan.Warnings), err)
			}
		}
		b.ReportMetric(size, "source-B/op")
	})
}
