package domain

import (
	"errors"
	"strings"
	"testing"
)

func TestTerminologyScopeMatchesLegacyMemoryKeys(t *testing.T) {
	// Generated with glossaryVersion from src/translation-memory.js. In
	// particular, JS iterates UTF-16 positions even for astral code points.
	for _, tc := range []struct{ raw, key string }{
		{"", "811c9dc5"},
		{"山 = Núi", "4a00a269"},
		{"先生 = Thầy\n@alias せんせい\n@pos honorific\n@conflict 悟\n悟 -> Gojo\n@pos name\n@forbid Goyo", "88ecee7"},
		{"が = Đã hiểu?!\n@keep", "d6a0b3c3"},
		{"か\u3099 = Đa\u0303 hie\u0302\u0309u?!\n@KEEP", "d6a0b3c3"},
		{"𠮷 = Yoshi\n山: Núi\n亀 = Kame", "6b108ed3"},
		{"Hero = Anh hùng\n@alias Heroine\n@forbid Anh hung", "dccaebdc"},
		{"A = B", "32f61fef"}, {"AB", "602729bd"},
		{"灯台 = Hải đăng\nLighthouse = Hải đăng", "648f8fc0"},
		{"# 3\r\nLIGHTHOUSE : hai dang\r\n// comment\r\n灯台 -> Hải  đăng", "648f8fc0"},
	} {
		scope, err := TranslationScope("ja", "vi", tc.raw, "", "")
		if err != nil || scope != (TerminologyScope{"ja", "vi", tc.key}) {
			t.Errorf("%q: %v %v, want %s", tc.raw, scope, err, tc.key)
		}
	}
	scope, err := TranslationScope("ja", "vi", "山 = Núi", "7", "main")
	if err != nil || scope.GlossaryKey != "4a00a269:7:main" {
		t.Fatal(scope, err)
	}
	for _, raw := range []string{strings.Repeat("x", GlossaryMaxBytes+1), strings.Repeat("a=b\n", GlossaryMaxLines+1)} {
		if _, err := TranslationScope("", "", raw, "", ""); !errors.Is(err, ErrTerminologyLimit) {
			t.Fatalf("overload returned %v", err)
		}
	}
	if _, err := TranslationScope("", "", "x=\xff", "", ""); !errors.Is(err, ErrInvalidGlossary) {
		t.Fatal("invalid UTF-8 accepted", err)
	}
	if got := TranslationStyle(Style{Font: "Ink", Size: 20.5, Align: "left"}); got != "Ink|21|left" {
		t.Fatal(got)
	}
}

func TestGlossaryUpdateChangesOnlyTheTargetAndPreservesLineEndings(t *testing.T) {
	for _, tc := range []struct{ raw, source, target, want string }{
		{"", "山", "Núi", "山 = Núi"},
		{"  山 \t:  Hill \t\r\n@pos noun\r\n", "山", "Núi", "  山 \t:  Núi \t\r\n@pos noun\r\n"},
		{"# comment\r\n山 = Hill\r\n", "海", "Biển", "# comment\r\n山 = Hill\r\n海 = Biển\r\n"},
		{"# 1\nmá = mom\n@alias ma\n@future directive", "MA\u0301", "mẹ", "# 1\nmá = mẹ\n@alias ma\n@future directive"},
		{"x = 1\n@forbid 2", "x", "1", "x = 1\n@forbid 2"},
	} {
		got, _, err := UpdateGlossaryMapping(tc.raw, tc.source, tc.target)
		if err != nil || got != tc.want {
			t.Errorf("%q: got %q %v, want %q", tc.raw, got, err, tc.want)
		}
	}
	for _, tc := range []struct{ raw, source, target string }{
		{"a=b\nA=c", "a", "d"}, {"X -> A", "X", "A=B"}, {"", "n:1", "x"}, {"", "\nA", "x"}, {"", "n", "x\x00"},
	} {
		if _, _, err := UpdateGlossaryMapping(tc.raw, tc.source, tc.target); !errors.Is(err, ErrInvalidGlossary) {
			t.Errorf("accepted ambiguous term %+v: %v", tc, err)
		}
	}
}

func TestTerminologyForbiddenIsVisibleAlongsideAnAcceptedRendering(t *testing.T) {
	scope := TerminologyScope{"ja", "en", "g"}
	idx := NewTerminologyIndex(1, scope, "悟 = Gojo\n@forbid Goyo", nil)
	got := idx.Issues(scope, ScriptRow{Source: "悟", Text: "Gojo / Goyo"})
	if len(got) != 1 || got[0].Kind != "forbidden" || got[0].Matched != "Goyo" {
		t.Fatal("banned form suppressed", got)
	}
	if got := idx.Issues(TerminologyScope{}, ScriptRow{Source: "悟", Text: "Goyo"}); len(got) != 0 {
		t.Fatal("wrong scope", got)
	}
}
