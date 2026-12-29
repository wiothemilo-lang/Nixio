package i18n

import (
	"regexp"
	"slices"
	"testing"
)

var placeholderRe = regexp.MustCompile(`\{[a-zA-Z0-9_]+\}`)

func TestAllLocalesHaveIdenticalKeysAndPlaceholders(t *testing.T) {
	base := catalogues[LocaleVI]
	for _, loc := range []Locale{LocaleEN, LocaleJA} {
		other := catalogues[loc]
		for k, v := range base {
			ov, ok := other[k]
			if !ok || ov == "" {
				t.Fatalf("locale %s missing key %q", loc, k)
			}
			wantPH := placeholderRe.FindAllString(v, -1)
			gotPH := placeholderRe.FindAllString(ov, -1)
			if len(wantPH) != len(gotPH) {
				t.Fatalf("locale %s key %q placeholder count mismatch: %v vs %v", loc, k, gotPH, wantPH)
			}
		}
		for k := range other {
			if _, ok := base[k]; !ok {
				t.Fatalf("locale %s has extra key %q not in vi", loc, k)
			}
		}
	}
}

func TestNativeMessageFormatsMatchInEveryLanguage(t *testing.T) {
	format := regexp.MustCompile(`%([.][0-9]+)?[dfstv]|\{[a-zA-Z0-9_]+\}`)
	for key, vi := range catalogues[LocaleVI] {
		for _, locale := range SupportedLocales {
			translated := catalogues[locale][key]
			if translated == "" || !slices.Equal(format.FindAllString(vi, -1), format.FindAllString(translated, -1)) {
				t.Errorf("format mismatch: %s %s", locale, key)
			}
		}
	}
}
