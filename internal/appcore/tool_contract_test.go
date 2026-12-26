package appcore

import (
	"bufio"
	"encoding/json"
	"os"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
)

type toolContract struct {
	Name             string                     `json:"name"`
	Status           agent.ToolStatus           `json:"status"`
	Category         agent.ToolCategory         `json:"category"`
	RequiresProject  bool                       `json:"requiresProject"`
	RequiresApproval bool                       `json:"requiresApproval"`
	Destructive      bool                       `json:"destructive"`
	ConcurrencySafe  bool                       `json:"concurrencySafe"`
	MaxArgsBytes     int                        `json:"maxArgsBytes"`
	Params           map[string]agent.ParamRule `json:"params,omitempty"`
}

// The fixture describes the composed runtime from 9cdc00a, before the codec
// move. Compare semantics and ordering without including descriptions or time.
func TestComposedHarnessV4PreservesToolContract(t *testing.T) {
	ctrl := NewController(Options{UserDataDir: t.TempDir()})
	t.Cleanup(ctrl.Shutdown)
	file, err := os.Open("testdata/harness-v4-tools.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	matrix := ctrl.Registry.ToolMatrix()
	for _, row := range matrix {
		if !scanner.Scan() {
			t.Fatalf("registry gained an undeclared tool: %s", row.Name)
		}
		spec, ok := ctrl.Registry.Lookup(row.Name)
		if !ok {
			t.Fatalf("registry cannot resolve %s", row.Name)
		}
		got, err := json.Marshal(toolContract{
			Name: spec.Name, Status: spec.Status, Category: spec.Category,
			RequiresProject: spec.RequiresProject, RequiresApproval: spec.RequiresApproval, Destructive: spec.Destructive,
			ConcurrencySafe: spec.ConcurrencySafe, MaxArgsBytes: spec.MaxArgsBytes, Params: spec.Params,
		})
		if err != nil {
			t.Fatal(err)
		}
		if string(got) != scanner.Text() {
			t.Errorf("contract differs for %s\nwant %s\n got %s", row.Name, scanner.Text(), got)
		}
	}
	if scanner.Scan() || scanner.Err() != nil {
		t.Fatalf("fixture has an unmatched row or read failure: %s, %v", scanner.Text(), scanner.Err())
	}
	if ctrl.Registry.ActiveCount() != 65 || ctrl.Registry.Count() != 84 {
		t.Fatalf("composed tools: %d active / %d total", ctrl.Registry.ActiveCount(), ctrl.Registry.Count())
	}
}
