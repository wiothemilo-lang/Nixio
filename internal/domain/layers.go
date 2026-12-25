package domain

import (
	"crypto/rand"
	"encoding/hex"
	"regexp"
	"strings"
)

// LayerKind identifies the three ordered page compositing layer kinds.
type LayerKind string

const (
	LayerCleanup LayerKind = "cleanup"
	LayerRetouch LayerKind = "retouch"
	LayerText    LayerKind = "text"
)

var LayerKinds = []LayerKind{LayerCleanup, LayerRetouch, LayerText}

var LayerKindNames = map[LayerKind]string{
	LayerCleanup: "Nền đã xoá chữ",
	LayerRetouch: "Cọ vẽ tay",
	LayerText:    "Lớp chữ",
}

var (
	layerIDRegex  = regexp.MustCompile(`^layer-(?:cleanup|retouch|text)(?:-[a-z0-9]{1,32})?$`)
	hexColorRegex = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)
	ctrlCharRegex = regexp.MustCompile(`[\x00-\x1f\x7f]+`)
)

// Layer models one compositing layer in a page's ordered layer stack.
type Layer struct {
	ID      string    `json:"id"`
	Kind    LayerKind `json:"kind"`
	Name    string    `json:"name"`
	Visible bool      `json:"visible"`
	Opacity float64   `json:"opacity"`
	Locked  bool      `json:"locked,omitempty"`
}

// RetouchStroke models one hand-painted retouch, clone, inpaint, or erase stroke.
type RetouchStroke struct {
	Mode     string    `json:"mode"`
	Size     float64   `json:"size"`
	Color    string    `json:"color,omitempty"`
	Opacity  *float64  `json:"opacity,omitempty"`
	OffsetX  *float64  `json:"offsetX,omitempty"`
	OffsetY  *float64  `json:"offsetY,omitempty"`
	Seamless bool      `json:"seamless,omitempty"`
	Hidden   bool      `json:"hidden,omitempty"`
	LayerID  string    `json:"layerId,omitempty"`
	Points   []Point2D `json:"points"`
}

func IsValidLayerKind(kind LayerKind) bool {
	return kind == LayerCleanup || kind == LayerRetouch || kind == LayerText
}

func IsLayerID(value string) bool {
	return layerIDRegex.MatchString(value)
}

func CleanLayerName(name string) string {
	cleaned := strings.TrimSpace(ctrlCharRegex.ReplaceAllString(name, " "))
	runes := []rune(cleaned)
	if len(runes) > LayerNameLimit {
		return string(runes[:LayerNameLimit])
	}
	return cleaned
}

func NewLayerID(kind LayerKind) string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return "layer-" + string(kind) + "-" + hex.EncodeToString(b[:])
}

func DefaultLayers() []Layer {
	return []Layer{
		{ID: "layer-cleanup", Kind: LayerCleanup, Name: LayerKindNames[LayerCleanup], Visible: true, Opacity: 1},
		{ID: "layer-retouch", Kind: LayerRetouch, Name: LayerKindNames[LayerRetouch], Visible: true, Opacity: 1},
		{ID: "layer-text", Kind: LayerText, Name: LayerKindNames[LayerText], Visible: true, Opacity: 1},
	}
}

// IsDefaultLayerStack returns true when layers match the implicit 3-layer stack exactly.
func IsDefaultLayerStack(layers []Layer) bool {
	def := DefaultLayers()
	if len(layers) != len(def) {
		return false
	}
	for i, l := range layers {
		d := def[i]
		if l.ID != d.ID || l.Kind != d.Kind || l.Name != d.Name || l.Visible != d.Visible || l.Opacity != d.Opacity || l.Locked {
			return false
		}
	}
	return true
}

// SerializeLayers compacts the default layer stack to nil so v2/v3 projects keep minimal version.
func SerializeLayers(layers []Layer) []Layer {
	if len(layers) == 0 || IsDefaultLayerStack(layers) {
		return nil
	}
	out := make([]Layer, len(layers))
	copy(out, layers)
	return out
}

// ValidateLayers validates a persisted layer stack (matching src/layers.js validateLayers).
// Returns (nil, nil) when raw is nil (legacy file without layers), or (nil, ErrInvalidProject) on invalid input.
func ValidateLayers(raw []Layer) ([]Layer, error) {
	if raw == nil {
		return nil, nil
	}
	if len(raw) == 0 || len(raw) > LayerLimit {
		return nil, ErrInvalidProject
	}
	seenIDs := make(map[string]bool, len(raw))
	hasCleanup, hasText := false, false
	out := make([]Layer, 0, len(raw))
	for _, l := range raw {
		if !IsValidLayerKind(l.Kind) || !IsLayerID(l.ID) || seenIDs[l.ID] {
			return nil, ErrInvalidProject
		}
		if !strings.HasPrefix(l.ID, "layer-"+string(l.Kind)) {
			return nil, ErrInvalidProject
		}
		if l.Name == "" || len([]rune(l.Name)) > LayerNameLimit || ctrlCharRegex.MatchString(l.Name) {
			return nil, ErrInvalidProject
		}
		if !isFinite(l.Opacity) || l.Opacity < 0 || l.Opacity > 1 {
			return nil, ErrInvalidProject
		}
		if l.Kind == LayerCleanup {
			if hasCleanup {
				return nil, ErrInvalidProject
			}
			hasCleanup = true
		}
		if l.Kind == LayerText {
			if hasText {
				return nil, ErrInvalidProject
			}
			hasText = true
		}
		seenIDs[l.ID] = true
		out = append(out, l)
	}
	return out, nil
}

// EffectiveLayers returns the page's layer stack or the implicit default stack.
func EffectiveLayers(page *Page) []Layer {
	if page != nil && len(page.Layers) > 0 {
		return page.Layers
	}
	return DefaultLayers()
}

// IsLayerKindLocked reports whether any layer of the given kind is locked on the page.
func IsLayerKindLocked(page *Page, kind LayerKind) bool {
	for _, l := range EffectiveLayers(page) {
		if l.Kind == kind && l.Locked {
			return true
		}
	}
	return false
}

// ValidateRetouchStroke validates and normalizes a retouch stroke matching src/retouch.js.
func ValidateRetouchStroke(s RetouchStroke) (RetouchStroke, bool) {
	switch s.Mode {
	case "paint", "clone", "inpaint", "erase":
	default:
		return RetouchStroke{}, false
	}
	opacity := 1.0
	if s.Opacity != nil {
		opacity = *s.Opacity
	}
	if !isFinite(s.Size) || s.Size < 0.00001 || s.Size > 200 {
		return RetouchStroke{}, false
	}
	if !isFinite(opacity) || opacity < 0.05 || opacity > 1 {
		return RetouchStroke{}, false
	}
	if len(s.Points) == 0 {
		return RetouchStroke{}, false
	}
	pts := make([]Point2D, len(s.Points))
	for i, p := range s.Points {
		if !isFraction(p.X) || !isFraction(p.Y) {
			return RetouchStroke{}, false
		}
		pts[i] = Point2D{X: p.X, Y: p.Y}
	}
	if s.LayerID != "" && !IsLayerID(s.LayerID) {
		return RetouchStroke{}, false
	}
	out := RetouchStroke{
		Mode:    s.Mode,
		Size:    s.Size,
		Hidden:  s.Hidden,
		LayerID: s.LayerID,
		Points:  pts,
	}
	if opacity != 1.0 {
		opCopy := opacity
		out.Opacity = &opCopy
	}
	switch s.Mode {
	case "paint":
		if !hexColorRegex.MatchString(s.Color) {
			return RetouchStroke{}, false
		}
		out.Color = s.Color
	case "clone":
		if s.OffsetX == nil || s.OffsetY == nil {
			return RetouchStroke{}, false
		}
		if !isFinite(*s.OffsetX) || *s.OffsetX < -1 || *s.OffsetX > 1 || !isFinite(*s.OffsetY) || *s.OffsetY < -1 || *s.OffsetY > 1 {
			return RetouchStroke{}, false
		}
		ox, oy := *s.OffsetX, *s.OffsetY
		out.OffsetX = &ox
		out.OffsetY = &oy
		out.Seamless = s.Seamless
	}
	return out, true
}
