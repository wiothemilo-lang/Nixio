package architecture

import (
	"bytes"
	"fmt"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
)

type Change struct {
	Status         string
	OldPath        string
	NewPath        string
	ImportsChanged bool
}

type Impact struct {
	Touched   []string
	Consumers []string
	Contracts []string
	Tests     []string
	Full      []string
}

func ParseChanges(raw []byte) ([]Change, error) {
	fields := bytes.Split(bytes.TrimSuffix(raw, []byte{0}), []byte{0})
	if len(raw) == 0 {
		return nil, nil
	}
	var changes []Change
	for i := 0; i < len(fields); {
		status := string(fields[i])
		i++
		if status == "" || i >= len(fields) || len(fields[i]) == 0 {
			return nil, fmt.Errorf("incomplete git name-status record %q", status)
		}
		name := string(fields[i])
		i++
		change := Change{Status: status}
		switch status[0] {
		case 'R', 'C':
			if i >= len(fields) || len(fields[i]) == 0 {
				return nil, fmt.Errorf("missing second path for %s", name)
			}
			change.OldPath, change.NewPath = name, string(fields[i])
			i++
		case 'D':
			change.OldPath = name
		case 'A', '?':
			change.NewPath = name
		case 'M', 'T', 'U':
			change.OldPath, change.NewPath = name, name
		default:
			return nil, fmt.Errorf("unrecognized git change status %q", status)
		}
		changes = append(changes, change)
	}
	return changes, nil
}

func GitChanges(root, base string) (string, []Change, error) {
	git := func(args ...string) ([]byte, error) {
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		raw, err := cmd.Output()
		if err != nil {
			return nil, fmt.Errorf("git %s: %w", args[0], err)
		}
		return raw, nil
	}
	merge, err := git("merge-base", "--", base, "HEAD")
	if err != nil {
		return "", nil, err
	}
	commit := strings.TrimSpace(string(merge))
	raw, err := git("diff", "--name-status", "-z", "-M", commit, "--")
	if err != nil {
		return "", nil, err
	}
	changes, err := ParseChanges(raw)
	if err != nil {
		return "", nil, err
	}
	untracked, err := git("ls-files", "--others", "--exclude-standard", "-z")
	if err != nil {
		return "", nil, err
	}
	for _, file := range strings.Split(string(untracked), "\x00") {
		if file != "" {
			changes = append(changes, Change{Status: "?", NewPath: file})
		}
	}
	for i, c := range changes {
		if filepath.Ext(c.OldPath) != ".go" && filepath.Ext(c.NewPath) != ".go" {
			continue
		}
		if c.OldPath == "" || c.NewPath == "" {
			changes[i].ImportsChanged = true
			continue
		}
		old, oldErr := git("show", commit+":"+c.OldPath)
		newCode, newErr := os.ReadFile(filepath.Join(root, filepath.FromSlash(c.NewPath)))
		changes[i].ImportsChanged = oldErr != nil || newErr != nil || !sameImports(c.OldPath, old, c.NewPath, newCode)
	}
	return commit, changes, nil
}

func sameImports(oldName string, old []byte, newName string, newCode []byte) bool {
	// A rename across a package, platform suffix or test boundary can remove an
	// edge in one build even if the import statements themselves are identical.
	if oldName != newName {
		return false
	}
	read := func(name string, raw []byte) (string, []string, []string, error) {
		file, err := parser.ParseFile(token.NewFileSet(), name, raw, parser.ImportsOnly|parser.ParseComments)
		if err != nil {
			return "", nil, nil, err
		}
		var imports, tags []string
		for _, spec := range file.Imports {
			imports = append(imports, spec.Path.Value)
		}
		for _, group := range file.Comments {
			for _, comment := range group.List {
				if strings.HasPrefix(comment.Text, "//go:build") || strings.HasPrefix(comment.Text, "// +build") {
					tags = append(tags, comment.Text)
				}
			}
		}
		slices.Sort(imports)
		return file.Name.Name, imports, tags, nil
	}
	a, ai, at, e1 := read(oldName, old)
	b, bi, bt, e2 := read(newName, newCode)
	return e1 == nil && e2 == nil && a == b && reflect.DeepEqual(ai, bi) && reflect.DeepEqual(at, bt)
}

func AnalyzeImpact(p Policy, sources []Source, changes []Change) Impact {
	touched, consumers, contracts, tests, full := map[string]bool{}, map[string]bool{}, map[string]bool{}, map[string]bool{}, map[string]bool{}
	packages := map[string]bool{}
	for _, change := range changes {
		for _, file := range []string{change.OldPath, change.NewPath} {
			if file == "" {
				continue
			}
			switch {
			case change.ImportsChanged || strings.HasPrefix(change.Status, "R") || change.Status == "D":
				full["changed or uncertain package graph: "+file] = true
			case strings.HasPrefix(file, "cmd/") || strings.HasPrefix(file, ".github/") ||
				strings.HasPrefix(file, "native/") || strings.HasPrefix(file, "desktop/") ||
				strings.HasPrefix(file, "scripts/") || strings.HasPrefix(file, "docs/architecture/") ||
				strings.HasPrefix(file, "locales/") || strings.Contains(file, "schema"):
				full["composition, shared contract or build input: "+file] = true
			case file == "go.mod" || file == "go.sum" || file == "package.json" || file == "package-lock.json" || file == "global.json":
				full["dependency or toolchain change: "+file] = true
			}
			pkg := path.Dir(file)
			owner, ok := p.Owner(pkg)
			if !ok || path.Ext(file) != ".go" {
				full["unclassified or non-Go input, review manually: "+file] = true
				continue
			}
			packages[pkg] = true
			touched[owner.Name] = true
		}
	}
	// Include edges from integration tests in the reverse graph so that a
	// change to a fixture's dependency does not hide its test consumer.
	reverse := map[string][]string{}
	for _, s := range sources {
		for _, edge := range s.Imports {
			if pkg, ok := localImport(p.GoModule, edge.To); ok {
				reverse[pkg] = append(reverse[pkg], s.Package)
			}
		}
	}
	queue := sortedKeys(packages)
	for i := 0; i < len(queue); i++ {
		for _, dependent := range reverse[queue[i]] {
			if !packages[dependent] {
				packages[dependent] = true
				queue = append(queue, dependent)
			}
		}
	}
	for pkg := range packages {
		if m, ok := p.Owner(pkg); ok {
			if !touched[m.Name] {
				consumers[m.Name] = true
			}
			for _, contract := range m.Contracts {
				contracts[contract] = true
			}
			for _, test := range m.Tests {
				tests[test] = true
			}
		}
	}
	return Impact{sortedKeys(touched), sortedKeys(consumers), sortedKeys(contracts), sortedKeys(tests), sortedKeys(full)}
}

func (i Impact) Report() string {
	var out strings.Builder
	fmt.Fprintf(&out, "Touched owners: %s\nReverse dependents (production + tests): %s\nContracts: %s\n", strings.Join(i.Touched, ", "), strings.Join(i.Consumers, ", "), strings.Join(i.Contracts, ", "))
	fmt.Fprintln(&out, "Scope: review each new owner before extending the diff.")
	for _, test := range i.Tests {
		fmt.Fprintf(&out, "Focused: %s\n", test)
	}
	for _, why := range i.Full {
		fmt.Fprintf(&out, "Full fallback: %s\n", why)
	}
	fmt.Fprintln(&out, "Required CI: full repository checks regardless of impact.")
	return out.String()
}
