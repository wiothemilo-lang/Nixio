package imagebridge

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
	"time"
)

const helperEnv = "NIXIO_TEST_KTR1_CHILD"

// The test executable speaks KTR1 only when explicitly launched by this suite.
func TestMain(m *testing.M) {
	if len(os.Args) == 2 && os.Getenv(helperEnv) == "1" {
		switch os.Args[1] {
		case "--rpc":
			serveFixture()
			os.Exit(0)
		case "--hold-pipe":
			// A surviving OCR descendant keeps the inherited reply pipe open.
			time.Sleep(4 * time.Second)
			os.Exit(0)
		}
	}
	os.Exit(m.Run())
}

func fixtureFrame(meta string, data string) []byte {
	buf := make([]byte, HeaderSize, HeaderSize+len(meta)+len(data))
	copy(buf, KTR1Magic)
	binary.LittleEndian.PutUint32(buf[4:], uint32(len(meta)))
	binary.LittleEndian.PutUint32(buf[8:], uint32(len(data)))
	return append(append(buf, meta...), data...)
}

func serveFixture() {
	progress := fixtureFrame(`{"version":1,"event":"progress","progress":25,"stage":"ready"}`, "")
	for {
		var header [HeaderSize]byte
		if _, err := io.ReadFull(os.Stdin, header[:]); err != nil || string(header[:4]) != KTR1Magic {
			return
		}
		size := binary.LittleEndian.Uint32(header[4:])
		if size > MaxMetadataSize {
			return
		}
		meta := make([]byte, size)
		var req struct{ Operation string }
		if _, err := io.ReadFull(os.Stdin, meta); err != nil || json.Unmarshal(meta, &req) != nil {
			return
		}
		if _, err := io.CopyN(io.Discard, os.Stdin, int64(binary.LittleEndian.Uint32(header[8:]))); err != nil {
			return
		}
		final := fixtureFrame(`{"version":1,"ok":true}`, req.Operation)
		switch req.Operation {
		case "hang", "tree", "partial":
			if req.Operation == "tree" {
				child := exec.Command(os.Args[0], "--hold-pipe")
				child.Stdout = os.Stdout
				if err := child.Start(); err != nil {
					return
				}
				progress = fixtureFrame(fmt.Sprintf(`{"version":1,"event":"progress","progress":25,"stage":"%d"}`, child.Process.Pid), "")
			}
			if req.Operation == "partial" {
				progress = append(progress, final[:len(final)-1]...)
			}
			_, _ = os.Stdout.Write(progress)
			time.Sleep(6 * time.Second)
			return
		case "late":
			// Both frames can already be buffered when progress cancels the call.
			final = append(progress, final...)
		case "truncated":
			_, _ = os.Stdout.Write(final[:len(final)-1])
			return
		case "failed":
			final = fixtureFrame(`{"version":1,"ok":false,"error":"fixture failed"}`, "")
		case "mismatch":
			final = fixtureFrame(`{"version":2,"ok":true}`, "")
		}
		if _, err := os.Stdout.Write(final); err != nil {
			return
		}
	}
}

func fixtureClient(t *testing.T) *WorkerClient {
	t.Helper()
	t.Setenv(helperEnv, "1")
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	w := NewWorkerClient(bin, WorkerOptions{Isolated: true})
	t.Cleanup(w.Close)
	return w
}

func expectFreshReply(t *testing.T, w *WorkerClient) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	r, err := w.Call(ctx, "fresh", nil, nil, nil)
	if err != nil || string(r.Data) != "fresh" {
		t.Fatalf("fresh call received stale data %q or error %v", r.Data, err)
	}
}

func TestOfflineMissingAndPreCanceledWorker(t *testing.T) {
	var empty WorkerClient
	if _, err := empty.Call(context.Background(), "missing", nil, nil, nil); !errors.Is(err, ErrWorkerUnavailable) {
		t.Fatalf("zero-value client: %v", err)
	}
	empty.Close()
	empty.Close()
	if _, err := empty.Call(context.Background(), "after", nil, nil, nil); !errors.Is(err, ErrWorkerClosed) {
		t.Fatalf("zero-value client after close: %v", err)
	}
	w := NewWorkerClient(filepath.Join(t.TempDir(), "absent"), WorkerOptions{})
	defer w.Close()
	if _, err := w.Call(context.Background(), "missing", nil, nil, nil); err == nil || err.Error() != "NATIVE_WORKER_UNAVAILABLE" || w.cmd != nil {
		t.Fatalf("missing worker: %v", err)
	} else if !errors.Is(err, ErrWorkerUnavailable) {
		t.Fatal("missing worker must return a stable error")
	}
	w = fixtureClient(t)
	expectFreshReply(t, w)
	previous := w.cmd
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := w.Call(ctx, "ignored", nil, nil, nil); !errors.Is(err, context.Canceled) || w.cmd != previous {
		t.Errorf("pre-canceled call affected idle worker: %v, reused=%t", err, w.cmd == previous)
	}
}

func TestOfflineCancelAndRestart(t *testing.T) {
	for _, op := range []string{"hang", "late", "partial", "tree"} {
		t.Run(op, func(t *testing.T) {
			w := fixtureClient(t)
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			var start time.Time
			var child *exec.Cmd
			var descendant *os.Process
			r, err := w.Call(ctx, op, nil, nil, func(_ float64, stage string) {
				if op == "tree" && runtime.GOOS == "windows" {
					// Acquire a handle before terminating the Job Object. On Unix a
					// grandchild cannot be waited on by this process.
					pid, err := strconv.Atoi(stage)
					if err == nil {
						descendant, err = os.FindProcess(pid)
					}
					if err != nil {
						t.Errorf("open fixture descendant: %v", err)
					}
				}
				if stage == "ready" || op == "tree" {
					child = w.cmd
					start = time.Now()
					cancel()
				}
			})
			if child == nil {
				t.Fatalf("fixture did not confirm startup: %v", err)
			}
			if !errors.Is(err, context.Canceled) || r.Meta != nil || r.Data != nil {
				t.Errorf("unexpected result after cancellation: %q, %v", r.Data, err)
			}
			if descendant != nil {
				state, err := descendant.Wait()
				if err != nil || state.Success() {
					t.Errorf("descendant survived cancellation: %v, %v", state, err)
				}
			}
			if elapsed := time.Since(start); elapsed > 2*time.Second {
				t.Errorf("process tree cancellation took %v", elapsed)
			}
			if child.ProcessState == nil || w.cmd != nil || w.stdin != nil || w.stdout != nil {
				t.Error("canceled child not reaped or streams still attached")
			}
			expectFreshReply(t, w)
		})
	}
}

func TestOfflineCloseDuringProgress(t *testing.T) {
	w := fixtureClient(t)
	var child *exec.Cmd
	r, err := w.Call(context.Background(), "late", nil, nil, func(float64, string) {
		child = w.cmd
		w.Close()
	})
	if !errors.Is(err, ErrWorkerClosed) || r.Data != nil || child == nil || child.ProcessState == nil || w.cmd != nil {
		t.Fatalf("progress close did not reap worker and suppress buffered reply: %q, %v", r.Data, err)
	}
}

func TestOfflineApplicationErrorAndProtocolMismatchKeepHandles(t *testing.T) {
	w := fixtureClient(t)
	expectFreshReply(t, w)
	child := w.cmd
	if _, err := w.Call(context.Background(), "failed", nil, nil, nil); err == nil || err.Error() != "fixture failed" {
		t.Fatalf("application error: %v", err)
	}
	expectFreshReply(t, w)
	var mismatch *ProtocolError
	if _, err := w.Call(context.Background(), "mismatch", nil, nil, nil); !errors.As(err, &mismatch) {
		t.Fatalf("protocol mismatch: %v", err)
	}
	if _, err := w.Call(context.Background(), "fresh", nil, nil, nil); err != mismatch || w.cmd != child || child.ProcessState != nil {
		t.Fatalf("poisoned connection reused or handles discarded: %v", err)
	}
}

func TestOfflineQueuedCancellationAndConcurrentClose(t *testing.T) {
	w := fixtureClient(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	ready := make(chan *exec.Cmd, 1)
	ended := make(chan error, 1)
	go func() {
		_, err := w.Call(ctx, "hang", nil, nil, func(float64, string) { ready <- w.cmd })
		ended <- err
	}()
	var child *exec.Cmd
	select {
	case child = <-ready:
	case err := <-ended:
		t.Fatalf("fixture exited before progress: %v", err)
	}
	waiting, stop := context.WithTimeout(ctx, 30*time.Millisecond)
	defer stop()
	queued := make(chan error, 1)
	go func() {
		_, err := w.Call(waiting, "queued", nil, nil, nil)
		queued <- err
	}()
	select {
	case err := <-queued:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("queued deadline: %v", err)
		}
	case <-time.After(time.Second):
		t.Error("queued deadline blocked behind active I/O")
	}
	closed := make(chan struct{}, 2)
	for range 2 {
		go func() { w.Close(); closed <- struct{}{} }()
	}
	for range 2 {
		select {
		case <-closed:
		case <-time.After(time.Second):
			t.Error("Close blocked behind active I/O")
			cancel()
			<-closed
		}
	}
	if err := <-ended; err == nil || err.Error() != "WORKER_CLOSED" {
		t.Errorf("active call did not report closure: %v", err)
	}
	if child.ProcessState == nil || w.cmd != nil {
		t.Error("Close returned without reaping child")
	}
	if _, err := w.Call(ctx, "after", nil, nil, nil); err == nil || err.Error() != "WORKER_CLOSED" {
		t.Errorf("post-close call: %v", err)
	}
}

func TestOfflineTruncatedWorkerRestarts(t *testing.T) {
	w := fixtureClient(t)
	if _, err := w.Call(context.Background(), "truncated", nil, nil, nil); err == nil || w.cmd != nil {
		t.Fatal("truncated reply left child attached")
	}
	expectFreshReply(t, w)
}
