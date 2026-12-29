package desktopapi

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/ipc"
	"github.com/wiothemilo-lang/Nixio/internal/render"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

const (
	AttachmentTTL   = 2 * time.Minute
	MaxAttachments  = 1
	MaxPreviewBytes = 24 << 20
	defaultLocale   = "vi"
)

// Options configures the headless core service.
type Options struct {
	UserDataDir string
	WorkerPath  string
	DisableAI   bool
	BuildSHA    string
	ProfileMode string
}

type attachment struct {
	data       []byte
	mimeType   string
	sha256     string
	expires    time.Time
	documentID string
	generation int64
	revision   int64
}

// Service owns one appcore.Controller and serves validated IPC requests.
type Service struct {
	ctrl        *appcore.Controller
	buildSHA    string
	profile     string
	mu          sync.Mutex
	attachments map[string]attachment
	previewSlot chan struct{}
	previewStop context.CancelFunc
	aiEnabled   bool
	closed      bool
}

// New creates a headless service. It never imports Gio or opens a window.
func New(opts Options) *Service {
	if opts.UserDataDir == "" {
		home, _ := os.UserHomeDir()
		opts.UserDataDir = filepath.Join(home, ".config", "nixio-core")
	}
	if opts.BuildSHA == "" {
		opts.BuildSHA = "dev"
	}
	if opts.ProfileMode == "" {
		opts.ProfileMode = "isolated"
	}
	ctrl := appcore.NewController(appcore.Options{
		DisableAI:   opts.DisableAI,
		UserDataDir: opts.UserDataDir,
		WorkerPath:  opts.WorkerPath,
	})
	return &Service{
		ctrl:        ctrl,
		buildSHA:    opts.BuildSHA,
		profile:     opts.ProfileMode,
		attachments: make(map[string]attachment),
		previewSlot: make(chan struct{}, 1),
		aiEnabled:   !opts.DisableAI,
	}
}

// Controller exposes the wrapped controller to Go tests and the CLI only.
func (s *Service) Controller() *appcore.Controller { return s.ctrl }

// Handle executes one IPC request. All results are JSON-safe DTOs.
func (s *Service) Handle(ctx context.Context, req ipc.Request, emitEvent func(ipc.Event), emitBinary func(ipc.BinaryAttachment)) (result any, failure *ipc.Error) {
	s.mu.Lock()
	closed := s.closed
	s.mu.Unlock()
	if closed && req.Method != MethodShutdown {
		return nil, fail(ipc.CodeShutdown, "native.ipc.shutting_down", false, "")
	}
	if ctx.Err() != nil && req.Method != MethodShutdown {
		return nil, mapError(ctx.Err())
	}
	// Every successful cursor-changing request invalidates retained preview bytes.
	defer func() {
		if failure != nil {
			return
		}
		switch req.Method {
		case MethodOpenFile, MethodImportPaths, MethodOpenSample, MethodNewProject, MethodCloseDocument, MethodResolveTrans, MethodApplyCommand, MethodUndo, MethodRedo, MethodSelectPage:
			s.mu.Lock()
			if s.previewStop != nil {
				s.previewStop()
			}
			clear(s.attachments)
			s.mu.Unlock()
		}
	}()
	switch req.Method {
	case MethodHandshake:
		return s.handshake(), nil
	case MethodHealth:
		return s.health(), nil
	case MethodOpenFile:
		var args openFileArgs
		if err := decodeArgs(req.Args, &args); err != nil || strings.TrimSpace(args.Path) == "" {
			return nil, invalidArgs("path is required")
		}
		if err := s.checkCursor(req, false); err != nil {
			return nil, err
		}
		_, err := s.ctrl.OpenFile(args.Path, args.Force)
		return s.mutationResult(err, "")
	case MethodImportPaths:
		var args importPathsArgs
		if err := decodeArgs(req.Args, &args); err != nil || len(args.Paths) == 0 {
			return nil, invalidArgs("paths are required")
		}
		base := s.ctrl.DocumentState()
		if err := validateCursor(req, base, false); err != nil {
			return nil, err
		}
		plan, err := appcore.PlanSmartImportContext(ctx, args.Paths)
		if err != nil {
			return nil, mapError(err)
		}
		_, err = s.ctrl.ImportPages(ctx, base, plan, args.Direction, args.ReverseOrder)
		return s.mutationResult(err, "")
	case MethodOpenSample:
		var args forceArgs
		if err := decodeArgs(req.Args, &args); err != nil {
			return nil, invalidArgs("invalid args")
		}
		if err := s.checkCursor(req, false); err != nil {
			return nil, err
		}
		_, err := s.ctrl.OpenSample(appcore.BuildOfflineSampleProject(), args.Force)
		return s.mutationResult(err, "")
	case MethodNewProject:
		if err := s.checkCursor(req, false); err != nil {
			return nil, err
		}
		_, err := s.ctrl.OpenNewProject(*document.NewEmptyProject(), false)
		return s.mutationResult(err, "")
	case MethodCloseDocument:
		var args forceArgs
		if err := decodeArgs(req.Args, &args); err != nil {
			return nil, invalidArgs("invalid args")
		}
		if err := s.checkCursor(req, false); err != nil {
			return nil, err
		}
		_, err := s.ctrl.CloseDocument(args.Force)
		return s.mutationResult(err, "")
	case MethodResolveTrans:
		var args resolveTransitionArgs
		if err := decodeArgs(req.Args, &args); err != nil {
			return nil, invalidArgs("invalid args")
		}
		_, err := s.ctrl.ResolveTransitionContext(ctx, args.SaveFirst, args.SaveDest)
		return s.mutationResult(err, "")
	case MethodSaveProject:
		var args saveProjectArgs
		if err := decodeArgs(req.Args, &args); err != nil {
			return nil, invalidArgs("invalid args")
		}
		if err := s.checkCursor(req, true); err != nil {
			return nil, err
		}
		res, err := s.ctrl.SaveProject(args.Dest)
		if err != nil {
			return nil, mapError(err)
		}
		s.mu.Lock()
		s.releaseExpiredLocked(time.Now())
		s.mu.Unlock()
		return SaveResult{Version: res.Version, Bytes: res.Bytes, Summary: s.summary()}, nil
	case MethodSaveRecovery:
		id, err := s.ctrl.SaveRecoverySnapshot()
		if err != nil {
			return nil, mapError(err)
		}
		return map[string]string{"snapshotId": id, "status": "verified"}, nil
	case MethodDocumentSummary:
		return s.summary(), nil
	case MethodPageList:
		return s.pages(), nil
	case MethodSelectPage:
		var args selectPageArgs
		if err := decodeArgs(req.Args, &args); err != nil {
			return nil, invalidArgs("invalid args")
		}
		if err := s.checkCursor(req, false); err != nil {
			return nil, err
		}
		if _, err := s.ctrl.SelectPage(args.Index); err != nil {
			return nil, mapError(err)
		}
		return SelectionResult{Summary: s.summary(), Changed: false}, nil
	case MethodApplyCommand:
		var args applyCommandArgs
		if err := decodeArgs(req.Args, &args); err != nil {
			return nil, invalidArgs("invalid command payload")
		}
		if err := s.checkCursor(req, true); err != nil {
			return nil, err
		}
		cmd, bad := buildCommand(args.Command)
		if bad != nil {
			return nil, bad
		}
		base := document.SaveState{ProjectID: req.DocumentID, Generation: req.Generation, Revision: req.ExpectedRevision}
		token, snap, err := s.ctrl.ApplyEdit(base, cmd)
		if err != nil {
			return nil, mapError(err)
		}
		// The engine reports a no-op as a nil error with an empty token and unchanged revision.
		if token.ID == "" {
			return SelectionResult{Summary: snapshotSummary(s.ctrl, snap), Changed: false, NoOp: true}, nil
		}
		return SelectionResult{Summary: snapshotSummary(s.ctrl, snap), Changed: true, UndoToken: token.ID}, nil
	case MethodUndo:
		if err := s.checkCursor(req, false); err != nil {
			return nil, err
		}
		snap, ok := s.ctrl.UndoEdit()
		return SelectionResult{Summary: snapshotSummary(s.ctrl, snap), Changed: ok}, nil
	case MethodRedo:
		if err := s.checkCursor(req, false); err != nil {
			return nil, err
		}
		snap, ok := s.ctrl.RedoEdit()
		return SelectionResult{Summary: snapshotSummary(s.ctrl, snap), Changed: ok}, nil
	case MethodRenderPreview:
		var args renderPreviewArgs
		if err := decodeArgs(req.Args, &args); err != nil {
			return nil, invalidArgs("invalid args")
		}
		return s.renderPreview(ctx, req, args, emitBinary)
	case MethodExportPagePNG:
		var args exportPageArgs
		if err := decodeArgs(req.Args, &args); err != nil || strings.TrimSpace(args.Dest) == "" {
			return nil, invalidArgs("dest is required")
		}
		if err := s.checkCursor(req, false); err != nil {
			return nil, err
		}
		if _, _, err := s.ctrl.ExportPagePNG(args.PageIndex, args.Dest, args.Strict); err != nil {
			return nil, mapError(err)
		}
		info, statErr := os.Stat(args.Dest)
		if statErr != nil {
			return nil, fail(ipc.CodeInternal, "native.export.verify_failed", false, "")
		}
		sum, err := fileSHA256(args.Dest)
		if err != nil {
			return nil, fail(ipc.CodeInternal, "native.export.verify_failed", false, "")
		}
		return ExportResult{Pages: 1, Bytes: info.Size(), SHA256: sum}, nil
	case MethodExportZIP:
		var args exportZipArgs
		if err := decodeArgs(req.Args, &args); err != nil || strings.TrimSpace(args.Dest) == "" {
			return nil, invalidArgs("dest is required")
		}
		if err := s.checkCursor(req, false); err != nil {
			return nil, err
		}
		jobID := args.JobID
		if jobID == "" {
			jobID = req.ID
		}
		summary := s.summary()
		emitProgress := func(done, total int) {
			payload, _ := json.Marshal(map[string]int{"done": done, "total": total})
			emitEvent(ipc.Event{
				Type:       "export.progress",
				JobID:      jobID,
				Generation: summary.Generation,
				Revision:   summary.Revision,
				Payload:    payload,
			})
		}
		n, err := s.ctrl.ExportChapterZIP(ctx, args.Dest, args.Profile, args.Strict, emitProgress)
		if err != nil {
			return nil, mapError(err)
		}
		terminal, _ := json.Marshal(map[string]any{"pages": n, "ok": true})
		emitEvent(ipc.Event{Type: "export.terminal", JobID: jobID, Generation: summary.Generation, Revision: summary.Revision, Payload: terminal})
		info, statErr := os.Stat(args.Dest)
		if statErr != nil {
			return nil, fail(ipc.CodeInternal, "native.export.verify_failed", false, "")
		}
		sum, _ := fileSHA256(args.Dest)
		return ExportResult{Pages: n, Bytes: info.Size(), SHA256: sum}, nil
	case MethodWorkerStatus:
		return s.ctrl.WorkerStatus(), nil
	case MethodWorkerProbe:
		ch, err := s.ctrl.ProbeWorkerAsync(ctx)
		if err != nil {
			return nil, mapError(err)
		}
		if err := <-ch; err != nil {
			return nil, fail(ipc.CodeWorkerUnavailable, "native.worker.probe_failed", true, "")
		}
		return s.ctrl.WorkerStatus(), nil
	case MethodRecentPaths:
		return map[string]any{"paths": s.ctrl.RecentPaths()}, nil
	case MethodTogglePin:
		var args togglePinArgs
		if err := decodeArgs(req.Args, &args); err != nil || strings.TrimSpace(args.Path) == "" {
			return nil, invalidArgs("path is required")
		}
		s.ctrl.TogglePinRecent(args.Path)
		return map[string]bool{"pinned": s.ctrl.IsPinned(args.Path)}, nil
	case MethodSettings:
		return s.settings(), nil
	case MethodShutdown:
		s.mu.Lock()
		s.closed = true
		if s.previewStop != nil {
			s.previewStop()
		}
		s.attachments = map[string]attachment{}
		s.mu.Unlock()
		s.ctrl.Shutdown()
		return map[string]bool{"closed": true}, nil
	default:
		return nil, fail(ipc.CodeUnknownMethod, "native.ipc.unknown_method", false, "unknown method")
	}
}

func (s *Service) handshake() HandshakeResult {
	return HandshakeResult{
		ProtocolMajor: ipc.ProtocolMajor,
		ProtocolMinor: ipc.ProtocolMinor,
		CoreVersion:   ServiceVersion,
		BuildSHA:      s.buildSHA,
		Capabilities:  append([]string(nil), Capabilities...),
		Worker:        s.ctrl.WorkerStatus(),
		ProfileMode:   s.profile,
	}
}

func (s *Service) health() healthResult {
	sum := s.summary()
	return healthResult{
		OK:           true,
		CoreVersion:  ServiceVersion,
		Protocol:     "desktop-v1",
		WorkerReady:  s.ctrl.WorkerAvailable(),
		DocumentOpen: sum.Kind != string(appcore.DocNone),
		Revision:     sum.Revision,
		Generation:   sum.Generation,
	}
}

func (s *Service) summary() DocumentSummary {
	return snapshotSummary(s.ctrl, s.ctrl.Snapshot())
}

func snapshotSummary(ctrl *appcore.Controller, snap document.Snapshot) DocumentSummary {
	out := DocumentSummary{
		ProjectID:      snap.State.ProjectID,
		Kind:           string(ctrl.DocKind()),
		ActivePath:     ctrl.ActivePath(),
		CurrentPage:    -1,
		Generation:     snap.State.Generation,
		Revision:       snap.State.Revision,
		SavedRevision:  snap.State.SavedRevision,
		RecoveryStatus: snap.State.RecoveryStatus,
		Dirty:          snap.State.Dirty,
		CanUndo:        snap.CanUndo,
		CanRedo:        snap.CanRedo,
	}
	if snap.Project != nil {
		out.PageCount = len(snap.Project.Pages)
		out.CurrentPage = snap.Project.CurrentPage
	}
	if path := ctrl.ActivePath(); path != "" {
		out.Title = filepath.Base(path)
	} else if out.Kind == string(appcore.DocSamplePractice) {
		out.Title = "Offline sample (practice)"
	} else if out.Kind == string(appcore.DocNewUnsaved) {
		out.Title = "Unsaved chapter"
	}
	if pt := ctrl.PendingTransition(); pt != nil {
		out.PendingTransition = pt.Kind
		out.PendingDescription = pt.Description
	}
	return out
}

func (s *Service) pages() []PageView {
	snap := s.ctrl.Snapshot()
	if snap.Project == nil {
		return []PageView{}
	}
	out := make([]PageView, 0, len(snap.Project.Pages))
	for i, pg := range snap.Project.Pages {
		pv := PageView{Index: i, ID: pg.ID, Name: pg.Name, Width: pg.Width, Height: pg.Height, Boxes: []BoxView{}, Layers: []LayerView{}}
		for _, bx := range pg.Boxes {
			bv := BoxView{
				ID: bx.ID, Text: bx.Text, Rect: bx.Rect, FontSize: bx.Style.Size, Font: bx.Style.Font,
				Color: bx.Style.Color, Align: bx.Style.Align, Bold: bx.Style.Bold, Italic: bx.Style.Italic,
				Vertical: bx.Style.Vertical, Rotation: bx.Rotation, Fill: bx.Fill, FillShape: bx.Style.FillShape,
				Cleanup: bx.Cleanup,
			}
			if bx.Script != nil {
				bv.Speaker, bv.Source, bv.ScriptState, bv.Notes = bx.Script.Speaker, bx.Script.Source, bx.Script.Status, bx.Script.Notes
			}
			pv.Boxes = append(pv.Boxes, bv)
		}
		layers := pg.Layers
		if len(layers) == 0 {
			layers = domain.DefaultLayers()
		}
		for j, l := range layers {
			pv.Layers = append(pv.Layers, LayerView{Index: j, ID: l.ID, Kind: string(l.Kind), Name: l.Name, Visible: l.Visible, Opacity: l.Opacity, Locked: l.Locked})
		}
		out = append(out, pv)
	}
	return out
}

func (s *Service) settings() settingsResult {
	active, total := s.ctrl.ToolCounts()
	cfg := s.ctrl.AIConfig()
	return settingsResult{
		DocKind:        string(s.ctrl.DocKind()),
		RecentPaths:    s.ctrl.RecentPaths(),
		ToolActive:     active,
		ToolTotal:      total,
		VaultMode:      s.ctrl.CredentialStorageMode(),
		WorkerReady:    s.ctrl.WorkerAvailable(),
		Locale:         defaultLocale,
		AiEnabled:      s.aiEnabled,
		DemoMode:       cfg.DemoMode,
		PermissionMode: string(cfg.Permission),
		Provider:       string(cfg.Provider),
		Model:          cfg.Model,
	}
}

func (s *Service) mutationResult(err error, token string) (any, *ipc.Error) {
	if err != nil {
		return nil, mapError(err)
	}
	return SelectionResult{Summary: s.summary(), Changed: true, UndoToken: token}, nil
}

// checkCursor rejects a request bound to a stale document generation or revision.
func (s *Service) checkCursor(req ipc.Request, requireRevision bool) *ipc.Error {
	return validateCursor(req, s.ctrl.DocumentState(), requireRevision)
}

func validateCursor(req ipc.Request, state document.SaveState, requireRevision bool) *ipc.Error {
	stale := func() *ipc.Error {
		return fail(ipc.CodeStaleRevision, "native.document.stale", true, "document changed")
	}
	if req.Generation != 0 && req.Generation != state.Generation {
		return stale()
	}
	if req.DocumentID != "" && req.DocumentID != state.ProjectID {
		return stale()
	}
	if requireRevision {
		if req.DocumentID == "" || req.Generation == 0 {
			return invalidArgs("documentId and generation are required")
		}
		if req.ExpectedRevision != state.Revision {
			return stale()
		}
	}
	return nil
}

func buildCommand(dto CommandDTO) (document.Command, *ipc.Error) {
	bad := func(detail string) (document.Command, *ipc.Error) { return nil, invalidArgs(detail) }
	switch dto.Type {
	case "update_text":
		if dto.BoxID == "" {
			return bad("boxId is required")
		}
		return document.UpdateBoxTextCommand{PageIndex: dto.PageIndex, BoxID: dto.BoxID, Text: dto.Text, Group: dto.Group}, nil
	case "delete_box":
		if dto.BoxID == "" {
			return bad("boxId is required")
		}
		return document.DeleteBoxCommand{PageIndex: dto.PageIndex, BoxID: dto.BoxID}, nil
	case "adjust_font_size":
		if dto.BoxID == "" || dto.Delta == 0 {
			return bad("boxId and non-zero delta are required")
		}
		return document.AdjustFontSizeCommand{PageIndex: dto.PageIndex, BoxID: dto.BoxID, Delta: dto.Delta}, nil
	case "cycle_shape":
		if dto.BoxID == "" {
			return bad("boxId is required")
		}
		return document.CycleBalloonShapeCommand{PageIndex: dto.PageIndex, BoxID: dto.BoxID}, nil
	case "move_resize":
		if dto.BoxID == "" || dto.Rect == nil {
			return bad("boxId and rect are required")
		}
		return document.MoveResizeBoxCommand{PageIndex: dto.PageIndex, BoxID: dto.BoxID, Rect: *dto.Rect, Group: dto.Group}, nil
	case "rotate":
		if dto.BoxID == "" || dto.Rotation == nil {
			return bad("boxId and rotation are required")
		}
		return document.RotateBoxCommand{PageIndex: dto.PageIndex, BoxID: dto.BoxID, Rotation: *dto.Rotation}, nil
	case "add_box":
		if dto.Rect == nil || dto.Style == nil {
			return bad("rect and style are required")
		}
		return document.AddBoxCommand{PageIndex: dto.PageIndex, Box: domain.Box{Rect: *dto.Rect, Style: *dto.Style, Text: dto.Text}}, nil
	case "set_layer_opacity":
		if dto.LayerIndex == nil || dto.Opacity == nil {
			return bad("layerIndex and opacity are required")
		}
		return document.SetLayerOpacityCommand{PageIndex: dto.PageIndex, LayerIndex: *dto.LayerIndex, Opacity: *dto.Opacity}, nil
	case "toggle_layer_visibility":
		if dto.LayerIndex == nil {
			return bad("layerIndex is required")
		}
		return document.ToggleLayerVisibilityCommand{PageIndex: dto.PageIndex, LayerIndex: *dto.LayerIndex}, nil
	case "toggle_layer_lock":
		if dto.LayerIndex == nil {
			return bad("layerIndex is required")
		}
		return document.ToggleLayerLockCommand{PageIndex: dto.PageIndex, LayerIndex: *dto.LayerIndex}, nil
	default:
		return bad("unknown command type")
	}
}

func (s *Service) renderPreview(ctx context.Context, req ipc.Request, args renderPreviewArgs, emitBinary func(ipc.BinaryAttachment)) (any, *ipc.Error) {
	// The stdio server is sequential. Also bound direct callers before taking
	// the chapter snapshot, so queued work never pins old image payloads.
	select {
	case s.previewSlot <- struct{}{}:
	case <-ctx.Done():
		return nil, mapError(ctx.Err())
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		<-s.previewSlot
		return nil, fail(ipc.CodeShutdown, "native.ipc.shutting_down", false, "")
	}
	ctx, cancel := context.WithCancel(ctx)
	s.previewStop = cancel
	s.mu.Unlock()
	defer func() {
		cancel()
		s.mu.Lock()
		s.previewStop = nil
		s.mu.Unlock()
		<-s.previewSlot
	}()
	snap := s.ctrl.Snapshot()
	if snap.Project == nil || args.PageIndex < 0 || args.PageIndex >= len(snap.Project.Pages) {
		return nil, fail(ipc.CodeNoActivePage, "native.page.not_found", false, "")
	}
	if (req.DocumentID != "" && req.DocumentID != snap.State.ProjectID) || (req.Generation != 0 && req.Generation != snap.State.Generation) {
		return nil, fail(ipc.CodeStaleRevision, "native.document.stale", true, "")
	}
	if (req.DocumentID != "" || req.ExpectedRevision != 0) && req.ExpectedRevision != snap.State.Revision {
		return nil, fail(ipc.CodeStaleRevision, "native.document.stale", true, "")
	}
	page := snap.Project.Pages[args.PageIndex]
	data, width, height, err := encodePreview(ctx, &page, args.Strict, MaxPreviewBytes)
	if err != nil {
		return nil, mapError(err)
	}
	token, err := randomToken()
	if err != nil {
		return nil, fail(ipc.CodeInternal, "native.ipc.internal", true, "")
	}
	sum := sha256.Sum256(data)
	digest := hex.EncodeToString(sum[:])
	now := time.Now()
	s.mu.Lock()
	if s.closed || ctx.Err() != nil {
		s.mu.Unlock()
		return nil, fail(ipc.CodeShutdown, "native.ipc.shutting_down", false, "")
	}
	if !snap.State.SameRevision(s.ctrl.DocumentState()) {
		s.mu.Unlock()
		return nil, mapError(domain.ErrStaleRevision)
	}
	s.releaseExpiredLocked(now)
	if len(s.attachments) >= MaxAttachments {
		s.evictOldestAttachmentLocked()
	}
	s.attachments[token] = attachment{
		data: data, mimeType: "image/png", sha256: digest, expires: now.Add(AttachmentTTL),
		documentID: snap.State.ProjectID, generation: snap.State.Generation, revision: snap.State.Revision,
	}
	s.mu.Unlock()
	emitBinary(ipc.BinaryAttachment{Header: ipc.BinaryHeader{Token: token, MIMEType: "image/png", SHA256: digest}, Data: data})
	return PreviewResult{Token: token, Width: width, Height: height, Bytes: len(data), SHA256: digest}, nil
}

// LookupAttachment returns a preview payload only while it is alive and matches the document cursor.
func (s *Service) LookupAttachment(token, documentID string, generation, revision int64) ([]byte, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	s.releaseExpiredLocked(now)
	a, ok := s.attachments[token]
	if !ok || a.expires.Before(now) {
		return nil, false
	}
	if documentID == "" || a.documentID != documentID || a.generation != generation || a.revision != revision {
		return nil, false
	}
	return append([]byte(nil), a.data...), true
}

func (s *Service) AttachmentCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.releaseExpiredLocked(time.Now())
	return len(s.attachments)
}

func (s *Service) releaseExpiredLocked(now time.Time) {
	state := s.ctrl.DocumentState()
	for token, a := range s.attachments {
		if !a.expires.After(now) || a.documentID != state.ProjectID || a.generation != state.Generation || a.revision != state.Revision {
			delete(s.attachments, token)
		}
	}
}

func (s *Service) evictOldestAttachmentLocked() {
	var oldestToken string
	var oldest time.Time
	for token, a := range s.attachments {
		if oldestToken == "" || a.expires.Before(oldest) {
			oldestToken, oldest = token, a.expires
		}
	}
	if oldestToken != "" {
		delete(s.attachments, oldestToken)
	}
}

func randomToken() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func invalidArgs(detail string) *ipc.Error {
	return fail(ipc.CodeInvalidArgs, "native.ipc.invalid_args", false, detail)
}

func fail(code, key string, retryable bool, detail string) *ipc.Error {
	return &ipc.Error{Code: code, MessageKey: key, Detail: detail, Retryable: retryable}
}

func mapError(err error) *ipc.Error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		// desktop-v1 runs with the lifetime context of the stdio connection.
		return fail(ipc.CodeShutdown, "native.ipc.shutting_down", false, "")
	case errors.Is(err, errPreviewLimit), errors.Is(err, render.ErrImageLimit):
		return fail(ipc.CodeTooLarge, "native.preview.too_large", false, "")
	case errors.Is(err, appcore.ErrImportLimit), errors.Is(err, appcore.ErrImportPageLimit):
		return fail(ipc.CodeTooLarge, "native.ipc.result_too_large", false, "")
	case errors.Is(err, appcore.ErrImportCorrupt), errors.Is(err, appcore.ErrNoImportableImages), errors.Is(err, appcore.ErrImportSourceChanged):
		return fail(ipc.CodeInvalidArgs, "native.project.invalid", false, "")
	case errors.Is(err, appcore.ErrNeedsConfirmation):
		return fail(ipc.CodeNeedsConfirm, "native.document.unsaved_confirmation", false, "")
	case errors.Is(err, appcore.ErrSaveDestinationRequired):
		return fail(ipc.CodeSaveDestRequired, "native.save.destination_required", false, "")
	case errors.Is(err, appcore.ErrNoActivePage):
		return fail(ipc.CodeNoActivePage, "native.page.not_found", false, "")
	case errors.Is(err, appcore.ErrWorkerUnavailable):
		return fail(ipc.CodeWorkerUnavailable, "native.worker.unavailable", true, "")
	case errors.Is(err, domain.ErrStaleRevision):
		return fail(ipc.CodeStaleRevision, "native.document.stale", true, "document changed")
	case errors.Is(err, os.ErrNotExist):
		return fail(ipc.CodeNotFound, "native.file.not_found", false, "")
	case errors.Is(err, storage.ErrZipLimitExceeded):
		return fail(ipc.CodeTooLarge, "native.export.too_large", false, "")
	case errors.Is(err, render.ErrUnsupportedRenderFeature):
		return fail(ipc.CodeUnsupported, "native.render.unsupported_feature", false, "")
	case errors.Is(err, document.ErrPageNotFound):
		return fail(ipc.CodeNoActivePage, "native.page.not_found", false, "")
	case errors.Is(err, domain.ErrLayerLocked):
		return fail(ipc.CodeInvalidArgs, "native.layer.locked", false, "")
	case errors.Is(err, domain.ErrInvalidProject):
		return fail(ipc.CodeInvalidArgs, "native.project.invalid", false, "")
	default:
		return fail(ipc.CodeInternal, "native.ipc.internal", true, "")
	}
}
