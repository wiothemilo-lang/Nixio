package smoke

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestSmokeRejectsExistingArtifactsBeforeOpeningAnyChapter(t *testing.T) {
	for _, name := range []string{"e2e-chapter.khungthoai", "e2e-chapter.khungthoai.bak", "page-01.png", "chapter.zip"} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			file := filepath.Join(dir, name)
			original := []byte("prior user data")
			if err := os.WriteFile(file, original, 0600); err != nil {
				t.Fatal(err)
			}
			_, err := Run(t.Context(), dir, domain.Project{}, 0, Operations{})
			if err == nil || !strings.Contains(err.Error(), "smoke output already exists: "+name) {
				t.Fatalf("unexpected error: %v", err)
			}
			if after, err := os.ReadFile(file); err != nil || string(after) != string(original) {
				t.Fatalf("smoke altered existing file: %q, %v", after, err)
			}
		})
	}
}
