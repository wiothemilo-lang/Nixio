package orchestrator

import (
	"slices"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
)

func TestGlossaryContinuityUsesAliasesAndTheRegisteredReadTool(t *testing.T) {
	p := makeMultiPageProject(2)
	p.Settings["translation-glossary"] = "先生 = Thầy\n@variant Giáo viên\n@alias せんせい"
	p.Pages[0].Boxes[0].Script.Source, p.Pages[0].Boxes[0].Text = "先生", "Giáo viên"
	p.Pages[1].Boxes[0].Script.Source, p.Pages[1].Boxes[0].Text = "せんせい", "???"
	got := RunContinuityCheck(p)
	if len(got) != 1 || got[0].Kind != "glossary_mismatch" || got[0].PageID != p.Pages[1].ID {
		t.Errorf("continuity disagrees with readiness: %+v", got)
	}
	reg := agent.NewRegistry()
	tasks := BuildChapterCrewTasks(p, PresetTranslate, nil, "", "")
	if len(tasks) == 0 || !slices.Contains(tasks[0].AllowedTools, "query_terminology") {
		t.Errorf("translation task cannot query terminology: %+v", tasks)
	}
	for _, name := range tasks[0].AllowedTools {
		if _, ok := reg.Lookup(name); !ok {
			t.Errorf("unknown translation tool: %s", name)
		}
	}
}
