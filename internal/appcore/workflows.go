package appcore

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/draw"
	_ "image/jpeg"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"unicode"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/agent/orchestrator"
	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/render"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

// ---- D01: Smart Import & Chapter Setup ----

type ImportCandidate struct {
	Name        string
	SourcePath  string
	MIME        string
	Width       int
	Height      int
	Size        int64
	Hash        string
	Bytes       []byte
	DuplicateOf string
	Warning     string
	Skip        bool
}

type SmartImportPlan struct {
	Items    []ImportCandidate
	Warnings []string
}

func naturalLess(a, b string) bool {
	extA, extB := strings.ToLower(filepath.Ext(a)), strings.ToLower(filepath.Ext(b))
	stemA := strings.ToLower(strings.TrimSuffix(a, filepath.Ext(a)))
	stemB := strings.ToLower(strings.TrimSuffix(b, filepath.Ext(b)))
	if stemA != stemB {
		return naturalLessRaw(stemA, stemB)
	}
	return extA < extB
}

func naturalLessRaw(a, b string) bool {
	ra, rb := []rune(a), []rune(b)
	ia, ib := 0, 0
	for ia < len(ra) && ib < len(rb) {
		if unicode.IsDigit(ra[ia]) && unicode.IsDigit(rb[ib]) {
			ja, jb := ia, ib
			for ja < len(ra) && unicode.IsDigit(ra[ja]) {
				ja++
			}
			for jb < len(rb) && unicode.IsDigit(rb[jb]) {
				jb++
			}
			na, _ := strconv.Atoi(string(ra[ia:ja]))
			nb, _ := strconv.Atoi(string(rb[ib:jb]))
			if na != nb {
				return na < nb
			}
			if ja-ia != jb-ib {
				return ja-ia < jb-ib
			}
			ia, ib = ja, jb
			continue
		}
		if ra[ia] != rb[ib] {
			return ra[ia] < rb[ib]
		}
		ia++
		ib++
	}
	return len(ra) < len(rb)
}

func detectImageMIME(name string) string {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	default:
		return ""
	}
}

// PlanSmartImport inspects files, directories, or ZIP archives into a validated natural-sorted import plan (D01).
// Never mutates originals; warns on invalid/oversized/unsafe entries and flags exact SHA-256 duplicates.
func PlanSmartImport(paths []string) (SmartImportPlan, error) {
	const maxImageBytes = 32 * 1024 * 1024
	var plan SmartImportPlan
	seenHashes := map[string]string{}

	ingestBytes := func(name, srcPath string, data []byte) {
		mime := detectImageMIME(name)
		if mime == "" {
			plan.Warnings = append(plan.Warnings, fmt.Sprintf("Skipped unsupported file: %s", name))
			return
		}
		if int64(len(data)) == 0 || int64(len(data)) > maxImageBytes {
			plan.Warnings = append(plan.Warnings, fmt.Sprintf("Skipped oversized or empty file: %s", name))
			return
		}
		cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
		if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
			plan.Warnings = append(plan.Warnings, fmt.Sprintf("Skipped corrupt image: %s", name))
			return
		}
		if format == "png" {
			mime = "image/png"
		} else if format == "jpeg" {
			mime = "image/jpeg"
		}
		h := sha256Hex(data)
		dupOf := ""
		warn := ""
		if first, ok := seenHashes[h]; ok {
			dupOf = first
			warn = "duplicate of " + first
		} else {
			seenHashes[h] = name
		}
		plan.Items = append(plan.Items, ImportCandidate{
			Name:        filepath.Base(name),
			SourcePath:  srcPath,
			MIME:        mime,
			Width:       cfg.Width,
			Height:      cfg.Height,
			Size:        int64(len(data)),
			Hash:        h,
			Bytes:       data,
			DuplicateOf: dupOf,
			Warning:     warn,
			Skip:        dupOf != "",
		})
	}

	var expanded []string
	for _, p := range paths {
		info, err := os.Stat(p)
		if err != nil {
			plan.Warnings = append(plan.Warnings, fmt.Sprintf("Unreadable path: %s", filepath.Base(p)))
			continue
		}
		if info.IsDir() {
			entries, err := os.ReadDir(p)
			if err != nil {
				continue
			}
			var names []string
			for _, ent := range entries {
				if !ent.IsDir() {
					names = append(names, ent.Name())
				}
			}
			sort.Slice(names, func(i, j int) bool { return naturalLess(names[i], names[j]) })
			for _, n := range names {
				expanded = append(expanded, filepath.Join(p, n))
			}
		} else {
			expanded = append(expanded, p)
		}
	}

	for _, p := range expanded {
		if strings.EqualFold(filepath.Ext(p), ".zip") {
			zr, err := zip.OpenReader(p)
			if err != nil {
				plan.Warnings = append(plan.Warnings, fmt.Sprintf("Invalid ZIP: %s", filepath.Base(p)))
				continue
			}
			files := append([]*zip.File(nil), zr.File...)
			sort.Slice(files, func(i, j int) bool { return naturalLess(files[i].Name, files[j].Name) })
			for _, zf := range files {
				if zf.FileInfo().IsDir() {
					continue
				}
				data, err := storage.SafeReadZipEntry(zf, maxImageBytes)
				if err != nil {
					plan.Warnings = append(plan.Warnings, fmt.Sprintf("Blocked unsafe ZIP entry: %s", zf.Name))
					continue
				}
				ingestBytes(filepath.Base(zf.Name), p+"#"+zf.Name, data)
			}
			_ = zr.Close()
			continue
		}
		data, err := os.ReadFile(p)
		if err != nil {
			plan.Warnings = append(plan.Warnings, fmt.Sprintf("Could not read: %s", filepath.Base(p)))
			continue
		}
		ingestBytes(filepath.Base(p), p, data)
	}

	sort.SliceStable(plan.Items, func(i, j int) bool { return naturalLess(plan.Items[i].Name, plan.Items[j].Name) })
	return plan, nil
}

// BuildProjectFromImport constructs a validated new chapter project from accepted ImportCandidates (D01).
func BuildProjectFromImport(plan SmartImportPlan, direction string, reverseOrder bool) (domain.Project, error) {
	items := make([]ImportCandidate, 0, len(plan.Items))
	for _, it := range plan.Items {
		if !it.Skip {
			items = append(items, it)
		}
	}
	if len(items) == 0 {
		return domain.Project{}, errors.New("NO_IMPORTABLE_IMAGES")
	}
	if len(items) > domain.ProjectPageLimit {
		items = items[:domain.ProjectPageLimit]
	}
	if reverseOrder {
		for i, j := 0, len(items)-1; i < j; i, j = i+1, j-1 {
			items[i], items[j] = items[j], items[i]
		}
	}
	proj := *document.NewEmptyProject()
	if direction == "ltr" || direction == "rtl" {
		proj.Settings["direction"] = direction
	}
	pages := make([]domain.Page, len(items))
	for i, it := range items {
		pages[i] = domain.Page{
			ID:         fmt.Sprintf("page-%03d", i+1),
			Name:       it.Name,
			Type:       it.MIME,
			Size:       int64(len(it.Bytes)),
			Width:      it.Width,
			Height:     it.Height,
			ImageBytes: it.Bytes,
			Boxes:      []domain.Box{},
			Unplaced:   []domain.UnplacedLine{},
		}
	}
	proj.Pages = pages
	proj.CurrentPage = 0
	return domain.ValidateProject(proj, false)
}

// ---- P1-A7 & D04: Real OCR Review Inbox via C# KTR1 Worker ----

func decodeImageToNRGBA(raw []byte) (*image.NRGBA, int, int, error) {
	src, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, 0, 0, err
	}
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	nrgba := image.NewNRGBA(image.Rect(0, 0, w, h))
	draw.Draw(nrgba, nrgba.Bounds(), src, b.Min, draw.Src)
	return nrgba, w, h, nil
}

// RunPageOCR executes real KTR1 "ocr" on the specified page and stages results in OCRInbox without overwriting existing text.
func (c *Controller) RunPageOCR(ctx context.Context, pageIdx int, language string, psm int, onProgress func(float64, string)) ([]OCRReviewRow, error) {
	if !c.Worker.Available() {
		return nil, ErrWorkerUnavailable
	}
	snap := c.Engine.Snapshot()
	if snap.Project == nil || pageIdx < 0 || pageIdx >= len(snap.Project.Pages) {
		return nil, ErrNoActivePage
	}
	if language == "" {
		language = "eng"
	}
	if psm != 3 && psm != 5 && psm != 6 && psm != 11 {
		psm = 11
	}
	pg := snap.Project.Pages[pageIdx]
	nrgba, w, h, err := decodeImageToNRGBA(pg.ImageBytes)
	if err != nil {
		return nil, fmt.Errorf("decode page for OCR: %w", err)
	}
	reply, err := c.Worker.Call(ctx, "ocr", map[string]any{
		"width":    w,
		"height":   h,
		"language": language,
		"psm":      psm,
		"scale":    2,
		"denoise":  true,
	}, nrgba.Pix, onProgress)
	if err != nil {
		return nil, err
	}
	rawLines, _ := reply.Meta["lines"].([]any)
	rows := make([]OCRReviewRow, 0, len(rawLines))
	for i, item := range rawLines {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		txt, _ := m["text"].(string)
		if strings.TrimSpace(txt) == "" {
			continue
		}
		conf, _ := m["confidence"].(float64)
		var box [4]int
		if arr, ok := m["box"].([]any); ok && len(arr) == 4 {
			for k := 0; k < 4; k++ {
				if v, ok := arr[k].(float64); ok {
					box[k] = int(math.Round(v))
				}
			}
		}
		id, _ := m["id"].(string)
		if id == "" {
			id = fmt.Sprintf("ocr-%d-%d", pageIdx+1, i+1)
		}
		rows = append(rows, OCRReviewRow{
			ID:            id,
			PageIndex:     pageIdx,
			Text:          txt,
			Confidence:    conf,
			LowConfidence: conf < 65,
			Box:           box,
			Selected:      conf >= 65,
		})
	}
	c.mu.Lock()
	c.ocrInbox = rows
	c.mu.Unlock()
	return rows, nil
}

// AcceptSelectedOCR converts accepted OCR inbox rows into new dialogue boxes on the target page in ONE Undo batch
// while preserving all existing boxes and respecting text layer locks (D04).
func (c *Controller) AcceptSelectedOCR() (int, error) {
	c.mu.RLock()
	rows := append([]OCRReviewRow(nil), c.ocrInbox...)
	c.mu.RUnlock()
	var accepted []OCRReviewRow
	for _, r := range rows {
		if r.Selected && !r.Rejected && strings.TrimSpace(r.Text) != "" {
			accepted = append(accepted, r)
		}
	}
	if len(accepted) == 0 {
		return 0, nil
	}
	snap := c.Engine.Snapshot()
	pageIdx := accepted[0].PageIndex
	_, _, err := c.Engine.Apply(snap.State.Revision, document.FuncCommand{
		ActionMeta: document.HistoryMeta{Label: "Chấp nhận kết quả OCR", Kind: "ocr"},
		Fn: func(p *domain.Project) error {
			if pageIdx < 0 || pageIdx >= len(p.Pages) {
				return document.ErrPageNotFound
			}
			pg := &p.Pages[pageIdx]
			if domain.IsLayerKindLocked(pg, domain.LayerText) {
				return domain.ErrLayerLocked
			}
			for _, r := range accepted {
				x := domain.Clamp(float64(r.Box[0])/1000.0, 0, 0.95)
				y := domain.Clamp(float64(r.Box[1])/1000.0, 0, 0.95)
				w := domain.Clamp(float64(r.Box[2]-r.Box[0])/1000.0, 0.08, 1-x)
				h := domain.Clamp(float64(r.Box[3]-r.Box[1])/1000.0, 0.05, 1-y)
				pg.Boxes = append(pg.Boxes, domain.Box{
					ID:   "ocr-" + r.ID,
					Rect: domain.Rect{X: x, Y: y, W: w, H: h},
					Style: domain.Style{
						Size: 20, Font: domain.DefaultFontFamily, Color: "#171717", Align: "center",
						Fill: true, FillShape: "speech",
					},
					Text:   r.Text,
					Script: &domain.ScriptFields{Source: r.Text, Status: "ocr"},
				})
			}
			return nil
		},
	})
	if err != nil {
		return 0, err
	}
	c.mu.Lock()
	c.ocrInbox = nil
	c.mu.Unlock()
	return len(accepted), nil
}

// ---- P1-A7 & D06: Real Clean Page Studio (C# KTR1 Redraw / Tone / Clean Raw) ----

// PreviewPageRedraw runs an actual C# KTR1 image operation ("redraw" on selected region, "tone", or "clean_raw")
// on real page pixels, verifying output dimensions & pixel diff while preserving original page bytes untouched.
func (c *Controller) PreviewPageRedraw(ctx context.Context, pageIdx int, mode string, region *domain.Rect, onProgress func(float64, string)) (*RedrawPreview, error) {
	if !c.Worker.Available() {
		return nil, ErrWorkerUnavailable
	}
	snap := c.Engine.Snapshot()
	if snap.Project == nil || pageIdx < 0 || pageIdx >= len(snap.Project.Pages) {
		return nil, ErrNoActivePage
	}
	pg := snap.Project.Pages[pageIdx]
	nrgba, w, h, err := decodeImageToNRGBA(pg.ImageBytes)
	if err != nil {
		return nil, err
	}

	var outPix []byte
	switch mode {
	case "redraw":
		var left, top, right, bottom int
		if region != nil {
			left = int(math.Floor(region.X * float64(w)))
			top = int(math.Floor(region.Y * float64(h)))
			right = int(math.Ceil((region.X + region.W) * float64(w)))
			bottom = int(math.Ceil((region.Y + region.H) * float64(h)))
		} else {
			left, top, right, bottom = w/4, h/4, (w*3)/4, (h*3)/4
		}
		if left < 0 {
			left = 0
		}
		if top < 0 {
			top = 0
		}
		if right > w {
			right = w
		}
		if bottom > h {
			bottom = h
		}
		if right-left < 2 || bottom-top < 2 {
			return nil, errors.New("INVALID_REDRAW_REGION")
		}
		// Crop working window if page exceeds KTR1 redraw's 1.6MP direct limit so large manga pages succeed cleanly.
		pad := 32
		wx0 := maxInt(0, left-pad)
		wy0 := maxInt(0, top-pad)
		wx1 := minInt(w, right+pad)
		wy1 := minInt(h, bottom+pad)
		ww, wh := wx1-wx0, wy1-wy0
		crop := image.NewNRGBA(image.Rect(0, 0, ww, wh))
		draw.Draw(crop, crop.Bounds(), nrgba, image.Pt(wx0, wy0), draw.Src)
		reply, err := c.Worker.Call(ctx, "redraw", map[string]any{
			"width":  ww,
			"height": wh,
			"inner": map[string]any{
				"left":   left - wx0,
				"top":    top - wy0,
				"right":  right - wx0,
				"bottom": bottom - wy0,
			},
		}, crop.Pix, onProgress)
		if err != nil {
			return nil, err
		}
		if len(reply.Data) == 0 {
			return nil, errors.New("REDRAW_RETURNED_EMPTY")
		}
		// Stitch recovered region back into full page copy
		outImg := image.NewNRGBA(image.Rect(0, 0, w, h))
		copy(outImg.Pix, nrgba.Pix)
		rw, rh := right-left, bottom-top
		if len(reply.Data) == rw*rh*4 {
			for y := 0; y < rh; y++ {
				srcOff := y * rw * 4
				dstOff := ((top+y)*w + left) * 4
				copy(outImg.Pix[dstOff:dstOff+rw*4], reply.Data[srcOff:srcOff+rw*4])
			}
		} else if len(reply.Data) == ww*wh*4 {
			for y := 0; y < wh; y++ {
				srcOff := y * ww * 4
				dstOff := ((wy0+y)*w + wx0) * 4
				copy(outImg.Pix[dstOff:dstOff+ww*4], reply.Data[srcOff:srcOff+ww*4])
			}
		} else {
			return nil, fmt.Errorf("UNEXPECTED_REDRAW_BUFFER_SIZE: %d", len(reply.Data))
		}
		outPix = outImg.Pix

	case "tone":
		reply, err := c.Worker.Call(ctx, "tone", map[string]any{
			"width":  w,
			"height": h,
			"mode":   "auto-threshold",
		}, nrgba.Pix, onProgress)
		if err != nil {
			return nil, err
		}
		if len(reply.Data) != len(nrgba.Pix) {
			return nil, errors.New("UNEXPECTED_TONE_BUFFER_SIZE")
		}
		outPix = reply.Data

	case "clean_raw":
		reply, err := c.Worker.Call(ctx, "clean_raw", map[string]any{
			"width":  w,
			"height": h,
		}, nrgba.Pix, onProgress)
		if err != nil {
			return nil, err
		}
		if len(reply.Data) != len(nrgba.Pix) {
			return nil, errors.New("UNEXPECTED_CLEAN_RAW_BUFFER_SIZE")
		}
		outPix = reply.Data

	default:
		return nil, fmt.Errorf("UNSUPPORTED_REDRAW_MODE: %s", mode)
	}

	changed := 0
	for i := 0; i < len(outPix); i += 4 {
		if outPix[i] != nrgba.Pix[i] || outPix[i+1] != nrgba.Pix[i+1] || outPix[i+2] != nrgba.Pix[i+2] {
			changed++
		}
	}
	resImg := &image.NRGBA{Pix: outPix, Stride: w * 4, Rect: image.Rect(0, 0, w, h)}
	var buf bytes.Buffer
	if err := png.Encode(&buf, resImg); err != nil {
		return nil, err
	}
	prev := &RedrawPreview{
		PageIndex:   pageIdx,
		Operation:   mode,
		OriginalPNG: pg.ImageBytes,
		PreviewPNG:  buf.Bytes(),
		Width:       w,
		Height:      h,
		ChangedPx:   changed,
		Region:      region,
	}
	c.mu.Lock()
	c.redrawPreview = prev
	c.mu.Unlock()
	return prev, nil
}

// CommitRedrawPreview applies the staged KTR1 preview to the active document with copy-on-write Undo (D06).
func (c *Controller) CommitRedrawPreview() (document.Snapshot, error) {
	c.mu.RLock()
	prev := c.redrawPreview
	c.mu.RUnlock()
	if prev == nil || len(prev.PreviewPNG) == 0 {
		return document.Snapshot{}, ErrNoRedrawPreview
	}
	snap := c.Engine.Snapshot()
	_, next, err := c.Engine.Apply(snap.State.Revision, document.ReplacePageImageCommand{
		PageIndex: prev.PageIndex,
		NewBytes:  prev.PreviewPNG,
		NewWidth:  prev.Width,
		NewHeight: prev.Height,
		Label:     "Áp dụng xử lý ảnh (" + prev.Operation + ")",
	})
	if err != nil {
		return document.Snapshot{}, err
	}
	c.mu.Lock()
	c.redrawPreview = nil
	c.mu.Unlock()
	return next, nil
}

// ---- P0-A3 & D12/D13: Real AI Send + Explicit Practice Demo Mode ----

// SendAIMessage runs a real provider-backed Harness v3 turn (or explicit offline Demo simulation when cfg.DemoMode==true).
// Empty input is rejected; production mode NEVER silently falls back to dummy text!
func (c *Controller) SendAIMessage(ctx context.Context, userPrompt string, selectedBoxID string) (agent.TurnResult, error) {
	q := strings.TrimSpace(userPrompt)
	if q == "" {
		return agent.TurnResult{State: agent.StateFailed, Status: "failed"}, agent.ErrEmptyPrompt
	}
	snap := c.Engine.Snapshot()
	cfg := c.AIConfig()

	if cfg.DemoMode {
		// Explicit offline practice simulation — clearly labeled, ZERO network calls!
		if snap.Project == nil || snap.Project.CurrentPage < 0 || snap.Project.CurrentPage >= len(snap.Project.Pages) {
			return agent.TurnResult{
				State:  agent.StateCompleted,
				Status: "completed",
				Answer: "[Mô phỏng / không gọi AI] Mở một trang có khung thoại để thử quy trình duyệt diff (Review Inbox).",
			}, nil
		}
		pg := snap.Project.Pages[snap.Project.CurrentPage]
		if len(pg.Boxes) == 0 {
			return agent.TurnResult{
				State:  agent.StateCompleted,
				Status: "completed",
				Answer: "[Mô phỏng / không gọi AI] Trang hiện tại chưa có khung thoại để minh hoạ đề xuất.",
			}, nil
		}
		draft := document.CloneProjectEditable(snap.Project)
		targetID := selectedBoxID
		if targetID == "" {
			targetID = document.BoxKey(pg.Boxes[0])
		}
		sess := agent.NewSession(c.Registry, true, false)
		pi, bi, err := document.FindBoxByID(draft, targetID)
		if err != nil {
			pi, bi = snap.Project.CurrentPage, 0
			targetID = document.BoxKey(draft.Pages[pi].Boxes[bi])
		}
		proposed := strings.TrimSpace(draft.Pages[pi].Boxes[bi].Text) + " (bản nháp mô phỏng)"
		if _, err := sess.ExecuteCall(ctx, draft, agent.ToolCall{
			CallID: "demo-1",
			Name:   "update_box",
			Args:   map[string]any{"boxId": targetID, "text": proposed},
		}, true); err != nil {
			return agent.TurnResult{State: agent.StateFailed, Status: "failed"}, err
		}
		diff := agent.BuildReviewDiff(snap.Project, draft)
		ps := review.BuildPatchSet(snap.Project, draft, snap.State.Revision, review.Provenance{
			RunID: "demo", AgentID: "demo-agent", TaskID: "demo-task", Role: string(agent.RoleTranslator),
		})
		c.stageReviewIfFresh(snap.State.ProjectID, snap.State.Generation, snap.State.Revision, "demo", "Đề xuất mô phỏng (Offline)", ps, diff)
		return agent.TurnResult{
			State:      agent.StateAwaitingReview,
			Status:     "completed",
			Steps:      1,
			Answer:     fmt.Sprintf("[Mô phỏng / không gọi AI] Đã tạo %d đề xuất thử nghiệm trên bản nháp (bản thật chưa đổi).", len(diff)),
			ReviewDiff: diff,
			PatchSet:   ps,
			Draft:      draft,
		}, nil
	}

	// H07: Never dereference snap.Project.Settings when no active chapter/project is open.
	if snap.Project == nil || len(snap.Project.Pages) == 0 {
		return agent.TurnResult{
			State:      agent.StateFailed,
			Status:     "failed",
			StopReason: "project_required",
		}, agent.ErrProjectRequired
	}

	// Production path: real provider Transport + Harness v4 RunTurn!
	startGen := snap.State.Generation
	startProjID := snap.State.ProjectID
	startRev := snap.State.Revision
	res, err := agent.RunTurn(ctx, c.Transport, agent.RegistryExecutor{Reg: c.Registry}, snap.Project, agent.TurnConfig{
		Provider:     cfg.Provider,
		Model:        cfg.Model,
		Endpoint:     cfg.Endpoint,
		Effort:       cfg.Effort,
		Permission:   cfg.Permission,
		BaseRevision: startRev,
		RunID:        orchestrator.OpaqueID("turn"),
		SourceLang:   snap.Project.Settings["source-language"],
		TargetLang:   snap.Project.Settings["target-language"],
		Direction:    snap.Project.Settings["direction"],
		Glossary:     snap.Project.Settings["translation-glossary"],
		UserMessage:  q,
		Ledger:       c.Ledger,
		IsStale: func() bool {
			cur := c.Engine.Snapshot().State
			return cur.ProjectID != startProjID || cur.Generation != startGen
		},
	})
	if err != nil {
		return res, err
	}
	// H02: Re-verify project identity & generation BEFORE staging any result into UI/ReviewQueue!
	if cur := c.Engine.Snapshot().State; cur.ProjectID != startProjID || cur.Generation != startGen {
		return agent.TurnResult{
			State:      agent.StateStale,
			Status:     "stale",
			StopReason: "stale_generation",
		}, agent.ErrStaleRun
	}
	if len(res.PatchSet.Ops) > 0 || len(res.PatchSet.Conflicts) > 0 || len(res.ReviewDiff) > 0 {
		c.stageReviewIfFresh(startProjID, startGen, startRev, "", "Đề xuất AI", res.PatchSet, res.ReviewDiff)
	}
	return res, nil
}

// ---- D05: Dialogue Import Wizard ----

func (c *Controller) PreviewScriptImport(rawText string, isCSV bool) ([]domain.ScriptChange, error) {
	doc, err := domain.ParseScript(rawText, isCSV)
	if err != nil {
		return nil, err
	}
	snap := c.Engine.Snapshot()
	if snap.Project == nil {
		return nil, domain.ErrInvalidProject
	}
	return domain.CompareScript(snap.Project, doc)
}

func (c *Controller) ApplyScriptImport(changes []domain.ScriptChange) (int, error) {
	snap := c.Engine.Snapshot()
	applied := 0
	_, _, err := c.Engine.Apply(snap.State.Revision, document.FuncCommand{
		ActionMeta: document.HistoryMeta{Label: "Nhập kịch bản hội thoại", Kind: "script"},
		Fn: func(p *domain.Project) error {
			n, merr := domain.MergeScript(p, changes)
			if merr != nil {
				return merr
			}
			applied = n
			if n == 0 {
				return document.ErrNoOp
			}
			return nil
		},
	})
	return applied, err
}

// ---- D09: Quick Chapter QA ----

func (c *Controller) RunChapterQA() domain.ChapterReadinessReport {
	snap := c.Engine.Snapshot()
	return domain.EvaluateChapterReadiness(snap.Project, render.KnownFontSet())
}

// ---- D14: Reusable Style Cards ----

func (c *Controller) CaptureStyleCard(name string, pageIdx int, boxID string) error {
	name = strings.TrimSpace(name)
	if name == "" {
		return errors.New("STYLE_CARD_NAME_REQUIRED")
	}
	snap := c.Engine.Snapshot()
	if snap.Project == nil || pageIdx < 0 || pageIdx >= len(snap.Project.Pages) {
		return ErrNoActivePage
	}
	_, bi, err := document.FindBoxByID(snap.Project, boxID)
	if err != nil {
		return err
	}
	st := snap.Project.Pages[pageIdx].Boxes[bi].Style
	st.Rotation = 0 // Style card captures visual style only, never box geometry/rotation/text!
	_, _, err = c.Engine.Apply(snap.State.Revision, document.FuncCommand{
		ActionMeta: document.HistoryMeta{Label: "Lưu thẻ kiểu chữ", Kind: "style"},
		Fn: func(p *domain.Project) error {
			for i := range p.Presets {
				if strings.EqualFold(p.Presets[i].Name, name) {
					p.Presets[i].Style = st
					return nil
				}
			}
			p.Presets = append(p.Presets, domain.Preset{Name: name, Style: st})
			return nil
		},
	})
	return err
}

func (c *Controller) ApplyStyleCard(name string, pageIdx int, boxID string) error {
	snap := c.Engine.Snapshot()
	if snap.Project == nil {
		return ErrNoActivePage
	}
	for _, pr := range snap.Project.Presets {
		if strings.EqualFold(pr.Name, name) {
			_, _, err := c.Engine.Apply(snap.State.Revision, document.ApplyStyleSubsetCommand{
				PageIndex: pageIdx,
				BoxID:     boxID,
				Style:     pr.Style,
			})
			return err
		}
	}
	return errors.New("STYLE_CARD_NOT_FOUND")
}

// ---- D15: Reading Proof Mode (Mobile Legibility & Contrast Heuristics) ----

type ProofWarning struct {
	BoxID   string  `json:"boxId"`
	Code    string  `json:"code"` // "small-mobile-text", "low-contrast"
	Value   float64 `json:"value"`
	Message string  `json:"message"`
}

func relativeLuminance(hex string) float64 {
	c := render.ParseHexColor(hex, 255)
	lin := func(u uint8) float64 {
		v := float64(u) / 255.0
		if v <= 0.03928 {
			return v / 12.92
		}
		return math.Pow((v+0.055)/1.055, 2.4)
	}
	return 0.2126*lin(c.R) + 0.7152*lin(c.G) + 0.0722*lin(c.B)
}

func contrastRatio(hexA, hexB string) float64 {
	la, lb := relativeLuminance(hexA), relativeLuminance(hexB)
	if la < lb {
		la, lb = lb, la
	}
	return (la + 0.05) / (lb + 0.05)
}

// InspectMobileProof evaluates heuristic phone-width text size (390px viewport) and WCAG contrast without modifying project data.
func (c *Controller) InspectMobileProof(pageIdx int) ([]ProofWarning, error) {
	snap := c.Engine.Snapshot()
	if snap.Project == nil || pageIdx < 0 || pageIdx >= len(snap.Project.Pages) {
		return nil, ErrNoActivePage
	}
	pg := snap.Project.Pages[pageIdx]
	pw := pg.Width
	if pw <= 0 {
		pw = 900
	}
	scale := 390.0 / float64(pw)
	var out []ProofWarning
	for _, bx := range pg.Boxes {
		id := document.BoxKey(bx)
		effPx := bx.Size * scale
		if effPx < 9.5 {
			out = append(out, ProofWarning{
				BoxID:   id,
				Code:    "small-mobile-text",
				Value:   math.Round(effPx*10) / 10,
				Message: fmt.Sprintf("Font renders at ~%.1fpx on a 390px phone screen (<9.5px).", effPx),
			})
		}
		if bx.Fill {
			bg := bx.FillColor
			if bg == "" {
				bg = domain.DefaultFillColor
			}
			cr := contrastRatio(bx.Color, bg)
			if cr < 4.5 {
				out = append(out, ProofWarning{
					BoxID:   id,
					Code:    "low-contrast",
					Value:   math.Round(cr*100) / 100,
					Message: fmt.Sprintf("Text/fill contrast %.2f:1 is below WCAG AA 4.5:1.", cr),
				})
			}
		}
	}
	return out, nil
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
