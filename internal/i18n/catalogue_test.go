package i18n

import (
	"regexp"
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
