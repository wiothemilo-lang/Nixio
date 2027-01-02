package storage

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"regexp"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// HandoffExtras keeps the validated exchange representation for selective copy.
// A nil field omits that file. An empty JSON array is an explicit inventory.
type HandoffExtras struct {
	Script, QA, Series, Fonts json.RawMessage
}

func (e *HandoffExtras) entries() map[string]*json.RawMessage {
	return map[string]*json.RawMessage{"script.json": &e.Script, "series.json": &e.Series, "qa.json": &e.QA, "fonts.json": &e.Fonts}
}

const (
	handoffMaxFonts      = 500
	handoffMaxCharacters = 120
	handoffSeriesUnits   = 100000
	handoffSafeInteger   = 1<<53 - 1
)

// Keep in sync with inspectPrivate in src/production-data.js. Scan decoded values
// so JSON escapes cannot conceal paths or provider credentials.
var handoffPrivate = regexp.MustCompile(`(?i)(?:\b[a-z]:[\\/]|\\\\[^\\]+\\|/(?:home|Users|private|var|root|mnt|etc|tmp)/|file://|(?:bearer|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|client[_ -]?secret|authorization)[\s\p{Z}\x{feff}:=]+[^\s\p{Z}\x{feff}]+|gh[pousr]_[\w-]{20,}|github_pat_[\w-]{20,}|-----BEGIN [^\n]{0,40}PRIVATE KEY-----|eyJ[\w-]{8,}\.[\w-]+\.[\w-]+|sk-[\w-]{12,}|AIza[\w-]{20,})`)

func inspectHandoffJSON(ctx context.Context, raw []byte) error {
	if !utf8.Valid(raw) {
		return ErrInvalidHandoff
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		token, err := d.Token()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return ErrInvalidHandoff
		}
		if s, ok := token.(string); ok && handoffPrivate.MatchString(s) {
			return ErrInvalidHandoff
		}
	}
}

func handoffString(s string, limit int) bool {
	for _, r := range s {
		limit -= utf16.RuneLen(r)
		if r == 0 || limit < 0 {
			return false
		}
	}
	return true
}

// Parse each row separately: a 4 MiB array of small values must not result in
// millions of allocated objects before its row limit is enforced.
func handoffArray(raw []byte, limit int, visit func([]byte) bool) bool {
	d := json.NewDecoder(bytes.NewReader(raw))
	if tok, err := d.Token(); err != nil || tok != json.Delim('[') {
		return false
	}
	for d.More() {
		var row json.RawMessage
		if limit == 0 || d.Decode(&row) != nil || !visit(row) {
			return false
		}
		limit--
	}
	if tok, err := d.Token(); err != nil || tok != json.Delim(']') {
		return false
	}
	return len(bytes.TrimSpace(raw[d.InputOffset():])) == 0
}

func handoffFont(raw []byte) bool {
	var family, source, state string
	if !handoffObject(raw, map[string]any{"family": &family, "source": &source, "state": &state}) || family == "" || !handoffString(family, 80) {
		return false
	}
	if source != "system" && source != "custom" && source != "bundled" {
		return false
	}
	switch state {
	case "loaded", "missing", "failed", "loading", "system-unverified":
		return true
	}
	return false
}

func handoffSeries(raw []byte, p domain.Project) bool {
	var version int
	var id, title, source, target, direction, glossary, typography, notes, summary string
	var chars json.RawMessage
	if !handoffObject(raw, map[string]any{
		"version": &version, "id": &id, "title": &title, "source": &source, "target": &target,
		"direction": &direction, "glossary": &glossary, "typography": &typography,
		"notes": &notes, "summary": &summary, "characters": &chars,
	}) || version != 1 || !domain.IsUUID(id) || (direction != "rtl" && direction != "ltr") ||
		source != p.Settings["source-language"] || target != p.Settings["target-language"] {
		return false
	}
	for _, s := range []string{title, source, target} {
		if strings.TrimSpace(s) == "" || !handoffString(s, 160) {
			return false
		}
	}
	if !handoffString(typography, 160) || !handoffString(glossary, 16000) || !handoffString(notes, 4000) || !handoffString(summary, 4000) {
		return false
	}
	if !handoffArray(chars, handoffMaxCharacters, func(row []byte) bool {
		var canonical, aliases, preferred, pronoun, honorific, speech, relationship, chapter, origin string
		if !handoffObject(row, map[string]any{
			"canonical": &canonical, "aliases": &aliases, "preferred": &preferred,
			"pronoun": &pronoun, "honorific": &honorific, "speech": &speech,
			"relationship": &relationship, "chapter": &chapter, "origin": &origin,
		}) || strings.TrimSpace(canonical) == "" || (origin != "manual" && origin != "suggestion" && origin != "approved") {
			return false
		}
		for _, s := range []string{canonical, aliases, preferred, pronoun, honorific, speech, relationship, chapter} {
			if !handoffString(s, 300) {
				return false
			}
		}
		return true
	}) {
		return false
	}
	var decoded any
	if json.Unmarshal(raw, &decoded) != nil {
		return false
	}
	encoded, err := handoffJSONString(decoded)
	return err == nil && handoffString(encoded, handoffSeriesUnits)
}

// JSON.stringify leaves HTML characters and JS line separators literal. Only
// replace unescaped separators; e.g. the six characters `\u2028` must survive.
func handoffJSONString(v any) (string, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return "", err
	}
	return handoffEscapes.Replace(strings.TrimSuffix(b.String(), "\n")), nil
}

var handoffEscapes = strings.NewReplacer(`\\`, `\\`, `\u2028`, "\u2028", `\u2029`, "\u2029")

// The native script editor uses its own SHA stamp. The legacy wire format uses
// boxTextStamp (FNV-1a over UTF-16), so convert only at the archive boundary.
func handoffRevision(r domain.ScriptRow) (string, error) {
	text, err := handoffJSONString([]string{r.ID, r.Page, r.Source, r.Base})
	if err != nil {
		return "", err
	}
	hash := uint32(0x811c9dc5)
	for _, u := range utf16.Encode([]rune(text)) {
		hash = (hash ^ uint32(u)) * 0x01000193
	}
	return fmt.Sprintf("%08x", hash), nil
}

// HandoffScript prepares an optional script.json using the legacy revision format.
func HandoffScript(p domain.Project) (json.RawMessage, error) {
	doc, err := domain.ExtractScriptData(&p)
	if err != nil {
		return nil, ErrInvalidHandoff
	}
	if doc.Rows == nil {
		doc.Rows = []domain.ScriptRow{}
	}
	for i, r := range doc.Rows {
		doc.Rows[i].Revision, err = handoffRevision(r)
		if err != nil {
			return nil, err
		}
	}
	return json.Marshal(doc)
}

func handoffScriptValid(ctx context.Context, raw []byte, p domain.Project) bool {
	var version int
	var project string
	var rows json.RawMessage
	if !handoffObject(raw, map[string]any{"version": &version, "project": &project, "rows": &rows}) || version != 1 || !domain.IsUUID(project) || project != p.ProjectID {
		return false
	}
	return handoffArray(rows, domain.ScriptMaxRows, func(row []byte) bool {
		var r domain.ScriptRow
		if ctx.Err() != nil || !handoffObject(row, map[string]any{
			"id": &r.ID, "page": &r.Page, "order": &r.Order, "source": &r.Source, "base": &r.Base,
			"text": &r.Text, "speaker": &r.Speaker, "status": &r.Status, "notes": &r.Notes, "revision": &r.Revision,
		}) || (r.ID != "" && !domain.IsUUID(r.ID)) || (r.Page != "" && !domain.IsUUID(r.Page)) ||
			r.Order <= 0 || r.Order > domain.ScriptMaxRows {
			return false
		}
		if !handoffString(r.Source, 16000) || !handoffString(r.Base, 16000) || !handoffString(r.Text, 16000) ||
			!handoffString(r.Speaker, 1000) || !handoffString(r.Status, 1000) || !handoffString(r.Notes, 1000) {
			return false
		}
		stamp, err := handoffRevision(r)
		return err == nil && ((r.Base == "" && r.Revision == "") || r.Revision == stamp)
	})
}

func validateHandoffExtras(ctx context.Context, e HandoffExtras, p domain.Project) error {
	for name, ptr := range e.entries() {
		raw := *ptr
		if raw == nil {
			continue
		}
		if len(raw) == 0 || len(raw) > HandoffExtraLimit || !json.Valid(raw) {
			return ErrInvalidHandoff
		}
		if err := inspectHandoffJSON(ctx, raw); err != nil {
			return err
		}
		var valid bool
		switch name {
		case "script.json":
			valid = handoffScriptValid(ctx, raw, p)
		case "series.json":
			valid = handoffSeries(raw, p)
		case "fonts.json":
			valid = handoffArray(raw, handoffMaxFonts, handoffFont)
		case "qa.json":
			var open, total int64
			valid = handoffObject(raw, map[string]any{"open": &open, "total": &total}) && open >= 0 && open <= total && total <= handoffSafeInteger
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !valid {
			return ErrInvalidHandoff
		}
	}
	return ctx.Err()
}
