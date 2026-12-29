package imagebridge

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"time"
)

const (
	KTR1Magic       = "KTR1"
	HeaderSize      = 12
	MinMetadataSize = 2
	MaxMetadataSize = 4 * 1024 * 1024
	MaxPayloadSize  = 512 * 1024 * 1024
	ProtocolMin     = 1
	ProtocolMax     = 1
	DefaultTimeout  = 120 * time.Second
	OCRTimeout      = 90 * time.Second
)

const ProtocolIncompatibleCode = "NATIVE_PROTOCOL_INCOMPATIBLE"

var (
	ErrWorkerUnavailable = errors.New("NATIVE_WORKER_UNAVAILABLE")
	ErrWorkerClosed      = errors.New("WORKER_CLOSED")
)

// ProtocolError mirrors NativeProtocolError from src/native.js & desktop/native-worker.cjs.
type ProtocolError struct {
	Detail string
}

func (e *ProtocolError) Error() string {
	return "Native protocol incompatible: " + e.Detail
}

// Reply is a decoded KTR1 response frame.
type Reply struct {
	Meta map[string]any
	Data []byte
}

// ProgressCallback receives streaming KTR1 progress events emitted before the final reply.
type ProgressCallback func(progress float64, stage string)

// WorkerClient manages a local child process speaking KTR1 over stdin/stdout (no HTTP server).
type WorkerClient struct {
	mu              sync.Mutex
	initOnce        sync.Once
	stream          chan struct{}
	shutdown        chan struct{}
	closeOnce       sync.Once
	terminate       func()
	executable      string
	ocrDir          string
	isolated        bool
	cmd             *exec.Cmd
	stdin           io.WriteCloser
	stdout          *bufio.Reader
	protocolVersion int
	protocolErr     error
}

type WorkerOptions struct {
	OCRDirectory string
	Isolated     bool
}

func NewWorkerClient(executable string, opts WorkerOptions) *WorkerClient {
	ocrDir := opts.OCRDirectory
	if ocrDir == "" && executable != "" {
		ocrDir = filepath.Join(filepath.Dir(executable), "ocr")
	}
	return &WorkerClient{
		executable: executable,
		ocrDir:     ocrDir,
		isolated:   opts.Isolated,
	}
}

// Keep the zero-value client usable as an unavailable worker.
func (w *WorkerClient) initChannels() {
	w.initOnce.Do(func() {
		w.stream = make(chan struct{}, 1)
		w.shutdown = make(chan struct{})
	})
}

func (w *WorkerClient) Available() bool {
	if w.executable == "" {
		return false
	}
	info, err := os.Stat(w.executable)
	return err == nil && !info.IsDir()
}

func (w *WorkerClient) startLocked() error {
	if w.cmd != nil {
		return nil
	}
	if !w.Available() {
		return ErrWorkerUnavailable
	}
	cmd := exec.Command(w.executable, "--rpc")
	configureProcessGroup(cmd, w.isolated)
	env := os.Environ()
	if w.ocrDir != "" {
		tessName := "tesseract"
		if os.PathSeparator == '\\' {
			tessName = "tesseract.exe"
		}
		tessPath := filepath.Join(w.ocrDir, tessName)
		if _, err := os.Stat(tessPath); err == nil && os.Getenv("KHUNG_THOAI_TESSERACT") == "" {
			env = append(env, "KHUNG_THOAI_TESSERACT="+tessPath, "TESSDATA_PREFIX="+filepath.Join(w.ocrDir, "tessdata"))
		}
	}
	cmd.Env = env
	// Nil stderr goes directly to the null device. A copied pipe could keep
	// Wait blocked on a descendant that inherited the worker's stderr.
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return err
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return err
	}
	terminate, err := processTerminator(cmd, w.isolated)
	if err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return err
	}
	w.terminate = sync.OnceFunc(terminate)
	w.cmd = cmd
	w.stdin = stdin
	w.stdout = bufio.NewReaderSize(stdout, 64*1024)
	return nil
}

func (w *WorkerClient) stopLocked() {
	if w.stdin != nil {
		_ = w.stdin.Close()
		w.stdin = nil
	}
	if w.cmd != nil {
		w.terminate()
		_ = w.cmd.Wait()
		w.cmd = nil
		w.terminate = nil
	}
	w.stdout = nil
}

func (w *WorkerClient) Close() {
	w.initChannels()
	w.closeOnce.Do(func() { close(w.shutdown) })
	w.mu.Lock()
	defer w.mu.Unlock()
	w.stopLocked()
}

func (w *WorkerClient) interrupted(ctx context.Context) error {
	select {
	case <-w.shutdown:
		return ErrWorkerClosed
	default:
		return ctx.Err()
	}
}

// NegotiateProtocol verifies protocol range overlap and version pinning per connection.
func NegotiateProtocol(reply map[string]any, negotiated int) (int, error) {
	intField := func(key string) (int, bool) {
		v, ok := reply[key]
		if !ok || v == nil {
			return 0, false
		}
		switch n := v.(type) {
		case float64:
			if float64(int(n)) == n {
				return int(n), true
			}
		case int:
			return n, true
		}
		return 0, false
	}
	ver, hasVer := intField("protocolVersion")
	if !hasVer {
		ver, hasVer = intField("version")
	}
	minP, hasMin := intField("minProtocol")
	if !hasMin {
		minP, hasMin = ver, hasVer
	}
	maxP, hasMax := intField("maxProtocol")
	if !hasMax {
		maxP, hasMax = ver, hasVer
	}
	if !hasVer || !hasMin || !hasMax || minP > maxP {
		return 0, errors.New("INVALID_PROTOCOL_METADATA")
	}
	target := negotiated
	if target == 0 {
		target = ProtocolMax
		if maxP < target {
			target = maxP
		}
	}
	if minP > ProtocolMax || maxP < ProtocolMin {
		return 0, &ProtocolError{Detail: fmt.Sprintf("worker supports %d-%d, app supports %d-%d.", minP, maxP, ProtocolMin, ProtocolMax)}
	}
	if ver != target {
		return 0, &ProtocolError{Detail: fmt.Sprintf("worker replied with protocol %d after agreeing on %d.", ver, target)}
	}
	return target, nil
}

// Call executes one KTR1 RPC request synchronously on the worker stream, respecting context cancellation and timeout.
func (w *WorkerClient) Call(ctx context.Context, operation string, options map[string]any, payload []byte, onProgress ProgressCallback) (Reply, error) {
	if len(payload) > MaxPayloadSize {
		return Reply{}, errors.New("PAYLOAD_TOO_LARGE")
	}
	if options == nil {
		options = map[string]any{}
	}

	timeout := DefaultTimeout
	if operation == "ocr" {
		timeout = OCRTimeout
	}
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// Only one exchange owns the stream, including while a progress callback
	// runs. Waiting callers can abandon the queue without killing that exchange.
	w.initChannels()
	select {
	case w.stream <- struct{}{}:
		defer func() { <-w.stream }()
	case <-w.shutdown:
		return Reply{}, ErrWorkerClosed
	case <-callCtx.Done():
		return Reply{}, w.interrupted(callCtx)
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if err := w.interrupted(callCtx); err != nil {
		return Reply{}, err
	}
	if w.protocolErr != nil {
		return Reply{}, w.protocolErr
	}
	ver := w.protocolVersion
	if ver == 0 {
		ver = ProtocolMin
	}
	metaObj := map[string]any{
		"version":   ver,
		"operation": operation,
		"options":   options,
		"protocol":  map[string]int{"min": ProtocolMin, "max": ProtocolMax},
	}
	metaBytes, err := json.Marshal(metaObj)
	if err != nil {
		return Reply{}, err
	}
	if len(metaBytes) < MinMetadataSize || len(metaBytes) > MaxMetadataSize {
		return Reply{}, errors.New("METADATA_OUT_OF_BOUNDS")
	}

	var header [HeaderSize]byte
	copy(header[:4], KTR1Magic)
	binary.LittleEndian.PutUint32(header[4:8], uint32(len(metaBytes)))
	binary.LittleEndian.PutUint32(header[8:12], uint32(len(payload)))

	if err := w.interrupted(callCtx); err != nil {
		return Reply{}, err
	}
	if err := w.startLocked(); err != nil {
		if errors.Is(err, ErrWorkerUnavailable) {
			return Reply{}, err
		}
		return Reply{}, fmt.Errorf("%w: %w", ErrWorkerUnavailable, err)
	}
	return w.runLocked(callCtx, header, metaBytes, payload, onProgress)
}

func (w *WorkerClient) runLocked(ctx context.Context, header [HeaderSize]byte, metaBytes, payload []byte, onProgress ProgressCallback) (reply Reply, err error) {
	// Pin the terminator to this process and join before the stream is reused.
	// The deferred context cancellation must never kill the next caller's child.
	terminate := w.terminate
	done := make(chan struct{})
	joined := make(chan struct{})
	go func() {
		defer close(joined)
		select {
		case <-ctx.Done():
			terminate()
		case <-w.shutdown:
			terminate()
		case <-done:
		}
	}()
	// Join before checking cancellation: a watchdog winning the race with a
	// buffered reply must not leave a dead worker marked reusable.
	defer func() {
		close(done)
		<-joined
		if interrupted := w.interrupted(ctx); interrupted != nil {
			reply, err = Reply{}, interrupted
			w.stopLocked()
			return
		}
		// Application errors and protocol mismatch consume an entire frame;
		// a callback panic or a truncated exchange leaves the stream unusable.
		if reply.Meta == nil && w.protocolErr == nil {
			w.stopLocked()
		}
	}()
	if err := w.interrupted(ctx); err != nil {
		return Reply{}, err
	}
	if _, err := w.stdin.Write(header[:]); err != nil {
		return Reply{}, err
	}
	if _, err := w.stdin.Write(metaBytes); err != nil {
		return Reply{}, err
	}
	if len(payload) > 0 {
		if _, err := w.stdin.Write(payload); err != nil {
			return Reply{}, err
		}
	}

	for {
		if err := w.interrupted(ctx); err != nil {
			return Reply{}, err
		}
		var rHeader [HeaderSize]byte
		if _, err := io.ReadFull(w.stdout, rHeader[:]); err != nil {
			return Reply{}, fmt.Errorf("KTR1_FRAME_READ_ERROR: %w", err)
		}
		if string(rHeader[:4]) != KTR1Magic {
			return Reply{}, errors.New("KTR1_INVALID_MAGIC")
		}
		rMetaLen := binary.LittleEndian.Uint32(rHeader[4:8])
		rDataLen := binary.LittleEndian.Uint32(rHeader[8:12])
		if rMetaLen < MinMetadataSize || rMetaLen > MaxMetadataSize || rDataLen > MaxPayloadSize {
			return Reply{}, errors.New("KTR1_FRAME_OUT_OF_BOUNDS")
		}
		rMetaBytes := make([]byte, rMetaLen)
		if _, err := io.ReadFull(w.stdout, rMetaBytes); err != nil {
			return Reply{}, fmt.Errorf("KTR1_META_TRUNCATED: %w", err)
		}
		var rData []byte
		if rDataLen > 0 {
			rData = make([]byte, rDataLen)
			if _, err := io.ReadFull(w.stdout, rData); err != nil {
				return Reply{}, fmt.Errorf("KTR1_PAYLOAD_TRUNCATED: %w", err)
			}
		}

		var meta map[string]any
		if err := json.Unmarshal(rMetaBytes, &meta); err != nil {
			return Reply{}, errors.New("KTR1_INVALID_JSON")
		}

		// Intermediate progress frame before the final reply.
		if ev, _ := meta["event"].(string); ev == "progress" {
			if onProgress != nil {
				prog, _ := meta["progress"].(float64)
				stage, _ := meta["stage"].(string)
				func() {
					w.mu.Unlock()
					defer w.mu.Lock()
					onProgress(prog, stage)
				}()
			}
			continue
		}

		negotiated, protoErr := NegotiateProtocol(meta, w.protocolVersion)
		if protoErr != nil {
			var pe *ProtocolError
			if errors.As(protoErr, &pe) {
				// Preserve process alive for open handles per KTR1 contract.
				w.protocolErr = pe
				return Reply{}, pe
			}
			return Reply{}, protoErr
		}
		w.protocolVersion = negotiated

		okVal, hasOK := meta["ok"].(bool)
		if !hasOK {
			return Reply{}, errors.New("KTR1_MISSING_OK_FLAG")
		}
		if !okVal {
			msg, _ := meta["error"].(string)
			if msg == "" {
				msg = "NATIVE_OPERATION_FAILED"
			}
			return Reply{Meta: meta}, errors.New(msg)
		}
		return Reply{Meta: meta, Data: rData}, nil
	}
}
