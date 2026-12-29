package imagebridge

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

const (
	liveWorkerCycles          = 4
	liveWorkerOCRCycles       = 2
	liveWorkerInterruptCycles = 2
	liveWorkerSuiteBudget     = 90 * time.Second
	liveWorkerCallBudget      = 20 * time.Second
	liveWorkerDeadline        = 3 * time.Second
	liveWorkerStopBudget      = 3 * time.Second
	liveWorkerChildBudget     = 2 * time.Second
	liveWorkerProcessLimit    = 16
	liveOCRWidth              = 600
	liveOCRHeight             = 220
)

// These tests launch the compiled C# binary. The --rpc Go child in
// lifecycle_test.go remains the separate fault-injection transport fixture.
func liveWorkerContext(t *testing.T) context.Context {
	t.Helper()
	// A killed OCR worker cannot run its BMP finally block. Keep all scratch
	// files inside this test's directory, removed after its processes are reaped.
	scratch := t.TempDir()
	for _, key := range []string{"TMP", "TEMP", "TMPDIR"} {
		t.Setenv(key, scratch)
	}
	ctx, cancel := context.WithTimeout(t.Context(), liveWorkerSuiteBudget)
	t.Cleanup(cancel)
	return ctx
}

func liveCSharpWorker(t *testing.T) *WorkerClient {
	t.Helper()
	bin := findCompiledWorker(t)
	f, err := os.Open(bin)
	if err != nil {
		t.Fatal(err)
	}
	h := sha256.New()
	_, readErr := io.Copy(h, f)
	closeErr := f.Close()
	if readErr != nil || closeErr != nil {
		t.Fatalf("hash real worker: read=%v close=%v", readErr, closeErr)
	}
	liveWorkerLog(t, map[string]any{
		"event": "live_csharp_worker", "sha256": fmt.Sprintf("%x", h.Sum(nil)),
		"os": runtime.GOOS, "arch": runtime.GOARCH, "go": runtime.Version(),
		"managed_heap_bytes": nil, "gpu_bytes": nil,
	})
	w := NewWorkerClient(bin, WorkerOptions{Isolated: true})
	t.Cleanup(w.Close)
	return w
}

func liveWorkerLog(t *testing.T, value any) {
	t.Helper()
	if row, ok := value.(map[string]any); ok {
		row["observed_at_utc"] = time.Now().UTC().Format(time.RFC3339Nano)
	}
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%s", data)
}

func liveWorkerCall(t *testing.T, parent context.Context, w *WorkerClient, operation string, options map[string]any, data []byte, progress ProgressCallback) Reply {
	t.Helper()
	ctx, cancel := context.WithTimeout(parent, liveWorkerCallBudget)
	defer cancel()
	start := time.Now()
	reply, err := w.Call(ctx, operation, options, data, progress)
	if err != nil {
		t.Fatalf("real C# %s: %v", operation, err)
	}
	liveWorkerLog(t, map[string]any{
		"event": "live_csharp_call", "operation": operation,
		"elapsed_ns": time.Since(start).Nanoseconds(), "input_bytes": len(data), "output_bytes": len(reply.Data),
	})
	return reply
}

func liveWorkerCommand(t *testing.T, w *WorkerClient) *exec.Cmd {
	t.Helper()
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.cmd == nil || w.cmd.Process == nil || w.cmd.ProcessState != nil {
		t.Fatal("real C# handshake did not leave a running worker")
	}
	return w.cmd
}

func liveObserveWorker(t *testing.T, w *WorkerClient, phase string) *liveWorkerObserver {
	t.Helper()
	o := newLiveWorkerObserver(t, liveWorkerCommand(t, w))
	// Register after the observer's handle cleanup so failure paths terminate
	// the worker and verify exit while the original process handles still exist.
	t.Cleanup(func() {
		w.Close()
		o.assertStopped(t)
	})
	o.sample(t, phase)
	return o
}

func liveAssertReleased(t *testing.T, w *WorkerClient, cmd *exec.Cmd) {
	t.Helper()
	w.mu.Lock()
	defer w.mu.Unlock()
	if cmd.ProcessState == nil || w.cmd != nil || w.stdin != nil || w.stdout != nil || w.terminate != nil || len(w.stream) != 0 {
		t.Error("real C# process was not reaped or the client retained process/stream ownership")
	}
}

func liveWorkerPixels(width, height, seed int) []byte {
	pixels := make([]byte, width*height*4)
	for y := range height {
		for x := range width {
			i := (y*width + x) * 4
			v := byte(40 + (x*3+y*5+seed)%160)
			pixels[i], pixels[i+1], pixels[i+2], pixels[i+3] = v+10, v+5, v, 255
			if (x+y)%31 == 0 {
				pixels[i+3] = 0
			} else if (x+y)%17 == 0 {
				pixels[i+3] = 127
			}
		}
	}
	return pixels
}

func liveAssertInvert(t *testing.T, ctx context.Context, w *WorkerClient, width, height, seed int) {
	t.Helper()
	raw := liveWorkerPixels(width, height, seed)
	want := bytes.Clone(raw)
	for i := 0; i < len(want); i += 4 {
		if want[i+3] != 0 {
			for c := range 3 {
				want[i+c] = 255 - want[i+c]
			}
		}
	}
	before := sha256.Sum256(raw)
	reply := liveWorkerCall(t, ctx, w, "tone", map[string]any{"width": width, "height": height, "mode": "invert"}, raw, nil)
	if !bytes.Equal(reply.Data, want) || sha256.Sum256(raw) != before {
		t.Fatal("real filter returned stale/incorrect pixels or changed its input")
	}
}

func liveOCRFixture(t *testing.T) []byte {
	t.Helper()
	// This repository-authored OCR card has the same RGBA dimensions used by
	// TestLiveCSharpWorkerCapabilitiesFiltersRedrawAndOCR and the JS oracle.
	f, err := os.Open(filepath.Join("..", "..", "test", "fixtures", "comic", "english.rgba.gz"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	defer gz.Close()
	const size = liveOCRWidth * liveOCRHeight * 4
	raw, err := io.ReadAll(io.LimitReader(gz, size+1))
	if err != nil || len(raw) != size {
		t.Fatalf("invalid synthetic English OCR card: bytes=%d err=%v", len(raw), err)
	}
	return raw
}

func liveRequireEnglishOCR(t *testing.T, caps Reply) {
	t.Helper()
	languages, ok := caps.Meta["languages"].([]any)
	if !ok {
		t.Fatal("real capabilities omitted the OCR language list")
	}
	for _, language := range languages {
		if language == "eng" {
			return
		}
	}
	t.Skipf("real worker OCR environment has no eng language: languages=%v ocrError=%v", languages, caps.Meta["ocrError"])
}

func liveAssertEnglishOCR(t *testing.T, ctx context.Context, w *WorkerClient, raw []byte) {
	t.Helper()
	progressSeen := false
	before := sha256.Sum256(raw)
	reply := liveWorkerCall(t, ctx, w, "ocr", map[string]any{
		"width": liveOCRWidth, "height": liveOCRHeight, "language": "eng", "psm": 6, "scale": 2, "denoise": true,
	}, raw, func(float64, string) { progressSeen = true })
	lines, ok := reply.Meta["lines"].([]any)
	var text []string
	for _, line := range lines {
		if entry, ok := line.(map[string]any); ok {
			if value, ok := entry["text"].(string); ok {
				text = append(text, value)
			}
		}
	}
	if !ok || !progressSeen || !strings.Contains(strings.ToUpper(strings.Join(text, " ")), "HELLO WORLD") || len(reply.Data) != 0 || sha256.Sum256(raw) != before {
		t.Fatalf("real OCR did not recognize the synthetic card without mutating input: lines=%v progress=%t", text, progressSeen)
	}
}

func TestLiveCSharpRepeatedOperationsAndClose(t *testing.T) {
	ctx := liveWorkerContext(t)
	w := liveCSharpWorker(t)
	caps := liveWorkerCall(t, ctx, w, "capabilities", nil, nil, nil)
	cmd := liveWorkerCommand(t, w)
	o := liveObserveWorker(t, w, "warm")
	const width, height = 160, 128
	for cycle := range liveWorkerCycles {
		raw := liveWorkerPixels(width, height, cycle)
		before := sha256.Sum256(raw)
		reply := liveWorkerCall(t, ctx, w, "clean_raw", map[string]any{
			"width": width, "height": height, "strength": 0.7, "denoise": true, "sharpen": true, "despeckle": 1,
		}, raw, nil)
		if len(reply.Data) != len(raw) || bytes.Equal(reply.Data, raw) || sha256.Sum256(raw) != before {
			t.Fatal("real cleanup returned no change, an invalid size or mutated input")
		}
		for i := 3; i < len(raw); i += 4 {
			if reply.Data[i] != raw[i] {
				t.Fatal("real cleanup changed source alpha")
			}
		}
		liveAssertInvert(t, ctx, w, width, height, cycle)
		if liveWorkerCommand(t, w) != cmd {
			t.Fatal("successful operations did not reuse the real C# worker")
		}
		o.sample(t, fmt.Sprintf("operations-%d", cycle+1))
	}
	t.Run("repeated-English-OCR", func(t *testing.T) {
		liveRequireEnglishOCR(t, caps)
		raw := liveOCRFixture(t)
		for cycle := range liveWorkerOCRCycles {
			liveAssertEnglishOCR(t, ctx, w, raw)
			if liveWorkerCommand(t, w) != cmd {
				t.Fatal("OCR did not reuse the real C# worker")
			}
			o.sample(t, fmt.Sprintf("ocr-%d", cycle+1))
		}
	})
	w.Close()
	w.Close()
	liveAssertReleased(t, w, cmd)
	o.assertStopped(t)
	if reply, err := w.Call(ctx, "capabilities", nil, nil, nil); !errors.Is(err, ErrWorkerClosed) || reply.Meta != nil || reply.Data != nil {
		t.Fatalf("closed real worker accepted a new request: %v", err)
	}
}

func TestLiveCSharpProgressCancelDeadlineRestartAndClose(t *testing.T) {
	parent := liveWorkerContext(t)
	w := liveCSharpWorker(t)
	liveWorkerCall(t, parent, w, "capabilities", nil, nil, nil)
	// The 9 MiB reply exceeds a stdio pipe buffer. Holding the first progress
	// callback keeps the real exchange active even if pixel processing finishes.
	// The deadline is armed after the capabilities handshake; the callback
	// verifies progress arrived before expiry and holds this exchange until it.
	const width, height = 512, 512
	raw := liveWorkerPixels(width, height, 17)
	options := map[string]any{"width": width, "height": height, "scale": 3, "denoise": true}
	for cycle := range liveWorkerInterruptCycles {
		for _, mode := range []string{"cancel", "deadline"} {
			cmd := liveWorkerCommand(t, w)
			o := liveObserveWorker(t, w, fmt.Sprintf("%s-%d-ready", mode, cycle+1))
			ctx, cancel := context.WithCancel(parent)
			wantErr := error(context.Canceled)
			if mode == "deadline" {
				cancel()
				ctx, cancel = context.WithTimeout(parent, liveWorkerDeadline)
				wantErr = context.DeadlineExceeded
			}
			observed := false
			var interrupted time.Time
			reply, err := w.Call(ctx, "preprocess", options, raw, func(progress float64, stage string) {
				if observed {
					return
				}
				observed = true
				if ctx.Err() != nil || stage == "" || progress < 0 || progress >= 100 {
					t.Error("deadline/cancel preceded real operation progress")
				}
				o.sample(t, mode+"-progress")
				interrupted = time.Now()
				if mode == "cancel" {
					cancel()
				} else {
					<-ctx.Done()
				}
			})
			cancel()
			if !observed || !errors.Is(err, wantErr) || reply.Meta != nil || reply.Data != nil || parent.Err() != nil {
				t.Fatalf("real %s did not suppress its interrupted reply: observed=%t err=%v", mode, observed, err)
			}
			budget := liveWorkerStopBudget
			if mode == "deadline" {
				budget += liveWorkerDeadline
			}
			if time.Since(interrupted) > budget {
				t.Errorf("real %s exceeded bounded interruption time %v", mode, budget)
			}
			liveWorkerLog(t, map[string]any{
				"event": "live_csharp_interruption", "mode": mode, "cycle": cycle + 1,
				"elapsed_ns": time.Since(interrupted).Nanoseconds(), "error": wantErr.Error(), "progress_observed": observed,
			})
			liveAssertReleased(t, w, cmd)
			o.assertStopped(t)
			liveWorkerCall(t, parent, w, "capabilities", nil, nil, nil)
			if liveWorkerCommand(t, w) == cmd {
				t.Fatal("interrupted real worker was reused")
			}
			liveAssertInvert(t, parent, w, 16, 16, cycle+1)
		}
	}
	cmd := liveWorkerCommand(t, w)
	o := liveObserveWorker(t, w, "active-close-ready")
	closed := false
	var closeStarted time.Time
	reply, err := w.Call(parent, "preprocess", options, raw, func(float64, string) {
		if !closed {
			closed = true
			closeStarted = time.Now()
			w.Close()
		}
	})
	if !closed || !errors.Is(err, ErrWorkerClosed) || reply.Meta != nil || reply.Data != nil {
		t.Fatalf("Close during real progress did not suppress the reply: closed=%t err=%v", closed, err)
	}
	if time.Since(closeStarted) > liveWorkerStopBudget {
		t.Error("Close during real preprocessing exceeded its stop budget")
	}
	liveWorkerLog(t, map[string]any{
		"event": "live_csharp_interruption", "mode": "close", "operation": "preprocess",
		"elapsed_ns": time.Since(closeStarted).Nanoseconds(), "error": ErrWorkerClosed.Error(),
	})
	liveAssertReleased(t, w, cmd)
	o.assertStopped(t)
}

func TestLiveCSharpOCRChildCancelAndClose(t *testing.T) {
	parent := liveWorkerContext(t)
	card := liveOCRFixture(t)
	// Twelve text cards keep the actual OCR child observable without a large
	// chapter, artificial executable, or an unbounded workload (1.584 MP).
	const columns, rows = 4, 3
	const width, height = liveOCRWidth * columns, liveOCRHeight * rows
	raw := make([]byte, width*height*4)
	for y := range height {
		for column := range columns {
			source := (y % liveOCRHeight) * liveOCRWidth * 4
			target := (y*width + column*liveOCRWidth) * 4
			copy(raw[target:target+liveOCRWidth*4], card[source:source+liveOCRWidth*4])
		}
	}
	for _, mode := range []string{"cancel", "close"} {
		t.Run(mode, func(t *testing.T) {
			w := liveCSharpWorker(t)
			caps := liveWorkerCall(t, parent, w, "capabilities", nil, nil, nil)
			liveRequireEnglishOCR(t, caps)
			cmd := liveWorkerCommand(t, w)
			o := liveObserveWorker(t, w, mode+"-ocr-ready")
			ctx, cancel := context.WithTimeout(parent, liveWorkerCallBudget)
			defer cancel()
			observed := false
			var interrupted time.Time
			reply, err := w.Call(ctx, "ocr", map[string]any{
				"width": width, "height": height, "language": "eng", "psm": 6, "scale": 1, "denoise": false,
			}, raw, func(progress float64, stage string) {
				if observed || progress < 75 || progress >= 90 {
					return
				}
				observed = true
				o.waitForDescendant(t, ctx)
				o.sample(t, mode+"-ocr-child")
				interrupted = time.Now()
				if mode == "cancel" {
					cancel()
				} else {
					w.Close()
				}
			})
			wantErr := error(context.Canceled)
			if mode == "close" {
				wantErr = ErrWorkerClosed
			}
			if !observed || !errors.Is(err, wantErr) || reply.Meta != nil || reply.Data != nil || parent.Err() != nil {
				t.Fatalf("real OCR %s did not interrupt after preprocessing: observed=%t err=%v", mode, observed, err)
			}
			if time.Since(interrupted) > liveWorkerStopBudget {
				t.Error("real OCR interruption exceeded its stop budget")
			}
			liveWorkerLog(t, map[string]any{
				"event": "live_csharp_interruption", "mode": mode, "operation": "ocr",
				"elapsed_ns": time.Since(interrupted).Nanoseconds(), "error": wantErr.Error(), "progress_observed": observed,
			})
			liveAssertReleased(t, w, cmd)
			o.assertStopped(t)
			if mode == "cancel" {
				liveWorkerCall(t, parent, w, "capabilities", nil, nil, nil)
				if liveWorkerCommand(t, w) == cmd {
					t.Fatal("canceled OCR worker was reused")
				}
				restarted := liveObserveWorker(t, w, "ocr-restarted")
				liveAssertEnglishOCR(t, parent, w, card)
				w.Close()
				restarted.assertStopped(t)
			} else if _, err := w.Call(parent, "capabilities", nil, nil, nil); !errors.Is(err, ErrWorkerClosed) {
				t.Fatalf("closed OCR client restarted: %v", err)
			}
		})
	}
}
