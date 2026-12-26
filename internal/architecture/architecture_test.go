package architecture

import (
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

const goModule = "example.org/nixio"

func fixturePolicy() Policy {
	p := Policy{Version: 1, GoModule: goModule}
	for _, name := range []string{"domain", "document", "render", "storage", "jobs", "provider", "appcore", "ui", "helper"} {
		m := Module{
			Name: name, Root: "internal/" + name, Packages: []string{"internal/" + name},
			Owner: name, Responsibility: "fixture owner", DataOwner: "fixture state",
			Entrypoints: []string{"public"}, Contracts: []string{name + " contract"}, Tests: []string{"go test ./" + name},
			Risk: "test", Oracle: "fixture",
		}
		switch name {
		case "document", "render", "storage":
			m.Allowed = []string{"domain"}
			m.ForbiddenReach = []string{"appcore", "provider", "ui"}
		case "appcore":
			m.Allowed = []string{"render", "document", "storage", "jobs", "provider"}
		case "ui":
			m.Allowed = []string{"appcore"}
		case "jobs":
			m.TestOnly = []string{"document"}
		}
		p.Modules = append(p.Modules, m)
	}
	return p
}

func source(t *testing.T, file, text string) Source {
	t.Helper()
	s, err := parseSource(file, []byte(text))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func fixtureSources(t *testing.T, p Policy) []Source {
	t.Helper()
	var sources []Source
	for _, m := range p.Modules {
		sources = append(sources, source(t, m.Root+"/main.go", "package "+m.Name))
	}
	return sources
}

func TestGuardRejectsForbiddenProductionImports(t *testing.T) {
	for _, tc := range []struct{ from, to string }{
		{"domain", "ui"}, {"render", "provider"}, {"storage", "appcore"}, {"jobs", "document"}, {"provider", "document"}, {"ui", "storage"},
	} {
		t.Run(tc.from+" to "+tc.to, func(t *testing.T) {
			p := fixturePolicy()
			file := "internal/" + tc.from + "/bad.go"
			bad := source(t, file, "package "+tc.from+"\nimport \""+goModule+"/internal/"+tc.to+"\"")
			err := Check(p, append(fixtureSources(t, p), bad), time.Now())
			if err == nil || !strings.Contains(err.Error(), file+":2: production forbidden import internal/"+tc.from+" -> internal/"+tc.to) {
				t.Fatalf("missing precise diagnostic: %v", err)
			}
		})
	}
}

func TestGuardChecksInactivePlatformSourcesAndUnownedPackages(t *testing.T) {
	p := fixturePolicy()
	root := t.TempDir()
	write := func(name, body string) {
		t.Helper()
		full := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, m := range p.Modules {
		write(m.Root+"/main.go", "package "+m.Name)
	}
	write("internal/domain/variant_windows.go", "//go:build windows && experimental\n\npackage domain\nimport \""+goModule+"/internal/ui\"")
	write("pkg/forgotten/forgotten.go", "package forgotten")
	write("internal/domain/new/new.go", "package sub")
	write("internal/domain/testdata/broken.go", "this is a fixture and is excluded")
	graph, err := ReadGraph(root)
	if err != nil {
		t.Fatal(err)
	}
	err = Check(p, graph, time.Now())
	for _, want := range []string{
		"variant_windows.go:4: production forbidden import", "pkg/forgotten/forgotten.go: unmapped package pkg/forgotten", "internal/domain/new/new.go: unmapped package internal/domain/new",
	} {
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("missing %q in %v", want, err)
		}
	}
}

func TestGuardAllowsSpecifiedTestsAndChecksTransitiveReachability(t *testing.T) {
	p := fixturePolicy()
	nodes := fixtureSources(t, p)
	edges := []Source{
		source(t, "internal/render/scene.go", "package render\nimport \""+goModule+"/internal/domain\""),
		source(t, "internal/jobs/integration_test.go", "package jobs\nimport \""+goModule+"/internal/document\""),
	}
	nodes = append(nodes, edges...)
	if err := Check(p, nodes, time.Now()); err != nil {
		t.Fatalf("allowed fixture or direct edge rejected: %v", err)
	}
	for i := range p.Modules {
		switch p.Modules[i].Name {
		case "storage":
			p.Modules[i].Allowed = append(p.Modules[i].Allowed, "helper")
		case "helper":
			p.Modules[i].Allowed = []string{"provider", "storage"}
		}
	}
	bypass := []Source{
		source(t, "internal/storage/writer.go", "package storage\nimport \""+goModule+"/internal/helper\""),
		source(t, "internal/helper/io.go", "package helper\nimport (\""+goModule+"/internal/provider\"; \""+goModule+"/internal/storage\")"),
	}
	err := Check(p, append(nodes, bypass...), time.Now())
	for _, want := range []string{"writer.go:2: forbidden transitive reach: internal/storage -> internal/helper -> internal/provider", "package cycle"} {
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("missing %q in %v", want, err)
		}
	}
}

func TestGuardExceptionRequiresOwnerExitAndValidDeadline(t *testing.T) {
	p := fixturePolicy()
	nodes := append(fixtureSources(t, p), source(t, "internal/ui/legacy.go", "package ui\nimport \""+goModule+"/internal/storage\""))
	p.Exceptions = []Exception{{
		From: "internal/ui", To: "internal/storage", Owner: "UI", Reason: "legacy library", Exit: "replace with facade", Expires: "2040-01-01",
	}}
	now := time.Date(2039, time.December, 31, 0, 0, 0, 0, time.UTC)
	if err := Check(p, nodes, now); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name  string
		now   time.Time
		nodes []Source
		want  string
	}{
		{"expired", now.Add(24 * time.Hour), nodes, "expired or invalid exception"},
		{"removed import", now, nodes[:len(nodes)-1], "unused exception"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := Check(p, tc.nodes, tc.now); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("expected %q, got %v", tc.want, err)
			}
		})
	}
}

func TestBoundaryContractRejectsMissingSymbolAndWireTagChange(t *testing.T) {
	p := fixturePolicy()
	s := source(t, "internal/domain/model.go", "package domain\ntype Project struct { Key string `json:\"id\"` }")
	contracts := []Contract{{Package: s.Package, Symbol: "Project", Signature: s.API["Project"]}}
	if err := CheckContracts(p, []Source{s}, contracts); err != nil {
		t.Fatal(err)
	}
	changed := source(t, s.Path, "package domain\ntype Project struct { Key string `json:\"key\"` }")
	for _, tc := range []struct {
		sources  []Source
		fragment string
	}{
		{[]Source{changed}, "boundary API changed"},
		{nil, "missing boundary API"},
	} {
		if err := CheckContracts(p, tc.sources, contracts); err == nil || !strings.Contains(err.Error(), tc.fragment) {
			t.Fatalf("expected %s, got %v", tc.fragment, err)
		}
	}
}

func TestImpactComputesReverseClosureIncludingIntegrationTests(t *testing.T) {
	p := fixturePolicy()
	nodes := fixtureSources(t, p)
	for _, e := range []struct{ name, from, to string }{
		{"model.go", "document", "domain"},
		{"app.go", "appcore", "document"},
		{"view.go", "ui", "appcore"},
		{"fixture_test.go", "storage", "domain"},
	} {
		nodes = append(nodes, source(t, "internal/"+e.from+"/"+e.name, "package "+e.from+"\nimport \""+goModule+"/internal/"+e.to+"\""))
	}
	for _, tc := range []struct {
		file               string
		touched, consumers []string
	}{
		{"internal/domain/box.go", []string{"domain"}, []string{"appcore", "document", "storage", "ui"}},
		{"internal/ui/view.go", []string{"ui"}, []string{}},
	} {
		t.Run(tc.file, func(t *testing.T) {
			result := AnalyzeImpact(p, nodes, []Change{{Status: "M", OldPath: tc.file, NewPath: tc.file}})
			if !reflect.DeepEqual(result.Touched, tc.touched) || !reflect.DeepEqual(result.Consumers, tc.consumers) || len(result.Full) != 0 {
				t.Fatalf("impact %+v", result)
			}
		})
	}
}

func TestImpactConservativelyHandlesUnknownAndGraphChanges(t *testing.T) {
	p := fixturePolicy()
	raw := "R098\x00internal/domain/old.go\x00internal/storage/new.go\x00D\x00internal/render/dead.go\x00M\x00go.mod\x00A\x00templates/new schema.json\x00M\x00internal/ui/view.go\x00"
	changes, err := ParseChanges([]byte(raw))
	if err != nil || len(changes) != 5 {
		t.Fatalf("changes=%+v err=%v", changes, err)
	}
	changes[4].ImportsChanged = true
	result := AnalyzeImpact(p, fixtureSources(t, p), changes)
	if !slices.Equal(result.Touched, []string{"domain", "render", "storage", "ui"}) {
		t.Fatalf("old and new owners must both be reported: %+v", result)
	}
	for _, substr := range []string{"old.go", "new.go", "dead.go", "go.mod", "new schema.json", "view.go"} {
		if !slices.ContainsFunc(result.Full, func(s string) bool { return strings.Contains(s, substr) }) {
			t.Errorf("no full fallback for %s: %+v", substr, result)
		}
	}
	for _, newCode := range []string{
		"//go:build windows\n\npackage domain",
		"package different", "package domain\nimport \"os\"",
	} {
		if sameImports("internal/domain/page.go", []byte("package domain"), "internal/domain/page.go", []byte(newCode)) {
			t.Errorf("missed graph-affecting source change in %q", newCode)
		}
	}
}

func TestGuardRejectsDirectIOInDomainAndKeepsTestFixturesSeparate(t *testing.T) {
	p := fixturePolicy()
	p.Modules[0].ForbiddenImports = []string{"net", "os"}
	nodes := fixtureSources(t, p)
	nodes = append(nodes, source(t, "internal/domain/file_test.go", "package domain\nimport \"os\""))
	if err := Check(p, nodes, time.Now()); err != nil {
		t.Fatalf("fixture import was treated as a production edge: %v", err)
	}
	nodes = append(nodes, source(t, "internal/domain/io.go", "package domain\nimport \"net/http\""))
	if err := Check(p, nodes, time.Now()); err == nil || !strings.Contains(err.Error(), "internal/domain/io.go:2: production forbidden standard import net/http for domain") {
		t.Fatalf("missing leaf IO diagnostic: %v", err)
	}
}

func TestGuardRatchetsConcreteDependenciesAndPublicFields(t *testing.T) {
	p := fixturePolicy()
	for i := range p.Modules {
		switch p.Modules[i].Name {
		case "ui":
			p.Modules[i].ForbiddenSelectors = []string{"ws.ctrl.Engine"}
		case "appcore":
			p.Modules[i].PublicFieldLimits = map[string]int{"Controller": 1}
		}
	}
	nodes := append(fixtureSources(t, p),
		source(t, "internal/appcore/wiring.go", "package appcore\ntype Controller struct { Engine any; Other any; private bool }"),
		source(t, "internal/ui/view.go", "package ui\nfunc f(){ ws.ctrl.Engine.Snapshot() }"))
	err := Check(p, nodes, time.Now())
	for _, want := range []string{"Controller exposes 2 public fields", "internal/ui/view.go:2: use the application facade instead of ws.ctrl.Engine"} {
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("missing %q in %v", want, err)
		}
	}
}
