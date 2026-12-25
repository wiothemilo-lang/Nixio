package appcore

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

func makePNGBytes(t *testing.T, w, h int, bg color.NRGBA) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, bg)
		}
	}
	// Draw a dark bar across the middle so redraw/tone have real contrast
	for y := h / 3; y < (h*2)/3; y++ {
		for x := w / 4; x < (w*3)/4; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: 30, G: 30, B: 30, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeProjectFixture(t *testing.T, text string) domain.Project {
	t.Helper()
	raw := makePNGBytes(t, 128, 128, color.NRGBA{R: 235, G: 240, B: 248, A: 255})
	p := *document.NewEmptyProject()
	p.Pages = []domain.Page{{
		ID:         "11111111-1111-4111-8111-000000000001",
		ExchangeID: "11111111-1111-4111-8111-000000000001",
		Name:       "page-01.png",
		Type:       "image/png",
		Size:       int64(len(raw)),
		Width:      128,
		Height:     128,
		ImageBytes: raw,
		Boxes: []domain.Box{{
			ID:         "22222222-2222-4222-8222-000000000001",
			ExchangeID: "22222222-2222-4222-8222-000000000001",
			Rect:       domain.Rect{X: 0.1, Y: 0.1, W: 0.8, H: 0.45},
			Style: domain.Style{
				Size: 18, Font: "DejaVu Sans", Color: "#cc0000", Align: "center",
				Fill: true, FillColor: "#ffffff", FillShape: "speech",
			},
			Text: text,
		}},
		Unplaced: []domain.UnplacedLine{},
	}}
	p.CurrentPage = 0
	return p
}

// Regression P0-A1: opening Sample while editing Project A MUST prompt on dirty, preserve A on Cancel,
// clear activePath on Discard/Switch, refuse implicit Save onto A (A byte-for-byte unchanged),
// and keep A intact when opening a corrupt file.
func TestP0A1SampleNeverOverwritesPreviousProjectAndCorruptOpenPreservesActive(t *testing.T) {
	dir := t.TempDir()
	pathA := filepath.Join(dir, "project-A.khungthoai")
	projA := makeProjectFixture(t, "Original Project A Text")
	if _, err := storage.WriteProjectAtomic(pathA, projA, "", false); err != nil {
		t.Fatal(err)
	}
	origBytesA, err := os.ReadFile(pathA)
	if err != nil {
		t.Fatal(err)
	}
	hashABefore := sha256Hex(origBytesA)

	resetCount := 0
	ctrl := NewController(Options{
		UserDataDir: filepath.Join(dir, "userdata"),
		OnReset:     func() { resetCount++ },
	})
	defer ctrl.Shutdown()

	// 1. Open Project A
	snap, err := ctrl.OpenFile(pathA, false)
	if err != nil {
		t.Fatalf("OpenFile A failed: %v", err)
	}
	if ctrl.ActivePath() != pathA || ctrl.DocKind() != DocFile {
		t.Fatalf("unexpected initial state: path=%q kind=%s", ctrl.ActivePath(), ctrl.DocKind())
	}

	// 2. Make unsaved edit to Project A
	_, snapDirty, err := ctrl.Engine.Apply(snap.State.Revision, document.UpdateBoxTextCommand{
		PageIndex: 0, BoxID: "22222222-2222-4222-8222-000000000001", Text: "Unsaved Edit On A",
	})
	if err != nil || !snapDirty.State.Dirty {
		t.Fatalf("failed to dirty project A: err=%v", err)
	}

	// 3. Click Sample -> MUST return ErrNeedsConfirmation without resetting path or losing edit!
	sample := makeProjectFixture(t, "Offline Sample Practice")
	if _, err := ctrl.OpenSample(sample, false); !errors.Is(err, ErrNeedsConfirmation) {
		t.Fatalf("expected ErrNeedsConfirmation when switching to sample with dirty A, got %v", err)
	}
	if ctrl.ActivePath() != pathA || ctrl.Engine.Snapshot().Project.Pages[0].Boxes[0].Text != "Unsaved Edit On A" {
		t.Fatalf("pending confirmation mutated active project A prematurely!")
	}

	// 4. User chooses Cancel -> A and its unsaved edit remain intact!
	ctrl.CancelTransition()
	if ctrl.PendingTransition() != nil || ctrl.ActivePath() != pathA || ctrl.Engine.Snapshot().Project.Pages[0].Boxes[0].Text != "Unsaved Edit On A" {
		t.Fatalf("CancelTransition lost project A state")
	}

	// 5. Try opening a corrupt file (force=true) -> fails cleanly and keeps A intact!
	corruptPath := filepath.Join(dir, "corrupt.khungthoai")
	_ = os.WriteFile(corruptPath, []byte("NOT_A_VALID_KHUNGTHOAI"), 0600)
	if _, err := ctrl.OpenFile(corruptPath, true); err == nil {
		t.Fatalf("expected corrupt file open to fail")
	}
	if ctrl.ActivePath() != pathA || ctrl.Engine.Snapshot().Project.Pages[0].Boxes[0].Text != "Unsaved Edit On A" {
		t.Fatalf("corrupt file open destroyed active project A!")
	}

	// 6. User clicks Sample again and chooses Discard -> Sample opens with activePath="" & DocSamplePractice
	_, err = ctrl.OpenSample(sample, false)
	if !errors.Is(err, ErrNeedsConfirmation) {
		t.Fatal(err)
	}
	if _, err := ctrl.ResolveTransition(false, ""); err != nil {
		t.Fatalf("ResolveTransition(discard) failed: %v", err)
	}
	if ctrl.ActivePath() != "" || ctrl.DocKind() != DocSamplePractice {
		t.Fatalf("sample MUST clear activePath and set DocSamplePractice, got path=%q kind=%s", ctrl.ActivePath(), ctrl.DocKind())
	}

	// 7. Implicit Save("") on Sample MUST be refused with ErrSaveDestinationRequired!
	if _, err := ctrl.SaveProject(""); !errors.Is(err, ErrSaveDestinationRequired) {
		t.Fatalf("expected ErrSaveDestinationRequired on sample implicit save, got %v", err)
	}
	// Project A on disk MUST be byte-for-byte identical!
	afterBytesA, _ := os.ReadFile(pathA)
	if sha256Hex(afterBytesA) != hashABefore {
		t.Fatalf("CRITICAL P0-A1: Project A on disk was modified!")
	}

	// 8. Explicit SaveAs to a separate practice path succeeds and still leaves Project A untouched!
	practicePath := filepath.Join(dir, "sample-practice.khungthoai")
	if _, err := ctrl.SaveProject(practicePath); err != nil {
		t.Fatalf("explicit SaveAs for practice copy failed: %v", err)
	}
	afterBytesA2, _ := os.ReadFile(pathA)
	if sha256Hex(afterBytesA2) != hashABefore {
		t.Fatalf("CRITICAL P0-A1: Project A modified after SaveAs practice copy!")
	}
	if resetCount < 2 {
		t.Fatalf("expected OnReset callback on committed document transitions, got %d", resetCount)
	}
}

// Regression P0-A2: ExportPagePNG and ExportChapterZIP must write composited lettering pixels, not raw ImageBytes.
func TestP0A2ExportPNGAndZIPContainCompositedLettering(t *testing.T) {
	dir := t.TempDir()
	ctrl := NewController(Options{UserDataDir: filepath.Join(dir, "ud")})
	defer ctrl.Shutdown()

	proj := makeProjectFixture(t, "HELLO COMPOSITE!")
	if _, err := ctrl.OpenSample(proj, true); err != nil {
		t.Fatal(err)
	}
	rawImg, _ := png.Decode(bytes.NewReader(proj.Pages[0].ImageBytes))

	pngOut := filepath.Join(dir, "out.png")
	w, h, err := ctrl.ExportPagePNG(0, pngOut, true)
	if err != nil || w != 128 || h != 128 {
		t.Fatalf("ExportPagePNG failed: %dx%d err=%v", w, h, err)
	}
	expBytes, err := os.ReadFile(pngOut)
	if err != nil {
		t.Fatal(err)
	}
	expImg, err := png.Decode(bytes.NewReader(expBytes))
	if err != nil {
		t.Fatal(err)
	}
	diff := 0
	for y := 0; y < 128; y++ {
		for x := 0; x < 128; x++ {
			if rawImg.At(x, y) != expImg.At(x, y) {
				diff++
			}
		}
	}
	if diff < 500 {
		t.Fatalf("ExportPagePNG did not composite balloon/text layers onto output (only %d px differed)", diff)
	}

	zipOut := filepath.Join(dir, "chapter.zip")
	count, err := ctrl.ExportChapterZIP(context.Background(), zipOut, domain.DefaultExportProfileID, true, nil)
	if err != nil || count != 1 {
		t.Fatalf("ExportChapterZIP failed: count=%d err=%v", count, err)
	}
	zr, err := zip.OpenReader(zipOut)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	rc, err := zr.File[0].Open()
	if err != nil {
		t.Fatal(err)
	}
	zipPageBytes, _ := io.ReadAll(rc)
	_ = rc.Close()
	if !bytes.Equal(zipPageBytes, expBytes) {
		t.Fatalf("ZIP page PNG bytes do not match verified composite PNG export")
	}
}

// Regression P0-A3: Production Send uses real provider transport (never mock fallback); explicit Demo mode makes zero network calls.
func TestP0A3ProductionAISendVsExplicitDemoMode(t *testing.T) {
	dir := t.TempDir()
	var serverHits int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		serverHits++
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		if serverHits == 1 {
			_, _ = w.Write([]byte(`{"choices":[{"message":{"role":"assistant","content":"","tool_calls":[{"id":"c1","type":"function","function":{"name":"update_box","arguments":"{\"boxId\":\"22222222-2222-4222-8222-000000000001\",\"text\":\"Real Server Translation\"}"}}]}}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"choices":[{"message":{"role":"assistant","content":"Done from mock provider server."}}]}`))
	}))
	defer srv.Close()

	ctrl := NewController(Options{UserDataDir: filepath.Join(dir, "ud")})
	defer ctrl.Shutdown()
	ctrl.Transport.HTTPClient = srv.Client()

	if _, err := ctrl.OpenSample(makeProjectFixture(t, "Old Line"), true); err != nil {
		t.Fatal(err)
	}

	// Empty prompt rejected
	if _, err := ctrl.SendAIMessage(context.Background(), "   ", ""); !errors.Is(err, agent.ErrEmptyPrompt) {
		t.Fatalf("expected ErrEmptyPrompt for blank send, got %v", err)
	}

	// Production Send hits real HTTP mock server and stages real diff from server response!
	ctrl.SetAIConfig(AIConfig{
		Provider:   provider.ProviderOpenAI,
		Model:      "llama3.2",
		Endpoint:   srv.URL,
		Permission: agent.ModeProposeEdit,
		DemoMode:   false,
	})
	res, err := ctrl.SendAIMessage(context.Background(), "Translate box 1", "")
	if err != nil {
		t.Fatalf("production SendAIMessage failed: %v", err)
	}
	if serverHits != 2 || len(res.ReviewDiff) != 1 || res.ReviewDiff[0].After != "Real Server Translation" {
		t.Fatalf("unexpected real AI Send result: hits=%d diff=%+v", serverHits, res.ReviewDiff)
	}

	// Explicit DemoMode makes ZERO network calls and labels output clearly as simulation
	hitsBeforeDemo := serverHits
	cfg := ctrl.AIConfig()
	cfg.DemoMode = true
	ctrl.SetAIConfig(cfg)
	demoRes, err := ctrl.SendAIMessage(context.Background(), "Try demo", "")
	if err != nil {
		t.Fatalf("demo SendAIMessage failed: %v", err)
	}
	if serverHits != hitsBeforeDemo || !strings.Contains(demoRes.Answer, "Mô phỏng") {
		t.Fatalf("demo mode made network call or lacked clear simulation label: hits=%d ans=%q", serverHits, demoRes.Answer)
	}
}

// Regression P1-A7 & P1-A8: Real C# KTR1 worker OCR Review Inbox + Redraw Studio (original preserved + Undo) + async probe + clean shutdown.
func TestP1A7LiveKTR1WorkerOCRInboxAndRedrawStudio(t *testing.T) {
	repoRoot, _ := filepath.Abs("../..")
	plat := map[string]string{"linux": "linux", "darwin": "osx", "windows": "win"}[runtime.GOOS]
	arch := map[string]string{"amd64": "x64", "arm64": "arm64"}[runtime.GOARCH]
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	workerBin := filepath.Join(repoRoot, "native", "out", plat+"-"+arch, "native-worker", "KhungThoai.Redraw"+ext)
	if _, err := os.Stat(workerBin); err != nil {
		t.Skipf("C# worker not built at %s", workerBin)
	}

	dir := t.TempDir()
	ctrl := NewController(Options{
		UserDataDir: filepath.Join(dir, "ud"),
		WorkerPath:  workerBin,
	})
	defer ctrl.Shutdown()

	// P1-A8: async capability probe completes without blocking
	doneCh, err := ctrl.ProbeWorkerAsync(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if err := <-doneCh; err != nil {
		t.Fatalf("ProbeWorkerAsync failed: %v", err)
	}
	st := ctrl.WorkerStatus()
	if !st.Ready || len(st.Operations) < 15 {
		t.Fatalf("expected live KTR1 worker ready, got %+v", st)
	}

	// Load real english.rgba.gz fixture as PNG page
	f, err := os.Open(filepath.Join(repoRoot, "test/fixtures/comic/english.rgba.gz"))
	if err != nil {
		t.Fatalf("missing english.rgba.gz fixture: %v", err)
	}
	gz, _ := gzip.NewReader(f)
	rawRGBA, _ := io.ReadAll(gz)
	_ = gz.Close()
	_ = f.Close()
	engImg := &image.NRGBA{Pix: rawRGBA, Stride: 600 * 4, Rect: image.Rect(0, 0, 600, 220)}
	var engPNG bytes.Buffer
	_ = png.Encode(&engPNG, engImg)

	proj := *document.NewEmptyProject()
	proj.Pages = []domain.Page{{
		ID: "p-ocr", Name: "english.png", Type: "image/png", Size: int64(engPNG.Len()),
		Width: 600, Height: 220, ImageBytes: engPNG.Bytes(),
		Boxes: []domain.Box{{
			ID: "existing-human", Rect: domain.Rect{X: 0.05, Y: 0.05, W: 0.2, H: 0.1},
			Style: domain.Style{Size: 18, Font: "DejaVu Sans", Color: "#000000", Align: "center"},
			Text:  "Human translation must stay untouched",
		}},
		Unplaced: []domain.UnplacedLine{},
	}}
	proj.CurrentPage = 0
	if _, err := ctrl.OpenSample(proj, true); err != nil {
		t.Fatal(err)
	}

	// 1. Real OCR via KTR1 stages rows in OCRInbox without overwriting existing box!
	rows, err := ctrl.RunPageOCR(context.Background(), 0, "eng", 6, nil)
	if err != nil || len(rows) == 0 {
		t.Fatalf("RunPageOCR failed: rows=%d err=%v", len(rows), err)
	}
	if ctrl.Engine.Snapshot().Project.Pages[0].Boxes[0].Text != "Human translation must stay untouched" {
		t.Fatalf("OCR unexpectedly overwrote existing translation!")
	}
	accepted, err := ctrl.AcceptSelectedOCR()
	if err != nil || accepted == 0 {
		t.Fatalf("AcceptSelectedOCR failed: accepted=%d err=%v", accepted, err)
	}
	if len(ctrl.Engine.Snapshot().Project.Pages[0].Boxes) != 1+accepted {
		t.Fatalf("expected %d boxes after accepting OCR, got %d", 1+accepted, len(ctrl.Engine.Snapshot().Project.Pages[0].Boxes))
	}

	// 2. Real KTR1 Redraw preview on a region preserves original until Commit, and Undo restores exact original bytes!
	origHash := sha256Hex(ctrl.Engine.Snapshot().Project.Pages[0].ImageBytes)
	prev, err := ctrl.PreviewPageRedraw(context.Background(), 0, "redraw", &domain.Rect{X: 0.1, Y: 0.2, W: 0.5, H: 0.5}, nil)
	if err != nil {
		t.Fatalf("PreviewPageRedraw failed: %v", err)
	}
	if prev.ChangedPx == 0 || prev.Width != 600 || prev.Height != 220 {
		t.Fatalf("expected non-zero pixel changes from live KTR1 redraw, got %+v", prev)
	}
	// Live page still untouched before Commit
	if sha256Hex(ctrl.Engine.Snapshot().Project.Pages[0].ImageBytes) != origHash {
		t.Fatalf("PreviewPageRedraw mutated live page before Commit!")
	}
	nextSnap, err := ctrl.CommitRedrawPreview()
	if err != nil {
		t.Fatalf("CommitRedrawPreview failed: %v", err)
	}
	if sha256Hex(nextSnap.Project.Pages[0].ImageBytes) == origHash {
		t.Fatalf("CommitRedrawPreview did not update page image!")
	}
	// Undo restores exact original bytes!
	undone, ok := ctrl.Engine.Undo()
	if !ok || sha256Hex(undone.Project.Pages[0].ImageBytes) != origHash {
		t.Fatalf("Undo did not restore exact original bytes after redraw commit!")
	}
}

// Tests D01 Smart Import (natural sort, duplicates, unsafe ZIP), D14 Style Cards, and D15 Mobile Proof.
func TestD01SmartImportD14StyleCardsAndD15MobileProof(t *testing.T) {
	dir := t.TempDir()
	img1 := makePNGBytes(t, 64, 64, color.NRGBA{R: 255, G: 255, B: 255, A: 255})
	img2 := makePNGBytes(t, 64, 64, color.NRGBA{R: 200, G: 220, B: 240, A: 255})
	_ = os.WriteFile(filepath.Join(dir, "page10.png"), img2, 0600)
	_ = os.WriteFile(filepath.Join(dir, "page2.png"), img1, 0600)
	_ = os.WriteFile(filepath.Join(dir, "page2-dup.png"), img1, 0600) // exact duplicate of page2
	_ = os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("not an image"), 0600)

	plan, err := PlanSmartImport([]string{dir})
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Items) != 3 {
		t.Fatalf("expected 3 image candidates, got %d (warnings=%v)", len(plan.Items), plan.Warnings)
	}
	if plan.Items[0].Name != "page2.png" || plan.Items[2].Name != "page10.png" {
		t.Fatalf("natural sort failed: %s, %s, %s", plan.Items[0].Name, plan.Items[1].Name, plan.Items[2].Name)
	}
	if plan.Items[1].DuplicateOf != "page2.png" || !plan.Items[1].Skip {
		t.Fatalf("expected duplicate flag on page2-dup.png, got %+v", plan.Items[1])
	}
	proj, err := BuildProjectFromImport(plan, "rtl", false)
	if err != nil || len(proj.Pages) != 2 {
		t.Fatalf("BuildProjectFromImport failed: pages=%d err=%v", len(proj.Pages), err)
	}

	// D14 Style Card preserves text & rotation while copying typography/balloon style
	ctrl := NewController(Options{UserDataDir: filepath.Join(dir, "ud")})
	defer ctrl.Shutdown()
	p := makeProjectFixture(t, "Box 1 Text")
	p.Pages[0].Boxes = append(p.Pages[0].Boxes, domain.Box{
		ID: "22222222-2222-4222-8222-000000000002", ExchangeID: "22222222-2222-4222-8222-000000000002",
		Rect:  domain.Rect{X: 0.1, Y: 0.6, W: 0.8, H: 0.3},
		Style: domain.Style{Size: 12, Font: "Arial", Color: "#dddddd", Align: "left", Rotation: 15, Fill: true, FillColor: "#ffffff", FillShape: "rect"},
		Text:  "Keep My Text",
	})
	_, _ = ctrl.OpenSample(p, true)

	// D15 Mobile Proof detects low contrast on box 2 (#dddddd on #ffffff)
	warnings, err := ctrl.InspectMobileProof(0)
	if err != nil || len(warnings) == 0 {
		t.Fatalf("expected low-contrast warning in D15 Mobile Proof, got %+v err=%v", warnings, err)
	}

	if err := ctrl.CaptureStyleCard("Hero Speech", 0, "22222222-2222-4222-8222-000000000001"); err != nil {
		t.Fatalf("CaptureStyleCard failed: %v", err)
	}
	if err := ctrl.ApplyStyleCard("Hero Speech", 0, "22222222-2222-4222-8222-000000000002"); err != nil {
		t.Fatalf("ApplyStyleCard failed: %v", err)
	}
	b2 := ctrl.Engine.Snapshot().Project.Pages[0].Boxes[1]
	if b2.Text != "Keep My Text" || b2.Rotation != 15 || b2.FillShape != "speech" || b2.Color != "#cc0000" {
		t.Fatalf("D14 Style Card failed contract: %+v", b2)
	}
}

func TestD05ScriptTemplateAndD10DialogueFocusMode(t *testing.T) {
	dir := t.TempDir()
	ctrl := NewController(Options{UserDataDir: filepath.Join(dir, "ud")})
	defer ctrl.Shutdown()

	p := makeProjectFixture(t, "Hello Hero")
	p.Settings["translation-glossary"] = "Hero -> Anh hùng\nSword -> Thanh kiếm"
	p.Pages[0].Boxes[0].Script = &domain.ScriptFields{Source: "Hello Hero", Speaker: "Narrator"}
	p.Pages[0].Boxes = append(p.Pages[0].Boxes, domain.Box{
		ID: "22222222-2222-4222-8222-000000000002", ExchangeID: "22222222-2222-4222-8222-000000000002",
		Rect:   domain.Rect{X: 0.1, Y: 0.6, W: 0.7, H: 0.25},
		Style:  domain.Style{Size: 20, Font: "Arial", Color: "#111111", Align: "center", Fill: true, FillColor: "#ffffff", FillShape: "speech"},
		Text:   "",
		Script: &domain.ScriptFields{Source: "Take the Sword", Speaker: "Mentor"},
	})
	if _, err := ctrl.OpenSample(p, true); err != nil {
		t.Fatalf("OpenSample failed: %v", err)
	}

	// 1. D05: Export CSV template, edit a row, save to file, preview via PreviewScriptFile, and apply with 1 Undo
	csvTpl, err := ctrl.ExportScriptTemplate(true)
	if err != nil || !strings.Contains(csvTpl, "Hello Hero") {
		t.Fatalf("ExportScriptTemplate CSV failed: err=%v len=%d", err, len(csvTpl))
	}
	editedCSV := strings.Replace(csvTpl, `"Hello Hero","Hello Hero","Hello Hero"`, `"Hello Hero","Hello Hero","Xin chào Anh hùng"`, 1)
	csvPath := filepath.Join(dir, "chapter.csv")
	if err := os.WriteFile(csvPath, []byte(editedCSV), 0o600); err != nil {
		t.Fatal(err)
	}
	changes, err := ctrl.PreviewScriptFile(csvPath)
	if err != nil || len(changes) != 2 {
		t.Fatalf("PreviewScriptFile failed: changes=%d err=%v", len(changes), err)
	}
	incomingFound := 0
	for i := range changes {
		if changes[i].Kind == domain.DiffIncoming {
			incomingFound++
			txt := changes[i].Row.Text
			changes[i].Resolution = &txt
		}
	}
	if incomingFound != 1 {
		t.Fatalf("expected 1 incoming diff, got %d (%+v)", incomingFound, changes)
	}
	if n, err := ctrl.ApplyScriptImport(changes); err != nil || n != 1 {
		t.Fatalf("ApplyScriptImport failed: n=%d err=%v", n, err)
	}
	if got := ctrl.Engine.Snapshot().Project.Pages[0].Boxes[0].Text; got != "Xin chào Anh hùng" {
		t.Fatalf("expected imported box text, got %q", got)
	}

	// 2. D10: BuildDialogueFocusItems detects unresolved box 2 + glossary hint ("Sword -> Thanh kiếm")
	items := ctrl.BuildDialogueFocusItems()
	if len(items) != 2 {
		t.Fatalf("expected 2 focus items, got %d", len(items))
	}
	if items[0].Status != "accepted" || items[1].Status != "unresolved" {
		t.Fatalf("unexpected initial focus statuses: %s / %s", items[0].Status, items[1].Status)
	}
	if len(items[1].GlossaryHits) == 0 || !strings.Contains(items[1].GlossaryHits[0], "Thanh kiếm") {
		t.Fatalf("expected glossary hint for Sword, got %+v", items[1].GlossaryHits)
	}
	if next := NextUnresolvedFocusIndex(items, 0); next != 1 {
		t.Fatalf("expected next unresolved index 1, got %d", next)
	}

	// Edit box 2 in Focus Mode + add editor note + commit in 1 Undo
	items[1].DraftText = "Cầm lấy Thanh kiếm!"
	items[1].Note = "Đã kiểm thuật ngữ"
	items[1].Status = "accepted"
	applied, skipped, err := ctrl.CommitDialogueFocus(items)
	if err != nil || applied != 1 || skipped != 0 {
		t.Fatalf("CommitDialogueFocus failed: applied=%d skipped=%d err=%v", applied, skipped, err)
	}
	b2 := ctrl.Engine.Snapshot().Project.Pages[0].Boxes[1]
	if b2.Text != "Cầm lấy Thanh kiếm!" || b2.Script == nil || b2.Script.Notes != "Đã kiểm thuật ngữ" {
		t.Fatalf("unexpected box 2 after Focus Mode commit: %+v", b2)
	}

	// Single Undo rolls back the Focus Mode batch cleanly
	if _, ok := ctrl.Engine.Undo(); !ok {
		t.Fatalf("expected Undo after Focus Mode commit")
	}
	if got := ctrl.Engine.Snapshot().Project.Pages[0].Boxes[1].Text; got != "" {
		t.Fatalf("expected Undo to restore empty text on box 2, got %q", got)
	}

	// Locked text layer prevents Focus Mode commit from mutating locked boxes
	snap := ctrl.Engine.Snapshot()
	if _, _, err := ctrl.Engine.Apply(snap.State.Revision, document.ToggleLayerLockCommand{PageIndex: 0, LayerIndex: 2}); err != nil {
		t.Fatal(err)
	}
	applied, skipped, err = ctrl.CommitDialogueFocus(items)
	if !errors.Is(err, domain.ErrLayerLocked) || applied != 0 || skipped != 1 {
		t.Fatalf("expected ErrLayerLocked with skipped=1 on locked page, got applied=%d skipped=%d err=%v", applied, skipped, err)
	}
}
