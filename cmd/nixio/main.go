package main

import (
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"github.com/wiothemilo-lang/Nixio/internal/i18n"
	"github.com/wiothemilo-lang/Nixio/internal/ui"
)

func discoverWorkerPath(explicit string) string {
	if explicit != "" {
		return explicit
	}
	plat := map[string]string{"linux": "linux", "darwin": "osx", "windows": "win"}[runtime.GOOS]
	arch := map[string]string{"amd64": "x64", "arm64": "arm64"}[runtime.GOARCH]
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	exeName := "KhungThoai.Redraw" + ext
	// Check alongside executable (packaged app) and in dev native/out directory.
	exePath, _ := os.Executable()
	candidates := []string{
		filepath.Join(filepath.Dir(exePath), "native-worker", exeName),
		filepath.Join("native", "out", plat+"-"+arch, "native-worker", exeName),
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && !info.IsDir() {
			return c
		}
	}
	return ""
}

func parseWindowSize(s string) (int, int) {
	parts := strings.Split(strings.ToLower(strings.TrimSpace(s)), "x")
	if len(parts) != 2 {
		return 1366, 768
	}
	w, err1 := strconv.Atoi(parts[0])
	h, err2 := strconv.Atoi(parts[1])
	if err1 != nil || err2 != nil || w < 640 || h < 480 {
		return 1366, 768
	}
	return w, h
}

func main() {
	openFile := flag.String("open", "", "path to a .khungthoai project file to open on startup")
	sample := flag.Bool("sample", false, "load built-in 2-page offline sample chapter on startup")
	localeStr := flag.String("locale", "vi", "UI language: vi, en, ja")
	themeStr := flag.String("theme", "dark", "UI theme: dark, light")
	sizeStr := flag.String("size", "1366x768", "initial window geometry WxH")
	workerPath := flag.String("worker", "", "path to KhungThoai.Redraw C# KTR1 worker executable")
	userData := flag.String("user-data", "", "isolated userData profile directory")
	e2eSmoke := flag.String("e2e-smoke", "", "run deterministic native GUI end-to-end smoke in directory and exit")
	screenshotPath := flag.String("screenshot", "", "render live native UI frame to PNG file and exit")
	dpiScale := flag.Float64("dpi", 1.0, "DPI scale factor for screenshot verification (e.g. 1.0, 1.25, 1.5, 2.0)")
	versionFlag := flag.Bool("version", false, "print native binary version and exit")
	flag.Parse()

	if *versionFlag {
		fmt.Printf("nixio-native dev (Go %s %s/%s, Gio v0.10.3)\n", runtime.Version(), runtime.GOOS, runtime.GOARCH)
		os.Exit(0)
	}

	// Support positional .khungthoai file association argument
	if *openFile == "" && flag.NArg() > 0 {
		*openFile = flag.Arg(0)
	}

	w, h := parseWindowSize(*sizeStr)
	ws := ui.NewWorkstation(ui.Config{
		InitialFile: *openFile,
		LoadSample:  *sample,
		Locale:      i18n.ParseLocale(*localeStr),
		DarkTheme:   strings.ToLower(strings.TrimSpace(*themeStr)) != "light",
		Width:       w,
		Height:      h,
		WorkerPath:  discoverWorkerPath(*workerPath),
		UserDataDir: *userData,
		E2ESmokeDir: *e2eSmoke,
	})
	if *screenshotPath != "" {
		err := ws.RenderScreenshotPNG(*screenshotPath, w, h, float32(*dpiScale))
		ws.Close()
		if err != nil {
			fmt.Fprintf(os.Stderr, "screenshot error: %v\n", err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	ws.Run()
}
