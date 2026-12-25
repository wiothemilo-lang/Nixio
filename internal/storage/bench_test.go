package storage

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"sort"
	"testing"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func makeBenchPNG(idx, w, h int) []byte {
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			v := uint8((x*3 + y*5 + idx*17) & 0xff)
			img.SetNRGBA(x, y, color.NRGBA{
				R: v,
				G: uint8((v + uint8(idx*29)) & 0xff),
				B: uint8((x ^ y ^ idx) & 0xff),
				A: 255,
			})
		}
	}
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.BestSpeed}
	_ = enc.Encode(&buf, img)
	return buf.Bytes()
}

func makeBenchProject(nPages int) (domain.Project, []string) {
	pages := make([]domain.Page, nPages)
	hashes := make([]string, nPages)
	for i := 0; i < nPages; i++ {
		pngBytes := makeBenchPNG(i, 640, 900)
		hashes[i] = shaHex(pngBytes)
		pages[i] = domain.Page{
			ExchangeID: fmt.Sprintf("11111111-2222-4333-8444-%012d", i+1),
			Name:       fmt.Sprintf("Trang_%03d.png", i+1),
			Type:       "image/png",
			Size:       int64(len(pngBytes)),
			ImageBytes: pngBytes,
			Boxes: []domain.Box{{
				ExchangeID: fmt.Sprintf("22222222-2222-4333-8444-%012d", i+1),
				Rect:       domain.Rect{X: 0.1, Y: 0.1, W: 0.4, H: 0.2},
				Style: domain.Style{
					Size: 22, Font: "Be Vietnam Pro", Color: "#111111", Align: "center",
					Fill: true, FillShape: "speech",
				},
				Text:    fmt.Sprintf("Lời thoại trang %d", i+1),
				Cleanup: true,
			}},
			Unplaced: []domain.UnplacedLine{},
		}
	}
	return domain.Project{
		ProjectID: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
		Pages:     pages,
		Queue:     []string{},
		Settings: map[string]string{
			"script-text":          "",
			"direction":            "rtl",
			"gemini-model":         "gemini-3.1-flash-lite",
			"source-language":      "Japanese",
			"target-language":      "Vietnamese",
			"translation-notes":    "",
			"translation-glossary": "Nixio = Nixio",
			"export-profile":       domain.DefaultExportProfileID,
		},
		CurrentPage: 0,
		Fit:         true,
		Presets:     []domain.Preset{},
	}, hashes
}

type benchStats struct {
	N    int     `json:"n"`
	Min  float64 `json:"min"`
	P50  float64 `json:"p50"`
	P95  float64 `json:"p95"`
	Max  float64 `json:"max"`
	Mean float64 `json:"mean"`
}

func summarizeBench(vals []float64) benchStats {
	cp := append([]float64(nil), vals...)
	sort.Float64s(cp)
	sum := 0.0
	for _, v := range cp {
		sum += v
	}
	r := func(x float64) float64 { return math.Round(x*100) / 100 }
	p := func(q float64) float64 {
		idx := int(math.Ceil(q*float64(len(cp)))) - 1
		if idx < 0 {
			idx = 0
		}
		if idx >= len(cp) {
			idx = len(cp) - 1
		}
		return cp[idx]
	}
	return benchStats{
		N:    len(cp),
		Min:  r(cp[0]),
		P50:  r(p(0.50)),
		P95:  r(p(0.95)),
		Max:  r(cp[len(cp)-1]),
		Mean: r(sum / float64(len(cp))),
	}
}

// TestStoragePerfBenchmark runs a deterministic 1/10/50-page round-trip and
// 10-page deterministic ZIP benchmark when NIXIO_PERF_BENCH=1 is set.
func TestStoragePerfBenchmark(t *testing.T) {
	if os.Getenv("NIXIO_PERF_BENCH") != "1" {
		t.Skip("set NIXIO_PERF_BENCH=1 to emit storage perf benchmark metrics")
	}
	tmp := t.TempDir()
	rt := map[string]any{}
	for _, n := range []int{1, 10, 50} {
		proj, hashes := makeBenchProject(n)
		writeTimes := make([]float64, 0, 5)
		readLazyTimes := make([]float64, 0, 5)
		readEagerTimes := make([]float64, 0, 5)
		var fileBytes int64
		for run := 0; run < 5; run++ {
			target := filepath.Join(tmp, fmt.Sprintf("p%d-%d.khungthoai", n, run))
			t0 := time.Now()
			if _, err := WriteProjectAtomic(target, proj, "", false); err != nil {
				t.Fatalf("write p%d: %v", n, err)
			}
			writeTimes = append(writeTimes, float64(time.Since(t0).Microseconds())/1000.0)
			if st, err := os.Stat(target); err == nil {
				fileBytes = st.Size()
			}

			t1 := time.Now()
			lazy, err := ReadProjectFile(target, true)
			if err != nil {
				t.Fatalf("read lazy p%d: %v", n, err)
			}
			firstBytes, err := ReadPageBytes(target, lazy.Pages[0].ImageOffset, lazy.Pages[0].Size)
			if err != nil {
				t.Fatalf("read first p%d: %v", n, err)
			}
			lastBytes, err := ReadPageBytes(target, lazy.Pages[n-1].ImageOffset, lazy.Pages[n-1].Size)
			if err != nil {
				t.Fatalf("read last p%d: %v", n, err)
			}
			readLazyTimes = append(readLazyTimes, float64(time.Since(t1).Microseconds())/1000.0)
			if shaHex(firstBytes) != hashes[0] || shaHex(lastBytes) != hashes[n-1] {
				t.Fatalf("hash mismatch on lazy p%d", n)
			}

			t2 := time.Now()
			eager, err := ReadProjectFile(target, false)
			if err != nil {
				t.Fatalf("read eager p%d: %v", n, err)
			}
			readEagerTimes = append(readEagerTimes, float64(time.Since(t2).Microseconds())/1000.0)
			if shaHex(eager.Pages[0].ImageBytes) != hashes[0] || shaHex(eager.Pages[n-1].ImageBytes) != hashes[n-1] {
				t.Fatalf("hash mismatch on eager p%d", n)
			}
		}
		rt[fmt.Sprintf("pages_%d", n)] = map[string]any{
			"khungthoaiBytes": fileBytes,
			"hashVerified":    true,
			"writeMs":         summarizeBench(writeTimes),
			"readLazyMs":      summarizeBench(readLazyTimes),
			"readEagerMs":     summarizeBench(readEagerTimes),
		}
	}

	proj10, _ := makeBenchProject(10)
	entries := make([]ZipExportEntry, 0, 10)
	for i := 0; i < 10; i++ {
		entries = append(entries, ZipExportEntry{
			Name: fmt.Sprintf("page_%03d.png", i+1),
			Data: proj10.Pages[i].ImageBytes,
		})
	}
	zipTimes := make([]float64, 0, 5)
	var zipBytes int64
	for run := 0; run < 5; run++ {
		zp := filepath.Join(tmp, fmt.Sprintf("out-%d.zip", run))
		t0 := time.Now()
		if err := WriteDeterministicZip(zp, entries, domain.DefaultExportProfileID, true); err != nil {
			t.Fatalf("zip: %v", err)
		}
		zipTimes = append(zipTimes, float64(time.Since(t0).Microseconds())/1000.0)
		if st, err := os.Stat(zp); err == nil {
			zipBytes = st.Size()
		}
	}

	out := map[string]any{
		"projectRoundTripGo": rt,
		"zipExportGo": map[string]any{
			"pages_10": map[string]any{
				"zipBytes":   zipBytes,
				"generateMs": summarizeBench(zipTimes),
			},
		},
	}
	b, _ := json.MarshalIndent(out, "", "  ")
	t.Log("\n" + string(b))
}
