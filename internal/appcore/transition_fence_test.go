package appcore

import (
	"errors"
	"reflect"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestTransitionDoesNotDiscardEditsMadeAfterThePrompt(t *testing.T) {
	c := NewController(Options{UserDataDir: t.TempDir(), DisableAI: true})
	t.Cleanup(c.Shutdown)
	if _, err := c.OpenNewProject(makeProjectFixture(t, "first"), false); err != nil {
		t.Fatal(err)
	}
	editFirstDialogue(t, c, "before prompt")
	if _, err := c.CloseDocument(false); !errors.Is(err, ErrNeedsConfirmation) {
		t.Fatal(err)
	}
	latest := editFirstDialogue(t, c, "after prompt")
	if _, err := c.ResolveTransition(false, ""); !errors.Is(err, domain.ErrStaleRevision) || !reflect.DeepEqual(c.Snapshot(), latest) {
		t.Fatalf("confirmation discarded a newer edit: %v", err)
	}
}
