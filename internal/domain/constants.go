package domain

import "errors"

// Contract constants mirrored from src/project.js, src/layers.js, src/qa-review.js,
// src/translation-memory.js, src/comic-page.js, and src/presets.js.
const (
	ProjectExtension            = ".khungthoai"
	ProjectMagic                = "KHUNGTHOAI\n"
	ProjectHeaderSize           = len(ProjectMagic) + 4
	ManifestLimit               = 16 * 1024 * 1024
	ProjectPageLimit            = 50
	RasterPixelLimit            = 25_000_000
	RasterDimensionLimit        = 16_384
	LayerLimit                  = 24
	LayerNameLimit              = 80
	TranslationMemoryVersion    = 1
	TranslationMemoryEntryLimit = 4000
	TMSourceLimit               = 1000
	TMTargetLimit               = 2000
	QAReviewVersion             = 1
	QAReviewEntryLimit          = 2000
	QAReviewIDLimit             = 160
	QAReviewNoteLimit           = 500
	MaxGlobalPresets            = 40
	CleanupExpandLimit          = 8
	CleanupFeatherLimit         = 32
	BalloonTailLimit            = 300.0
	ComicPanelLimit             = 12
	ComicArtworkLimit           = 16 * 1024 * 1024
	ComicPageArtworkLimit       = 64 * 1024 * 1024
	HistoryDefaultLimit         = 40
	DefaultExportProfileID      = "web-default"
	DefaultFontFamily           = "Arial"
	DefaultLineHeight           = 1.15
	DefaultStrokeColor          = "#ffffff"
	DefaultShadowColor          = "#000000"
	DefaultFillColor            = "#ffffff"
	DefaultFillShape            = "rect"
)

// ValidRasterDimensions checks the decode budget without multiplying untrusted dimensions.
func ValidRasterDimensions(w, h int) bool {
	return w > 0 && h > 0 && w <= RasterDimensionLimit && h <= RasterDimensionLimit && w <= RasterPixelLimit/h
}

// ProjectSettingIDs is the exact canonical order of settings stored in .khungthoai manifests.
var ProjectSettingIDs = []string{
	"script-text",
	"direction",
	"gemini-model",
	"source-language",
	"target-language",
	"translation-notes",
	"translation-glossary",
	"export-profile",
}

// SupportedImageMIMEs lists the image MIME types accepted in .khungthoai projects.
var SupportedImageMIMEs = map[string]bool{
	"image/png":  true,
	"image/jpeg": true,
	"image/webp": true,
	"image/gif":  true,
}

// Domain error sentinels with stable error semantics (never leaking paths or internals).
var (
	ErrInvalidProject     = errors.New("INVALID_PROJECT")
	ErrUnsupportedVersion = errors.New("UNSUPPORTED_PROJECT_VERSION")
	ErrManifestTooLarge   = errors.New("MANIFEST_TOO_LARGE")
	ErrLayerLocked        = errors.New("LAYER_LOCKED")
	ErrLayerLimitReached  = errors.New("LAYER_LIMIT_REACHED")
	ErrStaleRevision      = errors.New("STALE_REVISION")
	ErrInvalidScript      = errors.New("INVALID_SCRIPT")
	ErrInvalidStyleGuide  = errors.New("INVALID_STYLE_GUIDE")
)
