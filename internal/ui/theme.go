package ui

import (
	"image/color"
	"os"

	"gioui.org/font"
	"gioui.org/font/opentype"
	"gioui.org/text"
	"gioui.org/widget/material"
)

type Palette struct {
	Name        string
	WindowBg    color.NRGBA
	SurfaceBg   color.NRGBA
	PanelBg     color.NRGBA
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
}

var DarkPalette = Palette{
	Name:        "dark",
	WindowBg:    color.NRGBA{R: 17, G: 20, B: 26, A: 255},
	SurfaceBg:   color.NRGBA{R: 24, G: 28, B: 36, A: 255},
	PanelBg:     color.NRGBA{R: 29, G: 34, B: 44, A: 255},
	CanvasBg:    color.NRGBA{R: 13, G: 15, B: 20, A: 255},
	Border:      color.NRGBA{R: 48, G: 56, B: 70, A: 255},
	TextPrimary: color.NRGBA{R: 236, G: 241, B: 248, A: 255},
	TextMuted:   color.NRGBA{R: 148, G: 163, B: 184, A: 255},
	Accent:      color.NRGBA{R: 59, G: 130, B: 246, A: 255},
	AccentText:  color.NRGBA{R: 255, G: 255, B: 255, A: 255},
	Success:     color.NRGBA{R: 16, G: 185, B: 129, A: 255},
	Warning:     color.NRGBA{R: 245, G: 158, B: 11, A: 255},
	Danger:      color.NRGBA{R: 239, G: 68, B: 68, A: 255},
	ButtonBg:    color.NRGBA{R: 38, G: 45, B: 58, A: 255},
}

var LightPalette = Palette{
	Name:        "light",
	WindowBg:    color.NRGBA{R: 241, G: 245, B: 249, A: 255},
	SurfaceBg:   color.NRGBA{R: 255, G: 255, B: 255, A: 255},
	PanelBg:     color.NRGBA{R: 248, G: 250, B: 252, A: 255},
	CanvasBg:    color.NRGBA{R: 226, G: 232, B: 240, A: 255},
	Border:      color.NRGBA{R: 203, G: 213, B: 225, A: 255},
	TextPrimary: color.NRGBA{R: 15, G: 23, B: 42, A: 255},
	TextMuted:   color.NRGBA{R: 100, G: 116, B: 139, A: 255},
	Accent:      color.NRGBA{R: 37, G: 99, B: 235, A: 255},
	AccentText:  color.NRGBA{R: 255, G: 255, B: 255, A: 255},
	Success:     color.NRGBA{R: 5, G: 150, B: 105, A: 255},
	Warning:     color.NRGBA{R: 217, G: 119, B: 6, A: 255},
	Danger:      color.NRGBA{R: 220, G: 38, B: 38, A: 255},
	ButtonBg:    color.NRGBA{R: 226, G: 232, B: 240, A: 255},
}

// LoadCompactShaper loads compact system Latin/Vietnamese + Mono fonts without eagerly
// parsing massive multi-face CJK TTC collections (avoiding +220 MiB heap overhead seen in G1 spike).
func LoadCompactShaper() (*text.Shaper, int) {
	candidates := []string{
		"/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
		"/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
		"/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
		"/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
		"C:\\Windows\\Fonts\\segoeui.ttf",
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
