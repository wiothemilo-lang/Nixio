package storage

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"hash"
	"hash/crc32"
	"io"
	"io/fs"
	"strings"
	"unicode"
)

// Bound metadata separately from image payloads. archive/zip allocates its file
// table before returning a Reader, so checking len(File) alone is too late.
const (
	importDirectoryLimit = 2 << 20
	importEndSize        = 22
	importCommentLimit   = 65535
	importNameLimit      = 1024
)

type importArchiveReader struct {
	ctx       context.Context
	src       io.ReaderAt
	start     int64
	directory []byte
}

func (r *importArchiveReader) ReadAt(p []byte, off int64) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	if r.directory == nil {
		return r.src.ReadAt(p, off)
	}
	// Index against an immutable directory with a zero prefix: archive/zip's
	// end-signature search can include part of the last member, but should
	// never have to read a payload to discover central-directory metadata.
	if off < 0 {
		return 0, zip.ErrFormat
	}
	prefix := 0
	if off < r.start {
		prefix = int(min(int64(len(p)), r.start-off))
		clear(p[:prefix])
		off = r.start
	}
	n, err := bytes.NewReader(r.directory).ReadAt(p[prefix:], off-r.start)
	return prefix + n, err
}

// ImportZIP indexes a single-disk, classic ZIP on a caller-owned file. ZIP64,
// prepended executables and multi-disk archives are outside chapter limits.
func ImportZIP(ctx context.Context, src io.ReaderAt, size int64, maxEntries int) (*zip.Reader, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if size < importEndSize {
		return nil, zip.ErrFormat
	}
	tail := make([]byte, min(size, importEndSize+importCommentLimit))
	if _, err := src.ReadAt(tail, size-int64(len(tail))); err != nil {
		return nil, err
	}
	pos := bytes.LastIndex(tail[:len(tail)-importEndSize+4], []byte("PK\x05\x06"))
	if pos < 0 {
		return nil, zip.ErrFormat
	}
	end := tail[pos:]
	le := binary.LittleEndian
	count := int(le.Uint16(end[10:]))
	length := int64(le.Uint32(end[12:]))
	start := int64(le.Uint32(end[16:]))
	if count > maxEntries || count == 0xffff || length > importDirectoryLimit {
		return nil, ErrZipLimitExceeded
	}
	if le.Uint32(end[4:]) != 0 || int(le.Uint16(end[8:])) != count ||
		len(end) != importEndSize+int(le.Uint16(end[20:])) || start+length != size-int64(len(end)) {
		return nil, zip.ErrFormat
	}
	index := make([]byte, length+int64(len(end)))
	if _, err := src.ReadAt(index[:length], start); err != nil {
		return nil, err
	}
	copy(index[length:], end)
	// Go's ZIP reader also probes for a ZIP64 locator at a directory size
	// of 0xffff. Do not allow it to replace preflighted counts and offsets.
	const locatorSize = 20
	if length == 0xffff && string(index[length-locatorSize:length-locatorSize+4]) == "PK\x06\x07" {
		return nil, zip.ErrFormat
	}
	// Check actual record boundaries, including extra fields and comments.
	// The standard reader accepts counts modulo 65536.
	const header = 46
	dir := index[:length]
	for range count {
		if len(dir) < header || string(dir[:4]) != "PK\x01\x02" {
			return nil, zip.ErrFormat
		}
		nameLen := int(le.Uint16(dir[28:]))
		if nameLen > importNameLimit {
			return nil, ErrZipLimitExceeded
		}
		record := header + nameLen + int(le.Uint16(dir[30:])) + int(le.Uint16(dir[32:]))
		if record > len(dir) {
			return nil, zip.ErrFormat
		}
		dir = dir[record:]
	}
	if len(dir) != 0 {
		return nil, zip.ErrFormat
	}
	r := &importArchiveReader{ctx: ctx, src: src, start: start, directory: index}
	zr, err := zip.NewReader(r, size)
	r.directory = nil
	// Validate individual names consistently on Windows and Unix, regardless
	// of GODEBUG=zipinsecurepath. No member is extracted to disk.
	if err == zip.ErrInsecurePath && zr != nil {
		err = nil
	}
	return zr, err
}

func SafeImportMember(f *zip.File) bool {
	return f != nil && f.Mode().IsRegular() && fs.ValidPath(f.Name) && f.Name != "." &&
		!strings.ContainsAny(f.Name, `\:`) && strings.IndexFunc(f.Name, unicode.IsControl) < 0
}

// archive/zip treats a zero CRC without a data descriptor as unspecified.
// Imported chapters require a matching checksum even in that case.
func OpenImportMember(f *zip.File) (io.ReadCloser, error) {
	if !SafeImportMember(f) {
		return nil, ErrUnsafeZipEntry
	}
	r, err := f.Open()
	if err != nil || f.CRC32 != 0 || f.Flags&8 != 0 {
		return r, err
	}
	return &zeroCRCReader{r, crc32.NewIEEE()}, nil
}

type zeroCRCReader struct {
	io.ReadCloser
	checksum hash.Hash32
}

func (r *zeroCRCReader) Read(b []byte) (int, error) {
	n, err := r.ReadCloser.Read(b)
	r.checksum.Write(b[:n])
	if err == io.EOF && r.checksum.Sum32() != 0 {
		err = zip.ErrChecksum
	}
	return n, err
}
