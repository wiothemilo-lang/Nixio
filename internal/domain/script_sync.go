package domain

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

const (
	ScriptMaxRows  = 5000
	ScriptMaxBytes = 4 * 1024 * 1024
)

var scriptHeader = []string{
	"version", "project", "id", "page", "order", "source", "base", "text", "speaker", "status", "notes", "revision",
}

var formulaPrefixRe = regexp.MustCompile(`^(?:'|\s*[=+@\-\t\r])`)

// ScriptRow mirrors one dialogue row in script-sync CSV/JSON exchange.
type ScriptRow struct {
	ID       string `json:"id"`
	Page     string `json:"page"`
	Order    int    `json:"order"`
	Source   string `json:"source"`
	Base     string `json:"base"`
	Text     string `json:"text"`
	Speaker  string `json:"speaker"`
	Status   string `json:"status"`
	Notes    string `json:"notes"`
	Revision string `json:"revision"`
}

// ScriptDoc is the versioned script exchange document.
type ScriptDoc struct {
	Version int         `json:"version"`
	Project string      `json:"project"`
	Rows    []ScriptRow `json:"rows"`
}

// ScriptDiffKind classifies three-way merge states identically to src/script-sync.js.
type ScriptDiffKind string

const (
	DiffUnchanged  ScriptDiffKind = "unchanged"
	DiffIdentical  ScriptDiffKind = "identical"
	DiffIncoming   ScriptDiffKind = "incoming"
	DiffLocal      ScriptDiffKind = "local"
	DiffConcurrent ScriptDiffKind = "concurrent"
	DiffAdded      ScriptDiffKind = "added"
	DiffMissing    ScriptDiffKind = "missing"
	DiffAmbiguous  ScriptDiffKind = "ambiguous"
)

// ScriptPreview identifies the document snapshot presented to the reviewer.
// It is local state and must never be obtained from an imported script.
type ScriptPreview struct {
	ProjectID            string
	Generation, Revision int64
}

type ScriptChange struct {
	Preview    ScriptPreview `json:"-"`
	Kind       ScriptDiffKind
	Row        ScriptRow
	Here       *ScriptRow
	Resolution *string
}

// ScriptRowRevision computes the deterministic row revision stamp.
func ScriptRowRevision(row ScriptRow) string {
	b, _ := json.Marshal([]string{row.ID, row.Page, row.Source, row.Base})
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:8])
}

// ExtractScriptData exports project pages, unplaced lines, and queue into a ScriptDoc.
func ExtractScriptData(p *Project) (ScriptDoc, error) {
	if p == nil || !IsUUID(p.ProjectID) {
		return ScriptDoc{}, ErrInvalidScript
	}
	var rows []ScriptRow
	addRow := func(pageID, boxID, source, text, speaker, status, notes string, order int) error {
		if len(rows) >= ScriptMaxRows {
			return ErrInvalidScript
		}
		r := ScriptRow{
			ID:      boxID,
			Page:    pageID,
			Order:   order,
			Source:  source,
			Base:    text,
			Text:    text,
			Speaker: speaker,
			Status:  status,
			Notes:   notes,
		}
		r.Revision = ScriptRowRevision(r)
		rows = append(rows, r)
		return nil
	}

	for _, pg := range p.Pages {
		pid := pg.ExchangeID
		if pid == "" {
			pid = pg.ID
		}
		for i, bx := range pg.Boxes {
			id := bx.ExchangeID
			if id == "" {
				id = bx.ID
			}
			src := bx.Text
			speaker, notes, status := "", "", "draft"
			if bx.TranslationStamp != nil {
				src = bx.TranslationStamp.Source
				status = "translated"
			}
			if bx.Script != nil {
				src = bx.Script.Source
				speaker = bx.Script.Speaker
				notes = bx.Script.Notes
				if bx.Script.Status != "" {
					status = bx.Script.Status
				}
			}
			if err := addRow(pid, id, src, bx.Text, speaker, status, notes, i+1); err != nil {
				return ScriptDoc{}, err
			}
		}
		for i, ln := range pg.Unplaced {
			src := ln.Text
			if ln.Source != "" {
				src = ln.Source
			}
			speaker, notes, status := "", "", "draft"
			if ln.Script != nil {
				src = ln.Script.Source
				speaker = ln.Script.Speaker
				notes = ln.Script.Notes
				if ln.Script.Status != "" {
					status = ln.Script.Status
				}
			}
			if err := addRow(pid, ln.ExchangeID, src, ln.Text, speaker, status, notes, len(pg.Boxes)+i+1); err != nil {
				return ScriptDoc{}, err
			}
		}
	}
	for i, text := range p.Queue {
		if err := addRow("", "", text, text, "", "draft", "", i+1); err != nil {
			return ScriptDoc{}, err
		}
	}
	doc := ScriptDoc{Version: 1, Project: p.ProjectID, Rows: rows}
	return doc, ValidateScript(doc)
}

func ValidateScript(doc ScriptDoc) error {
	if doc.Version != 1 || !IsUUID(doc.Project) || len(doc.Rows) > ScriptMaxRows {
		return ErrInvalidScript
	}
	for _, r := range doc.Rows {
		if r.ID != "" && !IsUUID(r.ID) {
			return ErrInvalidScript
		}
		if r.Page != "" && !IsUUID(r.Page) {
			return ErrInvalidScript
		}
		if r.Order <= 0 || r.Order > ScriptMaxRows {
			return ErrInvalidScript
		}
		if len([]rune(r.Source)) > 16000 || len([]rune(r.Base)) > 16000 || len([]rune(r.Text)) > 16000 {
			return ErrInvalidScript
		}
		if len([]rune(r.Speaker)) > 1000 || len([]rune(r.Status)) > 1000 || len([]rune(r.Notes)) > 1000 {
			return ErrInvalidScript
		}
		if r.Revision != ScriptRowRevision(r) && !(r.Base == "" && r.Revision == "") {
			return ErrInvalidScript
		}
	}
	raw, err := json.Marshal(doc)
	if err != nil || len(raw) > ScriptMaxBytes {
		return ErrInvalidScript
	}
	return nil
}

func quoteCSVCell(v string) string {
	if formulaPrefixRe.MatchString(v) {
		v = "'" + v
	}
	return `"` + strings.ReplaceAll(v, `"`, `""`) + `"`
}

func unquoteFormulaPrefix(v string) string {
	if strings.HasPrefix(v, "'") && formulaPrefixRe.MatchString(v[1:]) {
		return v[1:]
	}
	return v
}

// ExportScriptCSV serializes a ScriptDoc into RFC-4180 CSV with spreadsheet formula protection.
func ExportScriptCSV(doc ScriptDoc) (string, error) {
	if err := ValidateScript(doc); err != nil {
		return "", err
	}
	if len(doc.Rows) == 0 {
		return "", errors.New("empty")
	}
	var b strings.Builder
	b.WriteString(strings.Join(scriptHeader, ","))
	for _, r := range doc.Rows {
		b.WriteString("\r\n")
		cells := []string{
			"1", doc.Project, r.ID, r.Page, strconv.Itoa(r.Order),
			r.Source, r.Base, r.Text, r.Speaker, r.Status, r.Notes, r.Revision,
		}
		for i, c := range cells {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteString(quoteCSVCell(c))
		}
	}
	out := b.String()
	if len(out) > ScriptMaxBytes {
		return "", ErrInvalidScript
	}
	return out, nil
}

// ParseCSVStrict parses RFC-4180 CSV handling UTF-8 BOM, quoted newlines, tabs, and escaped quotes.
func ParseCSVStrict(text string, maxCols, maxRows, maxCellLen int) ([][]string, error) {
	// Strip UTF-8 BOM if present
	text = strings.TrimPrefix(text, "\uFEFF")
	var rows [][]string
	var row []string
	var cell strings.Builder
	inQuotes := false
	closedQuote := false
	padding := 0
	fieldStart := true

	finishCell := func() error {
		if len([]rune(cell.String())) > maxCellLen {
			return ErrInvalidScript
		}
		row = append(row, cell.String())
		cell.Reset()
		closedQuote = false
		padding = 0
		fieldStart = true
		if len(row) > maxCols {
			return ErrInvalidScript
		}
		return nil
	}
	finishRow := func() error {
		if err := finishCell(); err != nil {
			return err
		}
		rows = append(rows, row)
		row = nil
		if len(rows) > maxRows {
			return ErrInvalidScript
		}
		return nil
	}

	n := len(text)
	for i := 0; i < n; i++ {
		ch := text[i]
		if inQuotes {
			if ch == '"' {
				if i+1 < n && text[i+1] == '"' {
					cell.WriteByte('"')
					i++
				} else {
					inQuotes = false
					closedQuote = true
				}
			} else {
				cell.WriteByte(ch)
			}
			continue
		}
		if closedQuote {
			switch ch {
			case ' ', '\t':
				padding++
				if padding > maxCellLen {
					return nil, ErrInvalidScript
				}
				continue
			case ',', '\r', '\n':
			default:
				return nil, ErrInvalidScript
			}
		}
		if fieldStart && ch == '"' {
			inQuotes = true
			fieldStart = false
			continue
		}
		fieldStart = false
		switch ch {
		case ',':
			if err := finishCell(); err != nil {
				return nil, err
			}
		case '\r':
			if i+1 < n && text[i+1] == '\n' {
				i++
			}
			if err := finishRow(); err != nil {
				return nil, err
			}
		case '\n':
			if err := finishRow(); err != nil {
				return nil, err
			}
		case '"':
			return nil, ErrInvalidScript
		default:
			cell.WriteByte(ch)
		}
	}
	if inQuotes {
		return nil, ErrInvalidScript
	}
	if !fieldStart || len(row) > 0 {
		if err := finishRow(); err != nil {
			return nil, err
		}
	}
	return rows, nil
}

// ParseScript decodes either JSON or CSV script exchange format.
func ParseScript(text string, isCSV bool) (ScriptDoc, error) {
	if len(text) > ScriptMaxBytes {
		return ScriptDoc{}, ErrInvalidScript
	}
	if !isCSV {
		cleaned := strings.TrimPrefix(text, "\uFEFF")
		var doc ScriptDoc
		if err := json.Unmarshal([]byte(cleaned), &doc); err != nil {
			return ScriptDoc{}, ErrInvalidScript
		}
		return doc, ValidateScript(doc)
	}
	lines, err := ParseCSVStrict(text, len(scriptHeader), ScriptMaxRows+1, 16001)
	if err != nil || len(lines) < 2 || len(lines[0]) != len(scriptHeader) {
		return ScriptDoc{}, ErrInvalidScript
	}
	for i, name := range scriptHeader {
		if lines[0][i] != name {
			return ScriptDoc{}, ErrInvalidScript
		}
	}
	projectID := lines[1][1]
	rows := make([]ScriptRow, 0, len(lines)-1)
	for _, cells := range lines[1:] {
		if len(cells) != len(scriptHeader) || cells[0] != "1" || cells[1] != projectID {
			return ScriptDoc{}, ErrInvalidScript
		}
		order, err := strconv.Atoi(cells[4])
		if err != nil || order <= 0 {
			return ScriptDoc{}, ErrInvalidScript
		}
		rows = append(rows, ScriptRow{
			ID:       unquoteFormulaPrefix(cells[2]),
			Page:     unquoteFormulaPrefix(cells[3]),
			Order:    order,
			Source:   unquoteFormulaPrefix(cells[5]),
			Base:     unquoteFormulaPrefix(cells[6]),
			Text:     unquoteFormulaPrefix(cells[7]),
			Speaker:  unquoteFormulaPrefix(cells[8]),
			Status:   unquoteFormulaPrefix(cells[9]),
			Notes:    unquoteFormulaPrefix(cells[10]),
			Revision: unquoteFormulaPrefix(cells[11]),
		})
	}
	doc := ScriptDoc{Version: 1, Project: projectID, Rows: rows}
	return doc, ValidateScript(doc)
}

func ClassifyThreeWay(base, local, incoming string) ScriptDiffKind {
	if local == incoming {
		if base == local {
			return DiffUnchanged
		}
		return DiffIdentical
	}
	if local == base {
		return DiffIncoming
	}
	if incoming == base {
		return DiffLocal
	}
	return DiffConcurrent
}

// CompareScript performs three-way comparison between live project state and incoming script.
func CompareScript(p *Project, incoming ScriptDoc) ([]ScriptChange, error) {
	if err := ValidateScript(incoming); err != nil {
		return nil, err
	}
	if incoming.Project != p.ProjectID {
		return nil, ErrStaleRevision
	}
	current, err := ExtractScriptData(p)
	if err != nil {
		return nil, err
	}
	localMap := make(map[string]ScriptRow, len(current.Rows))
	for _, r := range current.Rows {
		if r.ID != "" {
			localMap[r.ID] = r
		}
	}
	pageIDs := make(map[string]bool, len(p.Pages))
	for _, pg := range p.Pages {
		pid := pg.ExchangeID
		if pid == "" {
			pid = pg.ID
		}
		pageIDs[pid] = true
	}
	counts := make(map[string]int, len(incoming.Rows))
	for _, r := range incoming.Rows {
		counts[r.ID]++
	}

	var result []ScriptChange
	for _, row := range incoming.Rows {
		here, hasHere := localMap[row.ID]
		var herePtr *ScriptRow
		if hasHere {
			cp := here
			herePtr = &cp
		}
		var kind ScriptDiffKind
		switch {
		case row.ID == "" || counts[row.ID] != 1 || pageIDs[row.ID] || (hasHere && (row.Revision == "" || row.Page != here.Page)):
			kind = DiffAmbiguous
		case !hasHere:
			if row.Revision != "" || !pageIDs[row.Page] {
				kind = DiffMissing
			} else {
				kind = DiffAdded
			}
		default:
			metaChanged := row.Notes != here.Notes || row.Status != here.Status || row.Speaker != here.Speaker
			sourceChanged := here.Source != row.Source && !(row.Base == row.Source && here.Text == here.Source)
			if metaChanged || sourceChanged {
				kind = DiffConcurrent
			} else {
				kind = ClassifyThreeWay(row.Base, here.Text, row.Text)
			}
		}
		result = append(result, ScriptChange{Kind: kind, Row: row, Here: herePtr})
	}
	for _, r := range current.Rows {
		if r.ID != "" && counts[r.ID] == 0 {
			cp := r
			result = append(result, ScriptChange{Kind: DiffMissing, Row: r, Here: &cp})
		}
	}
	return result, nil
}

// MergeScript atomically validates and applies resolved script changes without losing manual decisions.
func MergeScript(p *Project, changes []ScriptChange) (int, error) {
	seen := make(map[string]bool)
	existing := make(map[string]bool)
	for _, pg := range p.Pages {
		if pg.ExchangeID != "" {
			existing[pg.ExchangeID] = true
		} else if pg.ID != "" {
			existing[pg.ID] = true
		}
		for _, bx := range pg.Boxes {
			if bx.ExchangeID != "" {
				existing[bx.ExchangeID] = true
			} else if bx.ID != "" {
				existing[bx.ID] = true
			}
		}
		for _, ln := range pg.Unplaced {
			if ln.ExchangeID != "" {
				existing[ln.ExchangeID] = true
			} else if ln.ID != "" {
				existing[ln.ID] = true
			}
		}
	}

	type op struct {
		fn func()
	}
	var ops []op
	for _, ch := range changes {
		if ch.Resolution == nil {
			continue
		}
		if ch.Kind == DiffAmbiguous || ch.Kind == DiffMissing || seen[ch.Row.ID] {
			return 0, ErrInvalidScript
		}
		seen[ch.Row.ID] = true
		text := *ch.Resolution
		if len([]rune(text)) > 16000 {
			return 0, ErrInvalidScript
		}
		pageIdx := -1
		for i := range p.Pages {
			pid := p.Pages[i].ExchangeID
			if pid == "" {
				pid = p.Pages[i].ID
			}
			if pid == ch.Row.Page {
				pageIdx = i
				break
			}
		}
		if pageIdx < 0 {
			return 0, ErrInvalidScript
		}
		if IsLayerKindLocked(&p.Pages[pageIdx], LayerText) {
			return 0, ErrLayerLocked
		}
		sf := &ScriptFields{
			Speaker: ch.Row.Speaker,
			Status:  ch.Row.Status,
			Notes:   ch.Row.Notes,
			Source:  ch.Row.Source,
		}
		if ch.Kind == DiffAdded {
			if existing[ch.Row.ID] || strings.TrimSpace(text) == "" {
				return 0, ErrInvalidScript
			}
			rowID := ch.Row.ID
			src := ch.Row.Source
			pIdx := pageIdx
			ops = append(ops, op{fn: func() {
				p.Pages[pIdx].Unplaced = append(p.Pages[pIdx].Unplaced, UnplacedLine{
					ID: rowID, ExchangeID: rowID, Box: nil, Text: text, Source: src, Script: sf,
				})
			}})
			continue
		}

		// Locate target box or unplaced line and verify non-stale.
		boxIdx, unpIdx := -1, -1
		for i := range p.Pages[pageIdx].Boxes {
			id := p.Pages[pageIdx].Boxes[i].ExchangeID
			if id == "" {
				id = p.Pages[pageIdx].Boxes[i].ID
			}
			if id == ch.Row.ID {
				boxIdx = i
				break
			}
		}
		if boxIdx < 0 {
			for i := range p.Pages[pageIdx].Unplaced {
				if p.Pages[pageIdx].Unplaced[i].ExchangeID == ch.Row.ID {
					unpIdx = i
					break
				}
			}
		}
		if ch.Here == nil || ch.Row.ID != ch.Here.ID {
			return 0, fmt.Errorf("%w: missing base row", ErrStaleRevision)
		}
		if boxIdx >= 0 {
			if p.Pages[pageIdx].Boxes[boxIdx].Text != ch.Here.Text {
				return 0, ErrStaleRevision
			}
			pIdx, bIdx := pageIdx, boxIdx
			ops = append(ops, op{fn: func() {
				p.Pages[pIdx].Boxes[bIdx].Text = text
				p.Pages[pIdx].Boxes[bIdx].Script = sf
			}})
		} else if unpIdx >= 0 {
			if p.Pages[pageIdx].Unplaced[unpIdx].Text != ch.Here.Text {
				return 0, ErrStaleRevision
			}
			pIdx, uIdx := pageIdx, unpIdx
			src := ch.Row.Source
			ops = append(ops, op{fn: func() {
				p.Pages[pIdx].Unplaced[uIdx].Text = text
				p.Pages[pIdx].Unplaced[uIdx].Source = src
				p.Pages[pIdx].Unplaced[uIdx].Script = sf
			}})
		} else {
			return 0, ErrStaleRevision
		}
	}

	for _, o := range ops {
		o.fn()
	}
	return len(ops), nil
}
