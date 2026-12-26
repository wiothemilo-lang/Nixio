package document

import (
	"bytes"
	"errors"
	"fmt"
	"math"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

var (
	ErrPageNotFound = errors.New("PAGE_NOT_FOUND")
	ErrBoxNotFound  = errors.New("BOX_NOT_FOUND")
	ErrDuplicateID  = errors.New("DUPLICATE_BOX_ID")
)

var BalloonShapeCycle = []string{"rect", "rounded", "ellipse", "speech", "thought", "shout"}

// BoxKey returns the stable identity of a box (ExchangeID preferred, falling back to runtime ID).
func BoxKey(bx domain.Box) string {
	if bx.ExchangeID != "" {
		return bx.ExchangeID
	}
	return bx.ID
}

// PageKey returns the stable identity of a page.
func PageKey(pg domain.Page) string {
	if pg.ExchangeID != "" {
		return pg.ExchangeID
	}
	return pg.ID
}

// FindBoxByID locates a box across pages, rejecting duplicate IDs explicitly.
func FindBoxByID(p *domain.Project, boxID string) (pageIdx, boxIdx int, err error) {
	if p == nil || boxID == "" {
		return -1, -1, ErrBoxNotFound
	}
	pageIdx, boxIdx = -1, -1
	matches := 0
	for pi := range p.Pages {
		for bi := range p.Pages[pi].Boxes {
			if BoxKey(p.Pages[pi].Boxes[bi]) == boxID {
				pageIdx = pi
				boxIdx = bi
				matches++
			}
		}
	}
	if matches == 0 {
		return -1, -1, ErrBoxNotFound
	}
	if matches > 1 {
		return -1, -1, ErrDuplicateID
	}
	return pageIdx, boxIdx, nil
}

func resolvePageAndBox(p *domain.Project, pageIdx int, boxID string) (int, int, error) {
	if p == nil || len(p.Pages) == 0 {
		return -1, -1, ErrPageNotFound
	}
	if pageIdx >= 0 && pageIdx < len(p.Pages) && boxID != "" {
		matches := 0
		found := -1
		for bi := range p.Pages[pageIdx].Boxes {
			if BoxKey(p.Pages[pageIdx].Boxes[bi]) == boxID {
				found = bi
				matches++
			}
		}
		if matches > 1 {
			return -1, -1, ErrDuplicateID
		}
		if matches == 1 {
			return pageIdx, found, nil
		}
		return -1, -1, ErrBoxNotFound
	}
	if boxID != "" {
		return FindBoxByID(p, boxID)
	}
	return -1, -1, ErrBoxNotFound
}

func requireUnlockedLayer(pg *domain.Page, kind domain.LayerKind) error {
	if domain.IsLayerKindLocked(pg, kind) {
		return domain.ErrLayerLocked
	}
	return nil
}

// AddBoxCommand appends a validated dialogue box to a page, enforcing text layer lock.
type AddBoxCommand struct {
	PageIndex int
	Box       domain.Box
	Label     string
}

func (c AddBoxCommand) Meta() HistoryMeta {
	lbl := c.Label
	if lbl == "" {
		lbl = "Thêm khung thoại"
	}
	return HistoryMeta{Label: lbl, Kind: "box"}
}

func (c AddBoxCommand) Execute(p *domain.Project) error {
	if c.PageIndex < 0 || c.PageIndex >= len(p.Pages) {
		return ErrPageNotFound
	}
	pg := &p.Pages[c.PageIndex]
	if err := requireUnlockedLayer(pg, domain.LayerText); err != nil {
		return err
	}
	bx := c.Box
	if bx.ExchangeID == "" {
		bx.ExchangeID = newUUIDv4()
	}
	if bx.ID == "" {
		bx.ID = bx.ExchangeID
	}
	pg.Boxes = append(pg.Boxes, bx)
	return nil
}

// UpdateBoxTextCommand updates one box's dialogue text by explicit ID, enforcing text layer lock.
type UpdateBoxTextCommand struct {
	PageIndex int
	BoxID     string
	Text      string
	Group     string
}

func (c UpdateBoxTextCommand) Meta() HistoryMeta {
	return HistoryMeta{Label: "Sửa lời thoại", Kind: "text", Group: c.Group}
}

func (c UpdateBoxTextCommand) Execute(p *domain.Project) error {
	pi, bi, err := resolvePageAndBox(p, c.PageIndex, c.BoxID)
	if err != nil {
		return err
	}
	if err := requireUnlockedLayer(&p.Pages[pi], domain.LayerText); err != nil {
		return err
	}
	if p.Pages[pi].Boxes[bi].Text == c.Text {
		return ErrNoOp
	}
	p.Pages[pi].Boxes[bi].Text = c.Text
	return nil
}

// DeleteBoxCommand removes a box by explicit ID, enforcing text layer lock.
type DeleteBoxCommand struct {
	PageIndex int
	BoxID     string
}

func (c DeleteBoxCommand) Meta() HistoryMeta {
	return HistoryMeta{Label: "Xoá khung thoại", Kind: "box"}
}

func (c DeleteBoxCommand) Execute(p *domain.Project) error {
	pi, bi, err := resolvePageAndBox(p, c.PageIndex, c.BoxID)
	if err != nil {
		return err
	}
	if err := requireUnlockedLayer(&p.Pages[pi], domain.LayerText); err != nil {
		return err
	}
	p.Pages[pi].Boxes = append(p.Pages[pi].Boxes[:bi], p.Pages[pi].Boxes[bi+1:]...)
	return nil
}

// AdjustFontSizeCommand adjusts a box's font size with clamping and text layer lock guard.
type AdjustFontSizeCommand struct {
	PageIndex int
	BoxID     string
	Delta     float64
}

func (c AdjustFontSizeCommand) Meta() HistoryMeta {
	return HistoryMeta{Label: "Đổi cỡ chữ", Kind: "style"}
}

func (c AdjustFontSizeCommand) Execute(p *domain.Project) error {
	pi, bi, err := resolvePageAndBox(p, c.PageIndex, c.BoxID)
	if err != nil {
		return err
	}
	if err := requireUnlockedLayer(&p.Pages[pi], domain.LayerText); err != nil {
		return err
	}
	cur := p.Pages[pi].Boxes[bi].Size
	next := domain.Clamp(cur+c.Delta, 8, 400)
	if next == cur {
		return ErrNoOp
	}
	p.Pages[pi].Boxes[bi].Size = next
	return nil
}

// CycleBalloonShapeCommand cycles a box's fillShape with text layer lock guard.
type CycleBalloonShapeCommand struct {
	PageIndex int
	BoxID     string
}

func (c CycleBalloonShapeCommand) Meta() HistoryMeta {
	return HistoryMeta{Label: "Đổi hình bong bóng", Kind: "style"}
}

func (c CycleBalloonShapeCommand) Execute(p *domain.Project) error {
	pi, bi, err := resolvePageAndBox(p, c.PageIndex, c.BoxID)
	if err != nil {
		return err
	}
	if err := requireUnlockedLayer(&p.Pages[pi], domain.LayerText); err != nil {
		return err
	}
	cur := p.Pages[pi].Boxes[bi].FillShape
	if cur == "" {
		cur = "rect"
	}
	next := BalloonShapeCycle[0]
	for i, s := range BalloonShapeCycle {
		if s == cur {
			next = BalloonShapeCycle[(i+1)%len(BalloonShapeCycle)]
			break
		}
	}
	p.Pages[pi].Boxes[bi].FillShape = next
	p.Pages[pi].Boxes[bi].Fill = true
	return nil
}

// MoveResizeBoxCommand updates a box's normalized Rect with text layer lock guard.
type MoveResizeBoxCommand struct {
	PageIndex int
	BoxID     string
	Rect      domain.Rect
	Group     string
}

func (c MoveResizeBoxCommand) Meta() HistoryMeta {
	return HistoryMeta{Label: "Di chuyển/đổi cỡ khung", Kind: "geometry", Group: c.Group}
}

func (c MoveResizeBoxCommand) Execute(p *domain.Project) error {
	pi, bi, err := resolvePageAndBox(p, c.PageIndex, c.BoxID)
	if err != nil {
		return err
	}
	if err := requireUnlockedLayer(&p.Pages[pi], domain.LayerText); err != nil {
		return err
	}
	if p.Pages[pi].Boxes[bi].Rect == c.Rect {
		return ErrNoOp
	}
	p.Pages[pi].Boxes[bi].Rect = c.Rect
	return nil
}

// RotateBoxCommand updates a box's rotation angle with text layer lock guard.
type RotateBoxCommand struct {
	PageIndex int
	BoxID     string
	Rotation  float64
}

func (c RotateBoxCommand) Meta() HistoryMeta {
	return HistoryMeta{Label: "Xoay khung thoại", Kind: "geometry"}
}

func (c RotateBoxCommand) Execute(p *domain.Project) error {
	pi, bi, err := resolvePageAndBox(p, c.PageIndex, c.BoxID)
	if err != nil {
		return err
	}
	if err := requireUnlockedLayer(&p.Pages[pi], domain.LayerText); err != nil {
		return err
	}
	if math.IsNaN(c.Rotation) || math.IsInf(c.Rotation, 0) {
		return domain.ErrInvalidProject
	}
	rot := domain.Clamp(c.Rotation, -180, 180)
	if p.Pages[pi].Boxes[bi].Rotation == rot {
		return ErrNoOp
	}
	p.Pages[pi].Boxes[bi].Rotation = rot
	return nil
}

// ApplyStyleSubsetCommand applies only visual style fields (D14 Reusable Style Card) without touching text or geometry.
type ApplyStyleSubsetCommand struct {
	PageIndex int
	BoxID     string
	Style     domain.Style
}

func (c ApplyStyleSubsetCommand) Meta() HistoryMeta {
	return HistoryMeta{Label: "Áp dụng thẻ kiểu chữ", Kind: "style"}
}

func (c ApplyStyleSubsetCommand) Execute(p *domain.Project) error {
	pi, bi, err := resolvePageAndBox(p, c.PageIndex, c.BoxID)
	if err != nil {
		return err
	}
	if err := requireUnlockedLayer(&p.Pages[pi], domain.LayerText); err != nil {
		return err
	}
	bx := &p.Pages[pi].Boxes[bi]
	// Preserve box rotation, text, script, and geometry; copy only visual style subset.
	origRot := bx.Rotation
	bx.Style = cloneStyle(c.Style)
	bx.Rotation = origRot
	return nil
}

// ToggleLayerVisibilityCommand toggles a layer's visibility unless that layer is locked.
type ToggleLayerVisibilityCommand struct {
	PageIndex  int
	LayerIndex int
}

func (c ToggleLayerVisibilityCommand) Meta() HistoryMeta {
	return HistoryMeta{Label: "Ẩn/hiện lớp", Kind: "layer"}
}

func (c ToggleLayerVisibilityCommand) Execute(p *domain.Project) error {
	if c.PageIndex < 0 || c.PageIndex >= len(p.Pages) {
		return ErrPageNotFound
	}
	pg := &p.Pages[c.PageIndex]
	if len(pg.Layers) == 0 {
		pg.Layers = domain.DefaultLayers()
	}
	if c.LayerIndex < 0 || c.LayerIndex >= len(pg.Layers) {
		return fmt.Errorf("layer index out of range")
	}
	if pg.Layers[c.LayerIndex].Locked {
		return domain.ErrLayerLocked
	}
	pg.Layers[c.LayerIndex].Visible = !pg.Layers[c.LayerIndex].Visible
	return nil
}

// ToggleLayerLockCommand toggles a layer's lock flag.
type ToggleLayerLockCommand struct {
	PageIndex  int
	LayerIndex int
}

func (c ToggleLayerLockCommand) Meta() HistoryMeta {
	return HistoryMeta{Label: "Khoá/mở lớp", Kind: "layer"}
}

func (c ToggleLayerLockCommand) Execute(p *domain.Project) error {
	if c.PageIndex < 0 || c.PageIndex >= len(p.Pages) {
		return ErrPageNotFound
	}
	pg := &p.Pages[c.PageIndex]
	if len(pg.Layers) == 0 {
		pg.Layers = domain.DefaultLayers()
	}
	if c.LayerIndex < 0 || c.LayerIndex >= len(pg.Layers) {
		return fmt.Errorf("layer index out of range")
	}
	pg.Layers[c.LayerIndex].Locked = !pg.Layers[c.LayerIndex].Locked
	return nil
}

// SetLayerOpacityCommand updates a layer's opacity unless locked.
type SetLayerOpacityCommand struct {
	PageIndex  int
	LayerIndex int
	Opacity    float64
}

func (c SetLayerOpacityCommand) Meta() HistoryMeta {
	return HistoryMeta{Label: "Độ mờ lớp", Kind: "layer"}
}

func (c SetLayerOpacityCommand) Execute(p *domain.Project) error {
	if c.PageIndex < 0 || c.PageIndex >= len(p.Pages) {
		return ErrPageNotFound
	}
	pg := &p.Pages[c.PageIndex]
	if len(pg.Layers) == 0 {
		pg.Layers = domain.DefaultLayers()
	}
	if c.LayerIndex < 0 || c.LayerIndex >= len(pg.Layers) {
		return fmt.Errorf("layer index out of range")
	}
	if pg.Layers[c.LayerIndex].Locked {
		return domain.ErrLayerLocked
	}
	if math.IsNaN(c.Opacity) || math.IsInf(c.Opacity, 0) {
		return domain.ErrInvalidProject
	}
	op := domain.Clamp(c.Opacity, 0, 1)
	if pg.Layers[c.LayerIndex].Opacity == op {
		return ErrNoOp
	}
	pg.Layers[c.LayerIndex].Opacity = op
	return nil
}

// ReplacePageImageCommand replaces a page's working image bytes (e.g. after verified C# KTR1 redraw)
// with full Undo support via copy-on-write (previous snapshot retains old immutable ImageBytes).
type ReplacePageImageCommand struct {
	PageIndex int
	NewBytes  []byte
	NewWidth  int
	NewHeight int
	Label     string
}

func (c ReplacePageImageCommand) Meta() HistoryMeta {
	lbl := c.Label
	if lbl == "" {
		lbl = "Xoá chữ / phục hồi nền"
	}
	return HistoryMeta{Label: lbl, Kind: "redraw"}
}

func (c ReplacePageImageCommand) Execute(p *domain.Project) error {
	if c.PageIndex < 0 || c.PageIndex >= len(p.Pages) {
		return ErrPageNotFound
	}
	pg := &p.Pages[c.PageIndex]
	if err := requireUnlockedLayer(pg, domain.LayerCleanup); err != nil {
		return err
	}
	if len(c.NewBytes) == 0 {
		return domain.ErrInvalidProject
	}
	if bytes.Equal(pg.ImageBytes, c.NewBytes) {
		return ErrNoOp
	}
	// Copy-on-write: assign a fresh slice so prior history snapshots keep original bytes untouched!
	buf := make([]byte, len(c.NewBytes))
	copy(buf, c.NewBytes)
	pg.ImageBytes = buf
	pg.Size = int64(len(buf))
	pg.Type = "image/png"
	if c.NewWidth > 0 {
		pg.Width = c.NewWidth
	}
	if c.NewHeight > 0 {
		pg.Height = c.NewHeight
	}
	return nil
}

// AddRetouchStrokeCommand records a complete pointer gesture in one transaction.
type AddRetouchStrokeCommand struct {
	PageIndex int
	Stroke    domain.RetouchStroke
}

func (c AddRetouchStrokeCommand) Meta() HistoryMeta {
	return HistoryMeta{Label: c.Stroke.Mode, Kind: "retouch"}
}
func (c AddRetouchStrokeCommand) Execute(p *domain.Project) error {
	if c.PageIndex < 0 || c.PageIndex >= len(p.Pages) {
		return ErrPageNotFound
	}
	pg := &p.Pages[c.PageIndex]
	if err := requireUnlockedLayer(pg, domain.LayerRetouch); err != nil {
		return err
	}
	stroke, ok := domain.ValidateRetouchStroke(c.Stroke)
	if !ok || stroke.Hidden || (stroke.Mode != "erase" && stroke.Mode != "paint") {
		return domain.ErrInvalidProject
	}
	visible := false
	for _, l := range domain.EffectiveLayers(pg) {
		if l.Kind == domain.LayerRetouch && l.Visible && l.Opacity > 0 && (stroke.LayerID == "" || stroke.LayerID == l.ID) {
			visible = true
			break
		}
	}
	if !visible {
		return ErrNoOp
	}
	if stroke.Mode == "erase" {
		painted := false
		for _, s := range pg.RetouchStrokes {
			if !s.Hidden && s.Mode != "erase" {
				painted = true
				break
			}
		}
		if !painted {
			return ErrNoOp
		}
	}
	pg.RetouchStrokes = append(pg.RetouchStrokes, stroke)
	return nil
}

// MovePageCommand moves the complete page, keeping assets and overlays together.
type MovePageCommand struct {
	From, To int
	PageID   string
}

func (c MovePageCommand) Meta() HistoryMeta {
	return HistoryMeta{Label: "Đổi thứ tự trang", Kind: "page"}
}
func (c MovePageCommand) Execute(p *domain.Project) error {
	if c.From < 0 || c.From >= len(p.Pages) || c.To < 0 || c.To >= len(p.Pages) {
		return ErrPageNotFound
	}
	pg := p.Pages[c.From]
	if PageKey(pg) != c.PageID {
		return domain.ErrStaleRevision
	}
	if c.From == c.To {
		return ErrNoOp
	}
	if c.From < c.To {
		copy(p.Pages[c.From:c.To], p.Pages[c.From+1:c.To+1])
	} else {
		copy(p.Pages[c.To+1:c.From+1], p.Pages[c.To:c.From])
	}
	p.Pages[c.To] = pg
	switch {
	case p.CurrentPage == c.From:
		p.CurrentPage = c.To
	case c.From < p.CurrentPage && p.CurrentPage <= c.To:
		p.CurrentPage--
	case c.To <= p.CurrentPage && p.CurrentPage < c.From:
		p.CurrentPage++
	}
	return nil
}
