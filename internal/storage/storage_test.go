package storage

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func makeTestPNG(t *testing.T, w, h int, seed byte) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, color.NRGBA{
				R: byte((x + int(seed)*7) % 256),
				G: byte((y + int(seed)*13) % 256),
				B: byte((x + y + int(seed)*3) % 256),
				A: 255,
			})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png.Encode failed: %v", err)
	}
	return buf.Bytes()
}

func shaHex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func buildMultiPageProject(t *testing.T, count int) (domain.Project, []string) {
	t.Helper()
	pages := make([]domain.Page, count)
	hashes := make([]string, count)
	for i := 0; i < count; i++ {
		pngBytes := makeTestPNG(t, 64, 96, byte(i+1))
		hashes[i] = shaHex(pngBytes)
		pages[i] = domain.Page{
			ExchangeID: fmt.Sprintf("11111111-2222-4333-8444-%012d", i+1),
			Name:       fmt.Sprintf("page-%03d.png", i+1),
			Type:       "image/png",
			Size:       int64(len(pngBytes)),
			ImageBytes: pngBytes,
			Boxes: []domain.Box{
				{
					ExchangeID: fmt.Sprintf("22222222-2222-4333-8444-%012d", i+1),
					Rect:       domain.Rect{X: 0.1, Y: 0.1, W: 0.4, H: 0.2},
					Style: domain.Style{
						Size: 22, Font: "Be Vietnam Pro", Color: "#111111", Align: "center",
						Fill: true, FillShape: "speech",
					},
					Text:    fmt.Sprintf("Trang %d: Tiếng Việt & 日本語", i+1),
					Cleanup: true,
				},
			},
			Unplaced: []domain.UnplacedLine{},
		}
	}
	return domain.Project{
		ProjectID: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
		Pages:     pages,
		Queue:     []string{},
		Settings: map[string]string{
			"script-text":          "",
			"direction":            "rtl",
			"gemini-model":         "gemini-3.1-flash-lite",
			"source-language":      "Japanese",
			"target-language":      "Vietnamese",
			"translation-notes":    "",
			"translation-glossary": "Nixio = Nixio",
			"export-profile":       domain.DefaultExportProfileID,
		},
		CurrentPage: 0,
		Fit:         true,
		Presets:     []domain.Preset{},
	}, hashes
}

func TestKhungThoai50PagesAtomicBackupLazyAndLegacyJSInterop(t *testing.T) {
	dir := t.TempDir()
	dest := filepath.Join(dir, "chương-01-日本語.khungthoai")

	proj50, hashes := buildMultiPageProject(t, 50)
	res1, err := WriteProjectAtomic(dest, proj50, "", true)
	if err != nil {
		t.Fatalf("WriteProjectAtomic 50p failed: %v", err)
	}
	if res1.Version != 6 || res1.Backup != BackupNone {
		t.Fatalf("unexpected write result 1: %+v", res1)
	}

	// ReadIdentity reads header+manifest without page images
	ident, err := ReadIdentity(dest)
	if err != nil || ident.ProjectID != proj50.ProjectID || ident.Version != 6 || ident.PageCount != 50 {
		t.Fatalf("ReadIdentity mismatch: %+v err=%v", ident, err)
	}

	// Lazy read must NOT populate ImageBytes yet, but must allow on-demand page fetch
	lazy, err := ReadProjectFile(dest, true)
	if err != nil {
		t.Fatalf("ReadProjectFile lazy failed: %v", err)
	}
	if len(lazy.Pages) != 50 || len(lazy.Pages[0].ImageBytes) != 0 {
		t.Fatalf("expected lazy pages with empty ImageBytes")
	}
	for i, pg := range lazy.Pages {
		raw, err := ReadPageBytes(dest, pg.ImageOffset, pg.Size)
		if err != nil || shaHex(raw) != hashes[i] {
			t.Fatalf("lazy page %d hash mismatch err=%v", i, err)
		}
	}

	// Second atomic write publishes .bak and streams unchanged lazy pages from source
	lazy.Pages[0].Boxes[0].Text = "Updated line after reopen"
	res2, err := WriteProjectAtomic(dest, lazy, dest, true)
	if err != nil {
		t.Fatalf("second WriteProjectAtomic failed: %v", err)
	}
	if res2.Backup != BackupWritten {
		t.Fatalf("expected BackupWritten, got %s", res2.Backup)
	}
	// Verify .bak still has the original text and dest has the updated text
	bakProj, err := ReadProjectFile(dest+".bak", false)
	if err != nil || bakProj.Pages[0].Boxes[0].Text != "Trang 1: Tiếng Việt & 日本語" {
		t.Fatalf("backup file mismatch: err=%v", err)
	}
	curProj, err := ReadProjectFile(dest, false)
	if err != nil || curProj.Pages[0].Boxes[0].Text != "Updated line after reopen" {
		t.Fatalf("reopened file mismatch: err=%v", err)
	}

	// Cross-runtime parity check: verify legacy JS src/project.js reads Go-written .khungthoai v6!
	if nodeBin, err := exec.LookPath("node"); err == nil {
		repoRoot, _ := filepath.Abs("../..")
		jsScript := fmt.Sprintf(`
			import { readFile } from "node:fs/promises";
			import { pathToFileURL } from "node:url";
			const { readProject } = await import(pathToFileURL(%q).href);
			const buf = await readFile(%q);
			const proj = await readProject(new File([buf], "interop.khungthoai"));
			if (proj.pages.length !== 50) throw new Error("bad page count");
			if (proj.pages[0].boxes[0].text !== "Updated line after reopen") throw new Error("bad text");
			if (proj.pages[0].boxes[0].fillShape !== "speech") throw new Error("bad balloon");
			console.log("JS_READ_OK");
		`, filepath.Join(repoRoot, "src", "project.js"), dest)
		cmd := exec.Command(nodeBin, "--input-type=module", "-e", jsScript)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("legacy JS failed to read Go-written .khungthoai: %v\n%s", err, string(out))
		}
	}

	// Symlink target must be refused
	linkPath := filepath.Join(dir, "evil-link.khungthoai")
	if err := os.Symlink(dest, linkPath); err == nil {
		if _, err := WriteProjectAtomic(linkPath, proj50, "", false); err == nil {
			t.Fatalf("expected symlink target write to be rejected")
		}
	}
}

func TestRecoveryCatalogRetentionAndSecurity(t *testing.T) {
	cat := NewRecoveryCatalog(t.TempDir())
	pid := "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

	// Reject path traversal IDs
	if _, err := cat.Resolve("../etc", "x", false); err == nil {
		t.Fatalf("expected invalid project ID rejection")
	}
	if _, err := cat.Resolve(pid, "../passwd", false); err == nil {
		t.Fatalf("expected invalid snapshot ID rejection")
	}

	// Create 12 autosave snapshots + 4 update snapshots -> retention caps at 10 + 3
	for i := 0; i < 12; i++ {
		_, target, err := cat.Prepare(pid, false)
		if err != nil {
			t.Fatalf("Prepare autosave failed: %v", err)
		}
		if err := os.WriteFile(target, []byte("dummy"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := cat.Committed(pid, "Chapter 1", "", false); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 4; i++ {
		_, target, err := cat.Prepare(pid, true)
		if err != nil {
			t.Fatalf("Prepare update failed: %v", err)
		}
		if err := os.WriteFile(target, []byte("dummy-upd"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := cat.Committed(pid, "Chapter 1", "", true); err != nil {
			t.Fatal(err)
		}
	}
	list, err := cat.List()
	if err != nil || len(list) != 1 {
		t.Fatalf("List failed: %+v err=%v", list, err)
	}
	autoCnt, updCnt := 0, 0
	for _, s := range list[0].Snapshots {
		if s.Kind == "update" {
			updCnt++
		} else {
			autoCnt++
		}
	}
	if autoCnt != MaxAutosaveSnapshots || updCnt != MaxUpdateSnapshots {
		t.Fatalf("expected %d autosave + %d update snapshots, got %d + %d", MaxAutosaveSnapshots, MaxUpdateSnapshots, autoCnt, updCnt)
	}
}

func TestDeterministicZipAndVerifiedPNGAndPSDGates(t *testing.T) {
	dir := t.TempDir()
	pngBytes := makeTestPNG(t, 40, 60, 7)

	// Verified PNG export
	w, h, err := WriteVerifiedPNG(filepath.Join(dir, "out.png"), pngBytes)
	if err != nil || w != 40 || h != 60 {
		t.Fatalf("WriteVerifiedPNG failed: %dx%d err=%v", w, h, err)
	}
	if _, _, err := WriteVerifiedPNG(filepath.Join(dir, "bad.png"), []byte("not-a-png")); err != ErrInvalidPNGArtifact {
		t.Fatalf("expected ErrInvalidPNGArtifact, got %v", err)
	}

	// Deterministic ZIP with >99 entries check + identical bytes across 2 runs
	entries := []ZipExportEntry{
		{Name: "page-001.png", Data: pngBytes},
		{Name: "page-100.png", Data: makeTestPNG(t, 40, 60, 99)},
	}
	zip1 := filepath.Join(dir, "a.zip")
	zip2 := filepath.Join(dir, "b.zip")
	if err := WriteDeterministicZip(zip1, entries, "web-default", true); err != nil {
		t.Fatalf("WriteDeterministicZip 1 failed: %v", err)
	}
	if err := WriteDeterministicZip(zip2, entries, "web-default", true); err != nil {
		t.Fatalf("WriteDeterministicZip 2 failed: %v", err)
	}
	b1, _ := os.ReadFile(zip1)
	b2, _ := os.ReadFile(zip2)
	if !bytes.Equal(b1, b2) {
		t.Fatalf("expected byte-identical deterministic ZIP archives")
	}

	// Reject ZIP-slip entry name
	if err := WriteDeterministicZip(filepath.Join(dir, "slip.zip"), []ZipExportEntry{{Name: "../evil.png", Data: pngBytes}}, "web-default", false); err != ErrUnsafeZipEntry {
		t.Fatalf("expected ErrUnsafeZipEntry, got %v", err)
	}

	// SafeReadZipEntry bomb guard
	zr, err := zip.OpenReader(zip1)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	if _, err := SafeReadZipEntry(zr.File[0], 10); err != ErrZipLimitExceeded {
		t.Fatalf("expected ErrZipLimitExceeded on tiny cap, got %v", err)
	}

	// PSD gate explicitly refuses silent rasterization
	if err := ExportEditablePSD(filepath.Join(dir, "out.psd")); err != ErrPSDNotSupportedYet {
		t.Fatalf("expected ErrPSDNotSupportedYet, got %v", err)
	}
}

func TestUserDataMigrationIdempotentAndNonDestructive(t *testing.T) {
	src := t.TempDir()
	dst := t.TempDir()
	pid := "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	_ = os.MkdirAll(filepath.Join(src, "projects", pid), 0700)
	_ = os.MkdirAll(filepath.Join(src, "credentials"), 0700)
	_ = os.WriteFile(filepath.Join(src, "model-config.json"), []byte(`{"version":1,"providers":[]}`), 0600)
	_ = os.WriteFile(filepath.Join(src, "credentials", "deadbeef"), []byte("ciphertext"), 0600)
	_ = os.WriteFile(filepath.Join(src, "projects", pid, "metadata.json"), []byte(`{"id":"`+pid+`","title":"Demo"}`), 0600)

	plan, err := PlanUserDataMigration(src, dst)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Items) != 2 || !plan.HasCredentialsNeedingReauth {
		t.Fatalf("unexpected migration plan: %+v", plan)
	}
	rec1, err := RunUserDataMigration(plan)
	if err != nil || !rec1.Verified || rec1.CopiedCount != 2 {
		t.Fatalf("RunUserDataMigration 1 failed: %+v err=%v", rec1, err)
	}
	// Credentials must NEVER be copied to target
	if _, err := os.Stat(filepath.Join(dst, "credentials")); !os.IsNotExist(err) {
		t.Fatalf("credentials directory must not be migrated blindly")
	}
	// Idempotent second run
	rec2, err := RunUserDataMigration(plan)
	if err != nil || !rec2.Verified {
		t.Fatalf("idempotent RunUserDataMigration failed: %v", err)
	}
	// Source must remain untouched
	if _, err := os.Stat(filepath.Join(src, "model-config.json")); err != nil {
		t.Fatalf("source userData was unexpectedly modified")
	}
}

func FuzzReadProject(f *testing.F) {
	f.Add([]byte("KHUNGTHOAI\n\x02\x00\x00\x00{}"))
	f.Add([]byte("BADMAGIC"))
	f.Fuzz(func(t *testing.T, data []byte) {
		_, _ = ReadProject(bytes.NewReader(data), int64(len(data)), true)
	})
}
