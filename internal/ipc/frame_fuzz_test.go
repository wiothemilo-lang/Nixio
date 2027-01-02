package ipc

import (
	"bytes"
	"encoding/binary"
	"errors"
	"testing"
)

func FuzzReadFrame(f *testing.F) {
	const fixtureLimit = 64 << 10
	f.Add([]byte{FrameJSON, '{', '}'}, uint32(3))
	f.Add([]byte{FrameBinary, 0, 0, 0, 2, '{', '}'}, uint32(7))
	f.Add([]byte{255}, uint32(1))
	f.Add([]byte{}, uint32(0))
	f.Add([]byte{FrameJSON, '{'}, uint32(3))
	f.Fuzz(func(t *testing.T, body []byte, declared uint32) {
		// Keep fuzz allocations small. Ceiling-sized frames have deterministic
		// unit fixtures, while this target explores framing and truncation.
		if len(body) > fixtureLimit {
			return
		}
		declared %= fixtureLimit + 1
		raw := make([]byte, 4+len(body))
		binary.BigEndian.PutUint32(raw, declared)
		copy(raw[4:], body)
		kind, payload, err := ReadFrame(bytes.NewReader(raw))
		complete := declared > 0 && int(declared) <= len(body)
		valid := complete && body[0] == FrameJSON
		if complete && body[0] == FrameBinary && declared >= 5 {
			n := int(binary.BigEndian.Uint32(body[1:5]))
			valid = n > 0 && n <= MaxHeaderBytes && n <= int(declared)-5 && int(declared)-5-n <= MaxBinaryPayload
		}
		if valid && err != nil {
			t.Fatal("complete valid frame was rejected", err)
		}
		if err != nil {
			if kind != 0 || payload != nil || !(errors.Is(err, ErrMalformedFrame) || errors.Is(err, ErrTruncatedFrame) || errors.Is(err, ErrFrameTooLarge)) {
				t.Fatalf("partial frame escaped after error: kind=%d bytes=%d err=%v", kind, len(payload), err)
			}
			return
		}
		if declared == 0 || int(declared) > len(body) || len(payload) != int(declared)-1 || !bytes.Equal(payload, body[1:declared]) || kind != body[0] {
			t.Fatal("accepted frame has inconsistent boundaries")
		}
		switch kind {
		case FrameJSON:
			if len(payload) > MaxJSONBytes {
				t.Fatal("JSON frame bypassed its limit")
			}
		case FrameBinary:
			if len(payload) < 4 {
				t.Fatal("binary frame has no header length")
			}
			n := int(binary.BigEndian.Uint32(payload[:4]))
			if n <= 0 || n > MaxHeaderBytes || n > len(payload)-4 || len(payload)-4-n > MaxBinaryPayload {
				t.Fatal("binary frame accepted invalid header or payload bounds")
			}
		default:
			t.Fatal("unknown frame kind accepted")
		}
		var encoded bytes.Buffer
		if err := WriteFrame(&encoded, kind, payload); err != nil || !bytes.Equal(encoded.Bytes(), raw[:4+declared]) {
			t.Fatal("accepted frame did not round-trip byte-for-byte", err)
		}
	})
}
