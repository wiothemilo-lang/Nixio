package ui

import (
	"bytes"
	"image"
	"image/color"
	"image/png"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// RenderSyntheticMangaPage creates a crisp monochrome manga fixture page with panels,
// screentone shading, and blank speech bubbles for offline onboarding and testing.
func RenderSyntheticMangaPage(width, height, seed int) []byte {
	img := image.NewNRGBA(image.Rect(0, 0, width, height))
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			c := color.NRGBA{R: 247, G: 247, B: 244, A: 255}
			// Outer margin & panel dividers
			inMargin := x < 32 || x >= width-32 || y < 32 || y >= height-32
			divider := (y > height/2-6 && y < height/2+6 && x >= 32 && x < width-32) ||
				(x > width/2-5 && x < width/2+5 && y > height/2 && y < height-32)
			if inMargin {
				c = color.NRGBA{R: 255, G: 255, B: 255, A: 255}
			} else if x < 36 || x >= width-36 || y < 36 || y >= height-36 || divider {
				c = color.NRGBA{R: 22, G: 24, B: 28, A: 255}
			} else if y > height/2+6 {
				// Screentone dot pattern in lower panels
				if ((x+seed*7)%12 < 2) && ((y+seed*5)%12 < 2) {
					c = color.NRGBA{R: 130, G: 136, B: 148, A: 255}
				}
			} else if y > 40 && y < height/2-10 {
				// Subtle sky gradient in top panel
				shade := byte(215 + ((y * 35) / (height / 2)))
				c = color.NRGBA{R: shade, G: shade + 3, B: 250, A: 255}
			}
			img.SetNRGBA(x, y, c)
		}
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}

// BuildOfflineSampleProject creates the 2-page offline practice chapter (no account or network required).
func BuildOfflineSampleProject() domain.Project {
	p := *document.NewEmptyProject()
	p1Bytes := RenderSyntheticMangaPage(900, 1280, 1)
	p2Bytes := RenderSyntheticMangaPage(900, 1280, 2)
	p.Pages = []domain.Page{
		{
			ID:         "11111111-1111-4111-8111-000000000001",
			ExchangeID: "11111111-1111-4111-8111-000000000001",
			Name:       "sample-01.png",
			Type:       "image/png",
			Size:       int64(len(p1Bytes)),
			Width:      900,
			Height:     1280,
			ImageBytes: p1Bytes,
			Boxes: []domain.Box{
				{
					ID:         "22222222-2222-4222-8222-000000000001",
					ExchangeID: "22222222-2222-4222-8222-000000000001",
					Rect:       domain.Rect{X: 0.52, Y: 0.09, W: 0.36, H: 0.14},
					Style: domain.Style{
						Size: 24, Font: "DejaVu Sans", Color: "#171717", Align: "center",
						Fill: true, FillShape: "speech",
					},
					Text:    "Giữ đèn hải đăng sáng nhé!",
					Cleanup: true,
					Script:  &domain.ScriptFields{Speaker: "Minh", Status: "translated", Notes: "Mở đầu", Source: "灯台の明かりを守って！"},
				},
				{
					ID:         "22222222-2222-4222-8222-000000000002",
					ExchangeID: "22222222-2222-4222-8222-000000000002",
					Rect:       domain.Rect{X: 0.10, Y: 0.58, W: 0.34, H: 0.14},
					Style: domain.Style{
						Size: 20, Font: "DejaVu Sans", Color: "#171717", Align: "center",
						Fill: true, FillShape: "rounded",
					},
					Text:    "Bão sắp đổ bộ rồi...",
					Cleanup: false,
					Script:  &domain.ScriptFields{Speaker: "Lan", Status: "draft", Notes: "", Source: "嵐が近づいている…"},
				},
			},
			Unplaced: []domain.UnplacedLine{},
		},
		{
			ID:         "11111111-1111-4111-8111-000000000002",
			ExchangeID: "11111111-1111-4111-8111-000000000002",
			Name:       "sample-02.png",
			Type:       "image/png",
			Size:       int64(len(p2Bytes)),
			Width:      900,
			Height:     1280,
			ImageBytes: p2Bytes,
			Boxes: []domain.Box{
				{
					ID:         "22222222-2222-4222-8222-000000000003",
					ExchangeID: "22222222-2222-4222-8222-000000000003",
					Rect:       domain.Rect{X: 0.25, Y: 0.12, W: 0.45, H: 0.15},
					Style: domain.Style{
						Size: 26, Font: "DejaVu Sans", Color: "#171717", Align: "center",
						Bold: true, Fill: true, FillShape: "shout",
					},
					Text:    "CHỜ ĐÃ! Hẹn gặp ở Hải đăng!",
					Cleanup: true,
					Script:  &domain.ScriptFields{Speaker: "Minh", Status: "translated", Notes: "Cao trào", Source: "待って！灯台で会おう！"},
				},
			},
			Unplaced: []domain.UnplacedLine{},
		},
	}
	p.CurrentPage = 0
	p.Settings["translation-glossary"] = "灯台 = Hải đăng\nLighthouse = Hải đăng"
	return p
}
