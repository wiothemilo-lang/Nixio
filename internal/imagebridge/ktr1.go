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
	executable      string
	ocrDir          string
	isolated        bool
	cmd             *exec.Cmd
	stdin           io.WriteCloser
	stdout          *bufio.Reader
	protocolVersion int
	protocolErr     error
	closed          bool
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
		return errors.New("NATIVE_WORKER_UNAVAILABLE")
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
	// Keep stderr bounded & isolated from stdout KTR1 framing.
	cmd.Stderr = io.Discard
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
		killProcessTree(w.cmd, w.isolated)
		_ = w.cmd.Wait()
		w.cmd = nil
	}
	w.stdout = nil
}

func (w *WorkerClient) Close() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.closed = true
	w.stopLocked()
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

	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return Reply{}, errors.New("WORKER_CLOSED")
	}
	if w.protocolErr != nil {
		return Reply{}, w.protocolErr
	}
	if err := w.startLocked(); err != nil {
		return Reply{}, err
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

	// Cancellation watchdog: if ctx expires mid-call, kill the worker process tree to unblock stdio reads.
	done := make(chan struct{})
	var canceledMu sync.Mutex
	wasCanceled := false
	go func() {
		select {
		case <-callCtx.Done():
			canceledMu.Lock()
			wasCanceled = true
			canceledMu.Unlock()
			if w.cmd != nil {
				killProcessTree(w.cmd, w.isolated)
			}
		case <-done:
		}
	}()
	defer close(done)

	if _, err := w.stdin.Write(header[:]); err != nil {
		w.stopLocked()
		return Reply{}, err
	}
	if _, err := w.stdin.Write(metaBytes); err != nil {
		w.stopLocked()
		return Reply{}, err
	}
	if len(payload) > 0 {
		if _, err := w.stdin.Write(payload); err != nil {
			w.stopLocked()
			return Reply{}, err
		}
	}

	for {
		var rHeader [HeaderSize]byte
		if _, err := io.ReadFull(w.stdout, rHeader[:]); err != nil {
			w.stopLocked()
			canceledMu.Lock()
			c := wasCanceled
			canceledMu.Unlock()
			if c {
				return Reply{}, callCtx.Err()
			}
			return Reply{}, fmt.Errorf("KTR1_FRAME_READ_ERROR: %w", err)
		}
		if string(rHeader[:4]) != KTR1Magic {
			w.stopLocked()
			return Reply{}, errors.New("KTR1_INVALID_MAGIC")
		}
		rMetaLen := binary.LittleEndian.Uint32(rHeader[4:8])
		rDataLen := binary.LittleEndian.Uint32(rHeader[8:12])
		if rMetaLen < MinMetadataSize || rMetaLen > MaxMetadataSize || rDataLen > MaxPayloadSize {
			w.stopLocked()
			return Reply{}, errors.New("KTR1_FRAME_OUT_OF_BOUNDS")
		}
		rMetaBytes := make([]byte, rMetaLen)
		if _, err := io.ReadFull(w.stdout, rMetaBytes); err != nil {
			w.stopLocked()
			return Reply{}, fmt.Errorf("KTR1_META_TRUNCATED: %w", err)
		}
		var rData []byte
		if rDataLen > 0 {
			rData = make([]byte, rDataLen)
			if _, err := io.ReadFull(w.stdout, rData); err != nil {
				w.stopLocked()
				return Reply{}, fmt.Errorf("KTR1_PAYLOAD_TRUNCATED: %w", err)
			}
		}

		var meta map[string]any
		if err := json.Unmarshal(rMetaBytes, &meta); err != nil {
			w.stopLocked()
			return Reply{}, errors.New("KTR1_INVALID_JSON")
		}

		// Intermediate progress frame before the final reply.
		if ev, _ := meta["event"].(string); ev == "progress" {
			if onProgress != nil {
				prog, _ := meta["progress"].(float64)
				stage, _ := meta["stage"].(string)
				onProgress(prog, stage)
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
			w.stopLocked()
			return Reply{}, protoErr
		}
		w.protocolVersion = negotiated

		okVal, hasOK := meta["ok"].(bool)
		if !hasOK {
			w.stopLocked()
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
