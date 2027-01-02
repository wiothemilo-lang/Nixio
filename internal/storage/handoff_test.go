package storage

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"hash/crc32"
	"strings"
	"testing"
)

func storedZip(t *testing.T, entries [][2]string, method uint16) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, e := range entries {
		data := []byte(e[1])
		h := &zip.FileHeader{Name: e[0], Method: method, CRC32: crc32.ChecksumIEEE(data)}
		if method == zip.Store {
			h.CompressedSize64 = uint64(len(data))
			h.UncompressedSize64 = uint64(len(data))
		}
		w, err := zw.CreateRaw(h)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func validHandoff(t *testing.T) []byte {
	t.Helper()
	project := "project-bytes"
	sum := sha256.Sum256([]byte(project))
	manifest := HandoffManifest{
		Version: 1,
		Kind:    "translator",
		Records: []HandoffRecord{{Name: handoffProjectName, Size: len(project), SHA256: hex.EncodeToString(sum[:])}},
	}
	raw, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	return storedZip(t, [][2]string{{handoffProjectName, project}, {HandoffManifestName, string(raw)}}, zip.Store)
}

func TestValidateHandoffDirectoryAcceptsStoredArchiveAndVerifiesManifest(t *testing.T) {
	raw := validHandoff(t)
	dir, err := ValidateHandoffDirectory(raw)
	if err != nil {
		t.Fatalf("valid handoff rejected: %v", err)
	}
	if string(dir.Files[handoffProjectName]) != "project-bytes" {
		t.Fatalf("project bytes mismatch")
	}
	manifest, err := dir.ParseHandoffManifest()
	if err != nil || manifest.Kind != "translator" || len(manifest.Records) != 1 {
		t.Fatalf("manifest: %+v err=%v", manifest, err)
	}
}

func TestValidateHandoffDirectoryRejectsCompressionTraversalDuplicatesAndTamper(t *testing.T) {
	// Deflated entries are rejected before decompression.
	deflated := storedZip(t, [][2]string{{handoffProjectName, "abc"}, {HandoffManifestName, "{}"}}, zip.Deflate)
	if _, err := ValidateHandoffDirectory(deflated); err == nil {
		t.Fatal("deflated handoff accepted")
	}
	// Path traversal name is outside the allowlist.
	traversal := storedZip(t, [][2]string{{"../evil.json", "x"}, {handoffProjectName, "abc"}, {HandoffManifestName, "{}"}}, zip.Store)
	if _, err := ValidateHandoffDirectory(traversal); err == nil {
		t.Fatal("traversal handoff accepted")
	}
	// Duplicate names must fail even though archive/zip would collapse them.
	dup := storedZip(t, [][2]string{{handoffProjectName, "abc"}, {handoffProjectName, "def"}, {HandoffManifestName, "{}"}}, zip.Store)
	if _, err := ValidateHandoffDirectory(dup); err == nil {
		t.Fatal("duplicate handoff accepted")
	}
	// Missing project file is rejected.
	missing := storedZip(t, [][2]string{{HandoffManifestName, "{}"}, {"script.json", "{}"}}, zip.Store)
	if _, err := ValidateHandoffDirectory(missing); err == nil {
		t.Fatal("handoff without project accepted")
	}
	// Empty entry is rejected (JS requires size > 0).
	empty := storedZip(t, [][2]string{{handoffProjectName, "abc"}, {"script.json", ""}, {HandoffManifestName, "{}"}}, zip.Store)
	if _, err := ValidateHandoffDirectory(empty); err == nil {
		t.Fatal("empty entry accepted")
	}
	// Truncated and appended bytes are rejected.
	valid := validHandoff(t)
	if _, err := ValidateHandoffDirectory(valid[:len(valid)-1]); err == nil {
		t.Fatal("truncated handoff accepted")
	}
	if _, err := ValidateHandoffDirectory(append(append([]byte(nil), valid...), 0)); err == nil {
		t.Fatal("trailing data accepted")
	}
	// Manifest hash mismatch is rejected.
	tampered := bytes.Replace(valid, []byte("project-bytes"), []byte("project-bytez"), 1)
	dir2, err := ValidateHandoffDirectory(tampered)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := dir2.ParseHandoffManifest(); err == nil {
		t.Fatal("tampered payload passed manifest hash check")
	}
	// Unknown manifest kind is rejected.
	project := "p"
	sum := sha256.Sum256([]byte(project))
	rawManifest, _ := json.Marshal(HandoffManifest{Version: 1, Kind: "stranger", Records: []HandoffRecord{{Name: handoffProjectName, Size: 1, SHA256: hex.EncodeToString(sum[:])}}})
	unknown := storedZip(t, [][2]string{{handoffProjectName, project}, {HandoffManifestName, string(rawManifest)}}, zip.Store)
	dir3, err := ValidateHandoffDirectory(unknown)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := dir3.ParseHandoffManifest(); err == nil {
		t.Fatal("unknown handoff kind accepted")
	}
}

func TestHandoffNameAllowlist(t *testing.T) {
	for _, name := range []string{"chapter.khungthoai", "script.json", "qa.json", "series.json", "fonts.json", "baloo-2-600-vietnamese.woff2", "mali-OFL.txt"} {
		if !HandoffNameAllowed(name) {
			t.Errorf("expected allowed: %s", name)
		}
	}
	for _, name := range []string{"../x", "evil.js", "other.woff2", "script.json/", "chapter.khungthoai.exe"} {
		if HandoffNameAllowed(name) {
			t.Errorf("expected rejected: %s", name)
		}
	}
}

func TestHandoffDirectoryRejectsCentralNameOutsideArchive(t *testing.T) {
	// The last header advertises a name that cannot fit even in the full byte slice.
	raw := validHandoff(t)
	end := len(raw) - 22
	raw = raw[:len(raw):len(raw)]
	central := int(binary.LittleEndian.Uint32(raw[end+16:]))
	last := central + 46 + len(handoffProjectName)
	binary.LittleEndian.PutUint16(raw[last+28:], handoffMaxNameBytes)
	if _, err := ValidateHandoffDirectory(raw); err != ErrInvalidHandoff {
		t.Fatalf("malformed central name: got %v, want %v", err, ErrInvalidHandoff)
	}
}

func TestHandoffManifestRejectsNonCanonicalSchemaAndUTF8(t *testing.T) {
	const payload = "project-bytes"
	sum := sha256.Sum256([]byte(payload))
	digest := hex.EncodeToString(sum[:])
	good := `{"version":1,"kind":"translator","records":[{"name":"chapter.khungthoai","size":13,"sha256":"` + digest + `"}]}`
	for _, tc := range []struct{ name, raw string }{
		{"unknown manifest field", good[:len(good)-1] + `,"other":true}`},
		{"unknown record field", strings.Replace(good, `"size":`, `"other":true,"size":`, 1)},
		{"case variant field", strings.Replace(good, `"kind":`, `"Kind":`, 1)},
		{"uppercase digest", strings.Replace(good, digest, strings.ToUpper(digest), 1)},
		{"invalid UTF-8", good[:len(good)-1] + ",\"\xff\":true}"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			archive := storedZip(t, [][2]string{{handoffProjectName, payload}, {HandoffManifestName, tc.raw}}, zip.Store)
			dir, err := ValidateHandoffDirectory(archive)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := dir.ParseHandoffManifest(); err != ErrInvalidHandoff {
				t.Fatalf("malformed manifest: got %v, want %v", err, ErrInvalidHandoff)
			}
		})
	}
}
