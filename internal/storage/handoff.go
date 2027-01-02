package storage

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"unicode/utf8"
)

// Handoff package limits and profiles mirror src/handoff.js. The directory validator
// accepts only uncompressed, contiguous, duplicate-free stored ZIPs so an untrusted
// archive can never expand or alias entries before the project parser sees them.
const (
	HandoffPackageLimit  = 128 * 1024 * 1024
	HandoffManifestLimit = 16384
	HandoffExtraLimit    = 4 * 1024 * 1024
	HandoffAssetLimit    = 1 * 1024 * 1024
	handoffProjectName   = "chapter.khungthoai"
	HandoffManifestName  = "manifest.json"
	handoffMaxEntries    = 32
	handoffMaxNameBytes  = 80
)

var ErrInvalidHandoff = errors.New("INVALID_HANDOFF")

// HandoffProfiles maps a handoff kind to the optional extra JSON files it carries.
var HandoffProfiles = map[string][]string{
	"translator": {"script", "series"},
	"redrawer":   {"qa"},
	"letterer":   {"script", "fonts"},
	"reviewer":   {"qa", "script"},
	"backup":     {"script", "qa", "series", "fonts"},
}

var handoffEntries = []string{handoffProjectName, "script.json", "series.json", "qa.json", "fonts.json"}

var (
	handoffFontAsset = regexp.MustCompile(`^(?:baloo-2-(?:600|800)|be-vietnam-pro-(?:400|700)|mali-(?:400|600)|patrick-hand-400)-(?:latin|latin-ext|vietnamese)\.woff2$`)
	handoffFontOFL   = regexp.MustCompile(`^(?:baloo2|bevietnampro|patrickhand|mali)-OFL\.txt$`)
)

// HandoffDirectory is the validated content map of a stored handoff archive.
type HandoffDirectory struct {
	Files map[string][]byte
}

// HandoffManifest is the manifest.json payload.
type HandoffManifest struct {
	Version int             `json:"version"`
	Kind    string          `json:"kind"`
	Records []HandoffRecord `json:"records"`
}

type HandoffRecord struct {
	Name   string `json:"name"`
	Size   int    `json:"size"`
	SHA256 string `json:"sha256"`
}

// HandoffNameAllowed reports whether a name belongs to the handoff allowlist.
func HandoffNameAllowed(name string) bool {
	for _, entry := range handoffEntries {
		if name == entry {
			return true
		}
	}
	return handoffAssetName(name)
}

func handoffLimitFor(name string) int {
	switch name {
	case handoffProjectName:
		return HandoffPackageLimit
	case HandoffManifestName:
		return HandoffManifestLimit
	default:
		if handoffAssetName(name) {
			return HandoffAssetLimit
		}
		return HandoffExtraLimit
	}
}

func handoffAssetName(name string) bool {
	return handoffFontAsset.MatchString(name) || handoffFontOFL.MatchString(name)
}

// ValidateHandoffDirectory parses and validates a stored ZIP directory without using
// archive/zip normalization. It rejects traversal names, duplicates, compression,
// data descriptors, gaps and trailing data.
func ValidateHandoffDirectory(data []byte) (HandoffDirectory, error) {
	index, err := indexHandoff(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return HandoffDirectory{}, err
	}
	files := make(map[string][]byte, len(index))
	for name, e := range index {
		files[name] = bytes.Clone(data[e.offset : e.offset+e.size])
	}
	return HandoffDirectory{Files: files}, nil
}

type handoffEntry struct {
	offset, size int64
	crc          uint32
}

// Read only the two directories. Offsets stay int64 even on 32-bit hosts.
func indexHandoff(r io.ReaderAt, length int64) (map[string]handoffEntry, error) {
	var tail [22]byte
	end := length - int64(len(tail))
	u16, u32 := binary.LittleEndian.Uint16, binary.LittleEndian.Uint32
	if end < 0 || length > HandoffPackageLimit {
		return nil, ErrInvalidHandoff
	}
	if _, err := r.ReadAt(tail[:], end); err != nil || u32(tail[:]) != 0x06054b50 || u32(tail[4:]) != 0 || u16(tail[20:]) != 0 {
		return nil, ErrInvalidHandoff
	}
	count, start := u16(tail[10:]), int64(u32(tail[16:]))
	if count < 2 || count > handoffMaxEntries || count != u16(tail[8:]) || start+int64(u32(tail[12:])) != end {
		return nil, ErrInvalidHandoff
	}
	files := make(map[string]handoffEntry, count)
	pos, local := start, int64(0)
	var central [46]byte
	var header [30 + handoffMaxNameBytes]byte
	var nameBuf [handoffMaxNameBytes]byte
	for range count {
		if pos+46 > end {
			return nil, ErrInvalidHandoff
		}
		if _, err := r.ReadAt(central[:], pos); err != nil || u32(central[:]) != 0x02014b50 ||
			int64(u32(central[42:])) != local || u32(central[8:]) != 0 || u32(central[30:]) != 0 || u16(central[34:]) != 0 {
			return nil, ErrInvalidHandoff
		}
		n, size := int64(u16(central[28:])), int64(u32(central[20:]))
		data := local + 30 + n
		if n > handoffMaxNameBytes || pos+46+n > end || size == 0 || size != int64(u32(central[24:])) || data+size > start {
			return nil, ErrInvalidHandoff
		}
		if _, err := r.ReadAt(nameBuf[:n], pos+46); err != nil {
			return nil, ErrInvalidHandoff
		}
		name := string(nameBuf[:n])
		if _, dup := files[name]; dup || (name != HandoffManifestName && !HandoffNameAllowed(name)) || size > int64(handoffLimitFor(name)) {
			return nil, ErrInvalidHandoff
		}
		crc := u32(central[16:])
		if _, err := r.ReadAt(header[:30+n], local); err != nil || u32(header[:]) != 0x04034b50 ||
			u32(header[6:]) != 0 || u16(header[28:]) != 0 || int64(u16(header[26:])) != n ||
			u32(header[14:]) != crc || int64(u32(header[18:])) != size || int64(u32(header[22:])) != size ||
			string(header[30:30+n]) != name {
			return nil, ErrInvalidHandoff
		}
		files[name] = handoffEntry{data, size, crc}
		pos += 46 + n
		local = data + size
	}
	if pos != end || local != start || files[HandoffManifestName].size == 0 || files[handoffProjectName].size == 0 {
		return nil, ErrInvalidHandoff
	}
	return files, nil
}

// ParseHandoffManifest validates manifest fields and verifies every record against
// the archived bytes (name, size and SHA-256), rejecting duplicates and unknown kinds.
func (d HandoffDirectory) ParseHandoffManifest() (HandoffManifest, error) {
	manifest, err := decodeHandoffManifest(d.Files[HandoffManifestName], len(d.Files))
	if err != nil {
		return HandoffManifest{}, err
	}
	for _, record := range manifest.Records {
		data := d.Files[record.Name]
		if len(data) != record.Size {
			return HandoffManifest{}, ErrInvalidHandoff
		}
		sum := sha256.Sum256(data)
		if hex.EncodeToString(sum[:]) != record.SHA256 {
			return HandoffManifest{}, ErrInvalidHandoff
		}
	}
	return manifest, nil
}

// encoding/json's struct matching ignores case, duplicate keys and unknown fields.
// Handoff objects have a closed set of required, non-null fields.
func handoffObject(raw []byte, fields map[string]any) bool {
	d := json.NewDecoder(bytes.NewReader(raw))
	if tok, err := d.Token(); err != nil || tok != json.Delim('{') {
		return false
	}
	for d.More() {
		tok, err := d.Token()
		name, ok := tok.(string)
		if err != nil || !ok || fields[name] == nil {
			return false
		}
		var value json.RawMessage
		if d.Decode(&value) != nil || bytes.Equal(value, []byte("null")) || json.Unmarshal(value, fields[name]) != nil {
			return false
		}
		delete(fields, name)
	}
	if tok, err := d.Token(); err != nil || tok != json.Delim('}') || len(fields) != 0 {
		return false
	}
	return len(bytes.TrimSpace(raw[d.InputOffset():])) == 0
}

func decodeHandoffManifest(raw []byte, count int) (HandoffManifest, error) {
	var m HandoffManifest
	var rows []json.RawMessage
	if len(raw) > HandoffManifestLimit || !utf8.Valid(raw) || !json.Valid(raw) ||
		!handoffObject(raw, map[string]any{"version": &m.Version, "kind": &m.Kind, "records": &rows}) ||
		m.Version != 1 || count < 2 || count > handoffMaxEntries || len(rows) != count-1 {
		return HandoffManifest{}, ErrInvalidHandoff
	}
	if _, ok := HandoffProfiles[m.Kind]; !ok {
		return HandoffManifest{}, ErrInvalidHandoff
	}
	seen := make(map[string]bool, len(rows))
	for _, row := range rows {
		var rec HandoffRecord
		if !handoffObject(row, map[string]any{"name": &rec.Name, "size": &rec.Size, "sha256": &rec.SHA256}) ||
			seen[rec.Name] || !HandoffNameAllowed(rec.Name) || rec.Size <= 0 || rec.Size > handoffLimitFor(rec.Name) ||
			len(rec.SHA256) != sha256.Size*2 {
			return HandoffManifest{}, ErrInvalidHandoff
		}
		seen[rec.Name] = true
		m.Records = append(m.Records, rec)
	}
	if !seen[handoffProjectName] {
		return HandoffManifest{}, ErrInvalidHandoff
	}
	return m, nil
}
