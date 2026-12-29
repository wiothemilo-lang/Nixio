//go:build !windows

package ui

import (
	"context"

	"gioui.org/app"
)

// Other platforms keep the editable local path field. A zero owner hides
// the system picker rather than launching an external shell command.
func nativeDialogOwner(app.ViewEvent) uintptr                              { return 0 }
func pickNativeFiles(context.Context, fileDialogOptions) ([]string, error) { return nil, errFileDialog }
