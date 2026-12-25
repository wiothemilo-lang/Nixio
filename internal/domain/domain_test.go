package domain

import (
	"math"
	"strings"
	"testing"
)

func f64(v float64) *float64 { return &v }

func TestBalloonGeometryMatchesJSContract(t *testing.T) {
	// Default tail coordinates
	sp := ResolveTail("speech", nil, nil)
	if sp.TailX != -18 || sp.TailY != 95 {
		t.Fatalf("unexpected speech default tail: %+v", sp)
	}
	th := ResolveTail("thought", nil, nil)
	if th.TailX != -30 || th.TailY != 135 {
		t.Fatalf("unexpected thought default tail: %+v", th)
	}
	// Clamping to [-300, 300]
	cl := ResolveTail("speech", f64(999), f64(-999))
	if cl.TailX != 300 || cl.TailY != -300 {
		t.Fatalf("expected clamp to +-300, got %+v", cl)
	}
	// NaN / Inf fallback
	nf := ResolveTail("thought", f64(math.NaN()), f64(math.Inf(1)))
	if nf != th {
		t.Fatalf("expected non-finite fallback to defaults, got %+v", nf)
	}
	// Border width bounds
	if w := BalloonBorderWidth(10, 10); w != 1 {
		t.Fatalf("expected min border width 1, got %v", w)
	}
	if w := BalloonBorderWidth(2000, 2000); w != 7 {
		t.Fatalf("expected max border width 7, got %v", w)
	}
	// TailFromPagePoint on rotated box (90 deg)
	box := Box{
		Rect:  Rect{X: 0.2, Y: 0.2, W: 0.2, H: 0.1},
		Style: Style{FillShape: "speech", Rotation: 90},
	}
	// Centre is at (300, 250) on 1000x1000 page; box is 200x100.
	// Point (300, 350) is +100px in +Y page space -> rotated by -90 deg becomes (+100, 0) local -> tailX = 50, tailY = 0.
	tp := TailFromPagePoint(box, 300, 350, 1000, 1000)
	if tp.TailX != 50 || tp.TailY != 0 {
		t.Fatalf("expected rotated tail (50,0), got %+v", tp)
	}
	// Extent expands for speech tail, not for shout
	extShout := BalloonExtent("shout", nil, nil, 200, 100)
	if extShout.MinX != -100 || extShout.MaxY != 50 {
		t.Fatalf("unexpected shout extent: %+v", extShout)
	}
	extSpeech := BalloonExtent("speech", nil, nil, 200, 100)
	if extSpeech.MaxY <= 50 {
		t.Fatalf("expected speech tail to expand MaxY beyond 50, got %+v", extSpeech)
	}
}

func TestProjectValidationAndMinimalVersioning(t *testing.T) {
	baseSettings := map[string]string{
		"script-text":          "",
		"direction":            "rtl",
		"gemini-model":         "gemini-3.1-flash-lite",
		"source-language":      "Japanese",
		"target-language":      "Vietnamese",
		"translation-notes":    "",
		"translation-glossary": "",
		"export-profile":       DefaultExportProfileID,
	}
	baseBox := Box{
		Rect:  Rect{X: 0.1, Y: 0.1, W: 0.3, H: 0.2},
		Style: Style{Size: 22, Font: "Be Vietnam Pro", Color: "#111111", Align: "center", Rotation: 0, Fill: true},
		Text:  "Xin chào thế giới!",
	}
	basePage := Page{
		Name:     "01.png",
		Type:     "image/png",
		Size:     1024,
		Boxes:    []Box{baseBox},
		Unplaced: []UnplacedLine{},
	}
	proj := Project{
		Pages:       []Page{basePage},
		Queue:       []string{},
		Settings:    baseSettings,
		CurrentPage: 0,
		Fit:         true,
		Presets:     []Preset{},
	}

	// Base project -> version 2
	v2, err := ValidateProject(proj, false)
	if err != nil {
		t.Fatalf("expected valid v2 project, got %v", err)
	}
	if v2.Version != 2 {
		t.Fatalf("expected version 2, got %d", v2.Version)
	}

	// TemplateID -> version 3
	proj3 := proj
	proj3.TemplateID = "manga-default"
	v3, err := ValidateProject(proj3, false)
	if err != nil || v3.Version != 3 {
		t.Fatalf("expected version 3, got %d err=%v", v3.Version, err)
	}

	// Custom layer stack -> version 4; default layer stack stays version 2
	projDefLayers := proj
	pgDef := basePage
	pgDef.Layers = DefaultLayers()
	projDefLayers.Pages = []Page{pgDef}
	vDef, err := ValidateProject(projDefLayers, false)
	if err != nil || vDef.Version != 2 {
		t.Fatalf("default layer stack must stay version 2, got %d err=%v", vDef.Version, err)
	}
	customLayers := DefaultLayers()
	customLayers[1].Locked = true
	proj4 := proj
	pg4 := basePage
	pg4.Layers = customLayers
	proj4.Pages = []Page{pg4}
	v4, err := ValidateProject(proj4, false)
	if err != nil || v4.Version != 4 {
		t.Fatalf("expected version 4 for locked layer, got %d err=%v", v4.Version, err)
	}

	// Comic layout -> version 5; rejected when declared version < 5
	proj5 := proj
	pg5 := basePage
	pg5.ComicLayout = &ComicLayout{Width: 1200, Height: 1800, Panels: []ComicPanel{{X: 60, Y: 90, Width: 1080, Height: 760}}}
	proj5.Pages = []Page{pg5}
	v5, err := ValidateProject(proj5, false)
	if err != nil || v5.Version != 5 {
		t.Fatalf("expected version 5 for comicLayout, got %d err=%v", v5.Version, err)
	}
	proj5Bad := v5
	proj5Bad.Version = 4
	if _, err := ValidateProject(proj5Bad, true); err == nil {
		t.Fatalf("expected error when comicLayout declared under version 4")
	}

	// Balloon shape -> version 6 and auto-filled tail; rejected when declared version < 6
	proj6 := proj
	bx6 := baseBox
	bx6.FillShape = "speech"
	pg6 := basePage
	pg6.Boxes = []Box{bx6}
	proj6.Pages = []Page{pg6}
	v6, err := ValidateProject(proj6, false)
	if err != nil || v6.Version != 6 {
		t.Fatalf("expected version 6 for speech balloon, got %d err=%v", v6.Version, err)
	}
	if v6.Pages[0].Boxes[0].TailX == nil || *v6.Pages[0].Boxes[0].TailX != -18 {
		t.Fatalf("expected speech tail default -18, got %v", v6.Pages[0].Boxes[0].TailX)
	}
	proj6Bad := v6
	proj6Bad.Version = 5
	if _, err := ValidateProject(proj6Bad, true); err == nil {
		t.Fatalf("expected error when balloon shape declared under version 5")
	}

	// Running translation job normalizes to pending
	projJob := proj
	pgJob := basePage
	pgJob.TranslationJob = &TranslationJob{Kind: "translate", Signature: "abc", State: "running"}
	projJob.Pages = []Page{pgJob}
	vj, err := ValidateProject(projJob, false)
	if err != nil || vj.Pages[0].TranslationJob.State != "pending" {
		t.Fatalf("expected running job to normalize to pending, got %+v err=%v", vj.Pages[0].TranslationJob, err)
	}

	// Duplicate exchangeId rejected
	projDup := proj
	dupID := "11111111-2222-4333-8444-555555555555"
	bxA, bxB := baseBox, baseBox
	bxA.ExchangeID = dupID
	bxB.ExchangeID = dupID
	pgDup := basePage
	pgDup.Boxes = []Box{bxA, bxB}
	projDup.Pages = []Page{pgDup}
	if _, err := ValidateProject(projDup, false); err == nil {
		t.Fatalf("expected duplicate exchangeId to fail validation")
	}
}

func TestScriptSyncCSVRoundTripAndThreeWayMerge(t *testing.T) {
	projID := "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	pageID := "11111111-1111-4111-8111-111111111111"
	box1ID := "22222222-2222-4222-8222-222222222222"
	box2ID := "33333333-3333-4333-8333-333333333333"
	proj := &Project{
		ProjectID: projID,
		Pages: []Page{
			{
				ExchangeID: pageID,
				Name:       "01.png",
				Type:       "image/png",
				Size:       100,
				Boxes: []Box{
					{
						ExchangeID: box1ID,
						Rect:       Rect{X: 0.1, Y: 0.1, W: 0.3, H: 0.1},
						Style:      Style{Size: 20, Font: "Arial", Color: "#000000", Align: "center"},
						Text:       "=FORMULA()\tline1\n\"quoted\" Tiếng Việt",
						Script:     &ScriptFields{Speaker: "Hero", Status: "draft", Notes: "keep", Source: "原作1"},
					},
					{
						ExchangeID: box2ID,
						Rect:       Rect{X: 0.5, Y: 0.5, W: 0.3, H: 0.1},
						Style:      Style{Size: 20, Font: "Arial", Color: "#000000", Align: "center"},
						Text:       "Old line 2",
						Script:     &ScriptFields{Speaker: "Villain", Status: "draft", Notes: "", Source: "原作2"},
					},
				},
				Unplaced: []UnplacedLine{},
			},
		},
	}

	doc, err := ExtractScriptData(proj)
	if err != nil {
		t.Fatalf("ExtractScriptData failed: %v", err)
	}
	csvStr, err := ExportScriptCSV(doc)
	if err != nil {
		t.Fatalf("ExportScriptCSV failed: %v", err)
	}
	if !strings.Contains(csvStr, `"'=FORMULA()`) {
		t.Fatalf("expected formula-injection apostrophe prefix in CSV: %s", csvStr)
	}
	// Parse with UTF-8 BOM prefix
	parsed, err := ParseScript("\uFEFF"+csvStr, true)
	if err != nil {
		t.Fatalf("ParseScript CSV with BOM failed: %v", err)
	}
	if len(parsed.Rows) != 2 || parsed.Rows[0].Text != proj.Pages[0].Boxes[0].Text {
		t.Fatalf("CSV round-trip mismatch: got %q want %q", parsed.Rows[0].Text, proj.Pages[0].Boxes[0].Text)
	}

	// Simulate incoming edit to box 1 AND local concurrent edit to box 2
	parsed.Rows[0].Text = "Bản dịch mới có dấu"
	parsed.Rows[1].Text = "Incoming edit 2"
	proj.Pages[0].Boxes[1].Text = "Manual local edit 2"

	diffs, err := CompareScript(proj, parsed)
	if err != nil {
		t.Fatalf("CompareScript failed: %v", err)
	}
	if diffs[0].Kind != DiffIncoming {
		t.Fatalf("expected row 0 incoming, got %s", diffs[0].Kind)
	}
	if diffs[1].Kind != DiffConcurrent {
		t.Fatalf("expected row 1 concurrent conflict, got %s", diffs[1].Kind)
	}

	// Resolve only row 0 (preserving manual local edit on row 1)
	res0 := parsed.Rows[0].Text
	diffs[0].Resolution = &res0
	applied, err := MergeScript(proj, diffs)
	if err != nil || applied != 1 {
		t.Fatalf("MergeScript expected 1 applied, got %d err=%v", applied, err)
	}
	if proj.Pages[0].Boxes[0].Text != "Bản dịch mới có dấu" || proj.Pages[0].Boxes[1].Text != "Manual local edit 2" {
		t.Fatalf("MergeScript failed to preserve manual edit: %+v", proj.Pages[0].Boxes)
	}
}

func FuzzParseCSVStrict(f *testing.F) {
	f.Add("a,b,c\r\n\"hello\",\"world\",\"=1+1\"\r\n")
	f.Add("\uFEFF\"x\"\"y\",\"line1\nline2\",plain")
	f.Add("\"unterminated")
	f.Fuzz(func(t *testing.T, input string) {
		_, _ = ParseCSVStrict(input, 16, 100, 1024)
	})
}
