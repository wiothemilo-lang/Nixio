package domain

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

func TestTerminologyLaterStandaloneReferenceSurvivesCoveredFirstOccurrence(t *testing.T) {
	s := TerminologyScope{"ja", "vi", "g"}
	idx := NewTerminologyIndex(1, s, "五条悟 = Gojo\n@alias 五条先生\n先生 = Thầy", nil)
	text := "五条先生と五条先生と先生"
	hits := idx.Resolve(TerminologyQuery{Scope: s, Text: text})
	var standalone TermMatch
	for _, h := range hits {
		if h.Source == "先生" {
			standalone = h
		}
	}
	if len(hits) != 2 || standalone.Index != 10 || standalone.Matched != "先生" {
		t.Fatalf("lost later uncovered reference: %+v", hits)
	}
	issues := idx.Issues(s, ScriptRow{Source: text, Text: "Gojo"})
	if len(issues) != 1 || issues[0].Source != "先生" {
		t.Fatalf("false complete coverage: %+v", issues)
	}
}

func TestTerminologyNotesCannotHideRecordedStampSource(t *testing.T) {
	b := Box{Text: "Teacher", Script: &ScriptFields{Notes: "note only"}, TranslationStamp: &TranslationStamp{Source: "先生", Output: "Teacher"}}
	if RecordedSource(b) != "先生" {
		t.Fatal("adding notes hid the recorded source")
	}
	b.Script.Source = "override"
	if RecordedSource(b) != "override" {
		t.Fatal("script source lost precedence")
	}
	b.Script.Source, b.TranslationStamp = "", nil
	if RecordedSource(b) != "" {
		t.Fatal("invented source from the displayed translation")
	}
}

func TestTerminologyPersistedSourceUsesJavaScriptCanonicalWhitespace(t *testing.T) {
	for _, tc := range []struct{ source, want string }{{"A\u0085B", "A\u0085B"}, {"\ufeffA  B", "A B"}, {"α\u0301", "ά"}} {
		original := &TranslationMemory{Version: TranslationMemoryVersion, Entries: []TMEntry{{
			ID: "one", Source: tc.source, Target: "target", SourceLanguage: "el", TargetLanguage: "en", GlossaryKey: "g", Reviewed: true,
		}}}
		memory, err := validateTM(original)
		if err != nil || memory.Entries[0].Source != tc.want || original.Entries[0].Source != tc.source {
			t.Fatalf("persistence changed source meaning for %q: %+v %v", tc.source, memory, err)
		}
	}
}

func TestTerminologyPersistedTargetUsesECMAScriptTrim(t *testing.T) {
	for _, tc := range []struct{ target, want string }{{"\u0085", "\u0085"}, {"\ufefftarget\ufeff", "target"}} {
		original := &TranslationMemory{Version: TranslationMemoryVersion, Entries: []TMEntry{{ID: "one", Source: "source", Target: tc.target, GlossaryKey: "g"}}}
		memory, err := validateTM(original)
		if err != nil || memory.Entries[0].Target != tc.want {
			t.Errorf("persistence changed target meaning for %q: %+v %v", tc.target, memory, err)
		}
	}
}

func TestTerminologyMemoryAcceptsFullCanonicalDecompositionAtLimit(t *testing.T) {
	s := TerminologyScope{"el", "en", "g"}
	e := TMEntry{ID: "greek", Source: strings.Repeat("ᾂ", TMSourceLimit), Target: "target", SourceLanguage: "el", TargetLanguage: "en", GlossaryKey: "g", Reviewed: true}
	idx := NewTerminologyIndex(1, s, "", &TranslationMemory{Version: TranslationMemoryVersion, Entries: []TMEntry{e}})
	q := TerminologyQuery{Scope: s, Text: strings.Repeat("α\u0313\u0300\u0345", TMSourceLimit)}
	if got, ok := idx.Lookup(q); !ok || !got.AutoApplicable || got.Entry.ID != e.ID {
		t.Fatalf("four-scalar canonical query rejected at limit: %+v %t", got, ok)
	}
}

func TestTerminologyCanonicalExpansionPreservesLegacyMemoryValidation(t *testing.T) {
	scope := TerminologyScope{"el", "en", "g"}
	source := strings.Repeat("\u0344", TMSourceLimit)
	original := &TranslationMemory{Version: TranslationMemoryVersion, Entries: []TMEntry{{ID: "legacy", Source: source, Target: "target", SourceLanguage: "el", TargetLanguage: "en", GlossaryKey: "g", Reviewed: true}}}
	first, err := validateTM(original)
	if err != nil {
		t.Fatal("valid legacy source rejected", err)
	}
	second, err := validateTM(first)
	if err != nil || !reflect.DeepEqual(first, second) {
		t.Fatal("validation did not preserve its own valid output", err)
	}
	index := NewTerminologyIndex(1, scope, "", second)
	if match, ok := index.Lookup(TerminologyQuery{Scope: scope, Text: terminologyNFC(source)}); !ok || !match.AutoApplicable || match.Entry.Target != "target" {
		t.Fatal("legacy canonical expansion could no longer be looked up", match, ok)
	}
}

func TestTerminologyGraphASCIIDiacriticsUseTheSameSurfaceAndLineFold(t *testing.T) {
	scope := TerminologyScope{"en", "vi", "g"}
	for _, source := range []string{"x^2", "x`2", "x~2"} {
		index := NewTerminologyIndex(1, scope, source+" = square", nil)
		hits := index.Resolve(TerminologyQuery{Scope: scope, Text: source})
		if len(hits) != 1 || hits[0].Source != source || hits[0].Matched != source || hits[0].Index != 0 {
			t.Errorf("ASCII surface %q did not match itself: %+v", source, hits)
		}
	}
}

func TestTerminologyConflictMentionsAreBoundedBeforeFindings(t *testing.T) {
	const termCount, maxMentions = 8, 16 * 1024
	scope := TerminologyScope{"ja", "en", "g"}
	var related, unrelated strings.Builder
	for i := range termCount {
		fmt.Fprintf(&related, "term%d = X\n@conflict other%d\nother%d = Z%d\n", i, i, i, i)
		fmt.Fprintf(&unrelated, "term%d = X\n", i)
	}
	rows := make([]ScriptRow, maxMentions/termCount+1)
	for i := range rows {
		rows[i] = ScriptRow{ID: fmt.Sprint(i), Speaker: fmt.Sprint(i), Text: "X"}
	}
	idx := NewTerminologyIndex(1, scope, related.String(), nil)
	if result, err := idx.InspectConflicts(t.Context(), scope, rows, 1000); !errors.Is(err, ErrTerminologyLimit) || result != nil {
		t.Fatal("unbounded retained mentions with no emitted conflicts", len(result), err)
	}
	idx = NewTerminologyIndex(1, scope, unrelated.String(), nil)
	if result, err := idx.InspectConflicts(t.Context(), scope, rows, 1000); err != nil || len(result) != 0 {
		t.Fatal("unrelated terms consumed the conflict mention budget", len(result), err)
	}
	for i := range rows {
		rows[i].Speaker = ""
	}
	idx = NewTerminologyIndex(1, scope, related.String(), nil)
	if result, err := idx.InspectConflicts(t.Context(), scope, rows, 1000); err != nil || len(result) != 0 {
		t.Fatal("independent anonymous voices retained previous rows", len(result), err)
	}
}

func TestTerminologyConflictReviewIsBoundedAndCancelable(t *testing.T) {
	s := TerminologyScope{"ja", "vi", "g"}
	idx := NewTerminologyIndex(1, s, "先生 = Thầy\n@conflict 悟君\n悟君 = Gojo", nil)
	rows := []ScriptRow{{ID: "1", Text: "Thầy Gojo", Speaker: "A"}, {ID: "2", Text: "Thầy Gojo", Speaker: "B"}}
	if _, err := idx.InspectConflicts(t.Context(), s, rows, 1); !errors.Is(err, ErrTerminologyLimit) {
		t.Fatal("unbounded conflict review", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := idx.InspectConflicts(ctx, s, rows, 10); !errors.Is(err, context.Canceled) {
		t.Fatal("ignored canceled conflict review", err)
	}
}

func TestTerminologyCanonicalKeysPreserveMeaning(t *testing.T) {
	scope := TerminologyScope{"ja", "en", "g"}
	for _, tc := range []struct{ source, equivalent, different string }{
		{"má", "ma\u0301", "mà"}, {"ĐẬU", "ĐA\u0323\u0302U", "ĐẤU"}, {"ợ", "o\u031b\u0323", "ọ"},
		{"ắ", "a\u0306\u0301", "a\u0301\u0306"}, {"Café", "Cafe\u0301", "Cafe"},
		{"が", "か\u3099", "か"}, {"ぱ", "は\u309a", "ば"}, {"ヴ", "ウ\u3099", "ウ"}, {"ピ", "ヒ\u309a", "ビ"},
	} {
		e := TMEntry{ID: "1", Source: tc.source, Target: "translation", SourceLanguage: "ja", TargetLanguage: "en", GlossaryKey: "g", Reviewed: true}
		idx := NewTerminologyIndex(1, scope, "", &TranslationMemory{Version: TranslationMemoryVersion, Entries: []TMEntry{e}})
		if m, ok := idx.Lookup(TerminologyQuery{Scope: scope, Text: tc.equivalent}); !ok || m.Kind != "exact" || !m.AutoApplicable {
			t.Errorf("%q should equal %q: %+v", tc.equivalent, tc.source, m)
		}
		if m, ok := idx.Lookup(TerminologyQuery{Scope: scope, Text: tc.different}); ok && (m.Kind == "exact" || m.AutoApplicable) {
			t.Errorf("%q became exact for %q", tc.different, tc.source)
		}
	}
}

func TestTerminologyGraphSeparatesTonesAndVoicedKana(t *testing.T) {
	s := TerminologyScope{"ja", "vi", "g"}
	raw := "か = A\nが = B\nは = C\nぱ = D\nば = E\nマ = má\nmá = mom\nmà = but"
	idx := NewTerminologyIndex(1, s, raw, nil)
	for _, tc := range []struct{ input, want string }{{"か\u3099", "が"}, {"は\u309a", "ぱ"}, {"ば", "ば"}, {"か", "か"}, {"ma\u0300", "mà"}} {
		hits := idx.Resolve(TerminologyQuery{Scope: s, Text: "😀" + tc.input})
		if len(hits) != 1 || hits[0].Source != tc.want || hits[0].Index != 1 || hits[0].Matched != tc.input {
			t.Errorf("%q: %+v", tc.input, hits)
		}
	}
	if len(idx.Unresolved(s, ScriptRow{Source: "マ", Text: "mà"})) != 1 {
		t.Error("wrong tone accepted as current translation")
	}
}

func TestTerminologyGraphCanonicalUnicodePreservesOriginalOffsets(t *testing.T) {
	s := TerminologyScope{"el", "vi", "g"}
	idx := NewTerminologyIndex(1, s, "ά = first\nǘ = second\n가 = third", nil)
	for _, tc := range []struct{ input, source string }{{"α\u0301", "ά"}, {"u\u0308\u0301", "ǘ"}, {"가", "가"}} {
		hits := idx.Resolve(TerminologyQuery{Scope: s, Text: "😀" + tc.input})
		if len(hits) != 1 || hits[0].Source != tc.source || hits[0].Index != 1 || hits[0].Matched != tc.input {
			t.Fatalf("lost original Unicode span for %q: %+v", tc.input, hits)
		}
	}
}

func TestTerminologyGraphSearchUsesFullUnicodeCaseAndDiacritics(t *testing.T) {
	s := TerminologyScope{"el", "vi", "g"}
	idx := NewTerminologyIndex(1, s, "ΟΣ = sigma\n\u1e69 = dotted\nİ = dotted-i", nil)
	for _, tc := range []struct{ query, source string }{{"ος", "ΟΣ"}, {"s", "\u1e69"}, {"i", "İ"}} {
		if terms := idx.SearchTerms(s, tc.query); terms[tc.source] == "" {
			t.Errorf("Unicode query %q lost %q: %+v", tc.query, tc.source, terms)
		}
	}
	if hits := idx.Resolve(TerminologyQuery{Scope: s, Text: "😀 ΟΣ"}); len(hits) != 1 || hits[0].Source != "ΟΣ" || hits[0].Index != 2 || hits[0].Matched != "ΟΣ" {
		t.Errorf("contextual lowercase changed source span: %+v", hits)
	}
}

func TestTerminologyRelationsAndForbiddenFormsKeepDistinctTones(t *testing.T) {
	s := TerminologyScope{"vi", "ja", "g"}
	idx := NewTerminologyIndex(1, s, "mà = but\nmá = mother\nX = mẹ\n@forbid mé\n@related ma\u0301", nil)
	got := idx.Resolve(TerminologyQuery{Scope: s, Text: "mé"})
	if len(got) != 1 || got[0].Kind != "forbidden" || !reflect.DeepEqual(got[0].Relations["related"], []string{"má"}) {
		t.Fatalf("lost tone in graph: %+v", got)
	}
}

func TestTerminologyMemoryRejectsOversizeAndInvalidText(t *testing.T) {
	s := TerminologyScope{"vi", "en", "g"}
	e := TMEntry{ID: "1", Source: strings.Repeat("ắ", TMSourceLimit), Target: strings.Repeat("x", TMTargetLimit), SourceLanguage: "vi", TargetLanguage: "en", GlossaryKey: "g", Reviewed: true}
	lookup := func(entry TMEntry, text string) bool {
		idx := NewTerminologyIndex(1, s, "", &TranslationMemory{Version: TranslationMemoryVersion, Entries: []TMEntry{entry}})
		_, ok := idx.Lookup(TerminologyQuery{Scope: s, Text: text})
		return ok
	}
	if !lookup(e, strings.Repeat("a\u0306\u0301", TMSourceLimit)) {
		t.Error("equivalent decomposed query rejected at limit")
	}
	if lookup(e, e.Source+"a") {
		t.Error("overlong query matched")
	}
	bad := e
	bad.Source += "a"
	if lookup(bad, e.Source) {
		t.Error("overlong source indexed")
	}
	bad = e
	bad.Target += "x"
	if lookup(bad, e.Source) {
		t.Error("overlong target indexed")
	}
	bad = e
	bad.Source = "\xff"
	if lookup(bad, "\xfe") {
		t.Error("invalid UTF-8 matched")
	}
	tm := &TranslationMemory{Version: TranslationMemoryVersion, Entries: make([]TMEntry, TranslationMemoryEntryLimit+1)}
	tm.Entries[0] = e
	if _, ok := NewTerminologyIndex(1, s, "", tm).Lookup(TerminologyQuery{Scope: s, Text: e.Source}); ok {
		t.Error("over-limit memory indexed")
	}
}

func TestTerminologyUnresolvedUsesCurrentTranslationAndSourceOnly(t *testing.T) {
	s := TerminologyScope{"ja", "vi", "g"}
	idx := NewTerminologyIndex(1, s, "先生 = Thầy\n@variant Giáo viên\n@alias せんせい\n悟 = Gojo\n@forbid Goyo\n海 = Sea\n@keep\n花 = Rose", nil)
	row := ScriptRow{Source: "せんせい 悟 海 Rose", Text: "Giáo viên và Goyo"}
	got := idx.Unresolved(s, row)
	if len(got) != 1 || got[0].Source != "悟" {
		t.Fatalf("wrong unresolved terms: %+v", got)
	}
	row.Text = "Thầy và Gojo"
	if got = idx.Unresolved(s, row); len(got) != 0 {
		t.Fatalf("accepted translation still unresolved: %+v", got)
	}
	row.Source = "先生 Thầy"
	row.Text = ""
	if got = idx.Unresolved(s, row); len(got) != 1 || got[0].Rendered {
		t.Fatal("source cannot supply its own translation")
	}
}

func TestTerminologyMemoryUnicodeDiceAndStableTies(t *testing.T) {
	s := TerminologyScope{"vi", "ja", "g:2"}
	e := TMEntry{ID: "a", Source: "Đã  hiểu", Target: "はい", Reviewed: true, SourceLanguage: "vi", TargetLanguage: "ja", GlossaryKey: "g:2"}
	lookup := func(text string, entries ...TMEntry) TranslationMatch {
		t.Helper()
		idx := NewTerminologyIndex(1, s, "", &TranslationMemory{Version: TranslationMemoryVersion, Entries: entries})
		got, ok := idx.Lookup(TerminologyQuery{Scope: s, Text: text})
		if !ok {
			t.Fatal("missing match")
		}
		return got
	}
	if got := lookup(" Đã hiểu ", e); !got.AutoApplicable || got.Score != 1 {
		t.Fatalf("NFC exact: %+v", got)
	}
	e.Source = "abcdefghij"
	if got := lookup("abcdefghik", e); got.Score != 0.889 || got.AutoApplicable {
		t.Fatalf("Dice: %+v", got)
	}
	prev := e
	prev.ID = "previous"
	prev.GlossaryKey = "g:1"
	e.Source = "ABCDEFGHIJ"
	if got := lookup(prev.Source, e, prev); got.Entry.ID != e.ID || got.AutoApplicable {
		t.Fatalf("earliest folded pair lost: %+v", got)
	}
	if got := lookup(prev.Source, prev, e); got.Entry.ID != prev.ID || got.AutoApplicable {
		t.Fatalf("earliest previous pair lost: %+v", got)
	}
	e.Reviewed = false
	if got := lookup(e.Source, e); got.Score != 0.8 || got.AutoApplicable {
		t.Fatalf("machine pair: %+v", got)
	}
}

func TestTerminologyGraphUnicodeOwnershipAndOrder(t *testing.T) {
	scope := TerminologyScope{"ja", "vi", "g:1"}
	a := "五条悟 -> Gojo\n@alias 五条先生\n@pos name\n@conflict 先生"
	b := "先生 = Thầy\n@pos honorific\n@variant Thầy giáo\n@forbid Sư phụ"
	q := TerminologyQuery{Scope: scope, Text: "😀五条先生 và Thầy giáo"}
	idx := NewTerminologyIndex(4, scope, a+"\n"+b, nil)
	got := idx.Resolve(q)
	if len(got) != 2 || got[0].Source != "五条悟" || got[0].Index != 1 || got[0].Kind != "alias" || got[0].Rendered || got[1].Kind != "variant" || got[1].Matched != "Thầy giáo" || got[1].PartOfSpeech != "honorific" {
		t.Fatalf("unexpected resolution: %+v", got)
	}
	want := NewTerminologyIndex(4, scope, b+"\n"+a, nil).Resolve(q)
	if !reflect.DeepEqual(got, want) || !reflect.DeepEqual(got[1].Relations["conflict"], []string{"五条悟"}) {
		t.Fatalf("unstable or missing inverse relations: %+v", got)
	}
	got[0].Target = "changed"
	got[1].Relations["conflict"][0] = "changed"
	delete(got[0].Relations, "conflict")
	if !reflect.DeepEqual(idx.Resolve(q), want) {
		t.Fatal("result mutation changed index")
	}
}

func TestTerminologyTermViewsAreDetachedAndRelationsResolveByAlias(t *testing.T) {
	scope := TerminologyScope{"ja", "vi", "g"}
	raw := "A = Đồi\n@alias đỉnh\n@alias DINH\n@prefer Núi\n@variant Nui\n@forbid ĐỒI\n@broader Bee\nB = Valley\n@alias Bee\n@narrower A"
	idx := NewTerminologyIndex(1, scope, raw, nil)
	terms := idx.Terms(scope)
	if len(terms) != 2 || !reflect.DeepEqual(terms[0].Aliases, []string{"đỉnh"}) || len(terms[0].Forbidden) != 0 || len(terms[0].Variants) != 0 || !reflect.DeepEqual(terms[0].Relations["broader"], []string{"B"}) || !reflect.DeepEqual(terms[1].Relations["narrower"], []string{"A"}) {
		t.Fatalf("term views: %+v", terms)
	}
	terms[0].Aliases[0] = "mutated"
	terms[0].Relations["broader"][0] = "mutated"
	clear(terms[1].Relations)
	if !reflect.DeepEqual(idx.Terms(scope), NewTerminologyIndex(1, scope, raw, nil).Terms(scope)) {
		t.Fatal("term views share graph state")
	}
	if idx.Terms(TerminologyScope{}) != nil {
		t.Fatal("scope bypass")
	}
}

func TestTerminologyScopeBoundariesAndForbidden(t *testing.T) {
	scope := TerminologyScope{"ja", "vi", "g"}
	raw := "山 = Đồi\n@alias Hill\n@forbid núi\n海: Sea\n@keep"
	idx := NewTerminologyIndex(1, scope, raw, nil)
	q := TerminologyQuery{Scope: scope, Text: "山"}
	q.Scope.SourceLanguage = "zh"
	if got := idx.Resolve(q); len(got) != 0 {
		t.Fatalf("cross-language result: %+v", got)
	}
	q.Scope = scope
	q.Text = "Hillary NÚI 海"
	got := idx.Resolve(q)
	if len(got) != 2 || got[0].Source != "海" || !got[0].Rendered || got[1].Kind != "forbidden" {
		t.Fatalf("boundary/keep/forbid: %+v", got)
	}
	scope.TargetLanguage = "ja"
	q.Scope = scope
	q.Text = "Doi"
	if len(NewTerminologyIndex(2, scope, raw, nil).Resolve(q)) != 0 {
		t.Fatal("target search in monolingual scope")
	}
}

func TestTerminologyMemoryScopedSuggestions(t *testing.T) {
	s := TerminologyScope{"ja", "vi", "g:2"}
	q := TerminologyQuery{Scope: s, Text: "Đã hiểu!", Page: "12"}
	e := TMEntry{ID: "one", Source: q.Text, Target: "ok", Reviewed: true, SourceLanguage: "ja", TargetLanguage: "vi", GlossaryKey: "g:2"}
	other := e
	other.SourceLanguage = "zh"
	other.ID = "wrong"
	machine := e
	machine.Reviewed = false
	machine.ID = "machine"
	page := e
	page.Page = "12"
	page.ID = "page"
	tm := &TranslationMemory{Version: TranslationMemoryVersion, Entries: []TMEntry{other, machine, e, page}}
	idx := NewTerminologyIndex(1, s, "", tm)
	if m, ok := idx.Lookup(q); !ok || m.Entry.ID != "page" || !m.AutoApplicable {
		t.Fatalf("rank/scope: %+v", m)
	}
	q.Text = "da hieu"
	if m, ok := idx.Lookup(q); !ok || m.Score != 0.95 || m.AutoApplicable || m.Kind != "near" {
		t.Fatalf("folded: %+v", m)
	}
	q.Text = e.Source
	q.Scope.SourceLanguage = "zh"
	if _, ok := idx.Lookup(q); ok {
		t.Fatal("cross-language lookup")
	}
	q.Scope = s
	e.GlossaryKey = "g:1"
	tm.Entries = []TMEntry{e}
	if m, ok := NewTerminologyIndex(2, s, "", tm).Lookup(q); !ok || m.AutoApplicable || m.Score != 0.95 {
		t.Fatalf("previous series: %+v", m)
	}
}

func TestTerminologySnapshotsAcross100Edits(t *testing.T) {
	s := TerminologyScope{"ja", "vi", "g"}
	tm := &TranslationMemory{Version: TranslationMemoryVersion, Entries: []TMEntry{{ID: "1", Source: "山", SourceLanguage: "ja", TargetLanguage: "vi", GlossaryKey: "g", Reviewed: true}}}
	q := TerminologyQuery{Scope: s, Text: "山"}
	var snapshots []*TerminologyIndex
	for i := range 100 {
		tm.Entries[0].Target = fmt.Sprint(i)
		snapshots = append(snapshots, NewTerminologyIndex(int64(i), s, "山 = "+tm.Entries[0].Target, tm))
	}
	for i, idx := range snapshots {
		m, ok := idx.Lookup(q)
		hits := idx.Resolve(q)
		if !ok || m.Entry.Target != fmt.Sprint(i) || len(hits) != 1 || hits[0].Target != m.Entry.Target || idx.Revision() != int64(i) {
			t.Fatalf("snapshot %d changed: %+v", i, m)
		}
	}
}

func TestTerminologySpeakerConflictsAreReviewOnly(t *testing.T) {
	scope := TerminologyScope{"ja", "vi", "g"}
	idx := NewTerminologyIndex(2, scope, "先生 = Thầy\n@pos honorific\n@conflict 悟君\n悟君 = Gojo-kun\n@conflict 先生", nil)
	rows := []ScriptRow{{ID: "1", Speaker: "Mai", Text: "Thầy"}, {ID: "2", Speaker: "Minh", Text: "Gojo-kun"}}
	if len(idx.Conflicts(scope, rows)) != 0 {
		t.Fatal("cross-speaker conflict")
	}
	rows[1].Speaker = "Mai"
	if got := idx.Conflicts(scope, rows); len(got) != 1 || got[0].Speaker != "Mai" || got[0].RowID == got[0].OtherRowID {
		t.Fatalf("missing speaker conflict: %+v", got)
	}
	rows[0].Speaker = ""
	rows[1].Speaker = ""
	if len(idx.Conflicts(scope, rows)) != 0 {
		t.Fatal("anonymous speakers merged")
	}
	rows[0].Text = "Thầy và Gojo-kun"
	if got := idx.Conflicts(scope, rows); len(got) != 1 || got[0].RowID != "1" || got[0].OtherRowID != "1" {
		t.Fatalf("line conflict: %+v", got)
	}
}

func TestTerminologyThreeWayKeepsCurrentNotes(t *testing.T) {
	base := ScriptRow{ID: "1", Page: "p", Source: "先生", Text: "teacher", Notes: "old", Speaker: "Mai"}
	current, incoming := base, base
	current.Notes = "my note"
	current.Status = "reviewed"
	incoming.Text = "Thầy"
	want := current
	want.Text = incoming.Text
	if got, kind := MergeTerminologyRow(base, current, incoming); got != want || kind != DiffIncoming {
		t.Errorf("lost current metadata: %+v %v", got, kind)
	}
	for _, field := range []string{"Text", "Speaker", "Source", "ID"} {
		edit := current
		switch field {
		case "Text":
			edit.Text = "manual"
		case "Speaker":
			edit.Speaker = "Minh"
		case "Source":
			edit.Source = "new"
		case "ID":
			edit.ID = "another"
		}
		if got, kind := MergeTerminologyRow(base, edit, incoming); got != edit || kind != DiffConcurrent {
			t.Errorf("overwrote %s: %+v %v", field, got, kind)
		}
	}
}
