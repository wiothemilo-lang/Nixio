package render

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	_ "image/jpeg"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"unicode"

	"github.com/go-text/typesetting/segmenter"
	"golang.org/x/image/font"
	"golang.org/x/image/font/gofont/gobold"
	"golang.org/x/image/font/gofont/goregular"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/math/fixed"
	"golang.org/x/image/vector"
	_ "golang.org/x/image/webp"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

var (
	ErrUnsupportedRenderFeature = errors.New("UNSUPPORTED_RENDER_FEATURE")
	ErrEmptyPageImage           = errors.New("EMPTY_PAGE_IMAGE")
	ErrImageLimit               = errors.New("IMAGE_LIMIT")
)

// RenderOptions configures shared scene compositing for preview and export.
// Export paths ALWAYS set IncludeSelection=false so UI overlays never leak into output.
type RenderOptions struct {
	SourceOnly        bool
	CompareOriginal   bool
	SplitRatio        float64
	StrictUnsupported bool
	ExtraFontPaths    []string
}

// SceneBox is the resolved pixel-space representation of one dialogue box shared by preview and export.
type SceneBox struct {
	ID       string
	Rect     image.Rectangle
	Box      domain.Box
	Lines    []string
	Opacity  float64
	FontUsed string
	Fallback bool
	Overflow bool
}

// PageScene is the deterministic layout snapshot derived from a domain.Page.
type PageScene struct {
	Width          int
	Height         int
	RetouchVisible bool
	RetouchOpacity float64
	TextVisible    bool
	TextOpacity    float64
	Boxes          []SceneBox
	Unsupported    []string
}

type fontBank struct {
	mu           sync.Mutex
	regular      *opentype.Font
	bold         *opentype.Font
	regularName  string
	boldName     string
	cjk          *opentype.Font
	cjkSearched  bool
	knownFonts   map[string]bool
	loadedByPath map[string]*opentype.Font
}

var defaultFonts = &fontBank{
	loadedByPath: make(map[string]*opentype.Font),
	knownFonts:   make(map[string]bool),
}

// fontPathEnv names extra font files/directories (path-list) for hosts whose font folder
// is not in the built-in candidate list, such as isolated test roots.
const fontPathEnv = "NIXIO_FONT_PATHS"

// isBoldFontPath reports whether the file name marks a bold face.
func isBoldFontPath(path string) bool {
	return strings.Contains(strings.ToLower(filepath.Base(path)), "bold")
}

// envFontPaths resolves NIXIO_FONT_PATHS entries. Files are kept in order; directories are
// scanned one level deep for .ttf/.otf/.ttc files sorted by name.
func envFontPaths() []string {
	raw := strings.TrimSpace(os.Getenv(fontPathEnv))
	if raw == "" {
		return nil
	}
	var out []string
	for _, entry := range filepath.SplitList(raw) {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		info, err := os.Stat(entry)
		if err != nil {
			continue
		}
		if !info.IsDir() {
			out = append(out, entry)
			continue
		}
		entries, err := os.ReadDir(entry)
		if err != nil {
			continue
		}
		var dirFonts []string
		for _, de := range entries {
			if de.IsDir() {
				continue
			}
			switch strings.ToLower(filepath.Ext(de.Name())) {
			case ".ttf", ".otf", ".ttc":
				dirFonts = append(dirFonts, filepath.Join(entry, de.Name()))
			}
		}
		sort.Strings(dirFonts)
		out = append(out, dirFonts...)
	}
	return out
}

func (fb *fontBank) ensureLoaded(extra []string) {
	fb.mu.Lock()
	defer fb.mu.Unlock()
	if fb.regular != nil && len(extra) == 0 {
		return
	}
	tryLoad := func(paths []string) (*opentype.Font, string) {
		for _, p := range paths {
			if f, ok := fb.loadedByPath[p]; ok {
				return f, p
			}
			data, err := os.ReadFile(p)
			if err != nil {
				continue
			}
			if f, err := opentype.Parse(data); err == nil {
				fb.loadedByPath[p] = f
				return f, p
			}
			if col, err := opentype.ParseCollection(data); err == nil && col.NumFonts() > 0 {
				if f, err := col.Font(0); err == nil {
					fb.loadedByPath[p] = f
					return f, p
				}
			}
		}
		return nil, ""
	}
	// Avoid rescanning font directories on every face lookup once both faces are loaded.
	var envFonts []string
	if fb.regular == nil || fb.bold == nil {
		envFonts = envFontPaths()
	}
	if fb.regular == nil {
		regCandidates := append([]string{}, extra...)
		// Regular env fonts win over bold ones; a bold-only env still serves as fallback.
		for _, p := range envFonts {
			if !isBoldFontPath(p) {
				regCandidates = append(regCandidates, p)
			}
		}
		for _, p := range envFonts {
			if isBoldFontPath(p) {
				regCandidates = append(regCandidates, p)
			}
		}
		regCandidates = append(regCandidates,
			"/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
			"/usr/share/fonts/TTF/DejaVuSans.ttf",
			"/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
			"/System/Library/Fonts/Supplemental/Arial.ttf",
			`C:\Windows\Fonts\segoeui.ttf`,
			`C:\Windows\Fonts\arial.ttf`,
		)
		if f, name := tryLoad(regCandidates); f != nil {
			fb.regular = f
			fb.regularName = name
			fb.knownFonts["dejavu sans"] = true
			fb.knownFonts["arial"] = true
			fb.knownFonts["segoe ui"] = true
		} else {
			fb.regular, _ = opentype.Parse(goregular.TTF)
			fb.regularName = "Go Regular"
		}
		fb.knownFonts["go regular"] = true
	}
	if fb.bold == nil {
		var boldCandidates []string
		for _, p := range envFonts {
			if isBoldFontPath(p) {
				boldCandidates = append(boldCandidates, p)
			}
		}
		boldCandidates = append(boldCandidates,
			"/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
			"/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
			"/System/Library/Fonts/Supplemental/Arial Bold.ttf",
			`C:\Windows\Fonts\segoeuib.ttf`,
			`C:\Windows\Fonts\arialbd.ttf`,
		)
		if f, name := tryLoad(boldCandidates); f != nil {
			fb.bold = f
			fb.boldName = name
		} else {
			fb.bold, _ = opentype.Parse(gobold.TTF)
			fb.boldName = "Go Bold"
		}
	}
}

func (fb *fontBank) loadCJK() *opentype.Font {
	fb.mu.Lock()
	defer fb.mu.Unlock()
	if fb.cjkSearched {
		return fb.cjk
	}
	fb.cjkSearched = true
	cjkPaths := []string{
		"/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
		"/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
		"/usr/share/fonts/truetype/noto/NotoSansJP-Regular.ttf",
		"/System/Library/Fonts/Hiragino Sans GB.ttc",
		`C:\Windows\Fonts\YuGothR.ttc`,
		`C:\Windows\Fonts\meiryo.ttc`,
	}
	for _, p := range cjkPaths {
		data, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		if f, err := opentype.Parse(data); err == nil {
			fb.cjk = f
			return f
		}
		if col, err := opentype.ParseCollection(data); err == nil && col.NumFonts() > 0 {
			if f, err := col.Font(0); err == nil {
				fb.cjk = f
				return f
			}
		}
	}
	return nil
}

// KnownFontSet returns the normalized lowercase set of fonts currently available for rendering.
func KnownFontSet() map[string]bool {
	defaultFonts.ensureLoaded(nil)
	defaultFonts.mu.Lock()
	defer defaultFonts.mu.Unlock()
	out := make(map[string]bool, len(defaultFonts.knownFonts))
	for k, v := range defaultFonts.knownFonts {
		out[k] = v
	}
	return out
}

func containsCJK(s string) bool {
	for _, r := range s {
		if unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul) {
			return true
		}
	}
	return false
}

func (fb *fontBank) faceFor(bx domain.Box, extra []string) (font.Face, string, bool) {
	fb.ensureLoaded(extra)
	chosen := fb.regular
	name := fb.regularName
	if bx.Bold && fb.bold != nil {
		chosen = fb.bold
		name = fb.boldName
	}
	if containsCJK(bx.Text) {
		if cjk := fb.loadCJK(); cjk != nil {
			chosen = cjk
			name = "CJK"
		}
	}
	size := bx.Size
	if size < 8 {
		size = 8
	}
	face, err := opentype.NewFace(chosen, &opentype.FaceOptions{
		Size:    size,
		DPI:     72,
		Hinting: font.HintingFull,
	})
	if err != nil {
		// Fallback to embedded Go font if system face fails to instantiate
		fallback, _ := opentype.Parse(goregular.TTF)
		face, _ = opentype.NewFace(fallback, &opentype.FaceOptions{
			Size:    size,
			DPI:     72,
			Hinting: font.HintingFull,
		})
		return face, "Go Regular", true
	}
	reqLower := strings.ToLower(strings.TrimSpace(bx.Font))
	isFallback := reqLower != "" && !strings.Contains(strings.ToLower(name), reqLower) &&
		reqLower != "dejavu sans" && reqLower != "arial" && reqLower != "go regular"
	return face, name, isFallback
}

// ParseHexColor converts "#RRGGBB" into color.NRGBA with the given alpha.
func ParseHexColor(hexStr string, alpha uint8) color.NRGBA {
	if len(hexStr) != 7 || hexStr[0] != '#' {
		return color.NRGBA{R: 23, G: 23, B: 23, A: alpha}
	}
	hexNibble := func(c byte) uint8 {
		switch {
		case c >= '0' && c <= '9':
			return c - '0'
		case c >= 'a' && c <= 'f':
			return c - 'a' + 10
		case c >= 'A' && c <= 'F':
			return c - 'A' + 10
		default:
			return 0
		}
	}
	return color.NRGBA{
		R: (hexNibble(hexStr[1]) << 4) | hexNibble(hexStr[2]),
		G: (hexNibble(hexStr[3]) << 4) | hexNibble(hexStr[4]),
		B: (hexNibble(hexStr[5]) << 4) | hexNibble(hexStr[6]),
		A: alpha,
	}
}

func effectiveLayerState(page *domain.Page, kind domain.LayerKind) (visible bool, opacity float64) {
	for _, l := range domain.EffectiveLayers(page) {
		if l.Kind == kind && l.Visible && l.Opacity > 0 {
			return true, l.Opacity
		}
	}
	return false, 0
}

// WrapTextLines breaks dialogue text into pixel-accurate lines for a given font.Face and max width.
func WrapTextLines(text string, face font.Face, maxWidthPx int) []string {
	if text == "" {
		return nil
	}
	maxWidthPx = max(8, maxWidthPx)
	measure := func(s string) int {
		if face == nil {
			return len([]rune(s)) * 8
		}
		return font.MeasureString(face, s).Ceil()
	}
	var out []string
	for _, para := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		var seg segmenter.Segmenter
		seg.Init([]rune(para))
		it := seg.LineIterator()
		cur := ""
		for it.Next() {
			word := string(it.Line().Text)
			if cur != "" && measure(cur+word) > maxWidthPx {
				out = append(out, cur)
				cur = ""
			}
			if measure(word) <= maxWidthPx {
				cur += word
				continue
			}
			for _, cluster := range clusters(word) {
				if cur != "" && measure(cur+cluster) > maxWidthPx {
					out = append(out, cur)
					cur = ""
				}
				cur += cluster
			}
		}
		out = append(out, cur)
	}
	return out
}

func clusters(text string) []string {
	var seg segmenter.Segmenter
	seg.Init([]rune(text))
	it := seg.GraphemeIterator()
	var out []string
	for it.Next() {
		out = append(out, string(it.Grapheme().Text))
	}
	return out
}

func verticalColumns(text string, bh int, bx domain.Box) []string {
	if text == "" {
		return nil
	}
	step := max(1, int(math.Round(bx.Size*1.08)))
	capacity := max(1, int(float64(bh)*domain.BalloonTextScale(bx.FillShape))/step)
	var out []string
	for _, para := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		g := clusters(para)
		for len(g) > capacity {
			out = append(out, strings.Join(g[:capacity], ""))
			g = g[capacity:]
		}
		out = append(out, strings.Join(g, ""))
	}
	return out
}

// BuildPageScene resolves page dimensions, effective layers, unsupported features, and wrapped box geometry.
func BuildPageScene(page *domain.Page, opts RenderOptions) (PageScene, error) {
	if page == nil {
		return PageScene{}, ErrEmptyPageImage
	}
	w, h := page.Width, page.Height
	if (w <= 0 || h <= 0) && len(page.ImageBytes) > 0 {
		cfg, _, err := image.DecodeConfig(bytes.NewReader(page.ImageBytes))
		if err != nil {
			return PageScene{}, fmt.Errorf("decode page config: %w", err)
		}
		w, h = cfg.Width, cfg.Height
	}
	if w <= 0 || h <= 0 {
		return PageScene{}, ErrEmptyPageImage
	}

	retVis, retOp := effectiveLayerState(page, domain.LayerRetouch)
	txtVis, txtOp := effectiveLayerState(page, domain.LayerText)

	scene := PageScene{
		Width:          w,
		Height:         h,
		RetouchVisible: retVis,
		RetouchOpacity: retOp,
		TextVisible:    txtVis,
		TextOpacity:    txtOp,
	}

	if retVis {
		for _, rs := range page.RetouchStrokes {
			if rs.Hidden {
				continue
			}
			if rs.Mode == "clone" {
				scene.Unsupported = append(scene.Unsupported, "retouch.clone")
			}
		}
	}

	if txtVis {
		for _, bx := range page.Boxes {
			if bx.Warp != "" && bx.Warp != "none" {
				scene.Unsupported = append(scene.Unsupported, "box.warp."+bx.Warp)
			}
			x0 := int(math.Round(bx.X * float64(w)))
			y0 := int(math.Round(bx.Y * float64(h)))
			bw := int(math.Round(bx.W * float64(w)))
			bh := int(math.Round(bx.H * float64(h)))
			if bw < 2 || bh < 2 {
				continue
			}
			displayText := bx.Text
			if bx.Uppercase {
				displayText = strings.ToUpper(displayText)
			}
			face, fontUsed, fb := defaultFonts.faceFor(bx, opts.ExtraFontPaths)
			padX := int(float64(bw) * (1.0 - domain.BalloonTextScale(bx.FillShape)) * 0.5)
			if padX < 4 {
				padX = 4
			}
			maxW := bw - padX*2
			if maxW < 8 {
				maxW = bw
			}
			var lines []string
			if bx.Vertical {
				lines = verticalColumns(displayText, bh, bx)
			} else {
				lines = WrapTextLines(displayText, face, maxW)
			}
			overflow := face == nil || overflows(bx, face, lines, bw, bh)
			if face != nil {
				_ = face.Close()
			}
			id := bx.ExchangeID
			if id == "" {
				id = bx.ID
			}
			scene.Boxes = append(scene.Boxes, SceneBox{
				ID:       id,
				Rect:     image.Rect(x0, y0, x0+bw, y0+bh),
				Box:      bx,
				Lines:    lines,
				Opacity:  txtOp,
				FontUsed: fontUsed,
				Fallback: fb, Overflow: overflow,
			})
		}
	}

	if opts.StrictUnsupported && len(scene.Unsupported) > 0 {
		return scene, fmt.Errorf("%w: %s", ErrUnsupportedRenderFeature, strings.Join(scene.Unsupported, ", "))
	}
	return scene, nil
}

// RenderPageImage composites the base scan, visible retouch strokes, balloon shapes, tails, and shaped lettering
// at exact native page resolution without any UI camera, selection, or overlay chrome.
func RenderPageImage(page *domain.Page, opts RenderOptions) (*image.NRGBA, error) {
	return RenderPageImageContext(context.Background(), page, opts)
}

// RenderPageImageContext keeps the canonical scene and dimensions. Cancellation
// is cooperative at input reads, layer boundaries, strokes, boxes and scanlines.
func RenderPageImageContext(ctx context.Context, page *domain.Page, opts RenderOptions) (*image.NRGBA, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if page == nil || len(page.ImageBytes) == 0 {
		return nil, ErrEmptyPageImage
	}
	cfg, format, err := image.DecodeConfig(rasterReader{ctx, bytes.NewReader(page.ImageBytes)})
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, err
	}
	if !domain.ValidRasterFrame(format, page.ImageBytes, cfg.Width, cfg.Height) {
		return nil, ErrImageLimit
	}
	src, _, err := image.Decode(rasterReader{ctx, bytes.NewReader(page.ImageBytes)})
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, fmt.Errorf("decode base image: %w", err)
	}
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if w != cfg.Width || h != cfg.Height {
		return nil, ErrImageLimit
	}

	// The decoder just allocated these pixels for this call. Reuse them when
	// alpha is already straight (or entirely opaque); never edit compressed COW data.
	dst, ok := src.(*image.NRGBA)
	if !ok || b.Min != (image.Point{}) {
		if rgba, ok := src.(*image.RGBA); ok && b.Min == (image.Point{}) && rgba.Opaque() {
			dst = &image.NRGBA{Pix: rgba.Pix, Stride: rgba.Stride, Rect: b}
		} else {
			dst = image.NewNRGBA(image.Rect(0, 0, w, h))
			draw.Draw(dst, dst.Bounds(), src, b.Min, draw.Src)
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if opts.SourceOnly {
		return dst, nil
	}

	pageCopy := *page
	pageCopy.Width = w
	pageCopy.Height = h
	scene, err := BuildPageScene(&pageCopy, opts)
	if err != nil {
		return nil, err
	}

	clipRect := dst.Bounds()
	if opts.CompareOriginal {
		ratio := opts.SplitRatio
		if ratio <= 0 || ratio >= 1 {
			ratio = 0.5
		}
		splitX := int(math.Round(float64(w) * ratio))
		clipRect = image.Rect(splitX, 0, w, h)
	}

	// 1. Retouch layer strokes
	if scene.RetouchVisible && len(page.RetouchStrokes) > 0 {
		retouchBuf := image.NewNRGBA(image.Rect(0, 0, w, h))
		for _, rs := range page.RetouchStrokes {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if rs.Hidden || len(rs.Points) == 0 {
				continue
			}
			if err := paintStrokeContext(ctx, retouchBuf, rs); err != nil {
				return nil, err
			}
		}
		if err := blendOverClipped(ctx, dst, retouchBuf, clipRect, scene.RetouchOpacity); err != nil {
			return nil, err
		}
	}

	// 2. Text & balloon layer
	if scene.TextVisible && len(scene.Boxes) > 0 {
		textLayer := image.NewNRGBA(image.Rect(0, 0, w, h))
		for _, sb := range scene.Boxes {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if err := renderBoxOnto(ctx, textLayer, sb, opts.ExtraFontPaths); err != nil {
				return nil, err
			}
		}
		if err := blendOverClipped(ctx, dst, textLayer, clipRect, scene.TextOpacity); err != nil {
			return nil, err
		}
	}

	return dst, nil
}

type rasterReader struct {
	ctx context.Context
	r   *bytes.Reader
}

func (r rasterReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p[:min(len(p), 32<<10)])
}

// CompositePagePNG renders a page to native-resolution RGBA and encodes it as verified PNG bytes.
// JPEG or other supported input scans are cleanly re-encoded as genuine PNG artifacts.
func CompositePagePNG(page *domain.Page, opts RenderOptions) ([]byte, error) {
	img, err := RenderPageImage(page, opts)
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func renderBoxOnto(ctx context.Context, dst *image.NRGBA, sb SceneBox, extraFonts []string) error {
	bx := sb.Box
	r := sb.Rect
	bw, bh := r.Dx(), r.Dy()
	if bw < 2 || bh < 2 {
		return nil
	}

	// Render into a padded local buffer so tails, strokes, and rotation never clip awkwardly.
	pad := int(math.Max(24, math.Max(float64(bw), float64(bh))*0.65))
	localW := bw + pad*2
	localH := bh + pad*2
	if localH <= 0 || localW <= 0 || localW > 32000000/localH {
		return errors.New("BOX_RENDER_LIMIT")
	}
	local := image.NewNRGBA(image.Rect(0, 0, localW, localH))
	localRect := image.Rect(pad, pad, pad+bw, pad+bh)

	// Balloon fill + tail + outline
	if bx.Fill {
		fillHex := bx.FillColor
		if fillHex == "" {
			fillHex = domain.DefaultFillColor
		}
		fillCol := ParseHexColor(fillHex, 255)
		inkCol := color.NRGBA{R: 23, G: 23, B: 23, A: 255}
		borderW := domain.BalloonBorderWidth(float64(bw), float64(bh))

		if domain.HasBalloonTail(bx.FillShape) {
			drawBalloonTail(local, localRect, bx, fillCol, inkCol, borderW)
		}
		drawBoxFillShape(local, localRect, bx.FillShape, fillCol, inkCol, borderW)
	}

	// Shaped text (horizontal or vertical CJK)
	if len(sb.Lines) > 0 {
		face, _, _ := defaultFonts.faceFor(bx, extraFonts)
		if face != nil {
			drawBoxText(local, localRect, bx, sb.Lines, face)
			_ = face.Close()
		}
	}

	// Optional box rotation around box center
	if math.Abs(bx.Rotation) > 0.01 {
		rad := bx.Rotation * math.Pi / 180.0
		rotated, err := rotateNRGBA(ctx, local, rad)
		if err != nil {
			return err
		}
		ox := r.Min.X - pad
		oy := r.Min.Y - pad
		return blendBufferAt(ctx, dst, rotated, ox, oy)
	}

	return blendBufferAt(ctx, dst, local, r.Min.X-pad, r.Min.Y-pad)
}

func drawBalloonTail(dst *image.NRGBA, r image.Rectangle, bx domain.Box, fillCol, inkCol color.NRGBA, borderW float64) {
	bw, bh := float64(r.Dx()), float64(r.Dy())
	cx := float64(r.Min.X) + bw/2
	cy := float64(r.Min.Y) + bh/2
	tip := domain.TailPoint(bx.FillShape, bx.TailX, bx.TailY, bw, bh)
	tx, ty := cx+tip.X, cy+tip.Y

	if domain.BalloonShape(bx.FillShape) == domain.ShapeThought {
		// Thought balloon trailing circles toward tip
		for i, frac := range []float64{0.58, 0.78, 0.94} {
			px := cx + (tx-cx)*frac
			py := cy + (ty-cy)*frac
			rad := math.Max(3, math.Min(bw, bh)*0.075*float64(3-i)/3.0)
			fillCircle(dst, px, py, rad+borderW*0.7, inkCol)
			fillCircle(dst, px, py, rad, fillCol)
		}
		return
	}

	// Speech tail triangle
	baseHalf := math.Max(4, bw*0.09)
	p1 := [2]float32{float32(cx - baseHalf), float32(cy + bh*0.28)}
	p2 := [2]float32{float32(tx), float32(ty)}
	p3 := [2]float32{float32(cx + baseHalf), float32(cy + bh*0.28)}
	fillPolygon(dst, [][2]float32{p1, p2, p3}, fillCol)
	strokePolygon(dst, [][2]float32{p1, p2, p3}, borderW, inkCol)
}

func drawBoxFillShape(dst *image.NRGBA, r image.Rectangle, shapeStr string, fillCol, inkCol color.NRGBA, borderW float64) {
	bw, bh := float64(r.Dx()), float64(r.Dy())
	cx := float64(r.Min.X) + bw/2
	cy := float64(r.Min.Y) + bh/2
	rx, ry := bw/2, bh/2

	switch domain.BalloonShape(shapeStr) {
	case domain.ShapeEllipse, domain.ShapeSpeech, domain.ShapeThought:
		pts := ellipsePolygon(cx, cy, rx, ry, 48)
		fillPolygon(dst, pts, fillCol)
		if domain.IsBalloonShape(shapeStr) {
			strokePolygon(dst, pts, borderW, inkCol)
		}
	case domain.ShapeRounded:
		rad := math.Min(bw, bh) * 0.2
		pts := roundedRectPolygon(float64(r.Min.X), float64(r.Min.Y), bw, bh, rad)
		fillPolygon(dst, pts, fillCol)
	case domain.ShapeShout:
		pts := shoutStarPolygon(cx, cy, rx, ry, 16)
		fillPolygon(dst, pts, fillCol)
		strokePolygon(dst, pts, borderW, inkCol)
	default:
		draw.Draw(dst, r, &image.Uniform{C: fillCol}, image.Point{}, draw.Over)
	}
}

func drawBoxText(dst *image.NRGBA, r image.Rectangle, bx domain.Box, lines []string, face font.Face) {
	bw, bh := r.Dx(), r.Dy()
	padX := int(float64(bw) * (1.0 - domain.BalloonTextScale(bx.FillShape)) * 0.5)
	if padX < 4 {
		padX = 4
	}
	metrics := face.Metrics()
	ascent := metrics.Ascent.Ceil()
	lineH := lineAdvance(bx, face)
	textCol := ParseHexColor(bx.Color, 255)
	strokeCol := ParseHexColor(bx.StrokeColor, 255)
	shadowCol := ParseHexColor(bx.ShadowColor, 180)

	if bx.Vertical {
		// Vertical CJK column flow (right-to-left columns)
		fullText := strings.Join(lines, "\n")
		cols := strings.Split(fullText, "\n")
		colW := int(math.Round(math.Max(bx.Size, 10) * 1.15))
		totalW := len(cols) * colW
		startX := r.Min.X + (bw+totalW)/2 - colW
		for ci, colStr := range cols {
			runes := clusters(colStr)
			stepY := int(math.Round(bx.Size * 1.08))
			totalH := len(runes) * stepY
			startY := r.Min.Y + (bh-totalH)/2 + ascent
			x := startX - ci*colW
			for ri, ch := range runes {
				s := ch
				adv := font.MeasureString(face, s).Ceil()
				dx := x + (colW-adv)/2
				dy := startY + ri*stepY
				drawStyledString(dst, face, s, dx, dy, textCol, bx.StrokeWidth, strokeCol, bx.ShadowBlur, shadowCol)
			}
		}
		return
	}

	totalH := len(lines) * lineH
	startY := r.Min.Y + (bh-totalH)/2 + ascent
	for i, ln := range lines {
		if ln == "" {
			continue
		}
		lineW := font.MeasureString(face, ln).Ceil()
		var x int
		switch bx.Align {
		case "left":
			x = r.Min.X + padX
		case "right":
			x = r.Max.X - padX - lineW
		default:
			x = r.Min.X + (bw-lineW)/2
		}
		y := startY + i*lineH
		drawStyledString(dst, face, ln, x, y, textCol, bx.StrokeWidth, strokeCol, bx.ShadowBlur, shadowCol)
	}
}

func drawStyledString(dst *image.NRGBA, face font.Face, s string, x, y int, col color.NRGBA, strokeW float64, strokeCol color.NRGBA, shadowBlur float64, shadowCol color.NRGBA) {
	if shadowBlur > 0 {
		off := int(math.Max(1, math.Round(shadowBlur/3.0)))
		d := &font.Drawer{Dst: dst, Src: image.NewUniform(shadowCol), Face: face, Dot: fixed.P(x+off, y+off)}
		d.DrawString(s)
	}
	if strokeW > 0 {
		rad := int(math.Max(1, math.Round(strokeW/2.0)))
		sd := &font.Drawer{Dst: dst, Src: image.NewUniform(strokeCol), Face: face}
		for dy := -rad; dy <= rad; dy++ {
			for dx := -rad; dx <= rad; dx++ {
				if dx*dx+dy*dy <= rad*rad && (dx != 0 || dy != 0) {
					sd.Dot = fixed.P(x+dx, y+dy)
					sd.DrawString(s)
				}
			}
		}
	}
	d := &font.Drawer{Dst: dst, Src: image.NewUniform(col), Face: face, Dot: fixed.P(x, y)}
	d.DrawString(s)
}

func ellipsePolygon(cx, cy, rx, ry float64, segs int) [][2]float32 {
	pts := make([][2]float32, segs)
	for i := 0; i < segs; i++ {
		ang := float64(i) * 2 * math.Pi / float64(segs)
		pts[i] = [2]float32{float32(cx + rx*math.Cos(ang)), float32(cy + ry*math.Sin(ang))}
	}
	return pts
}

func roundedRectPolygon(x, y, w, h, rad float64) [][2]float32 {
	if rad > w/2 {
		rad = w / 2
	}
	if rad > h/2 {
		rad = h / 2
	}
	const cornerSegs = 6
	var pts [][2]float32
	corners := [][3]float64{
		{x + w - rad, y + rad, -math.Pi / 2},
		{x + w - rad, y + h - rad, 0},
		{x + rad, y + h - rad, math.Pi / 2},
		{x + rad, y + rad, math.Pi},
	}
	for _, c := range corners {
		for i := 0; i <= cornerSegs; i++ {
			ang := c[2] + (math.Pi/2)*float64(i)/float64(cornerSegs)
			pts = append(pts, [2]float32{float32(c[0] + rad*math.Cos(ang)), float32(c[1] + rad*math.Sin(ang))})
		}
	}
	return pts
}

func shoutStarPolygon(cx, cy, rx, ry float64, spikes int) [][2]float32 {
	pts := make([][2]float32, spikes*2)
	for i := 0; i < spikes*2; i++ {
		ang := float64(i) * math.Pi / float64(spikes)
		mul := 1.0
		if i%2 == 1 {
			mul = 0.78
		}
		pts[i] = [2]float32{float32(cx + rx*mul*math.Cos(ang)), float32(cy + ry*mul*math.Sin(ang))}
	}
	return pts
}

func fillPolygon(dst *image.NRGBA, pts [][2]float32, col color.NRGBA) {
	if len(pts) < 3 {
		return
	}
	b := dst.Bounds()
	var z vector.Rasterizer
	z.Reset(b.Dx(), b.Dy())
	z.MoveTo(pts[0][0], pts[0][1])
	for i := 1; i < len(pts); i++ {
		z.LineTo(pts[i][0], pts[i][1])
	}
	z.ClosePath()
	z.Draw(dst, b, image.NewUniform(col), image.Point{})
}

func strokePolygon(dst *image.NRGBA, pts [][2]float32, width float64, col color.NRGBA) {
	if len(pts) < 2 || width <= 0 {
		return
	}
	b := dst.Bounds()
	var z vector.Rasterizer
	z.Reset(b.Dx(), b.Dy())
	half := float32(math.Max(0.75, width/2.0))
	for i := 0; i < len(pts); i++ {
		a := pts[i]
		p := pts[(i+1)%len(pts)]
		dx := p[0] - a[0]
		dy := p[1] - a[1]
		dist := float32(math.Hypot(float64(dx), float64(dy)))
		if dist < 0.001 {
			continue
		}
		nx := -dy / dist * half
		ny := dx / dist * half
		z.MoveTo(a[0]+nx, a[1]+ny)
		z.LineTo(p[0]+nx, p[1]+ny)
		z.LineTo(p[0]-nx, p[1]-ny)
		z.LineTo(a[0]-nx, a[1]-ny)
		z.ClosePath()
	}
	z.Draw(dst, b, image.NewUniform(col), image.Point{})
}

func fillCircle(dst *image.NRGBA, cx, cy, r float64, col color.NRGBA) {
	pts := ellipsePolygon(cx, cy, r, r, 24)
	fillPolygon(dst, pts, col)
}

func eraseCircle(dst *image.NRGBA, cx, cy, r float64) {
	b := dst.Bounds()
	x0 := maxInt(b.Min.X, int(math.Floor(cx-r)))
	y0 := maxInt(b.Min.Y, int(math.Floor(cy-r)))
	x1 := minInt(b.Max.X, int(math.Ceil(cx+r)))
	y1 := minInt(b.Max.Y, int(math.Ceil(cy+r)))
	r2 := r * r
	for y := y0; y < y1; y++ {
		dy := float64(y) + 0.5 - cy
		for x := x0; x < x1; x++ {
			dx := float64(x) + 0.5 - cx
			if dx*dx+dy*dy <= r2 {
				dst.SetNRGBA(x, y, color.NRGBA{})
			}
		}
	}
}

func rotateNRGBA(ctx context.Context, src *image.NRGBA, rad float64) (*image.NRGBA, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	out := image.NewNRGBA(image.Rect(0, 0, w, h))
	cx, cy := float64(w)/2.0, float64(h)/2.0
	cosA, sinA := math.Cos(-rad), math.Sin(-rad)
	for y := 0; y < h; y++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		dy := float64(y) - cy
		for x := 0; x < w; x++ {
			dx := float64(x) - cx
			sx := int(math.Round(dx*cosA - dy*sinA + cx))
			sy := int(math.Round(dx*sinA + dy*cosA + cy))
			if sx >= 0 && sx < w && sy >= 0 && sy < h {
				out.SetNRGBA(x, y, src.NRGBAAt(sx, sy))
			}
		}
	}
	return out, nil
}

func blendBufferAt(ctx context.Context, dst, src *image.NRGBA, ox, oy int) error {
	sb := src.Bounds()
	db := dst.Bounds()
	for y := 0; y < sb.Dy(); y++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		dy := oy + y
		if dy < db.Min.Y || dy >= db.Max.Y {
			continue
		}
		for x := 0; x < sb.Dx(); x++ {
			dx := ox + x
			if dx < db.Min.X || dx >= db.Max.X {
				continue
			}
			sc := src.NRGBAAt(sb.Min.X+x, sb.Min.Y+y)
			if sc.A == 0 {
				continue
			}
			dc := dst.NRGBAAt(dx, dy)
			dst.SetNRGBA(dx, dy, overNRGBA(dc, sc))
		}
	}
	return ctx.Err()
}

func blendOverClipped(ctx context.Context, dst, src *image.NRGBA, clipRect image.Rectangle, opacity float64) error {
	if opacity <= 0 {
		return ctx.Err()
	}
	if opacity > 1 {
		opacity = 1
	}
	inter := dst.Bounds().Intersect(src.Bounds()).Intersect(clipRect)
	for y := inter.Min.Y; y < inter.Max.Y; y++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		for x := inter.Min.X; x < inter.Max.X; x++ {
			sc := src.NRGBAAt(x, y)
			if sc.A == 0 {
				continue
			}
			if opacity < 0.999 {
				sc.A = uint8(math.Round(float64(sc.A) * opacity))
			}
			if sc.A == 0 {
				continue
			}
			dc := dst.NRGBAAt(x, y)
			dst.SetNRGBA(x, y, overNRGBA(dc, sc))
		}
	}
	return ctx.Err()
}

func overNRGBA(dst, src color.NRGBA) color.NRGBA {
	if src.A == 255 {
		return src
	}
	if src.A == 0 {
		return dst
	}
	sa := float64(src.A) / 255.0
	da := float64(dst.A) / 255.0
	outA := sa + da*(1-sa)
	if outA <= 0 {
		return color.NRGBA{}
	}
	blend := func(s, d uint8) uint8 {
		v := (float64(s)*sa + float64(d)*da*(1-sa)) / outA
		if v < 0 {
			return 0
		}
		if v > 255 {
			return 255
		}
		return uint8(math.Round(v))
	}
	return color.NRGBA{
		R: blend(src.R, dst.R),
		G: blend(src.G, dst.G),
		B: blend(src.B, dst.B),
		A: uint8(math.Round(outA * 255)),
	}
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
