package appcore

import (
	"bytes"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"testing"
)

func TestWebPImportPersistsAndExportsPixels(t *testing.T) {
	dir := t.TempDir()
	raw, err := os.ReadFile("testdata/cyan.webp")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "scan.WEBP")
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	corrupt := filepath.Join(dir, "corrupt.webp")
	if err := os.WriteFile(corrupt, []byte("not a WebP"), 0600); err != nil {
		t.Fatal(err)
	}
	plan, err := PlanSmartImport([]string{path, corrupt})
	if err != nil || len(plan.Items) != 1 || len(plan.Warnings) != 1 || plan.Items[0].MIME != "image/webp" ||
		plan.Items[0].Width != 8 || plan.Items[0].Height != 6 {
		t.Fatalf("incorrect WebP import plan: %+v (%v)", plan, err)
	}
	project, err := BuildProjectFromImport(plan, "rtl", false)
	if err != nil {
		t.Fatal(err)
	}
	ctrl := NewController(Options{UserDataDir: filepath.Join(dir, "data")})
	t.Cleanup(ctrl.Shutdown)
	if _, err := ctrl.OpenNewProject(project, false); err != nil {
		t.Fatal(err)
	}
	chapter := filepath.Join(dir, "chapter.khungthoai")
	if _, err := ctrl.SaveProject(chapter); err != nil {
		t.Fatal(err)
	}
	snap, err := ctrl.OpenFile(chapter, true)
	if err != nil {
		t.Fatal(err)
	}
	if page := snap.Project.Pages[0]; page.Type != "image/webp" || !bytes.Equal(page.ImageBytes, raw) {
		t.Fatal("saved chapter lost the original WebP")
	}
	output := filepath.Join(dir, "page.png")
	if w, h, err := ctrl.ExportPagePNG(0, output, true); w != 8 || h != 6 || err != nil {
		t.Fatalf("PNG export %dx%d: %v", w, h, err)
	}
	pngBytes, err := os.ReadFile(output)
	if err != nil {
		t.Fatal(err)
	}
	img, err := png.Decode(bytes.NewReader(pngBytes))
	if err != nil {
		t.Fatal(err)
	}
	if got := color.NRGBAModel.Convert(img.At(4, 3)); got != (color.NRGBA{R: 13, G: 172, B: 201, A: 255}) {
		t.Fatalf("export changed a source pixel: %v", got)
	}
	if _, _, _, alpha := img.At(0, 0).RGBA(); alpha != 0 {
		t.Fatalf("export lost source transparency: alpha=%d", alpha)
	}
}
