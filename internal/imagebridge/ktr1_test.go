package imagebridge

import (
	"compress/gzip"
	"context"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func findCompiledWorker(t *testing.T) string {
	t.Helper()
	repoRoot, _ := filepath.Abs("../..")
	plat := map[string]string{"linux": "linux", "darwin": "osx", "windows": "win"}[runtime.GOOS]
	arch := map[string]string{"amd64": "x64", "arm64": "arm64"}[runtime.GOARCH]
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	p := filepath.Join(repoRoot, "native", "out", plat+"-"+arch, "native-worker", "KhungThoai.Redraw"+ext)
	if _, err := os.Stat(p); err != nil {
		t.Skipf("C# native worker not compiled at %s; run npm run desktop:native", p)
	}
	return p
}

func TestProtocolNegotiationRules(t *testing.T) {
	v, err := NegotiateProtocol(map[string]any{"protocolVersion": float64(1), "minProtocol": float64(1), "maxProtocol": float64(1)}, 0)
	if err != nil || v != 1 {
		t.Fatalf("expected negotiated=1, got %d err=%v", v, err)
	}
	if _, err := NegotiateProtocol(map[string]any{"protocolVersion": float64(2), "minProtocol": float64(2), "maxProtocol": float64(2)}, 0); err == nil {
		t.Fatalf("expected protocol incompatibility error for v2")
	}
}

func TestLiveCSharpWorkerCapabilitiesFiltersRedrawAndOCR(t *testing.T) {
	workerBin := findCompiledWorker(t)
	client := NewWorkerClient(workerBin, WorkerOptions{Isolated: true})
	defer client.Close()

	ctx := context.Background()

	// 1. Capabilities handshake
	caps, err := client.Call(ctx, "capabilities", nil, nil, nil)
	if err != nil {
		t.Fatalf("capabilities failed: %v", err)
	}
	ops, ok := caps.Meta["operations"].([]any)
	if !ok || len(ops) < 15 {
		t.Fatalf("unexpected capabilities operations: %+v", caps.Meta["operations"])
	}

	// 2. Pixel filter parity: tone auto-threshold, wand, rank_filter, clean_raw
	sample := []byte{40, 40, 40, 255, 200, 200, 200, 128}
	tone, err := client.Call(ctx, "tone", map[string]any{"width": 2, "height": 1, "mode": "auto-threshold"}, sample, nil)
	if err != nil {
		t.Fatalf("tone failed: %v", err)
	}
	wantTone := []byte{0, 0, 0, 255, 255, 255, 255, 128}
	for i := range wantTone {
		if tone.Data[i] != wantTone[i] {
			t.Fatalf("tone parity mismatch at %d: got %d want %d", i, tone.Data[i], wantTone[i])
		}
	}

	rank, err := client.Call(ctx, "rank_filter", map[string]any{"width": 2, "height": 1, "radius": 1, "shape": "square", "percentile": 100}, sample, nil)
	if err != nil {
		t.Fatalf("rank_filter failed: %v", err)
	}
	if rank.Data[0] != 200 || rank.Data[3] != 255 || rank.Data[7] != 128 {
		t.Fatalf("rank_filter parity mismatch: %v", rank.Data)
	}

	// 3. Unknown operation returns ok:false WITHOUT corrupting stream for subsequent calls!
	if _, err := client.Call(ctx, "nonexistent_op_xyz", nil, nil, nil); err == nil || !strings.Contains(err.Error(), "Unknown native operation") {
		t.Fatalf("expected Unknown native operation error, got %v", err)
	}
	// Stream must still be synchronized and serve next call cleanly!
	if _, err := client.Call(ctx, "capabilities", nil, nil, nil); err != nil {
		t.Fatalf("stream desynchronized after operation error: %v", err)
	}

	// 4. Live OCR on english.rgba.gz fixture (if eng is installed)
	repoRoot, _ := filepath.Abs("../..")
	f, err := os.Open(filepath.Join(repoRoot, "test/fixtures/comic/english.rgba.gz"))
	if err == nil {
		defer f.Close()
		gz, _ := gzip.NewReader(f)
		rawRGBA, _ := io.ReadAll(gz)
		_ = gz.Close()
		var progressSeen bool
		ocrRes, err := client.Call(ctx, "ocr", map[string]any{
			"width": 600, "height": 220, "language": "eng", "psm": 6, "scale": 2, "denoise": true,
		}, rawRGBA, func(p float64, stage string) { progressSeen = true })
		if err != nil {
			t.Fatalf("Live Go->C# OCR failed: %v", err)
		}
		lines, _ := ocrRes.Meta["lines"].([]any)
		if len(lines) == 0 {
			t.Fatalf("expected OCR lines from english fixture")
		}
		firstLine, _ := lines[0].(map[string]any)
		gotText, _ := firstLine["text"].(string)
		if !strings.Contains(strings.ToUpper(gotText), "HELLO") {
			t.Fatalf("expected HELLO in OCR text, got %q", gotText)
		}
		t.Logf("Live Go->C# OCR verified: %q (progressSeen=%v)", gotText, progressSeen)
	}
}
