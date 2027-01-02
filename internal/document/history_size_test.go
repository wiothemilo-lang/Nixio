package document

import (
	"errors"
	"reflect"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func checkHistoryLayoutSize[T any](t *testing.T) {
	t.Helper()
	var value T
	want := int64(reflect.TypeFor[T]().Size())
	if objectBytes(&value) != want || objectBytes[T](nil) != 0 || sliceBytes(make([]T, 3)) != 3*want || sliceBytes([]T(nil)) != 0 || sliceBytes(make([]T, 0, 5)) != 0 || sliceBytes(make([]T, 2, 5)) != 2*want {
		t.Fatalf("metadata layout size differs for %v", reflect.TypeFor[T]())
	}
}

func TestHistoryLayoutSizesMatchConcreteTypes(t *testing.T) {
	checkHistoryLayoutSize[string](t)
	checkHistoryLayoutSize[float64](t)
	checkHistoryLayoutSize[domain.Project](t)
	checkHistoryLayoutSize[domain.Page](t)
	checkHistoryLayoutSize[domain.Box](t)
	checkHistoryLayoutSize[domain.RetouchStroke](t)
	checkHistoryLayoutSize[domain.CleanupStroke](t)
	checkHistoryLayoutSize[domain.Point2D](t)
	checkHistoryLayoutSize[domain.ComicPanel](t)
	checkHistoryLayoutSize[domain.TMEntry](t)
	checkHistoryLayoutSize[domain.ScriptFields](t)
	checkHistoryLayoutSize[domain.ArtworkMeta](t)
	checkHistoryLayoutSize[domain.QAReviewEntry](t)
	checkHistoryLayoutSize[[2]string](t)
	checkHistoryLayoutSize[historyEntry](t)
}

func TestHistoryUsagePreservesAccountingAfterFailedCommand(t *testing.T) {
	e := NewEngine()
	start, err := e.Open(sampleProject())
	if err != nil {
		t.Fatal(err)
	}
	_, current, err := e.ApplyAt(start.State, UpdateBoxTextCommand{PageIndex: 0, BoxID: "b1", Text: "saved draft"})
	if err != nil {
		t.Fatal(err)
	}
	before := e.HistoryUsage()
	want := errors.New("failed history accounting control")
	_, _, err = e.ApplyAt(current.State, FuncCommand{Fn: func(p *domain.Project) error {
		p.Pages[0].Boxes[0].Text = "discarded edit"
		p.Pages[0].ImageBytes = make([]byte, 64, 128)
		return want
	}})
	if !errors.Is(err, want) || e.HistoryUsage() != before {
		t.Fatal("failed command changed history accounting", err, e.HistoryUsage(), before)
	}
	if got := e.Snapshot(); !reflect.DeepEqual(got, current) {
		t.Fatal("failed command changed the current document")
	}
}
