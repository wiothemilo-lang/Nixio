package ui

import (
	"context"
	"errors"
	"fmt"

	"gioui.org/layout"
	"gioui.org/unit"
	"gioui.org/widget"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// A canceled task must leave the worker before another can start. Its result
// is never applied by a goroutine, even if the source finished just before Esc.
type dialogTask struct {
	done    <-chan error
	cancel  context.CancelFunc
	publish func(error)
}

func startDialogTask[T any](ws *Workstation, work func(context.Context) (T, error), publish func(T, error)) {
	var result T
	if ws.dialogTask != nil {
		publish(result, errDialogBusy)
		return
	}
	ctx, cancel := context.WithCancel(ws.runContext())
	var outcome error
	done, err := ws.ctrl.QueueDialogWork(ctx, func(ctx context.Context) error {
		result, outcome = work(ctx)
		return outcome
	})
	if err != nil {
		cancel()
		publish(result, err)
		return
	}
	ws.dialogTask = &dialogTask{done: done, cancel: cancel, publish: func(err error) {
		if outcome != nil {
			err = outcome
		}
		publish(result, err)
	}}
}

var errDialogBusy = errors.New("DIALOG_BUSY")

var errFileDialog = errors.New("NATIVE_FILE_DIALOG_UNAVAILABLE")

type fileDialogOptions struct {
	owner                     uintptr
	title, pattern, extension string
	multiple, save            bool
}

func (ws *Workstation) browse(opts fileDialogOptions, selected func([]string), failed func(string)) {
	opts.owner = ws.nativeOwner
	startDialogTask(ws, func(ctx context.Context) ([]string, error) { return pickNativeFiles(ctx, opts) }, func(paths []string, err error) {
		if errors.Is(err, context.Canceled) {
			return
		}
		if err != nil {
			failed(ws.t("chapter.picker_failed"))
			return
		}
		selected(paths)
	})
}

func (ws *Workstation) cancelDialogTask() {
	if d := ws.dialogTask; d != nil {
		d.cancel()
		d.publish = nil
	}
}

func (ws *Workstation) finishDialogTask() {
	if d := ws.dialogTask; d != nil {
		select {
		case err := <-d.done:
			ws.dialogTask = nil
			d.cancel()
			if d.publish != nil {
				d.publish(err)
			}
		default:
		}
	}
}

func (ws *Workstation) loadChapter(load *appcore.ChapterLoad) {
	ws.transitionError = ""
	startDialogTask(ws, load.Prepare, func(ready *appcore.PreparedChapter, err error) {
		isImport := ws.importer != nil
		if err == nil {
			_, err = ws.ctrl.OpenPrepared(ws.runContext(), ready)
		}
		if err != nil {
			ws.transitionError = ws.chapterError(err)
			ws.statusMsg = ws.transitionError
			if ws.importer != nil {
				ws.importer.message = ws.transitionError
			}
			if ws.handoff != nil {
				ws.handoff.message = ws.transitionError
			}
			if ws.recovery != nil {
				ws.recovery.message = ws.transitionError
				ws.recovery.verified = nil
			}
			return
		}
		ws.statusMsg = ""
		if isImport {
			ws.flowStep = 1
			ws.statusMsg = fmt.Sprintf(ws.t("import.done"), ws.ctrl.Resources().Document.Pages)
		} else if ws.ctrl.DocKind() != appcore.DocNone {
			ws.flowStep = 2
		}
	})
}

func (ws *Workstation) chapterError(err error) string {
	switch {
	case errors.Is(err, context.Canceled):
		return ws.t("work.cancelled")
	case errors.Is(err, domain.ErrStaleRevision):
		return ws.t("work.stale")
	case errors.Is(err, appcore.ErrChapterSave), errors.Is(err, appcore.ErrSaveDestinationRequired):
		return ws.t("chapter.save_failed")
	case errors.Is(err, appcore.ErrImportSourceChanged):
		return ws.t("import.changed")
	case errors.Is(err, appcore.ErrHandoffChanged):
		return ws.t("handoff.changed")
	case errors.Is(err, appcore.ErrInvalidHandoff):
		return ws.t("handoff.invalid")
	case errors.Is(err, appcore.ErrRecoveryChanged):
		return ws.t("recovery.changed")
	case errors.Is(err, appcore.ErrRecoveryQuota):
		return ws.t("recovery.quota_error")
	case errors.Is(err, appcore.ErrRecoveryUnavailable):
		return ws.t("recovery.unavailable")
	case errors.Is(err, appcore.ErrImportLimit):
		return ws.t("import.limit")
	case errors.Is(err, appcore.ErrImportPageLimit):
		return fmt.Sprintf(ws.t("import.split"), domain.ProjectPageLimit)
	case errors.Is(err, appcore.ErrNoImportableImages):
		return ws.t("import.empty")
	case errors.Is(err, appcore.ErrImportCorrupt):
		return ws.t(appcore.ImportCorrupt)
	case errors.Is(err, errDialogBusy):
		return ws.t("chapter.busy")
	default:
		return ws.t("chapter.failed")
	}
}

func (ws *Workstation) dialogField(gtx layout.Context, ed *widget.Editor, hint string) layout.Dimensions {
	ed.SingleLine = true
	border := widget.Border{Color: ws.palette.Border, CornerRadius: unit.Dp(RadiusSm), Width: 1}
	if gtx.Focused(ed) {
		border.Color = ws.palette.Accent
	}
	return border.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		return layout.UniformInset(Space8).Layout(gtx, material.Editor(ws.theme, ed, hint).Layout)
	})
}

func (ws *Workstation) dialogNote(gtx layout.Context, message string, warning bool) layout.Dimensions {
	label := material.Body2(ws.theme, message)
	label.Color = ws.palette.TextMuted
	if warning {
		label.Color = ws.palette.Warning
	}
	return layout.Inset{Top: Space4, Bottom: Space4}.Layout(gtx, label.Layout)
}
