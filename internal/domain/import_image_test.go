package domain

import (
	"encoding/json"
	"os"
	"testing"
)

func TestImportImageMIMEParity(t *testing.T) {
	raw, err := os.ReadFile("../../test/fixtures/image-mime-parity.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures []struct {
		Name, Type, Want string
	}
	if err := json.Unmarshal(raw, &fixtures); err != nil || len(fixtures) == 0 {
		t.Fatalf("fixture is invalid or empty: %v", err)
	}
	for _, fixture := range fixtures {
		t.Run(fixture.Name+"/"+fixture.Type, func(t *testing.T) {
			if got := ImportImageMIME(fixture.Name, fixture.Type); got != fixture.Want {
				t.Fatalf("image MIME %q, expected %q", got, fixture.Want)
			}
		})
	}
}
