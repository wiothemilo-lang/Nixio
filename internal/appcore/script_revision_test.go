package appcore

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestScriptPreviewRevision(t *testing.T) {
	for _, mode := range []string{"reopen", "metadata", "fresh", "identical"} {
		t.Run(mode, func(t *testing.T) {
			c, _ := focusFixture(t)
			original := c.Engine.Snapshot()
			doc, err := domain.ExtractScriptData(original.Project)
			if err != nil {
				t.Fatal(err)
			}
			if mode != "identical" {
				doc.Rows[0].Text = "new"
			}
			raw, err := json.Marshal(doc)
			if err != nil {
				t.Fatal(err)
			}
			changes, err := c.PreviewScriptImport(string(raw), false)
			if err != nil || len(changes) != 1 {
				t.Fatalf("preview: %v %+v", err, changes)
			}
			changes[0].Resolution = &changes[0].Row.Text
			switch mode {
			case "reopen":
				_, err = c.Engine.Open(*original.Project)
			case "metadata":
				_, _, err = c.Engine.ApplyAt(original.State, document.FuncCommand{Fn: func(p *domain.Project) error {
					p.Pages[0].Boxes[0].Script.Notes = "manual"
					return nil
				}})
			}
			if err != nil {
				t.Fatal(err)
			}
			before := c.Engine.Snapshot()
			n, err := c.ApplyScriptImport(changes)
			after := c.Engine.Snapshot()
			if mode == "fresh" {
				if n != 1 || err != nil || after.Project.Pages[0].Boxes[0].Text != "new" {
					t.Fatalf("fresh n=%d err=%v", n, err)
				}
				return
			}
			if mode == "identical" && err != nil || mode != "identical" && !errors.Is(err, domain.ErrStaleRevision) {
				t.Fatalf("%s n=%d err=%v", mode, n, err)
			}
			if n != 0 || before.State != after.State || after.Project.Pages[0].Boxes[0].Script.Notes != before.Project.Pages[0].Boxes[0].Script.Notes {
				t.Fatal("stale or identical import created history or changed metadata")
			}
		})
	}
}
