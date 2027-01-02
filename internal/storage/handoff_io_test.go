package storage

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestHandoffLazySnapshotPreservesPageAndPanelBytes(t *testing.T) {
	ctx := context.Background()
	p, hashes := buildMultiPageProject(t, 2)
	art := makeTestPNG(t, 24, 32, 57)
	p.Pages[0].ComicLayout = &domain.ComicLayout{Width: 1200, Height: 1800, Panels: []domain.ComicPanel{
		{X: 1, Y: 2, Width: 100, Height: 200, Artwork: &domain.ArtworkMeta{Name: "art.png", Type: "image/png", Payload: art}},
	}}
	dir := t.TempDir()
	src, dest := filepath.Join(dir, "original.khungthoai"), filepath.Join(dir, "portable.zip")
	if _, err := WriteProjectAtomic(src, p, "", false); err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	lazy, err := ReadProjectFile(src, true)
	if err != nil {
		t.Fatal(err)
	}
	lazy.Pages[0].TranslationContext = &domain.TranslationContext{Signature: "file:///private/context"}
	lazy.Pages[0].TranslationJob = &domain.TranslationJob{Kind: "translate", State: "pending", Signature: "file:///private/job"}
	lazy.Pages[1].Boxes[0].Text = "Đã sửa 🐈"
	script, err := HandoffScript(lazy)
	if err != nil {
		t.Fatal(err)
	}
	opts := HandoffOptions{Kind: "translator", SourcePath: src, Extras: HandoffExtras{Script: script}}
	if _, err := WriteHandoffAtomic(ctx, src, lazy, opts); !errors.Is(err, ErrInvalidHandoff) {
		t.Fatalf("overwrite source: %v", err)
	}
	if _, err := WriteHandoffAtomic(ctx, dest, lazy, opts); err != nil {
		t.Fatal(err)
	}
	if lazy.Pages[0].TranslationJob == nil || lazy.Pages[0].TranslationContext == nil || lazy.Pages[0].ImageBytes != nil || lazy.Pages[0].ComicLayout.Panels[0].Artwork.Payload != nil {
		t.Fatal("caller snapshot changed")
	}
	got, err := ReadHandoff(ctx, dest, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got.Extras.Script, script) || got.Project.Pages[1].Boxes[0].Text != lazy.Pages[1].Boxes[0].Text || !bytes.Equal(got.Project.Pages[0].ComicLayout.Panels[0].Artwork.Payload, art) {
		t.Fatal("lost script, editable text or lazy artwork")
	}
	for i, pg := range got.Project.Pages {
		if shaHex(pg.ImageBytes) != hashes[i] {
			t.Fatalf("page %d changed", i)
		}
	}
	lazy.Pages[0].ImageOffset++
	if _, err := WriteHandoffAtomic(ctx, dest, lazy, opts); !errors.Is(err, ErrInvalidHandoff) {
		t.Fatalf("stale offset: %v", err)
	}
	if current, err := os.ReadFile(src); err != nil || shaHex(current) != shaHex(original) {
		t.Fatalf("source changed: %v", err)
	}
}

func TestHandoffAssetFailureOrCancellationCleansStagingFile(t *testing.T) {
	p, _ := buildMultiPageProject(t, 1)
	dir := t.TempDir()
	dest := filepath.Join(dir, "letterer.zip")
	if err := os.WriteFile(dest, []byte("previous"), 0600); err != nil {
		t.Fatal(err)
	}
	opts := HandoffOptions{Kind: "letterer", AssetNames: []string{"mali-400-latin.woff2", "mali-OFL.txt"}}
	for _, mode := range []string{"missing", "oversize", "cancel"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			calls := 0
			opts.LoadAsset = func(_ context.Context, name string) ([]byte, error) {
				calls++
				if name == "mali-OFL.txt" {
					switch mode {
					case "missing":
						return nil, os.ErrNotExist
					case "oversize":
						return make([]byte, HandoffAssetLimit+1), nil
					case "cancel":
						cancel()
					}
				}
				return []byte(name), nil
			}
			want := ErrInvalidHandoff
			if mode == "cancel" {
				want = context.Canceled
			}
			if _, err := WriteHandoffAtomic(ctx, dest, p, opts); !errors.Is(err, want) || calls != 2 {
				t.Fatalf("loader calls=%d, err=%v, want %v", calls, err, want)
			}
			if current, err := os.ReadFile(dest); err != nil || string(current) != "previous" {
				t.Fatalf("previous target changed: %v", err)
			}
			if entries, err := os.ReadDir(dir); err != nil || len(entries) != 1 {
				t.Fatalf("staging file leaked: %v %v", entries, err)
			}
		})
	}
}

func TestHandoffRejectsOversizeBeforeReadingPayload(t *testing.T) {
	if _, err := indexHandoff(nil, HandoffPackageLimit+1); !errors.Is(err, ErrInvalidHandoff) {
		t.Fatal(err)
	}
	p, _ := buildMultiPageProject(t, 2)
	for i := range p.Pages {
		p.Pages[i].ImageBytes = nil
		p.Pages[i].Size = HandoffPackageLimit / 2
	}
	if _, err := prepareHandoffProject(context.Background(), p, nil, HandoffPackageLimit-handoffZipReserve); !errors.Is(err, ErrInvalidHandoff) {
		t.Fatal(err)
	}
}

func TestHandoffSourceChangedDuringExportPreservesTarget(t *testing.T) {
	p, _ := buildMultiPageProject(t, 1)
	dir := t.TempDir()
	src, dest := filepath.Join(dir, "lazy.khungthoai"), filepath.Join(dir, "out.zip")
	if _, err := WriteProjectAtomic(src, p, "", false); err != nil {
		t.Fatal(err)
	}
	lazy, err := ReadProjectFile(src, true)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dest, []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	changed := false
	opts := HandoffOptions{Kind: "backup", SourcePath: src, AssetNames: []string{"mali-OFL.txt"}, LoadAsset: func(_ context.Context, name string) ([]byte, error) {
		// The notice follows chapter.khungthoai in canonical archive order.
		f, err := os.OpenFile(src, os.O_APPEND|os.O_WRONLY, 0600)
		if err != nil {
			t.Fatal(err)
		}
		_, err = f.Write([]byte{0})
		if closeErr := f.Close(); closeErr != nil || err != nil {
			t.Fatalf("change fixture: %v %v", err, closeErr)
		}
		changed = true
		return []byte(name), nil
	}}
	if _, err := WriteHandoffAtomic(context.Background(), dest, lazy, opts); !errors.Is(err, ErrInvalidHandoff) || !changed {
		t.Fatalf("changed=%v, err=%v", changed, err)
	}
	if b, err := os.ReadFile(dest); err != nil || string(b) != "old" {
		t.Fatalf("target lost on stale source: %v", err)
	}
}

func TestHandoffRequiresTrustedAssetsOnReadAndHonorsCancellation(t *testing.T) {
	p, _ := buildMultiPageProject(t, 1)
	path := filepath.Join(t.TempDir(), "fonts.zip")
	load := func(_ context.Context, name string) ([]byte, error) { return []byte(name), nil }
	opts := HandoffOptions{Kind: "letterer", AssetNames: []string{"baloo-2-600-vietnamese.woff2", "baloo2-OFL.txt"}, LoadAsset: load}
	if _, err := WriteHandoffAtomic(context.Background(), path, p, opts); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadHandoff(context.Background(), path, nil); !errors.Is(err, ErrInvalidHandoff) {
		t.Fatalf("font package opened without trusted assets: %v", err)
	}
	if _, err := ReadHandoff(context.Background(), path, load); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	got, err := ReadHandoff(ctx, path, func(ctx context.Context, name string) ([]byte, error) { cancel(); return load(ctx, name) })
	if !errors.Is(err, context.Canceled) || got.Project.Pages != nil || got.Manifest.Records != nil {
		t.Fatalf("partial response after cancellation: %v", err)
	}
}

func TestHandoffReaderRejectsInvalidArtworkAndPrivateMetadataWithValidChecksums(t *testing.T) {
	for _, mode := range []string{"signature", "job", "context", "private queue", "invalid header"} {
		t.Run(mode, func(t *testing.T) {
			p, _ := buildMultiPageProject(t, 1)
			switch mode {
			case "signature":
				p.Pages[0].ImageBytes[0] ^= 1
			case "job":
				p.Pages[0].TranslationJob = &domain.TranslationJob{Kind: "translate", State: "pending"}
			case "context":
				p.Pages[0].TranslationContext = &domain.TranslationContext{Signature: "metadata"}
			case "private queue":
				p.Queue = []string{"file:///private/example"}
			}
			project, _, err := EncodeProjectBytes(p)
			if err != nil {
				t.Fatal(err)
			}
			if mode == "invalid header" {
				project[0] ^= 1
			}
			raw, err := json.Marshal(HandoffManifest{Version: 1, Kind: "backup", Records: []HandoffRecord{{Name: handoffProjectName, Size: len(project), SHA256: shaHex(project)}}})
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(t.TempDir(), "incoming.zip")
			archive := storedZip(t, [][2]string{{handoffProjectName, string(project)}, {HandoffManifestName, string(raw)}}, zip.Store)
			if err := os.WriteFile(path, archive, 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := ReadHandoff(context.Background(), path, nil); !errors.Is(err, ErrInvalidHandoff) {
				t.Fatalf("invalid project accepted: %v", err)
			}
		})
	}
}

func TestHandoffOfflineAtomicRoundTrip(t *testing.T) {
	ctx := context.Background()
	p, hashes := buildMultiPageProject(t, 2)
	dir := t.TempDir()
	dest := filepath.Join(dir, "chapter.zip")
	noFonts := func(context.Context, string) ([]byte, error) {
		t.Fatal("font-free archives must never invoke the asset loader")
		return nil, ErrInvalidHandoff
	}
	opts := HandoffOptions{Kind: "backup", LoadAsset: noFonts, Extras: HandoffExtras{
		Fonts: json.RawMessage(`[]`), QA: json.RawMessage(`{"open":1,"total":2}`),
	}}
	write := func() []byte {
		t.Helper()
		manifest, err := WriteHandoffAtomic(ctx, dest, p, opts)
		if err != nil || len(manifest.Records) != 3 || manifest.Kind != opts.Kind {
			t.Fatalf("write: %+v, %v", manifest, err)
		}
		data, err := os.ReadFile(dest)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	first := write()
	if !bytes.Equal(first, write()) {
		t.Fatal("identical input produced different ZIPs")
	}
	zr, err := zip.NewReader(bytes.NewReader(first), int64(len(first)))
	if err != nil || len(zr.File) != 4 {
		t.Fatalf("bad archive: %v", err)
	}
	for i, name := range []string{handoffProjectName, "fonts.json", "qa.json", HandoffManifestName} {
		f := zr.File[i]
		if f.Name != name || f.Method != zip.Store || f.Flags != 0 || len(f.Extra) != 0 || !f.Modified.Equal(FixedDOSEpoch) {
			t.Fatalf("unexpected ZIP header: %+v", f.FileHeader)
		}
	}
	got, err := ReadHandoff(ctx, dest, noFonts)
	if err != nil || len(got.Project.Pages) != len(hashes) || got.Project.Version != 6 || got.Project.ProjectID != p.ProjectID {
		t.Fatalf("read failed or chapter changed: %v", err)
	}
	for i, pg := range got.Project.Pages {
		if shaHex(pg.ImageBytes) != hashes[i] || pg.Boxes[0].Text != p.Pages[i].Boxes[0].Text {
			t.Fatalf("page %d changed", i)
		}
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := ReadHandoff(canceled, dest, noFonts); !errors.Is(err, context.Canceled) {
		t.Fatalf("read cancellation: %v", err)
	}
	if _, err := WriteHandoffAtomic(canceled, dest, p, opts); !errors.Is(err, context.Canceled) {
		t.Fatalf("write cancellation: %v", err)
	}
	for _, bad := range []HandoffOptions{
		{Kind: "unknown"},
		{Kind: "backup", AssetNames: []string{"../mali-OFL.txt"}, LoadAsset: noFonts},
		{Kind: "backup", AssetNames: []string{"mali-400-latin.woff2"}},
		{Kind: "backup", Extras: HandoffExtras{QA: json.RawMessage(`{"open":3,"total":2}`)}},
		{Kind: "backup", Extras: HandoffExtras{Fonts: json.RawMessage(`[{"family":"Mali","state":"invalid","source":"bundled"}]`)}},
	} {
		if _, err := WriteHandoffAtomic(ctx, dest, p, bad); !errors.Is(err, ErrInvalidHandoff) {
			t.Fatalf("invalid options: %v", err)
		}
	}
	p.Queue = []string{"file:///private/example"}
	if _, err := WriteHandoffAtomic(ctx, dest, p, opts); !errors.Is(err, ErrInvalidHandoff) {
		t.Fatalf("private project: %v", err)
	}
	current, err := os.ReadFile(dest)
	if err != nil || shaHex(current) != shaHex(first) {
		t.Fatalf("old destination changed on failure: %v", err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 1 {
		t.Fatalf("staging files left behind: %v %v", entries, err)
	}
	// Corrupt both header CRCs consistently while leaving all SHA-256 records valid.
	central := int(binary.LittleEndian.Uint32(current[len(current)-6:]))
	current[14] ^= 1
	current[central+16] ^= 1
	if err := os.WriteFile(dest, current, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadHandoff(ctx, dest, nil); !errors.Is(err, ErrInvalidHandoff) {
		t.Fatalf("invalid CRC: %v", err)
	}
}

func TestHandoffReaderValidatesResourceAndExtrasBeyondManifestHashes(t *testing.T) {
	p, _ := buildMultiPageProject(t, 1)
	project, _, err := EncodeProjectBytes(p)
	if err != nil {
		t.Fatal(err)
	}
	const font = "mali-400-latin.woff2"
	const notice = "mali-OFL.txt"
	load := func(_ context.Context, name string) ([]byte, error) { return []byte(name), nil }
	for _, tc := range []struct {
		name    string
		entries [][2]string
	}{
		{"missing license", [][2]string{{font, font}}},
		{"untrusted font", [][2]string{{font, "different"}, {notice, notice}}},
		{"untrusted notice", [][2]string{{font, font}, {notice, "different"}}},
		{"invalid UTF-8", [][2]string{{"fonts.json", "[{\"family\":\"\xff\",\"source\":\"system\",\"state\":\"loaded\"}]"}}},
		{"QA extra field", [][2]string{{"qa.json", `{"open":1,"total":2,"other":true}`}}},
		{"foreign script", [][2]string{{"script.json", `{"version":1,"project":"bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee","rows":[]}`}}},
		{"wrong language", [][2]string{{"series.json", `{"version":1,"id":"bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee","title":"雪","source":"English","target":"Vietnamese","direction":"rtl","glossary":"","typography":"","notes":"","summary":"","characters":[]}`}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			entries := append([][2]string{{handoffProjectName, string(project)}}, tc.entries...)
			manifest := HandoffManifest{Version: 1, Kind: "backup"}
			for _, e := range entries {
				manifest.Records = append(manifest.Records, HandoffRecord{Name: e[0], Size: len(e[1]), SHA256: shaHex([]byte(e[1]))})
			}
			raw, err := json.Marshal(manifest)
			if err != nil {
				t.Fatal(err)
			}
			archive := storedZip(t, append(entries, [2]string{HandoffManifestName, string(raw)}), zip.Store)
			path := filepath.Join(t.TempDir(), "incoming.zip")
			if err := os.WriteFile(path, archive, 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := ReadHandoff(context.Background(), path, load); !errors.Is(err, ErrInvalidHandoff) {
				t.Fatalf("got %v, want invalid handoff", err)
			}
		})
	}
}
