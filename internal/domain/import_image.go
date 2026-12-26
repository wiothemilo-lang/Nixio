package domain

import "strings"

// ImportImageMIME matches the chapter import selector in src/io.js. The
// importer still validates the actual image header before taking the file.
func ImportImageMIME(name, declared string) string {
	media, _, _ := strings.Cut(declared, ";")
	media = strings.ToLower(strings.TrimSpace(media))
	switch media {
	case "image/png", "image/jpeg", "image/webp":
		return media
	}
	suffix := strings.LastIndexByte(name, '.')
	if suffix < 0 {
		return ""
	}
	switch strings.ToLower(name[suffix:]) {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	default:
		return ""
	}
}
