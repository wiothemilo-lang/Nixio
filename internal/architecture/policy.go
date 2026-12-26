package architecture

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const PolicyPath = "docs/architecture/policy.json"
const ContractsPath = "docs/architecture/api-contracts.json"

type Policy struct {
	Version    int         `json:"version"`
	GoModule   string      `json:"goModule"`
	Modules    []Module    `json:"modules"`
	Exceptions []Exception `json:"exceptions"`
}

type Module struct {
	Name               string         `json:"name"`
	Root               string         `json:"root"`
	Packages           []string       `json:"packages"`
	Owner              string         `json:"owner"`
	Responsibility     string         `json:"responsibility"`
	DataOwner          string         `json:"dataOwner"`
	Entrypoints        []string       `json:"entrypoints"`
	Contracts          []string       `json:"contracts"`
	Tests              []string       `json:"tests"`
	Risk               string         `json:"risk"`
	Oracle             string         `json:"legacyOracle"`
	Allowed            []string       `json:"allowed"`
	TestOnly           []string       `json:"testOnly"`
	ForbiddenReach     []string       `json:"forbiddenReach"`
	ExternalPrefixes   []string       `json:"externalPrefixes"`
	ForbiddenImports   []string       `json:"forbiddenImports,omitempty"`
	ForbiddenSelectors []string       `json:"forbiddenSelectors,omitempty"`
	PublicFieldLimits  map[string]int `json:"publicFieldLimits,omitempty"`
}

type Exception struct {
	From    string `json:"from"`
	To      string `json:"to"`
	Owner   string `json:"owner"`
	Reason  string `json:"reason"`
	Exit    string `json:"exit"`
	Expires string `json:"expires"`
}

func loadJSON(path string, target any) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	d := json.NewDecoder(f)
	d.DisallowUnknownFields()
	if err := d.Decode(target); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	if err := d.Decode(new(any)); err != io.EOF {
		return fmt.Errorf("%s: expected one JSON document", path)
	}
	return nil
}

func LoadPolicy(root string) (Policy, error) {
	var policy Policy
	err := loadJSON(filepath.Join(root, PolicyPath), &policy)
	return policy, err
}

func (p Policy) Owner(pkg string) (Module, bool) {
	var best Module
	for _, m := range p.Modules {
		if (pkg == m.Root || strings.HasPrefix(pkg, m.Root+"/")) && len(m.Root) > len(best.Root) {
			best = m
		}
	}
	return best, slices.Contains(best.Packages, pkg)
}

func Check(p Policy, sources []Source, now time.Time) error {
	var problems []string
	if p.Version != 1 || p.GoModule == "" || len(p.Modules) == 0 {
		problems = append(problems, "policy version, Go module or ownership table is invalid")
	}
	names, roots, listed := map[string]bool{}, map[string]bool{}, map[string]bool{}
	for _, m := range p.Modules {
		if m.Name == "" || names[m.Name] || m.Root == "" || roots[m.Root] || len(m.Packages) == 0 ||
			m.Owner == "" || m.Responsibility == "" || m.DataOwner == "" || len(m.Entrypoints) == 0 ||
			len(m.Contracts) == 0 || len(m.Tests) == 0 || m.Risk == "" || m.Oracle == "" {
			problems = append(problems, fmt.Sprintf("incomplete or duplicate ownership for %q (%s)", m.Name, m.Root))
		}
		names[m.Name], roots[m.Root] = true, true
		for _, pkg := range m.Packages {
			if listed[pkg] {
				problems = append(problems, "duplicate package declaration: "+pkg)
			}
			listed[pkg] = true
			if owner, ok := p.Owner(pkg); !ok || owner.Name != m.Name {
				problems = append(problems, fmt.Sprintf("package %s does not match owner %s by longest prefix", pkg, m.Name))
			}
		}
	}
	for _, m := range p.Modules {
		for _, group := range [][]string{m.Allowed, m.TestOnly, m.ForbiddenReach} {
			for _, name := range group {
				if !names[name] {
					problems = append(problems, fmt.Sprintf("%s refers to unknown module %s", m.Name, name))
				}
			}
		}
	}
	exceptions := map[[2]string]bool{}
	for _, e := range p.Exceptions {
		from, fromOK := p.Owner(e.From)
		to, toOK := p.Owner(e.To)
		date, err := time.Parse(time.DateOnly, e.Expires)
		key := [2]string{e.From, e.To}
		switch {
		case !fromOK || !toOK || e.Owner == "" || e.Reason == "" || e.Exit == "" || from.Name == to.Name || slices.Contains(from.Allowed, to.Name) || exceptions[key]:
			problems = append(problems, fmt.Sprintf("invalid or redundant exception %s -> %s", e.From, e.To))
		case err != nil || !now.UTC().Before(date):
			problems = append(problems, fmt.Sprintf("expired or invalid exception %s -> %s (%s)", e.From, e.To, e.Expires))
		default:
			exceptions[key] = true
		}
	}
	used := map[[2]string]bool{}
	fieldLimitsChecked := map[[2]string]bool{}
	graph := prodEdges(p.GoModule, sources)
	for _, s := range sources {
		from, ok := p.Owner(s.Package)
		if !ok {
			problems = append(problems, fmt.Sprintf("%s: unmapped package %s", s.Path, s.Package))
			continue
		}
		for _, selector := range from.ForbiddenSelectors {
			if line := s.Selectors[selector]; line > 0 {
				problems = append(problems, fmt.Sprintf("%s:%d: use the application facade instead of %s", s.Path, line, selector))
			}
		}
		for symbol, limit := range from.PublicFieldLimits {
			if count, declared := s.PublicFields[symbol]; declared {
				fieldLimitsChecked[[2]string{from.Name, symbol}] = true
				if count > limit {
					problems = append(problems, fmt.Sprintf("%s: %s exposes %d public fields, policy maximum is %d", s.Path, symbol, count, limit))
				}
			}
		}
		for _, e := range s.Imports {
			label := "production"
			if e.Test {
				label = "test"
			}
			where := fmt.Sprintf("%s:%d: %s", e.File, e.Line, label)
			if !e.Test && slices.ContainsFunc(from.ForbiddenImports, func(prefix string) bool {
				return e.To == prefix || strings.HasPrefix(e.To, prefix+"/")
			}) {
				problems = append(problems, fmt.Sprintf("%s forbidden standard import %s for %s", where, e.To, from.Name))
			}
			if pkg, local := localImport(p.GoModule, e.To); local {
				to, known := p.Owner(pkg)
				if _, present := graph[pkg]; !known || !present {
					problems = append(problems, fmt.Sprintf("%s imports unmapped or missing %s", where, pkg))
					continue
				}
				key := [2]string{s.Package, pkg}
				switch {
				case from.Name == to.Name || slices.Contains(from.Allowed, to.Name):
				case e.Test && slices.Contains(from.TestOnly, to.Name):
				case exceptions[key]:
					if !e.Test {
						used[key] = true
					}
				default:
					problems = append(problems, fmt.Sprintf("%s forbidden import %s -> %s", where, s.Package, pkg))
				}
			} else if strings.Contains(strings.SplitN(e.To, "/", 2)[0], ".") &&
				!slices.ContainsFunc(from.ExternalPrefixes, func(prefix string) bool {
					return e.To == prefix || strings.HasPrefix(e.To, prefix+"/")
				}) {
				problems = append(problems, fmt.Sprintf("%s external dependency %s is not allowed for %s", where, e.To, from.Name))
			}
		}
	}
	for _, m := range p.Modules {
		for symbol := range m.PublicFieldLimits {
			if !fieldLimitsChecked[[2]string{m.Name, symbol}] {
				problems = append(problems, fmt.Sprintf("%s: missing struct for public field limit %s", m.Name, symbol))
			}
		}
	}
	for _, pkg := range sortedKeys(graph) {
		owner, ok := p.Owner(pkg)
		if !ok {
			continue
		}
		if loop := importPath(graph, pkg, func(to string) bool { return to == pkg }); len(loop) > 0 {
			problems = append(problems, edgeDiagnostic(loop[0], "package cycle: "+describePath(pkg, loop)))
		}
		for _, forbidden := range owner.ForbiddenReach {
			chain := importPath(graph, pkg, func(to string) bool {
				target, known := p.Owner(to)
				return known && target.Name == forbidden
			})
			if len(chain) > 0 {
				problems = append(problems, edgeDiagnostic(chain[0], "forbidden transitive reach: "+describePath(pkg, chain)))
			}
		}
	}
	for _, pkg := range sortedKeys(listed) {
		if _, exists := graph[pkg]; !exists {
			problems = append(problems, "declared package has no production source: "+pkg)
		}
	}
	for key := range exceptions {
		if !used[key] {
			problems = append(problems, fmt.Sprintf("unused exception %s -> %s; remove it", key[0], key[1]))
		}
	}
	return diagnostics(problems)
}

func edgeDiagnostic(e Edge, message string) string {
	return fmt.Sprintf("%s:%d: %s", e.File, e.Line, message)
}
