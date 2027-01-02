package domain

import (
	"fmt"
	"math"
	"regexp"
	"strings"
)

const fractionEpsilon = 2.220446049250313e-16 // Number.EPSILON in JS IEEE-754

var (
	uuidRegex       = regexp.MustCompile(`^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$`)
	looseUUIDRegex  = regexp.MustCompile(`^[0-9a-fA-F-]{36}$`)
	stampHashRegex  = regexp.MustCompile(`^[0-9a-f]{8,32}$`)
	fontInvalidRe   = regexp.MustCompile(`[\x00-\x1f"\\]`)
	qaReviewStates  = map[string]bool{"open": true, "accepted": true, "fixed": true, "ignored": true, "false-positive": true, "resolved": true}
	validWarps      = map[string]bool{"none": true, "arc": true, "arcDown": true, "wave": true}
	validAligns     = map[string]bool{"left": true, "center": true, "right": true}
	validCleanupMod = map[string]bool{"auto": true, "content-aware": true}
)

func isFraction(v float64) bool {
	return isFinite(v) && v >= 0 && v <= 1
}

func inRange(v, minV, maxV float64) bool {
	return isFinite(v) && v >= minV && v <= maxV
}

func IsUUID(v string) bool {
	return uuidRegex.MatchString(v)
}

// Rect is a normalized rectangle in [0, 1] page coordinates.
type Rect struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
	W float64 `json:"w"`
	H float64 `json:"h"`
}

func ValidateRect(r Rect) (Rect, error) {
	if !isFraction(r.X) || !isFraction(r.Y) || !isFraction(r.W) || !isFraction(r.H) ||
		r.W == 0 || r.H == 0 || r.X+r.W > 1+fractionEpsilon || r.Y+r.H > 1+fractionEpsilon {
		return Rect{}, ErrInvalidProject
	}
	return r, nil
}

// Style holds box typography and balloon background styling.
// Pointer fields distinguish unset from explicit zero values where legacy JSON differs.
type Style struct {
	Size        float64  `json:"size"`
	Font        string   `json:"font"`
	Color       string   `json:"color"`
	Align       string   `json:"align"`
	Rotation    float64  `json:"rotation"`
	Fill        bool     `json:"fill"`
	Bold        bool     `json:"bold,omitempty"`
	Italic      bool     `json:"italic,omitempty"`
	Uppercase   bool     `json:"uppercase,omitempty"`
	Vertical    bool     `json:"vertical,omitempty"`
	BubbleFit   bool     `json:"bubbleFit,omitempty"`
	Warp        string   `json:"warp,omitempty"`
	WarpAmount  *float64 `json:"warpAmount,omitempty"`
	LineHeight  *float64 `json:"lineHeight,omitempty"`
	StrokeWidth float64  `json:"strokeWidth,omitempty"`
	StrokeColor string   `json:"strokeColor,omitempty"`
	ShadowBlur  float64  `json:"shadowBlur,omitempty"`
	ShadowColor string   `json:"shadowColor,omitempty"`
	FillColor   string   `json:"fillColor,omitempty"`
	FillShape   string   `json:"fillShape,omitempty"`
	TailX       *float64 `json:"tailX,omitempty"`
	TailY       *float64 `json:"tailY,omitempty"`
}

// NormalizeStyle validates and canonicalizes style fields identically to src/project.js projectStyle().
func NormalizeStyle(s Style) (Style, error) {
	font := strings.TrimSpace(s.Font)
	if !inRange(s.Size, 8, 400) || font == "" || len([]rune(font)) > 80 || fontInvalidRe.MatchString(s.Font) ||
		!hexColorRegex.MatchString(s.Color) || !validAligns[s.Align] || !inRange(s.Rotation, -180, 180) {
		return Style{}, ErrInvalidProject
	}
	warp := s.Warp
	if warp == "" {
		warp = "none"
	}
	if !validWarps[warp] {
		return Style{}, ErrInvalidProject
	}
	warpAmount := 0.0
	if s.WarpAmount != nil {
		warpAmount = *s.WarpAmount
	}
	if !inRange(warpAmount, -50, 50) {
		return Style{}, ErrInvalidProject
	}
	lineHeight := DefaultLineHeight
	if s.LineHeight != nil {
		lineHeight = *s.LineHeight
	}
	if !inRange(lineHeight, 0.8, 2.2) {
		return Style{}, ErrInvalidProject
	}
	strokeColor := s.StrokeColor
	if strokeColor == "" {
		strokeColor = DefaultStrokeColor
	}
	if !inRange(s.StrokeWidth, 0, 24) || !hexColorRegex.MatchString(strokeColor) {
		return Style{}, ErrInvalidProject
	}
	shadowColor := s.ShadowColor
	if shadowColor == "" {
		shadowColor = DefaultShadowColor
	}
	if !inRange(s.ShadowBlur, 0, 24) || !hexColorRegex.MatchString(shadowColor) {
		return Style{}, ErrInvalidProject
	}
	fillColor := s.FillColor
	if fillColor == "" {
		fillColor = DefaultFillColor
	}
	if !hexColorRegex.MatchString(fillColor) {
		return Style{}, ErrInvalidProject
	}
	fillShape := s.FillShape
	if fillShape == "" {
		fillShape = DefaultFillShape
	}
	if !IsValidFillShape(fillShape) {
		return Style{}, ErrInvalidProject
	}
	if s.TailX != nil && !inRange(*s.TailX, -BalloonTailLimit, BalloonTailLimit) {
		return Style{}, ErrInvalidProject
	}
	if s.TailY != nil && !inRange(*s.TailY, -BalloonTailLimit, BalloonTailLimit) {
		return Style{}, ErrInvalidProject
	}

	out := Style{
		Size:      s.Size,
		Font:      font,
		Color:     s.Color,
		Align:     s.Align,
		Rotation:  s.Rotation,
		Fill:      s.Fill,
		Bold:      s.Bold,
		Italic:    s.Italic,
		Uppercase: s.Uppercase,
		Vertical:  s.Vertical,
		BubbleFit: s.BubbleFit,
	}
	if warp != "none" {
		out.Warp = warp
		wa := warpAmount
		out.WarpAmount = &wa
	}
	if lineHeight != DefaultLineHeight {
		lh := lineHeight
		out.LineHeight = &lh
	}
	if s.StrokeWidth > 0 {
		out.StrokeWidth = s.StrokeWidth
		out.StrokeColor = strokeColor
	}
	if s.ShadowBlur > 0 {
		out.ShadowBlur = s.ShadowBlur
		out.ShadowColor = shadowColor
	}
	if strings.ToLower(fillColor) != DefaultFillColor {
		out.FillColor = fillColor
	}
	if fillShape != DefaultFillShape {
		out.FillShape = fillShape
	}
	if HasBalloonTail(fillShape) {
		t := ResolveTail(fillShape, s.TailX, s.TailY)
		tx, ty := t.TailX, t.TailY
		out.TailX = &tx
		out.TailY = &ty
	}
	return out, nil
}

type WandOptions struct {
	Tolerance  int  `json:"tolerance"`
	Contiguous bool `json:"contiguous"`
	Invert     bool `json:"invert,omitempty"`
}

type CleanupStroke struct {
	Mode   string       `json:"mode"`
	Size   float64      `json:"size"`
	Points []Point2D    `json:"points"`
	Wand   *WandOptions `json:"wand,omitempty"`
}

func ValidateCleanupStroke(s CleanupStroke) (CleanupStroke, error) {
	if (s.Mode != "erase" && s.Mode != "restore") || !inRange(s.Size, 0.00001, 200) || len(s.Points) == 0 {
		return CleanupStroke{}, ErrInvalidProject
	}
	pts := make([]Point2D, len(s.Points))
	for i, p := range s.Points {
		if !isFraction(p.X) || !isFraction(p.Y) {
			return CleanupStroke{}, ErrInvalidProject
		}
		pts[i] = Point2D{X: p.X, Y: p.Y}
	}
	var wand *WandOptions
	if s.Wand != nil {
		if s.Wand.Tolerance < 0 || s.Wand.Tolerance > 255 {
			return CleanupStroke{}, ErrInvalidProject
		}
		w := *s.Wand
		wand = &w
	}
	return CleanupStroke{Mode: s.Mode, Size: s.Size, Points: pts, Wand: wand}, nil
}

type TranslationStamp struct {
	Hash   string      `json:"hash"`
	Source string      `json:"source"`
	Output string      `json:"output"`
	Terms  [][2]string `json:"terms"`
}

func ValidateTranslationStamp(st *TranslationStamp) (*TranslationStamp, error) {
	if st == nil {
		return nil, nil
	}
	if !stampHashRegex.MatchString(st.Hash) || st.Terms == nil {
		return nil, ErrInvalidProject
	}
	terms := make([][2]string, len(st.Terms))
	copy(terms, st.Terms)
	return &TranslationStamp{Hash: st.Hash, Source: st.Source, Output: st.Output, Terms: terms}, nil
}

type ScriptFields struct {
	Speaker string `json:"speaker"`
	Status  string `json:"status"`
	Notes   string `json:"notes"`
	Source  string `json:"source"`
}

func ValidateScriptFields(sf *ScriptFields) (*ScriptFields, error) {
	if sf == nil {
		return nil, nil
	}
	if len([]rune(sf.Speaker)) > 1000 || len([]rune(sf.Status)) > 1000 ||
		len([]rune(sf.Notes)) > 1000 || len([]rune(sf.Source)) > 16000 {
		return nil, ErrInvalidProject
	}
	cp := *sf
	return &cp, nil
}

// Box models a lettering/dialogue box on a page.
type Box struct {
	ID         string        `json:"-"` // Runtime-only ID (persisted as ExchangeID if UUID)
	ExchangeID string        `json:"exchangeId,omitempty"`
	Script     *ScriptFields `json:"script,omitempty"`
	Rect
	Style
	Text             string            `json:"text"`
	Cleanup          bool              `json:"cleanup"`
	CleanupMode      string            `json:"cleanupMode,omitempty"`
	OriginalBox      *Rect             `json:"originalBox,omitempty"`
	CleanupRect      *Rect             `json:"cleanupRect,omitempty"`
	CleanupExpand    int               `json:"cleanupExpand,omitempty"`
	CleanupFeather   int               `json:"cleanupFeather,omitempty"`
	CleanupStrokes   []CleanupStroke   `json:"cleanupStrokes,omitempty"`
	TranslationStamp *TranslationStamp `json:"translationStamp,omitempty"`
}

func ValidateBox(b Box) (Box, error) {
	rect, err := ValidateRect(b.Rect)
	if err != nil {
		return Box{}, err
	}
	style, err := NormalizeStyle(b.Style)
	if err != nil {
		return Box{}, err
	}
	if b.ExchangeID != "" && !IsUUID(b.ExchangeID) {
		return Box{}, ErrInvalidProject
	}
	sf, err := ValidateScriptFields(b.Script)
	if err != nil {
		return Box{}, err
	}
	mode := b.CleanupMode
	if mode == "" {
		mode = "auto"
	}
	if !validCleanupMod[mode] {
		return Box{}, ErrInvalidProject
	}
	if b.CleanupExpand < -CleanupExpandLimit || b.CleanupExpand > CleanupExpandLimit ||
		b.CleanupFeather < 0 || b.CleanupFeather > CleanupFeatherLimit {
		return Box{}, ErrInvalidProject
	}
	var origBox, cleanRect *Rect
	if b.OriginalBox != nil {
		r, err := ValidateRect(*b.OriginalBox)
		if err != nil {
			return Box{}, err
		}
		origBox = &r
	}
	if b.CleanupRect != nil {
		r, err := ValidateRect(*b.CleanupRect)
		if err != nil {
			return Box{}, err
		}
		cleanRect = &r
	}
	var strokes []CleanupStroke
	if b.CleanupStrokes != nil {
		strokes = make([]CleanupStroke, len(b.CleanupStrokes))
		for i, s := range b.CleanupStrokes {
			vs, err := ValidateCleanupStroke(s)
			if err != nil {
				return Box{}, err
			}
			strokes[i] = vs
		}
	}
	stamp, err := ValidateTranslationStamp(b.TranslationStamp)
	if err != nil {
		return Box{}, err
	}
	out := Box{
		ID:               b.ID,
		ExchangeID:       b.ExchangeID,
		Script:           sf,
		Rect:             rect,
		Style:            style,
		Text:             b.Text,
		Cleanup:          b.Cleanup,
		OriginalBox:      origBox,
		CleanupRect:      cleanRect,
		CleanupExpand:    b.CleanupExpand,
		CleanupFeather:   b.CleanupFeather,
		CleanupStrokes:   strokes,
		TranslationStamp: stamp,
	}
	if mode != "auto" {
		out.CleanupMode = mode
	}
	return out, nil
}

type UnplacedLine struct {
	ID         string        `json:"id"`
	Text       string        `json:"text"`
	Source     string        `json:"source,omitempty"`
	Box        *[4]int       `json:"box"`
	ExchangeID string        `json:"exchangeId,omitempty"`
	Script     *ScriptFields `json:"script,omitempty"`
}

func ValidateUnplacedLine(l UnplacedLine) (UnplacedLine, error) {
	if l.ExchangeID != "" && !IsUUID(l.ExchangeID) {
		return UnplacedLine{}, ErrInvalidProject
	}
	if l.Box != nil {
		bx := *l.Box
		for _, v := range bx {
			if v < 0 || v > 1000 {
				return UnplacedLine{}, ErrInvalidProject
			}
		}
		if bx[2] <= bx[0] || bx[3] <= bx[1] {
			return UnplacedLine{}, ErrInvalidProject
		}
	}
	sf, err := ValidateScriptFields(l.Script)
	if err != nil {
		return UnplacedLine{}, err
	}
	out := l
	out.Script = sf
	return out, nil
}

type ContextLine struct {
	Source string `json:"source"`
	Text   string `json:"text"`
}

type TranslationContext struct {
	Signature string        `json:"signature"`
	Lines     []ContextLine `json:"lines"`
}

type TranslationJob struct {
	Kind      string `json:"kind"`
	Signature string `json:"signature"`
	State     string `json:"state"`
	Error     string `json:"error,omitempty"`
}

type ArtworkMeta struct {
	Name string `json:"name"`
	Type string `json:"type"`
	Size int64  `json:"size"`
	// Payload holds raw image bytes in-memory or lazy reference when writing .khungthoai.
	Payload []byte `json:"-"`
}

type ComicPanel struct {
	X       int          `json:"x"`
	Y       int          `json:"y"`
	Width   int          `json:"width"`
	Height  int          `json:"height"`
	PanX    *float64     `json:"panX,omitempty"`
	PanY    *float64     `json:"panY,omitempty"`
	Zoom    *float64     `json:"zoom,omitempty"`
	Artwork *ArtworkMeta `json:"artwork,omitempty"`
}

type ComicLayout struct {
	Width  int          `json:"width"`
	Height int          `json:"height"`
	Panels []ComicPanel `json:"panels"`
}

var allowedComicDimensions = [][2]int{{1200, 1800}, {800, 2400}}

func NormalizeComicLayout(l *ComicLayout) (*ComicLayout, error) {
	if l == nil {
		return nil, nil
	}
	dimOK := false
	for _, d := range allowedComicDimensions {
		if d[0] == l.Width && d[1] == l.Height {
			dimOK = true
			break
		}
	}
	if !dimOK || l.Panels == nil || len(l.Panels) > ComicPanelLimit {
		return nil, ErrInvalidProject
	}
	var totalBytes int64
	panels := make([]ComicPanel, len(l.Panels))
	for i, p := range l.Panels {
		if p.X < 0 || p.Y < 0 || p.Width < 20 || p.Height < 20 || p.X+p.Width > l.Width || p.Y+p.Height > l.Height {
			return nil, ErrInvalidProject
		}
		panX, panY, zoom := 0.5, 0.5, 1.0
		if p.PanX != nil {
			panX = *p.PanX
		}
		if p.PanY != nil {
			panY = *p.PanY
		}
		if p.Zoom != nil {
			zoom = *p.Zoom
		}
		if !inRange(panX, 0, 1) || !inRange(panY, 0, 1) || !inRange(zoom, 1, 4) {
			return nil, ErrInvalidProject
		}
		var art *ArtworkMeta
		if p.Artwork != nil {
			a := *p.Artwork
			if a.Name == "" || len([]rune(a.Name)) > 255 || !SupportedImageMIMEs[a.Type] || a.Size <= 0 || a.Size > ComicArtworkLimit {
				return nil, ErrInvalidProject
			}
			totalBytes += a.Size
			art = &a
		}
		px, py, z := panX, panY, zoom
		panels[i] = ComicPanel{
			X: p.X, Y: p.Y, Width: p.Width, Height: p.Height,
			PanX: &px, PanY: &py, Zoom: &z, Artwork: art,
		}
	}
	if totalBytes > ComicPageArtworkLimit {
		return nil, ErrInvalidProject
	}
	return &ComicLayout{Width: l.Width, Height: l.Height, Panels: panels}, nil
}

// Page represents one manga/webtoon page in a project.
type Page struct {
	ID                 string              `json:"-"`
	ExchangeID         string              `json:"exchangeId,omitempty"`
	Name               string              `json:"name"`
	Type               string              `json:"type"`
	Size               int64               `json:"size"`
	ComicLayout        *ComicLayout        `json:"comicLayout,omitempty"`
	Boxes              []Box               `json:"boxes"`
	Unplaced           []UnplacedLine      `json:"unplaced"`
	RetouchStrokes     []RetouchStroke     `json:"retouchStrokes,omitempty"`
	Layers             []Layer             `json:"layers,omitempty"`
	TranslationContext *TranslationContext `json:"translationContext,omitempty"`
	TranslationJob     *TranslationJob     `json:"translationJob,omitempty"`

	// Runtime asset metadata (never serialized into manifest JSON; stored as trailing binary bytes).
	ImageBytes  []byte `json:"-"`
	ImageOffset int64  `json:"-"`
	Width       int    `json:"-"`
	Height      int    `json:"-"`
}

type TMEntry struct {
	ID             string  `json:"id"`
	Source         string  `json:"source"`
	Target         string  `json:"target"`
	SourceLanguage string  `json:"sourceLanguage"`
	TargetLanguage string  `json:"targetLanguage"`
	GlossaryKey    string  `json:"glossaryKey"`
	Page           string  `json:"page"`
	Style          string  `json:"style"`
	Reviewed       bool    `json:"reviewed"`
	Confidence     float64 `json:"confidence"`
	Hits           int     `json:"hits"`
	CreatedAt      int64   `json:"createdAt"`
	UpdatedAt      int64   `json:"updatedAt"`
}

type TranslationMemory struct {
	Version int       `json:"version"`
	Entries []TMEntry `json:"entries"`
}

type QAReviewEntry struct {
	ID        string `json:"id"`
	State     string `json:"state"`
	Note      string `json:"note"`
	UpdatedAt int64  `json:"updatedAt"`
	BoxStamp  string `json:"boxStamp,omitempty"`
}

type QAReview struct {
	Version int             `json:"version"`
	Entries []QAReviewEntry `json:"entries"`
}

type StyleGuide struct {
	Register string `json:"register,omitempty"`
	Pronouns string `json:"pronouns,omitempty"`
	Quotes   string `json:"quotes,omitempty"`
	Casing   string `json:"casing,omitempty"`
	SFX      string `json:"sfx,omitempty"`
	Notes    string `json:"notes,omitempty"`
}

var styleGuideAllowlist = map[string]map[string]bool{
	"register": {"natural": true, "formal": true, "casual": true, "dramatic": true},
	"quotes":   {"curly": true, "straight": true, "corner": true, "guillemet": true},
	"casing":   {"sentence": true, "title": true},
	"sfx":      {"keep": true, "translate": true, "drop": true},
}

func NormalizeStyleGuide(sg *StyleGuide) (*StyleGuide, error) {
	if sg == nil {
		return nil, nil
	}
	out := &StyleGuide{}
	checkSel := func(field, val string) (string, error) {
		if val == "" {
			return "", nil
		}
		if !styleGuideAllowlist[field][val] {
			return "", ErrInvalidStyleGuide
		}
		return val, nil
	}
	var err error
	if out.Register, err = checkSel("register", sg.Register); err != nil {
		return nil, err
	}
	if out.Quotes, err = checkSel("quotes", sg.Quotes); err != nil {
		return nil, err
	}
	if out.Casing, err = checkSel("casing", sg.Casing); err != nil {
		return nil, err
	}
	if out.SFX, err = checkSel("sfx", sg.SFX); err != nil {
		return nil, err
	}
	out.Pronouns = strings.TrimSpace(sg.Pronouns)
	if len([]rune(out.Pronouns)) > 400 {
		out.Pronouns = string([]rune(out.Pronouns)[:400])
	}
	out.Notes = strings.TrimSpace(sg.Notes)
	if len([]rune(out.Notes)) > 1200 {
		out.Notes = string([]rune(out.Notes)[:1200])
	}
	if out.Register == "" && out.Pronouns == "" && out.Quotes == "" && out.Casing == "" && out.SFX == "" && out.Notes == "" {
		return nil, nil
	}
	return out, nil
}

type Preset struct {
	Name  string `json:"name"`
	Style Style  `json:"style"`
}

// Project is the full persisted .khungthoai manifest plus runtime page binary attachments.
type Project struct {
	Version           int                `json:"version"`
	Pages             []Page             `json:"pages"`
	Queue             []string           `json:"queue"`
	Settings          map[string]string  `json:"settings"`
	CurrentPage       int                `json:"currentPage"`
	Fit               bool               `json:"fit"`
	ProjectID         string             `json:"projectId,omitempty"`
	TemplateID        string             `json:"templateId,omitempty"`
	DefaultFont       string             `json:"defaultFont,omitempty"`
	TranslationMemory *TranslationMemory `json:"translationMemory,omitempty"`
	StyleGuide        *StyleGuide        `json:"styleGuide,omitempty"`
	QAReview          *QAReview          `json:"qaReview,omitempty"`
	Presets           []Preset           `json:"presets"`
}

func validateTM(tm *TranslationMemory) (*TranslationMemory, error) {
	if tm == nil {
		return nil, nil
	}
	if tm.Version != TranslationMemoryVersion || tm.Entries == nil || len(tm.Entries) > TranslationMemoryEntryLimit {
		return nil, ErrInvalidProject
	}
	out := make([]TMEntry, len(tm.Entries))
	for i, e := range tm.Entries {
		src := termExact(e.Source)
		tgt := strings.TrimFunc(e.Target, terminologyUnicodeSpace)
		if e.ID == "" || len([]rune(e.ID)) > 64 || src == "" || len([]rune(e.Source)) > TMSourceLimit ||
			tgt == "" || len([]rune(e.Target)) > TMTargetLimit ||
			len([]rune(e.SourceLanguage)) > 40 || len([]rune(e.TargetLanguage)) > 40 ||
			e.GlossaryKey == "" || len([]rune(e.GlossaryKey)) > 32 ||
			len([]rune(e.Page)) > 200 || len([]rune(e.Style)) > 120 ||
			!inRange(e.Confidence, 0, 1) || e.Hits < 0 || e.CreatedAt < 0 || e.UpdatedAt < 0 {
			return nil, ErrInvalidProject
		}
		// Canonical composition can expand legacy scalars such as U+0344.
		// Keep their valid persisted spelling when the canonical key would
		// exceed the unchanged file limit; indexes normalize keys separately.
		if len([]rune(src)) > TMSourceLimit {
			src = terminologySpaces(e.Source)
		}
		e.Source = src
		e.Target = tgt
		e.Confidence = math.Round(e.Confidence*1000) / 1000
		out[i] = e
	}
	return &TranslationMemory{Version: tm.Version, Entries: out}, nil
}

func validateQA(qa *QAReview) (*QAReview, error) {
	if qa == nil {
		return nil, nil
	}
	if qa.Version != QAReviewVersion || qa.Entries == nil || len(qa.Entries) > QAReviewEntryLimit {
		return nil, ErrInvalidProject
	}
	seen := make(map[string]bool, len(qa.Entries))
	out := make([]QAReviewEntry, len(qa.Entries))
	for i, e := range qa.Entries {
		note := strings.TrimSpace(e.Note)
		if e.ID == "" || len([]rune(e.ID)) > QAReviewIDLimit || !qaReviewStates[e.State] ||
			len([]rune(e.Note)) > QAReviewNoteLimit || e.UpdatedAt < 0 || seen[e.ID] {
			return nil, ErrInvalidProject
		}
		if e.State == "ignored" && note == "" {
			return nil, ErrInvalidProject
		}
		if e.BoxStamp != "" && !stampHashRegex.MatchString(e.BoxStamp) {
			return nil, ErrInvalidProject
		}
		seen[e.ID] = true
		e.Note = note
		out[i] = e
	}
	return &QAReview{Version: qa.Version, Entries: out}, nil
}

// ComputeVersion determines the minimum .khungthoai schema version required for a project.
func ComputeVersion(p *Project) int {
	hasBalloon := false
	hasComic := false
	hasCustomLayers := false
	for _, pg := range p.Pages {
		if pg.ComicLayout != nil {
			hasComic = true
		}
		if len(SerializeLayers(pg.Layers)) > 0 {
			hasCustomLayers = true
		}
		for _, bx := range pg.Boxes {
			if IsBalloonShape(bx.FillShape) {
				hasBalloon = true
			}
		}
	}
	switch {
	case hasBalloon:
		return 6
	case hasComic:
		return 5
	case (p.QAReview != nil && len(p.QAReview.Entries) > 0) || hasCustomLayers:
		return 4
	case (p.TranslationMemory != nil && len(p.TranslationMemory.Entries) > 0) || p.TemplateID != "":
		return 3
	default:
		return 2
	}
}

// ValidateProject validates and normalizes a Project identically to src/project.js projectData().
// If checkDeclaredVersion is true, enforces v1..v6 rules (e.g. comicLayout requires v>=5, balloons require v>=6).
func ValidateProject(p Project, checkDeclaredVersion bool) (Project, error) {
	if checkDeclaredVersion {
		if p.Version < 1 {
			return Project{}, ErrInvalidProject
		}
		if p.Version > 6 {
			return Project{}, ErrUnsupportedVersion
		}
	}
	if p.ProjectID != "" && !looseUUIDRegex.MatchString(p.ProjectID) {
		return Project{}, ErrInvalidProject
	}
	if p.TemplateID != "" && (strings.TrimSpace(p.TemplateID) == "" || len([]rune(p.TemplateID)) > 100) {
		return Project{}, ErrInvalidProject
	}
	if p.DefaultFont != "" && (strings.TrimSpace(p.DefaultFont) == "" || len([]rune(p.DefaultFont)) > 100) {
		return Project{}, ErrInvalidProject
	}
	if p.Pages == nil || len(p.Pages) > ProjectPageLimit || p.Queue == nil {
		return Project{}, ErrInvalidProject
	}
	if len(p.Pages) == 0 {
		if p.CurrentPage != -1 {
			return Project{}, ErrInvalidProject
		}
	} else if p.CurrentPage < 0 || p.CurrentPage >= len(p.Pages) {
		return Project{}, ErrInvalidProject
	}

	settings := make(map[string]string, len(ProjectSettingIDs))
	settings["translation-glossary"] = ""
	settings["export-profile"] = DefaultExportProfileID
	for k, v := range p.Settings {
		settings[k] = v
	}
	canonSettings := make(map[string]string, len(ProjectSettingIDs))
	for _, id := range ProjectSettingIDs {
		val, ok := settings[id]
		if !ok {
			return Project{}, ErrInvalidProject
		}
		canonSettings[id] = val
	}

	tm, err := validateTM(p.TranslationMemory)
	if err != nil {
		return Project{}, err
	}
	sg, err := NormalizeStyleGuide(p.StyleGuide)
	if err != nil {
		return Project{}, ErrInvalidProject
	}
	qa, err := validateQA(p.QAReview)
	if err != nil {
		return Project{}, err
	}

	presets := make([]Preset, len(p.Presets))
	for i, pr := range p.Presets {
		if strings.TrimSpace(pr.Name) == "" {
			return Project{}, ErrInvalidProject
		}
		st, err := NormalizeStyle(pr.Style)
		if err != nil {
			return Project{}, err
		}
		presets[i] = Preset{Name: pr.Name, Style: st}
	}

	identities := make(map[string]bool)
	checkUniqueID := func(id string) error {
		if id == "" {
			return nil
		}
		if !IsUUID(id) || identities[id] {
			return ErrInvalidProject
		}
		identities[id] = true
		return nil
	}

	pages := make([]Page, len(p.Pages))
	for i, pg := range p.Pages {
		if pg.Name == "" || !SupportedImageMIMEs[pg.Type] || pg.Size <= 0 || pg.Boxes == nil || pg.Unplaced == nil {
			return Project{}, ErrInvalidProject
		}
		if err := checkUniqueID(pg.ExchangeID); err != nil {
			return Project{}, err
		}
		validLayers, err := ValidateLayers(pg.Layers)
		if err != nil {
			return Project{}, err
		}
		stack := SerializeLayers(validLayers)
		var strokes []RetouchStroke
		if len(pg.RetouchStrokes) > 0 {
			strokes = make([]RetouchStroke, len(pg.RetouchStrokes))
			for j, st := range pg.RetouchStrokes {
				vs, ok := ValidateRetouchStroke(st)
				if !ok {
					return Project{}, ErrInvalidProject
				}
				if vs.LayerID != "" {
					known := false
					for _, l := range stack {
						if l.Kind == LayerRetouch && l.ID == vs.LayerID {
							known = true
							break
						}
					}
					if !known {
						vs.LayerID = ""
					}
				}
				strokes[j] = vs
			}
		}
		layout, err := NormalizeComicLayout(pg.ComicLayout)
		if err != nil {
			return Project{}, err
		}
		boxes := make([]Box, len(pg.Boxes))
		for j, bx := range pg.Boxes {
			vb, err := ValidateBox(bx)
			if err != nil {
				return Project{}, err
			}
			if err := checkUniqueID(vb.ExchangeID); err != nil {
				return Project{}, err
			}
			boxes[j] = vb
		}
		unplaced := make([]UnplacedLine, len(pg.Unplaced))
		for j, ln := range pg.Unplaced {
			vl, err := ValidateUnplacedLine(ln)
			if err != nil {
				return Project{}, err
			}
			if err := checkUniqueID(vl.ExchangeID); err != nil {
				return Project{}, err
			}
			unplaced[j] = vl
		}
		var job *TranslationJob
		if pg.TranslationJob != nil {
			jb := *pg.TranslationJob
			if (jb.State != "pending" && jb.State != "running" && jb.State != "done" && jb.State != "error") ||
				(jb.Kind != "translate" && jb.Kind != "align") {
				return Project{}, ErrInvalidProject
			}
			if jb.State == "running" {
				jb.State = "pending"
			}
			job = &jb
		}
		var ctx *TranslationContext
		if pg.TranslationContext != nil {
			if len(pg.TranslationContext.Lines) > 8 {
				return Project{}, ErrInvalidProject
			}
			linesCopy := make([]ContextLine, len(pg.TranslationContext.Lines))
			copy(linesCopy, pg.TranslationContext.Lines)
			ctx = &TranslationContext{Signature: pg.TranslationContext.Signature, Lines: linesCopy}
		}

		pages[i] = Page{
			ID:                 pg.ID,
			ExchangeID:         pg.ExchangeID,
			Name:               pg.Name,
			Type:               pg.Type,
			Size:               pg.Size,
			ComicLayout:        layout,
			Boxes:              boxes,
			Unplaced:           unplaced,
			RetouchStrokes:     strokes,
			Layers:             validLayers,
			TranslationContext: ctx,
			TranslationJob:     job,
			ImageBytes:         pg.ImageBytes,
			ImageOffset:        pg.ImageOffset,
			Width:              pg.Width,
			Height:             pg.Height,
		}
	}

	out := Project{
		Version:           p.Version,
		Pages:             pages,
		Queue:             append([]string{}, p.Queue...),
		Settings:          canonSettings,
		CurrentPage:       p.CurrentPage,
		Fit:               p.Fit,
		ProjectID:         p.ProjectID,
		TemplateID:        p.TemplateID,
		DefaultFont:       strings.TrimSpace(p.DefaultFont),
		TranslationMemory: tm,
		StyleGuide:        sg,
		QAReview:          qa,
		Presets:           presets,
	}

	if checkDeclaredVersion {
		for _, pg := range out.Pages {
			if out.Version < 5 && pg.ComicLayout != nil {
				return Project{}, fmt.Errorf("%w: comic layout requires version >= 5", ErrInvalidProject)
			}
			if out.Version < 6 {
				for _, bx := range pg.Boxes {
					if IsBalloonShape(bx.FillShape) {
						return Project{}, fmt.Errorf("%w: balloon shape requires version >= 6", ErrInvalidProject)
					}
				}
			}
		}
	} else {
		out.Version = ComputeVersion(&out)
	}
	return out, nil
}
