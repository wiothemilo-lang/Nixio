// Package architecture checks the repository's Go ownership and dependency policy.
package architecture

import (
	"errors"
	"fmt"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

type Source struct {
	Path         string
	Package      string
	Imports      []Edge
	API          map[string]string
	PublicFields map[string]int
	Selectors    map[string]int
	Lines        int
	Test         bool
}

type Edge struct {
	From string
	To   string
	File string
	Line int
	Test bool
}

func ReadGraph(root string) ([]Source, error) {
	var sources []Source
	err := filepath.WalkDir(root, func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			switch entry.Name() {
			case "testdata", "vendor", "node_modules", "dist", "desktop-dist", "artifacts":
				return filepath.SkipDir
			}
			if name != root && (strings.HasPrefix(entry.Name(), ".") || strings.HasPrefix(entry.Name(), "_")) {
				return filepath.SkipDir
			}
			return nil
		}
		if filepath.Ext(name) != ".go" || strings.HasPrefix(entry.Name(), ".") || strings.HasPrefix(entry.Name(), "_") {
			return nil
		}
		rel, err := filepath.Rel(root, name)
		if err != nil {
			return err
		}
		raw, err := os.ReadFile(name)
		if err != nil {
			return err
		}
		source, err := parseSource(filepath.ToSlash(rel), raw)
		if err == nil {
			sources = append(sources, source)
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	return sources, nil
}

// Parse every tracked source variant regardless of the current GOOS or build
// tags. An inactive variant must obey the same boundaries as the active build.
func parseSource(name string, raw []byte) (Source, error) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, name, raw, parser.SkipObjectResolution)
	if err != nil {
		return Source{}, err
	}
	s := Source{Path: name, Package: path.Dir(name), Test: strings.HasSuffix(name, "_test.go"), API: map[string]string{}, PublicFields: map[string]int{}, Selectors: map[string]int{}, Lines: fset.Position(file.End()).Line}
	for _, spec := range file.Imports {
		importPath, err := strconv.Unquote(spec.Path.Value)
		if err != nil {
			return Source{}, err
		}
		s.Imports = append(s.Imports, Edge{s.Package, importPath, s.Path, fset.Position(spec.Pos()).Line, s.Test})
	}
	if !s.Test {
		for _, d := range file.Decls {
			switch decl := d.(type) {
			case *ast.FuncDecl:
				if decl.Name.IsExported() {
					key := decl.Name.Name
					if decl.Recv != nil {
						recv := nodeText(fset, decl.Recv.List[0].Type)
						key = strings.TrimPrefix(recv, "*") + "." + key
					}
					s.API[key] = nodeText(fset, decl.Type)
				}
			case *ast.GenDecl:
				for _, spec := range decl.Specs {
					switch entry := spec.(type) {
					case *ast.TypeSpec:
						if entry.Name.IsExported() {
							s.API[entry.Name.Name] = nodeText(fset, entry)
							if st, ok := entry.Type.(*ast.StructType); ok {
								s.PublicFields[entry.Name.Name] = publicFieldCount(st)
							}
						}
					case *ast.ValueSpec:
						for _, name := range entry.Names {
							if name.IsExported() {
								s.API[name.Name] = decl.Tok.String() + " " + nodeText(fset, entry)
							}
						}
					}
				}
			}
		}
	}
	if !s.Test {
		ast.Inspect(file, func(n ast.Node) bool {
			if sel, ok := n.(*ast.SelectorExpr); ok {
				name := selectorName(sel)
				if name != "" {
					line := fset.Position(sel.Sel.Pos()).Line
					if s.Selectors[name] == 0 {
						s.Selectors[name] = line
					}
				}
			}
			return true
		})
	}

	return s, nil
}

func selectorName(expr ast.Expr) string {
	switch e := expr.(type) {
	case *ast.Ident:
		return e.Name
	case *ast.SelectorExpr:
		if prefix := selectorName(e.X); prefix != "" {
			return prefix + "." + e.Sel.Name
		}
	}
	return ""
}

func publicFieldCount(st *ast.StructType) int {
	count := 0
	for _, field := range st.Fields.List {
		if len(field.Names) == 0 {
			expr := field.Type
			if ptr, ok := expr.(*ast.StarExpr); ok {
				expr = ptr.X
			}
			if name := selectorName(expr); ast.IsExported(name[strings.LastIndex(name, ".")+1:]) {
				count++
			}
		}
		for _, name := range field.Names {
			if name.IsExported() {
				count++
			}
		}
	}
	return count
}

func nodeText(fset *token.FileSet, node ast.Node) string {
	var s strings.Builder
	// The selected nodes were parsed from valid source.
	_ = format.Node(&s, fset, node)
	return s.String()
}

func localImport(module, imp string) (string, bool) {
	if imp == module {
		return ".", true
	}
	pkg, ok := strings.CutPrefix(imp, module+"/")
	return pkg, ok
}

func prodEdges(module string, sources []Source) map[string][]Edge {
	graph := map[string][]Edge{}
	for _, s := range sources {
		if s.Test {
			continue
		}
		if _, ok := graph[s.Package]; !ok {
			graph[s.Package] = nil
		}
		for _, e := range s.Imports {
			if pkg, ok := localImport(module, e.To); ok {
				e.To = pkg
				graph[e.From] = append(graph[e.From], e)
			}
		}
	}
	return graph
}

func importPath(graph map[string][]Edge, start string, match func(string) bool) []Edge {
	visited := map[string]bool{start: true}
	var visit func(string) []Edge
	visit = func(pkg string) []Edge {
		for _, edge := range graph[pkg] {
			if match(edge.To) {
				return []Edge{edge}
			}
			if visited[edge.To] {
				continue
			}
			visited[edge.To] = true
			if rest := visit(edge.To); len(rest) > 0 {
				return append([]Edge{edge}, rest...)
			}
		}
		return nil
	}
	return visit(start)
}

func describePath(start string, edges []Edge) string {
	parts := []string{start}
	for _, edge := range edges {
		parts = append(parts, edge.To)
	}
	return strings.Join(parts, " -> ")
}

func sortedKeys[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}

func diagnostics(lines []string) error {
	if len(lines) == 0 {
		return nil
	}
	slices.Sort(lines)
	return errors.New(strings.Join(lines, "\n"))
}

func GraphReport(p Policy, sources []Source) string {
	direct, test := map[string]map[string]bool{}, map[string]map[string]bool{}
	lines := map[string]int{}
	for _, s := range sources {
		target := direct
		if s.Test {
			target = test
		} else {
			lines[s.Package] += s.Lines
		}
		if target[s.Package] == nil {
			target[s.Package] = map[string]bool{}
		}
		for _, e := range s.Imports {
			if pkg, ok := localImport(p.GoModule, e.To); ok && pkg != s.Package {
				target[s.Package][pkg] = true
			}
		}
	}
	var out strings.Builder
	for _, pkg := range sortedKeys(direct) {
		testOnly := test[pkg]
		for dependency := range direct[pkg] {
			delete(testOnly, dependency)
		}
		fmt.Fprintf(&out, "%s (%d source lines): %s", pkg, lines[pkg], strings.Join(sortedKeys(direct[pkg]), ", "))
		if len(testOnly) > 0 {
			fmt.Fprintf(&out, " [test only: %s]", strings.Join(sortedKeys(testOnly), ", "))
		}
		out.WriteByte('\n')
	}
	return out.String()
}
