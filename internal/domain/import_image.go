package domain

import (
	"encoding/binary"
	"strings"
)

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

// WebPFrameSize returns the dimensions encoded in the single compressed
// frame. A VP8X canvas alone is not enough to bound the decoder allocation.
// Reject animations, repeated frames, and chunks extending past the RIFF body.
func WebPFrameSize(raw []byte) (width, height int, valid bool) {
	le := binary.LittleEndian
	if len(raw) < 12 || string(raw[:4]) != "RIFF" || string(raw[8:12]) != "WEBP" || uint64(le.Uint32(raw[4:]))+8 != uint64(len(raw)) {
		return 0, 0, false
	}
	for chunks := raw[12:]; len(chunks) > 0; {
		if len(chunks) < 8 {
			return 0, 0, false
		}
		size := int64(le.Uint32(chunks[4:]))
		end := 8 + size + size%2
		if end > int64(len(chunks)) {
			return 0, 0, false
		}
		frame := chunks[8 : 8+size]
		switch string(chunks[:4]) {
		case "VP8X":
			if len(chunks) != len(raw)-12 || size != 10 || frame[0]&2 != 0 {
				return 0, 0, false
			}
		case "VP8 ":
			if valid || len(frame) < 10 || frame[0]&1 != 0 || string(frame[3:6]) != "\x9d\x01\x2a" {
				return 0, 0, false
			}
			width, height, valid = int(le.Uint16(frame[6:])&0x3fff), int(le.Uint16(frame[8:])&0x3fff), true
		case "VP8L":
			if valid || len(frame) < 5 || frame[0] != 0x2f || frame[4]>>5 != 0 {
				return 0, 0, false
			}
			dim := le.Uint32(frame[1:])
			width, height, valid = int(dim&0x3fff)+1, int((dim>>14)&0x3fff)+1, true
		case "ANMF", "ANIM":
			return 0, 0, false
		}
		chunks = chunks[end:]
	}
	return width, height, valid && width > 0 && height > 0
}

func ValidRasterFrame(format string, compressed []byte, width, height int) bool {
	if !ValidRasterDimensions(width, height) {
		return false
	}
	if format != "webp" {
		return true
	}
	w, h, valid := WebPFrameSize(compressed)
	return valid && width == w && height == h
}
