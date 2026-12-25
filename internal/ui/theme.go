package ui

import (
	"image"
	"image/color"
	"os"

	"gioui.org/font"
	"gioui.org/font/opentype"
	"gioui.org/layout"
	"gioui.org/op/clip"
	"gioui.org/op/paint"
	"gioui.org/text"
	"gioui.org/unit"
	"gioui.org/widget"
	"gioui.org/widget/material"
)

// Typed C05 design system spacing & radius tokens.
const (
	Space4  = unit.Dp(4)
	Space8  = unit.Dp(8)
	Space12 = unit.Dp(12)
	Space16 = unit.Dp(16)
	Space24 = unit.Dp(24)

	RadiusSm = 4
	RadiusMd = 8
)

type Palette struct {
	Name        string
	WindowBg    color.NRGBA
	SurfaceBg   color.NRGBA
	PanelBg     color.NRGBA
	CardBg      color.NRGBA
	CanvasBg    color.NRGBA
	Border      color.NRGBA
	TextPrimary color.NRGBA
	TextMuted   color.NRGBA
	Accent      color.NRGBA
	AccentText  color.NRGBA
	Success     color.NRGBA
	Warning     color.NRGBA
	Danger      color.NRGBA
	ButtonBg    color.NRGBA
	DisabledBg  color.NRGBA
	DisabledFg  color.NRGBA
}

var DarkPalette = Palette{
	Name:        "dark",
	WindowBg:    color.NRGBA{R: 16, G: 19, B: 24, A: 255},
	SurfaceBg:   color.NRGBA{R: 22, G: 26, B: 34, A: 255},
	PanelBg:     color.NRGBA{R: 26, G: 31, B: 40, A: 255},
	CardBg:      color.NRGBA{R: 33, G: 39, B: 51, A: 255},
	CanvasBg:    color.NRGBA{R: 12, G: 14, B: 19, A: 255},
	Border:      color.NRGBA{R: 50, G: 58, B: 73, A: 255},
	TextPrimary: color.NRGBA{R: 238, G: 242, B: 248, A: 255},
	TextMuted:   color.NRGBA{R: 152, G: 166, B: 188, A: 255},
	Accent:      color.NRGBA{R: 59, G: 130, B: 246, A: 255},
	AccentText:  color.NRGBA{R: 255, G: 255, B: 255, A: 255},
	Success:     color.NRGBA{R: 16, G: 185, B: 129, A: 255},
	Warning:     color.NRGBA{R: 245, G: 158, B: 11, A: 255},
	Danger:      color.NRGBA{R: 239, G: 68, B: 68, A: 255},
	ButtonBg:    color.NRGBA{R: 38, G: 45, B: 58, A: 255},
	DisabledBg:  color.NRGBA{R: 30, G: 35, B: 45, A: 255},
	DisabledFg:  color.NRGBA{R: 96, G: 108, B: 128, A: 255},
}

var LightPalette = Palette{
	Name:        "light",
	WindowBg:    color.NRGBA{R: 243, G: 246, B: 250, A: 255},
	SurfaceBg:   color.NRGBA{R: 255, G: 255, B: 255, A: 255},
	PanelBg:     color.NRGBA{R: 248, G: 250, B: 252, A: 255},
	CardBg:      color.NRGBA{R: 255, G: 255, B: 255, A: 255},
	CanvasBg:    color.NRGBA{R: 226, G: 232, B: 240, A: 255},
	Border:      color.NRGBA{R: 203, G: 213, B: 225, A: 255},
	TextPrimary: color.NRGBA{R: 15, G: 23, B: 42, A: 255},
	TextMuted:   color.NRGBA{R: 85, G: 100, B: 122, A: 255},
	Accent:      color.NRGBA{R: 37, G: 99, B: 235, A: 255},
	AccentText:  color.NRGBA{R: 255, G: 255, B: 255, A: 255},
	Success:     color.NRGBA{R: 5, G: 150, B: 105, A: 255},
	Warning:     color.NRGBA{R: 217, G: 119, B: 6, A: 255},
	Danger:      color.NRGBA{R: 220, G: 38, B: 38, A: 255},
	ButtonBg:    color.NRGBA{R: 232, G: 237, B: 244, A: 255},
	DisabledBg:  color.NRGBA{R: 238, G: 242, B: 247, A: 255},
	DisabledFg:  color.NRGBA{R: 148, G: 163, B: 184, A: 255},
}

// LoadCompactShaper loads compact system Latin/Vietnamese + Mono fonts without eagerly
// parsing massive multi-face CJK TTC collections (avoiding +220 MiB heap overhead seen in G1 spike).
func LoadCompactShaper() (*text.Shaper, int) {
	candidates := []string{
		"/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
		"/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
		"/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
		"/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
		`C:\Windows\Fonts\segoeui.ttf`,
	}
	var faces []font.FontFace
	for _, p := range candidates {
		data, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		if col, err := opentype.ParseCollection(data); err == nil {
			faces = append(faces, col...)
		}
	}
	if len(faces) == 0 {
		return text.NewShaper(), 0
	}
	return text.NewShaper(text.WithCollection(faces)), len(faces)
}

func NewTheme(p Palette, shaper *text.Shaper) *material.Theme {
	th := material.NewTheme()
	if shaper != nil {
		th.Shaper = shaper
	}
	th.Palette = material.Palette{
		Bg:         p.SurfaceBg,
		Fg:         p.TextPrimary,
		ContrastBg: p.Accent,
		ContrastFg: p.AccentText,
	}
	return th
}

// Centralized button primitive supporting primary accent, secondary neutral, and clear disabled states.
func (ws *Workstation) uiButton(gtx layout.Context, b *widget.Clickable, label string, accent, disabled bool) layout.Dimensions {
	if disabled {
		gtx = gtx.Disabled()
	}
	btn := material.Button(ws.theme, b, label)
	btn.TextSize = unit.Sp(12.5)
	btn.CornerRadius = unit.Dp(RadiusSm)
	btn.Inset = layout.Inset{Top: unit.Dp(6), Bottom: unit.Dp(6), Left: unit.Dp(10), Right: unit.Dp(10)}
	if disabled {
		btn.Background = ws.palette.DisabledBg
		btn.Color = ws.palette.DisabledFg
	} else if !accent {
		btn.Background = ws.palette.ButtonBg
		btn.Color = ws.palette.TextPrimary
	}
	return btn.Layout(gtx)
}

func (ws *Workstation) smallBtn(gtx layout.Context, b *widget.Clickable, label string, accent bool) layout.Dimensions {
	return ws.uiButton(gtx, b, label, accent, false)
}

func (ws *Workstation) gapBtn(b *widget.Clickable, label string, accent bool) layout.FlexChild {
	return ws.gapBtnState(b, label, accent, false)
}

func (ws *Workstation) gapBtnState(b *widget.Clickable, label string, accent, disabled bool) layout.FlexChild {
	return layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return layout.Inset{Right: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			return ws.uiButton(gtx, b, label, accent, disabled)
		})
	})
}

func (ws *Workstation) pillBadge(gtx layout.Context, text string, bg, fg color.NRGBA) layout.Dimensions {
	return layout.Stack{}.Layout(gtx,
		layout.Expanded(func(gtx layout.Context) layout.Dimensions {
			rr := clip.RRect{Rect: image.Rect(0, 0, gtx.Constraints.Min.X, gtx.Constraints.Min.Y), NE: 10, NW: 10, SE: 10, SW: 10}
			paint.FillShape(gtx.Ops, bg, rr.Op(gtx.Ops))
			return layout.Dimensions{Size: gtx.Constraints.Min}
		}),
		layout.Stacked(func(gtx layout.Context) layout.Dimensions {
			return layout.Inset{Top: unit.Dp(3), Bottom: unit.Dp(3), Left: unit.Dp(8), Right: unit.Dp(8)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				lbl := material.Caption(ws.theme, text)
				lbl.Color = fg
				return lbl.Layout(gtx)
			})
		}),
	)
}

func (ws *Workstation) hairlineH(gtx layout.Context) layout.Dimensions {
	h := gtx.Dp(1)
	if h < 1 {
		h = 1
	}
	sz := image.Pt(gtx.Constraints.Max.X, h)
	paint.FillShape(gtx.Ops, ws.palette.Border, clip.Rect{Max: sz}.Op())
	return layout.Dimensions{Size: sz}
}
