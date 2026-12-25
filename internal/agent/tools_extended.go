package agent

import (
	"context"
	"fmt"
	"math"
	"sort"
	"strings"

	"github.com/wiothemilo-lang/Nixio/internal/agent/session"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/render"
)

// SpillOutputScoped stores oversized tool output strictly scoped to (projectID, runID, agentID) (H09).
func (r *Registry) SpillOutputScoped(projectID, runID, agentID, content string, secrets ...string) (string, bool) {
	if r.Spills == nil {
		r.Spills = session.NewSpillStore(session.DefaultSpillConfig())
	}
	return r.Spills.Put(projectID, runID, agentID, content, secrets...)
}

// SpillOutput stores an unscoped key (retained for direct unit test compatibility; UTF-8 safe).
func (r *Registry) SpillOutput(id, content string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.spills == nil {
		r.spills = make(map[string]string)
	}
	if len(r.spills) >= 32 {
		keys := make([]string, 0, len(r.spills))
		for k := range r.spills {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		delete(r.spills, keys[0])
	}
	content = session.TruncateUTF8Safely(content, 128*1024)
	r.spills[id] = content
	return id
}

func stringSliceArg(args map[string]any, key string) []string {
	raw, ok := args[key]
	if !ok || raw == nil {
		return nil
	}
	switch v := raw.(type) {
	case []string:
		return v
	case []any:
		out := make([]string, 0, len(v))
		for _, item := range v {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			}
		}
		return out
	default:
		return nil
	}
}

func resolvePageIndexArg(draft *domain.Project, args map[string]any) (int, error) {
	if draft == nil || len(draft.Pages) == 0 {
		return -1, ErrProjectRequired
	}
	pIdx := draft.CurrentPage
	if n, ok := numArg(args, "pageIndex"); ok {
		pIdx = int(n) - 1
	}
	if pIdx < 0 || pIdx >= len(draft.Pages) {
		return -1, fmt.Errorf("%w: pageIndex out of range", ErrBadArgs)
	}
	return pIdx, nil
}

func builtinPresetStyle(name string) (domain.Style, bool) {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "dialogue", "speech":
		return domain.Style{Font: "DejaVu Sans", Size: 22, Color: "#111111", Align: "center", Fill: true, FillColor: "#ffffff", FillShape: "speech", StrokeColor: "#ffffff", StrokeWidth: 0}, true
	case "shout", "scream":
		return domain.Style{Font: "DejaVu Sans", Size: 28, Color: "#111111", Align: "center", Fill: true, FillColor: "#ffffff", FillShape: "shout", StrokeColor: "#ffffff", StrokeWidth: 2}, true
	case "thought":
		return domain.Style{Font: "DejaVu Sans", Size: 20, Color: "#222222", Align: "center", Fill: true, FillColor: "#f8fafc", FillShape: "thought", StrokeColor: "#ffffff", StrokeWidth: 0}, true
	case "narration", "caption":
		return domain.Style{Font: "DejaVu Sans", Size: 19, Color: "#111111", Align: "left", Fill: true, FillColor: "#fef9c3", FillShape: "rect", StrokeColor: "#ffffff", StrokeWidth: 0}, true
	case "sfx":
		return domain.Style{Font: "DejaVu Sans", Size: 34, Color: "#dc2626", Align: "center", Fill: false, FillColor: "#ffffff", FillShape: "speech", StrokeColor: "#ffffff", StrokeWidth: 4}, true
	default:
		return domain.Style{}, false
	}
}

func relLuminanceHex(hex string) float64 {
	c := render.ParseHexColor(hex, 255)
	lin := func(u uint8) float64 {
		v := float64(u) / 255.0
		if v <= 0.03928 {
			return v / 12.92
		}
		return math.Pow((v+0.055)/1.055, 2.4)
	}
	return 0.2126*lin(c.R) + 0.7152*lin(c.G) + 0.722*lin(c.B)
}

func wcagContrastHex(a, b string) float64 {
	la, lb := relLuminanceHex(a), relLuminanceHex(b)
	if la < lb {
		la, lb = lb, la
	}
	return (la + 0.05) / (lb + 0.05)
}

// registerExtendedImplemented adds 17 additional genuine pure-Go domain tools with strict schema validation
// and target-page lock enforcement (zero stubs).
func (r *Registry) registerExtendedImplemented() {
	r.register(ToolSpec{
		Name:            "align_boxes",
		Category:        CatWrite,
		Status:          StatusImplemented,
		Description:     "Align multiple dialogue boxes on a page along left, right, top, bottom, center_x, or center_y.",
		RequiresProject: true,
		Params: map[string]ParamRule{
			"pageIndex": {Type: "number", Min: fptr(1), Max: fptr(500)},
			"boxIds":    {Type: "array", Required: true},
			"mode":      {Type: "string", Required: true, Enum: []string{"left", "right", "top", "bottom", "center_x", "center_y"}},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			pIdx, err := resolvePageIndexArg(draft, args)
			if err != nil {
				return nil, err
			}
			pg := &draft.Pages[pIdx]
			if domain.IsLayerKindLocked(pg, domain.LayerText) {
				return nil, domain.ErrLayerLocked
			}
			ids := stringSliceArg(args, "boxIds")
			if len(ids) < 2 {
				return nil, fmt.Errorf("%w: align_boxes requires at least 2 boxIds", ErrBadArgs)
			}
			idxs := make([]int, 0, len(ids))
			seen := map[int]bool{}
			for _, id := range ids {
				found := -1
				for i := range pg.Boxes {
					if document.BoxKey(pg.Boxes[i]) == id {
						found = i
						break
					}
				}
				if found < 0 {
					return nil, fmt.Errorf("%w: box %s not found on page %d", ErrBadArgs, id, pIdx+1)
				}
				if !seen[found] {
					seen[found] = true
					idxs = append(idxs, found)
				}
			}
			if len(idxs) < 2 {
				return nil, fmt.Errorf("%w: align_boxes requires at least 2 distinct boxes", ErrBadArgs)
			}
			mode := strArg(args, "mode")
			ref := pg.Boxes[idxs[0]]
			target := 0.0
			switch mode {
			case "left":
				target = ref.X
				for _, idx := range idxs[1:] {
					if pg.Boxes[idx].X < target {
						target = pg.Boxes[idx].X
					}
				}
				for _, idx := range idxs {
					pg.Boxes[idx].X = domain.Clamp(target, 0, 1-pg.Boxes[idx].W)
				}
			case "right":
				target = ref.X + ref.W
				for _, idx := range idxs[1:] {
					if pg.Boxes[idx].X+pg.Boxes[idx].W > target {
						target = pg.Boxes[idx].X + pg.Boxes[idx].W
					}
				}
				for _, idx := range idxs {
					pg.Boxes[idx].X = domain.Clamp(target-pg.Boxes[idx].W, 0, 1-pg.Boxes[idx].W)
				}
			case "top":
				target = ref.Y
				for _, idx := range idxs[1:] {
					if pg.Boxes[idx].Y < target {
						target = pg.Boxes[idx].Y
					}
				}
				for _, idx := range idxs {
					pg.Boxes[idx].Y = domain.Clamp(target, 0, 1-pg.Boxes[idx].H)
				}
			case "bottom":
				target = ref.Y + ref.H
				for _, idx := range idxs[1:] {
					if pg.Boxes[idx].Y+pg.Boxes[idx].H > target {
						target = pg.Boxes[idx].Y + pg.Boxes[idx].H
					}
				}
				for _, idx := range idxs {
					pg.Boxes[idx].Y = domain.Clamp(target-pg.Boxes[idx].H, 0, 1-pg.Boxes[idx].H)
				}
			case "center_x":
				sum := 0.0
				for _, idx := range idxs {
					sum += pg.Boxes[idx].X + pg.Boxes[idx].W/2
				}
				cx := sum / float64(len(idxs))
				for _, idx := range idxs {
					pg.Boxes[idx].X = domain.Clamp(cx-pg.Boxes[idx].W/2, 0, 1-pg.Boxes[idx].W)
				}
			case "center_y":
				sum := 0.0
				for _, idx := range idxs {
					sum += pg.Boxes[idx].Y + pg.Boxes[idx].H/2
				}
				cy := sum / float64(len(idxs))
				for _, idx := range idxs {
					pg.Boxes[idx].Y = domain.Clamp(cy-pg.Boxes[idx].H/2, 0, 1-pg.Boxes[idx].H)
				}
			}
			return map[string]any{"aligned": len(idxs), "mode": mode, "pageIndex": pIdx + 1}, nil
		},
	})

	r.register(ToolSpec{
		Name:            "distribute_boxes",
		Category:        CatWrite,
		Status:          StatusImplemented,
		Description:     "Evenly distribute 3 or more dialogue boxes horizontally or vertically on a page.",
		RequiresProject: true,
		Params: map[string]ParamRule{
			"pageIndex": {Type: "number", Min: fptr(1), Max: fptr(500)},
			"boxIds":    {Type: "array", Required: true},
			"axis":      {Type: "string", Required: true, Enum: []string{"horizontal", "vertical"}},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			pIdx, err := resolvePageIndexArg(draft, args)
			if err != nil {
				return nil, err
			}
			pg := &draft.Pages[pIdx]
			if domain.IsLayerKindLocked(pg, domain.LayerText) {
				return nil, domain.ErrLayerLocked
			}
			ids := stringSliceArg(args, "boxIds")
			idxs := make([]int, 0, len(ids))
			seen := map[int]bool{}
			for _, id := range ids {
				found := -1
				for i := range pg.Boxes {
					if document.BoxKey(pg.Boxes[i]) == id {
						found = i
						break
					}
				}
				if found < 0 {
					return nil, fmt.Errorf("%w: box %s not found on page %d", ErrBadArgs, id, pIdx+1)
				}
				if !seen[found] {
					seen[found] = true
					idxs = append(idxs, found)
				}
			}
			if len(idxs) < 3 {
				return nil, fmt.Errorf("%w: distribute_boxes requires at least 3 distinct boxes", ErrBadArgs)
			}
			axis := strArg(args, "axis")
			if axis == "horizontal" {
				sort.Slice(idxs, func(i, j int) bool { return pg.Boxes[idxs[i]].X < pg.Boxes[idxs[j]].X })
				first := pg.Boxes[idxs[0]].X
				last := pg.Boxes[idxs[len(idxs)-1]].X
				step := (last - first) / float64(len(idxs)-1)
				for k := 1; k < len(idxs)-1; k++ {
					bx := &pg.Boxes[idxs[k]]
					bx.X = domain.Clamp(first+step*float64(k), 0, 1-bx.W)
				}
			} else {
				sort.Slice(idxs, func(i, j int) bool { return pg.Boxes[idxs[i]].Y < pg.Boxes[idxs[j]].Y })
				first := pg.Boxes[idxs[0]].Y
				last := pg.Boxes[idxs[len(idxs)-1]].Y
				step := (last - first) / float64(len(idxs)-1)
				for k := 1; k < len(idxs)-1; k++ {
					bx := &pg.Boxes[idxs[k]]
					bx.Y = domain.Clamp(first+step*float64(k), 0, 1-bx.H)
				}
			}
			return map[string]any{"distributed": len(idxs), "axis": axis, "pageIndex": pIdx + 1}, nil
		},
	})

	r.register(ToolSpec{
		Name:            "apply_style_preset",
		Category:        CatWrite,
		Status:          StatusImplemented,
		Description:     "Apply a project style preset or built-in lettering preset (dialogue, shout, thought, narration, sfx) to a box without altering its text.",
		RequiresProject: true,
		Params: map[string]ParamRule{
			"preset": {Type: "string", Required: true, MaxLen: 120},
			"boxId":  {Type: "string", Required: true, MaxLen: 128},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			name := strings.TrimSpace(strArg(args, "preset"))
			boxID := strings.TrimSpace(strArg(args, "boxId"))
			var st domain.Style
			found := false
			for _, pr := range draft.Presets {
				if strings.EqualFold(pr.Name, name) {
					st = pr.Style
					found = true
					break
				}
			}
			if !found {
				st, found = builtinPresetStyle(name)
			}
			if !found {
				return nil, fmt.Errorf("%w: preset %q not found", ErrBadArgs, name)
			}
			pi, bi, err := document.FindBoxByID(draft, boxID)
			if err != nil {
				return nil, fmt.Errorf("%w: box %s not found", ErrBadArgs, boxID)
			}
			if domain.IsLayerKindLocked(&draft.Pages[pi], domain.LayerText) {
				return nil, domain.ErrLayerLocked
			}
			bx := &draft.Pages[pi].Boxes[bi]
			if st.Font != "" {
				bx.Font = st.Font
			}
			if st.Size >= 8 && st.Size <= 400 {
				bx.Size = st.Size
			}
			if st.Color != "" {
				bx.Color = st.Color
			}
			if st.Align != "" {
				bx.Align = st.Align
			}
			bx.Fill = st.Fill
			if st.FillColor != "" {
				bx.FillColor = st.FillColor
			}
			if st.FillShape != "" {
				bx.FillShape = st.FillShape
			}
			bx.StrokeColor = st.StrokeColor
			bx.StrokeWidth = st.StrokeWidth
			return map[string]any{"applied": true, "preset": name, "boxId": boxID, "pageIndex": pi + 1}, nil
		},
	})

	r.register(ToolSpec{
		Name:            "add_retouch_stroke",
		Category:        CatWrite,
		Status:          StatusImplemented,
		Description:     "Append a paint or blur retouch stroke to the target page's retouch layer.",
		RequiresProject: true,
		Params: map[string]ParamRule{
			"pageIndex": {Type: "number", Min: fptr(1), Max: fptr(500)},
			"kind":      {Type: "string", Enum: []string{"paint", "blur"}},
			"color":     {Type: "string", MaxLen: 32},
			"size":      {Type: "number", Min: fptr(1), Max: fptr(200)},
			"x1":        {Type: "number", Required: true, Min: fptr(0), Max: fptr(1)},
			"y1":        {Type: "number", Required: true, Min: fptr(0), Max: fptr(1)},
			"x2":        {Type: "number", Required: true, Min: fptr(0), Max: fptr(1)},
			"y2":        {Type: "number", Required: true, Min: fptr(0), Max: fptr(1)},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			pIdx, err := resolvePageIndexArg(draft, args)
			if err != nil {
				return nil, err
			}
			pg := &draft.Pages[pIdx]
			if domain.IsLayerKindLocked(pg, domain.LayerRetouch) {
				return nil, domain.ErrLayerLocked
			}
			if len(pg.RetouchStrokes) >= 500 {
				return nil, fmt.Errorf("%w: retouch stroke limit reached", ErrBadArgs)
			}
			kind := strArg(args, "kind")
			if kind == "" {
				kind = "paint"
			}
			col := strArg(args, "color")
			if col == "" {
				col = "#ffffff"
			}
			sz := 18.0
			if n, ok := numArg(args, "size"); ok {
				sz = n
			}
			x1, _ := numArg(args, "x1")
			y1, _ := numArg(args, "y1")
			x2, _ := numArg(args, "x2")
			y2, _ := numArg(args, "y2")
			op := 1.0
			stroke := domain.RetouchStroke{
				Mode:    kind,
				Color:   col,
				Size:    sz,
				Opacity: &op,
				Points:  []domain.Point2D{{X: x1, Y: y1}, {X: x2, Y: y2}},
			}
			pg.RetouchStrokes = append(pg.RetouchStrokes, stroke)
			return map[string]any{"added": true, "pageIndex": pIdx + 1, "retouchCount": len(pg.RetouchStrokes)}, nil
		},
	})

	r.register(ToolSpec{
		Name:            "place_unplaced_lines",
		Category:        CatWrite,
		Status:          StatusImplemented,
		Description:     "Convert unplaced script lines on a page into non-overlapping dialogue boxes.",
		RequiresProject: true,
		Params: map[string]ParamRule{
			"pageIndex": {Type: "number", Min: fptr(1), Max: fptr(500)},
			"limit":     {Type: "number", Min: fptr(1), Max: fptr(50)},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			pIdx, err := resolvePageIndexArg(draft, args)
			if err != nil {
				return nil, err
			}
			pg := &draft.Pages[pIdx]
			if domain.IsLayerKindLocked(pg, domain.LayerText) {
				return nil, domain.ErrLayerLocked
			}
			limit := len(pg.Unplaced)
			if n, ok := numArg(args, "limit"); ok && int(n) < limit {
				limit = int(n)
			}
			placedIDs := make([]string, 0, limit)
			for i := 0; i < limit; i++ {
				if len(pg.Boxes) >= 200 {
					break
				}
				line := pg.Unplaced[i]
				row := i / 2
				col := i % 2
				x := 0.08 + float64(col)*0.45
				y := domain.Clamp(0.08+float64(row)*0.16, 0.04, 0.82)
				id := line.ID
				if strings.TrimSpace(id) == "" {
					id = fmt.Sprintf("placed-%d-%d", pIdx+1, len(pg.Boxes)+1)
				}
				var sf *domain.ScriptFields
				if line.Script != nil {
					cp := *line.Script
					if cp.Source == "" && line.Source != "" {
						cp.Source = line.Source
					}
					sf = &cp
				} else if line.Source != "" {
					sf = &domain.ScriptFields{Source: line.Source}
				}
				pg.Boxes = append(pg.Boxes, domain.Box{
					ID:     id,
					Rect:   domain.Rect{X: x, Y: y, W: 0.38, H: 0.12},
					Style:  domain.Style{Font: "DejaVu Sans", Size: 20, Color: "#111111", Align: "center", Fill: true, FillColor: "#ffffff", FillShape: "speech"},
					Text:   line.Text,
					Script: sf,
				})
				placedIDs = append(placedIDs, id)
			}
			pg.Unplaced = pg.Unplaced[len(placedIDs):]
			return map[string]any{"placedCount": len(placedIDs), "placedIds": placedIDs, "remainingUnplaced": len(pg.Unplaced)}, nil
		},
	})

	r.register(ToolSpec{
		Name:            "inspect_webtoon_slices",
		Category:        CatRead,
		Status:          StatusImplemented,
		Description:     "Plan safe vertical webtoon slice cut heights avoiding dialogue boxes.",
		RequiresProject: true,
		Params: map[string]ParamRule{
			"pageIndex":   {Type: "number", Min: fptr(1), Max: fptr(500)},
			"sliceHeight": {Type: "number", Min: fptr(400), Max: fptr(8000)},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			pIdx, err := resolvePageIndexArg(draft, args)
			if err != nil {
				return nil, err
			}
			pg := draft.Pages[pIdx]
			h := pg.Height
			if h <= 0 {
				h = 1280
			}
			step := 1280
			if n, ok := numArg(args, "sliceHeight"); ok {
				step = int(n)
			}
			var cuts []int
			for y := step; y < h; y += step {
				safeY := y
				for _, bx := range pg.Boxes {
					topPx := int(bx.Y * float64(h))
					botPx := int((bx.Y + bx.H) * float64(h))
					if safeY >= topPx-8 && safeY <= botPx+8 {
						if topPx-12 > 0 {
							safeY = topPx - 12
						} else {
							safeY = botPx + 12
						}
					}
				}
				if safeY > 0 && safeY < h {
					cuts = append(cuts, safeY)
				}
			}
			return map[string]any{"pageIndex": pIdx + 1, "height": h, "sliceCount": len(cuts) + 1, "cutY": cuts}, nil
		},
	})

	r.register(ToolSpec{
		Name:            "inspect_comic_layout",
		Category:        CatRead,
		Status:          StatusImplemented,
		Description:     "Analyze dialogue box density, reading direction, coverage ratio, and overlapping boxes on a page.",
		RequiresProject: true,
		Params: map[string]ParamRule{
			"pageIndex": {Type: "number", Min: fptr(1), Max: fptr(500)},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			pIdx, err := resolvePageIndexArg(draft, args)
			if err != nil {
				return nil, err
			}
			pg := draft.Pages[pIdx]
			coverage := 0.0
			overlaps := 0
			for i, a := range pg.Boxes {
				coverage += a.W * a.H
				for j := i + 1; j < len(pg.Boxes); j++ {
					b := pg.Boxes[j]
					if a.X < b.X+b.W && a.X+a.W > b.X && a.Y < b.Y+b.H && a.Y+a.H > b.Y {
						overlaps++
					}
				}
			}
			return map[string]any{
				"pageIndex": pIdx + 1,
				"width":     pg.Width,
				"height":    pg.Height,
				"direction": draft.Settings["direction"],
				"boxCount":  len(pg.Boxes),
				"coverage":  math.Round(coverage*1000) / 1000,
				"overlaps":  overlaps,
			}, nil
		},
	})

	r.register(ToolSpec{
		Name:            "inspect_project_health",
		Category:        CatRead,
		Status:          StatusImplemented,
		Description:     "Summarize project integrity: page count, total image bytes, locked layers, unplaced lines, and readiness blockers.",
		RequiresProject: true,
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			var totalBytes int64
			totalBoxes, totalUnplaced, lockedPages := 0, 0, 0
			for i := range draft.Pages {
				pg := &draft.Pages[i]
				totalBytes += int64(len(pg.ImageBytes))
				totalBoxes += len(pg.Boxes)
				totalUnplaced += len(pg.Unplaced)
				if domain.IsLayerKindLocked(pg, domain.LayerText) || domain.IsLayerKindLocked(pg, domain.LayerRetouch) {
					lockedPages++
				}
			}
			rep := domain.EvaluateChapterReadiness(draft, render.KnownFontSet())
			return map[string]any{
				"pageCount":     len(draft.Pages),
				"boxCount":      totalBoxes,
				"unplacedCount": totalUnplaced,
				"lockedPages":   lockedPages,
				"imageBytes":    totalBytes,
				"blockers":      rep.Blockers,
				"warnings":      rep.Warnings,
				"overall":       rep.Overall,
			}, nil
		},
	})

	r.register(ToolSpec{
		Name:            "inspect_translation_delta",
		Category:        CatRead,
		Status:          StatusImplemented,
		Description:     "Identify empty, untranslated (matching source text), or pending boxes across pages.",
		RequiresProject: true,
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			var pending []map[string]any
			translated := 0
			for pi, pg := range draft.Pages {
				for _, bx := range pg.Boxes {
					txt := strings.TrimSpace(bx.Text)
					src := ""
					if bx.Script != nil {
						src = strings.TrimSpace(bx.Script.Source)
					}
					if txt == "" || (src != "" && txt == src) {
						reason := "empty"
						if txt != "" {
							reason = "same_as_source"
						}
						pending = append(pending, map[string]any{
							"pageIndex": pi + 1,
							"boxId":     document.BoxKey(bx),
							"reason":    reason,
							"source":    src,
						})
					} else {
						translated++
					}
				}
			}
			return map[string]any{
				"translatedCount": translated,
				"pendingCount":    len(pending),
				"pending":         pending,
			}, nil
		},
	})

	r.register(ToolSpec{
		Name:            "plan_export_dry_run",
		Category:        CatRead,
		Status:          StatusImplemented,
		Description:     "Preview deterministic export filenames, native dimensions, readiness checks, and supported format boundaries (PSD explicitly blocked in Go).",
		RequiresProject: true,
		Params: map[string]ParamRule{
			"format": {Type: "string", Enum: []string{"png", "zip", "psd"}},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			format := strArg(args, "format")
			if format == "" {
				format = "png"
			}
			supported := format == "png" || format == "zip"
			var files []map[string]any
			for i, pg := range draft.Pages {
				base := strings.TrimSuffix(pg.Name, ".png")
				if base == "" {
					base = fmt.Sprintf("page-%03d", i+1)
				}
				files = append(files, map[string]any{
					"pageIndex": i + 1,
					"filename":  fmt.Sprintf("%03d_%s.png", i+1, base),
					"width":     pg.Width,
					"height":    pg.Height,
					"boxes":     len(pg.Boxes),
				})
			}
			rep := domain.EvaluateChapterReadiness(draft, render.KnownFontSet())
			note := ""
			if format == "psd" {
				note = "Editable PSD export is blocked in Go native; use Electron v1.4.4."
			}
			return map[string]any{
				"format":    format,
				"supported": supported,
				"note":      note,
				"files":     files,
				"blockers":  rep.Blockers,
				"warnings":  rep.Warnings,
			}, nil
		},
	})

	r.register(ToolSpec{
		Name:            "inspect_accessibility_proof",
		Category:        CatRead,
		Status:          StatusImplemented,
		Description:     "Run heuristic 390px phone legibility and WCAG AA contrast checks on a page.",
		RequiresProject: true,
		Params: map[string]ParamRule{
			"pageIndex": {Type: "number", Min: fptr(1), Max: fptr(500)},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			pIdx, err := resolvePageIndexArg(draft, args)
			if err != nil {
				return nil, err
			}
			pg := draft.Pages[pIdx]
			pw := pg.Width
			if pw <= 0 {
				pw = 900
			}
			scale := 390.0 / float64(pw)
			var issues []map[string]any
			for _, bx := range pg.Boxes {
				id := document.BoxKey(bx)
				effPx := bx.Size * scale
				if effPx < 9.5 {
					issues = append(issues, map[string]any{
						"boxId": id, "code": "small-mobile-text", "effectivePx": math.Round(effPx*10) / 10,
					})
				}
				if bx.Fill {
					bg := bx.FillColor
					if bg == "" {
						bg = domain.DefaultFillColor
					}
					cr := wcagContrastHex(bx.Color, bg)
					if cr < 4.5 {
						issues = append(issues, map[string]any{
							"boxId": id, "code": "low-contrast", "contrast": math.Round(cr*100) / 100,
						})
					}
				}
			}
			return map[string]any{"pageIndex": pIdx + 1, "viewportWidth": 390, "issueCount": len(issues), "issues": issues}, nil
		},
	})

	r.register(ToolSpec{
		Name:            "propose_balloon_tail",
		Category:        CatRead,
		Status:          StatusImplemented,
		Description:     "Propose safe outward balloon tail coordinates for a dialogue box without overlapping sibling boxes.",
		RequiresProject: true,
		Params: map[string]ParamRule{
			"boxId": {Type: "string", Required: true, MaxLen: 128},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			boxID := strings.TrimSpace(strArg(args, "boxId"))
			pi, bi, err := document.FindBoxByID(draft, boxID)
			if err != nil {
				return nil, fmt.Errorf("%w: box %s not found", ErrBadArgs, boxID)
			}
			bx := draft.Pages[pi].Boxes[bi]
			candidates := []struct {
				dir string
				tx  float64
				ty  float64
			}{
				{"bottom-left", -0.18, 1.35},
				{"bottom-right", 1.18, 1.35},
				{"bottom-center", 0.50, 1.40},
				{"top-center", 0.50, -0.35},
			}
			out := make([]map[string]any, 0, len(candidates))
			for _, c := range candidates {
				px := bx.X + c.tx*bx.W
				py := bx.Y + c.ty*bx.H
				if px < 0.02 || px > 0.98 || py < 0.02 || py > 0.98 {
					continue
				}
				collides := false
				for j, other := range draft.Pages[pi].Boxes {
					if j == bi {
						continue
					}
					if px >= other.X && px <= other.X+other.W && py >= other.Y && py <= other.Y+other.H {
						collides = true
						break
					}
				}
				out = append(out, map[string]any{
					"direction": c.dir, "tailX": c.tx, "tailY": c.ty, "clear": !collides,
				})
			}
			return map[string]any{"boxId": boxID, "pageIndex": pi + 1, "candidates": out}, nil
		},
	})

	r.register(ToolSpec{
		Name:            "propose_lettering_variants",
		Category:        CatRead,
		Status:          StatusImplemented,
		Description:     "Generate compact, balanced, and airy typography size options for a dialogue box.",
		RequiresProject: true,
		Params: map[string]ParamRule{
			"boxId": {Type: "string", Required: true, MaxLen: 128},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			boxID := strings.TrimSpace(strArg(args, "boxId"))
			pi, bi, err := document.FindBoxByID(draft, boxID)
			if err != nil {
				return nil, fmt.Errorf("%w: box %s not found", ErrBadArgs, boxID)
			}
			bx := draft.Pages[pi].Boxes[bi]
			base := bx.Size
			if base < 10 {
				base = 20
			}
			return map[string]any{
				"boxId": boxID,
				"variants": []map[string]any{
					{"name": "compact", "size": domain.Clamp(math.Round(base*0.85), 10, 400), "lineHeight": 1.15},
					{"name": "balanced", "size": domain.Clamp(math.Round(base), 10, 400), "lineHeight": 1.25},
					{"name": "airy", "size": domain.Clamp(math.Round(base*1.15), 10, 400), "lineHeight": 1.38},
				},
			}, nil
		},
	})

	r.register(ToolSpec{
		Name:            "plan_style_blueprint",
		Category:        CatRead,
		Status:          StatusImplemented,
		Description:     "Summarize dominant chapter typography (fonts, median size, fill shapes, alignments) for style consistency.",
		RequiresProject: true,
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			fonts := map[string]int{}
			shapes := map[string]int{}
			var sizes []float64
			for _, pg := range draft.Pages {
				for _, bx := range pg.Boxes {
					fonts[bx.Font]++
					if bx.FillShape != "" {
						shapes[bx.FillShape]++
					}
					sizes = append(sizes, bx.Size)
				}
			}
			medianSize := 20.0
			if len(sizes) > 0 {
				sort.Float64s(sizes)
				medianSize = sizes[len(sizes)/2]
			}
			return map[string]any{
				"fonts":       fonts,
				"shapes":      shapes,
				"medianSize":  medianSize,
				"presetCount": len(draft.Presets),
			}, nil
		},
	})

	r.register(ToolSpec{
		Name:            "inspect_handoff_contents",
		Category:        CatRead,
		Status:          StatusImplemented,
		Description:     "Inspect portable .khungthoai chapter contents (pages, boxes, glossary, QA decisions, presets, payload bytes).",
		RequiresProject: true,
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			var payload int64
			boxes := 0
			for _, pg := range draft.Pages {
				payload += int64(len(pg.ImageBytes))
				boxes += len(pg.Boxes)
			}
			qaCount := 0
			if draft.QAReview != nil {
				qaCount = len(draft.QAReview.Entries)
			}
			tmCount := 0
			if draft.TranslationMemory != nil {
				tmCount = len(draft.TranslationMemory.Entries)
			}
			ver := draft.Version
			if ver <= 0 {
				ver = 6
			}
			return map[string]any{
				"schemaVersion":     ver,
				"pageCount":         len(draft.Pages),
				"boxCount":          boxes,
				"presetCount":       len(draft.Presets),
				"qaDecisionCount":   qaCount,
				"translationMemory": tmCount,
				"imagePayloadBytes": payload,
			}, nil
		},
	})

	r.register(ToolSpec{
		Name:            "build_support_diagnostic",
		Category:        CatRead,
		Status:          StatusImplemented,
		Description:     "Build a redacted support diagnostic summary (zero secrets, zero dialogue text).",
		RequiresProject: false,
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			pages := 0
			boxes := 0
			ver := 6
			if draft != nil {
				if draft.Version > 0 {
					ver = draft.Version
				}
				pages = len(draft.Pages)
				for _, pg := range draft.Pages {
					boxes += len(pg.Boxes)
				}
			}
			return map[string]any{
				"schemaVersion": ver,
				"activeTools":   r.ActiveCount(),
				"totalTools":    r.Count(),
				"pageCount":     pages,
				"boxCount":      boxes,
				"redacted":      true,
			}, nil
		},
	})

	r.register(ToolSpec{
		Name:            "recall_tool_output",
		Category:        CatRead,
		Status:          StatusImplemented,
		Description:     "Recall a chunk of previously spilled tool output by ID and character offset.",
		RequiresProject: false,
		Params: map[string]ParamRule{
			"id":     {Type: "string", Required: true, MaxLen: 128},
			"offset": {Type: "number", Min: fptr(0), Max: fptr(262144)},
			"limit":  {Type: "number", Min: fptr(1), Max: fptr(16384)},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			id := strings.TrimSpace(strArg(args, "id"))
			off := 0
			if n, ok := numArg(args, "offset"); ok {
				off = int(n)
			}
			lim := 4096
			if n, ok := numArg(args, "limit"); ok {
				lim = int(n)
			}
			sc := ScopeFromContext(ctx)
			if r.Spills != nil {
				chunk, total, more, err := r.Spills.Recall(sc.ProjectID, sc.RunID, id, off, lim)
				if err == nil {
					return map[string]any{
						"id":        id,
						"offset":    off,
						"totalSize": total,
						"chunk":     chunk,
						"hasMore":   more,
					}, nil
				}
				if err == session.ErrForeignRun || err == session.ErrSpillExpired {
					return nil, err
				}
			}
			// Unscoped fallback only when ctx has no RunID (preserves direct unit test compatibility).
			if sc.RunID != "" {
				return nil, fmt.Errorf("%w: spilled output %q not found in run", ErrBadArgs, id)
			}
			r.mu.RLock()
			content, ok := r.spills[id]
			r.mu.RUnlock()
			if !ok {
				return nil, fmt.Errorf("%w: spilled output %q not found", ErrBadArgs, id)
			}
			runes := []rune(content)
			if off > len(runes) {
				off = len(runes)
			}
			end := off + lim
			if end > len(runes) {
				end = len(runes)
			}
			return map[string]any{
				"id":        id,
				"offset":    off,
				"totalSize": len(runes),
				"chunk":     string(runes[off:end]),
				"hasMore":   end < len(runes),
			}, nil
		},
	})
}
