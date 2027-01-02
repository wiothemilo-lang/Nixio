package ui

import (
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gioui.org/gpu/headless"
	"gioui.org/io/input"
	"gioui.org/io/key"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/i18n"
)

func TestF11GioCompactLayoutAndReadback(t *testing.T) {
	for _, locale := range i18n.SupportedLocales {
		for _, scale := range []float32{1, 1.5} {
			t.Run(fmt.Sprintf("%s/scale-%g", locale, scale), func(t *testing.T) {
				j := newGioJourney(t, Config{DisableAI: true, LoadSample: true, Locale: locale, Width: 900, Height: 600})
				j.size, j.scale = image.Pt(int(900*scale), int(600*scale)), scale
				j.ws.ExecuteCommandByID("edit.terminology")
				j.frame()
				m := j.ws.terminology
				m.raw.SetText("先生 = Thầy\n@alias せんせい\n@pos honorific\n@conflict 悟君\n悟君 = Gojo-kun\n@forbid Goyo")
				j.ws.previewTerminology(m)
				finishF06(t, j)
				if m.plan == nil {
					t.Fatal(m.message)
				}
				for tab := range 3 {
					m.tab = tab
					j.frame()
					found := false
					for _, node := range j.router.AppendSemantics(nil) {
						matches := node.Desc.Label == j.ws.t("search.preview")
						for _, child := range node.Children {
							matches = matches || child.Desc.Label == j.ws.t("search.preview")
						}
						if matches && node.Desc.Gestures&input.ClickGesture != 0 {
							found = !node.Desc.Disabled && !node.Desc.Bounds.Empty() && node.Desc.Bounds.In(image.Rectangle{Max: j.size})
						}
					}
					if !found {
						t.Fatalf("preview action outside compact viewport on tab %d: %s", tab, j.text())
					}
					capture := os.Getenv("NIXIO_F11_CAPTURE_DIR")
					if capture == "" {
						continue
					}
					gpu, err := headless.NewWindow(j.size.X, j.size.Y)
					if err != nil {
						t.Fatalf("requested readback unavailable: %v", err)
					}
					func() {
						defer gpu.Release()
						if err := gpu.Frame(&j.ops); err != nil {
							t.Fatal(err)
						}
						img := image.NewRGBA(image.Rectangle{Max: j.size})
						if err := gpu.Screenshot(img); err != nil {
							t.Fatal(err)
						}
						path := filepath.Join(capture, fmt.Sprintf("f11-%s-scale-%g-tab-%d.png", locale, scale, tab))
						file, err := os.Create(path)
						if err != nil {
							t.Fatal(err)
						}
						encodeErr, closeErr := png.Encode(file, img), file.Close()
						if encodeErr != nil || closeErr != nil {
							t.Fatal(encodeErr, closeErr)
						}
					}()
				}
			})
		}
	}
}

func TestF11GioGraphPreviewSelectedAcceptanceAndUndo(t *testing.T) {
	for _, locale := range i18n.SupportedLocales {
		t.Run(string(locale), func(t *testing.T) {
			j := newGioJourney(t, Config{DisableAI: true, LoadSample: true, Locale: locale})
			ws := j.ws
			snap := ws.ctrl.Snapshot()
			_, before, err := ws.ctrl.ApplyEdit(snap.State, document.FuncCommand{Fn: func(p *domain.Project) error {
				p.Settings["source-language"], p.Settings["target-language"] = "ja", "vi"
				p.Settings["translation-glossary"] = "先生 = Teacher\n@alias せんせい\n@pos honorific"
				p.Pages[0].Boxes[0].Text = "Teacher"
				p.Pages[0].Boxes[0].Script = &domain.ScriptFields{Source: "せんせい", Notes: "keep"}
				return nil
			}})
			if err != nil {
				t.Fatal(err)
			}
			j.press("G", key.ModShortcut|key.ModShift)
			m := ws.terminology
			if m == nil || !ws.hasModal() || !strings.Contains(j.text(), ws.t("term.title")) || ws.t("term.title") == "term.title" {
				t.Fatal("missing keyboard entry", j.text())
			}
			m.raw.SetText("先生 = Thầy\n@alias せんせい\n@pos honorific")
			ws.previewTerminology(m)
			finishF06(t, j)
			if m.plan == nil || len(m.rows) == 0 || len(m.rows[0].Issues) != 1 || m.selected[0].Value || m.saveGlossary.Value || ws.ctrl.DocumentState() != before.State {
				t.Fatal("preview missing or implicitly accepted", m.message)
			}
			m.tab = 1
			j.frame()
			m.drafts[0].SetText("Thầy")
			m.selected[0].Value, m.saveGlossary.Value = true, true
			j.frame()
			j.click(t, ws.t("term.apply"))
			after := ws.ctrl.Snapshot()
			if after.State.Revision != before.State.Revision+1 || after.Project.Pages[0].Boxes[0].Text != "Thầy" || after.Project.Pages[0].Boxes[0].Script.Notes != "keep" || after.Project.Settings["translation-glossary"] != m.raw.Text() {
				t.Fatal("failed selected commit", ws.statusMsg, m.message)
			}
			ws.dismissModal()
			j.press("Z", key.ModShortcut)
			undo := ws.ctrl.Snapshot()
			if undo.Project.Pages[0].Boxes[0].Text != "Teacher" || undo.Project.Settings["translation-glossary"] != before.Project.Settings["translation-glossary"] {
				t.Fatal("one undo did not restore text and glossary")
			}
		})
	}
}

func TestF11GioCancelErrorAndCriteriaFence(t *testing.T) {
	j := newGioJourney(t, Config{DisableAI: true, LoadSample: true})
	ws := j.ws
	ws.ExecuteCommandByID("edit.terminology")
	m := ws.terminology
	if m == nil {
		t.Fatal("missing command")
	}
	before := ws.ctrl.DocumentState()
	m.raw.SetText("先生 =\n@alias せんせい")
	ws.previewTerminology(m)
	finishF06(t, j)
	if m.plan != nil || m.message != ws.t("term.invalid") || ws.ctrl.DocumentState() != before {
		t.Fatal("invalid edit mutated document", m.message)
	}
	m.raw.SetText("先生 = Thầy")
	ws.previewTerminology(m)
	finishF06(t, j)
	if m.plan == nil {
		t.Fatal(m.message)
	}
	m.raw.SetText("先生 = Sensei")
	j.frame()
	if m.plan != nil || m.message != ws.t("term.refresh") {
		t.Fatal("changed criteria kept applicable plan")
	}
	ws.previewTerminology(m)
	j.press(key.NameEscape, 0)
	finishF06(t, j)
	if ws.terminology != nil || ws.ctrl.DocumentState() != before {
		t.Fatal("cancel published stale preview")
	}
	ws.ExecuteCommandByID("edit.terminology")
	ws.Close()
	if ws.terminology != nil {
		t.Fatal("close retained terminology state")
	}
}
