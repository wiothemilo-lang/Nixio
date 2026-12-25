package ui

import (
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"time"

	"gioui.org/gpu/headless"
	"gioui.org/io/input"
	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/unit"
)

// RenderScreenshotPNG renders the live Workstation UI at exact pixel dimensions using
// Gio's real GPU/Mesa headless renderer and writes a verified PNG screenshot.
func (ws *Workstation) RenderScreenshotPNG(outPath string, width, height int, dpiScale float32) error {
	if width <= 0 {
		width = ws.cfg.Width
	}
	if height <= 0 {
		height = ws.cfg.Height
	}
	if dpiScale <= 0 {
		dpiScale = 1.0
	}
	hw, err := headless.NewWindow(width, height)
	if err != nil {
		return fmt.Errorf("headless window init: %w", err)
	}
	defer hw.Release()

	var ops op.Ops
	var router input.Router
	gtx := layout.Context{
		Ops: &ops,
		Now: time.Now(),
		Metric: unit.Metric{
			PxPerDp: dpiScale,
			PxPerSp: dpiScale,
		},
		Constraints: layout.Exact(image.Pt(width, height)),
		Source:      router.Source(),
	}
	ws.layoutRoot(gtx, nil)
	if err := hw.Frame(gtx.Ops); err != nil {
		return fmt.Errorf("headless frame render: %w", err)
	}
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	if err := hw.Screenshot(img); err != nil {
		return fmt.Errorf("headless screenshot readback: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0755); err != nil {
		return err
	}
	f, err := os.Create(outPath)
	if err != nil {
		return err
	}
	defer f.Close()
	return png.Encode(f, img)
}
