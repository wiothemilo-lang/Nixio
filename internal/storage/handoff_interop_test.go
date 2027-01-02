//go:build handoffinterop

package storage

import (
	"bytes"
	"context"
	"image/color"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// The legacy oracle requires the repository's npm dependencies. Run after npm ci:
// go test -count=1 -tags handoffinterop ./internal/storage -run TestHandoffLegacyInterop
func TestHandoffLegacyInterop(t *testing.T) {
	for _, kind := range []string{"translator", "redrawer", "letterer", "reviewer", "backup"} {
		t.Run(kind, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
			defer cancel()
			dir := t.TempDir()
			original := filepath.Join(dir, "source.khungthoai")
			incoming := filepath.Join(dir, "legacy.zip")
			outgoing := filepath.Join(dir, "native.zip")
			var names []string
			mode := "no-files"
			if kind == "letterer" {
				mode = "font-files"
				names = []string{"mali-400-latin.woff2", "mali-OFL.txt"}
			}
			oracle := func(op, path string) {
				t.Helper()
				cmd := exec.CommandContext(ctx, "node", "../../scripts/handoff-interop.mjs", op, path, kind, mode, original)
				if out, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("legacy %s: %v\n%s", op, err, out)
				}
			}
			load := func(ctx context.Context, name string) ([]byte, error) {
				for _, expected := range names {
					if name == expected {
						return os.ReadFile(filepath.Join("../../src/assets/fonts", expected))
					}
				}
				t.Fatalf("unexpected asset request: %q", name)
				return nil, ErrInvalidHandoff
			}
			oracle("write", incoming)
			opened, err := ReadHandoff(ctx, incoming, load)
			if err != nil {
				t.Fatal(err)
			}
			source, err := ReadProjectFile(original, false)
			if err != nil {
				t.Fatal(err)
			}
			if opened.Manifest.Kind != kind || opened.Project.ProjectID != source.ProjectID || len(opened.Project.Pages) != 1 ||
				!bytes.Equal(opened.Project.Pages[0].ImageBytes, source.Pages[0].ImageBytes) ||
				opened.Project.Pages[0].TranslationJob != nil || opened.Project.Pages[0].TranslationContext != nil {
				t.Fatal("legacy package lost content or retained provider metadata")
			}
			img, err := png.Decode(bytes.NewReader(opened.Project.Pages[0].ImageBytes))
			if err != nil {
				t.Fatal(err)
			}
			if pixel := color.NRGBAModel.Convert(img.At(0, 0)); pixel != (color.NRGBA{R: 201, G: 201, B: 201, A: 103}) {
				t.Fatalf("wrong pixel or alpha: %+v", pixel)
			}
			// Restore the original private metadata to exercise Go's own sanitization path.
			opened.Project.Pages[0].TranslationJob = source.Pages[0].TranslationJob
			opened.Project.Pages[0].TranslationContext = source.Pages[0].TranslationContext
			// Exercise native script creation as well as copying validated JS extras.
			if kind == "translator" {
				opened.Extras.Script, err = HandoffScript(opened.Project)
				if err != nil {
					t.Fatal(err)
				}
			}
			opts := HandoffOptions{Kind: kind, Extras: opened.Extras, AssetNames: names, LoadAsset: load}
			if _, err := WriteHandoffAtomic(ctx, outgoing, opened.Project, opts); err != nil {
				t.Fatal(err)
			}
			if opened.Project.Pages[0].TranslationJob == nil || opened.Project.Pages[0].TranslationContext == nil {
				t.Fatal("export mutated caller snapshot")
			}
			oracle("read", outgoing)
		})
	}
}
