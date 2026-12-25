# ADR-001: Go-First Native Desktop Architecture & UI Toolkit Selection

- **Status:** Accepted (G1 Spike Verified on Linux x64, 2026-12-25)
- **Branch:** `refactor/go-native-desktop` (base `main` @ `143ae723d5846e193583c43b14313ecd02bd5573`)
- **Decision Makers:** Nixio Architecture / Engineering

## Context

Nixio v1.4.4 ships as an Electron 45.5.0 desktop shell (6 Chromium/Electron processes) paired with a self-contained C#/.NET 10 native worker (`KhungThoai.Redraw`). Baseline measurements on Linux x64 (`n=5`, Xvfb, synthetic 1/10/50-page fixtures) established:

- Electron cold startup to `#page-canvas`: **806.43 ms** p50 (**627.05 MiB** peak process-tree RSS across **6 processes** before opening any page).
- Electron after importing 10 distinct synthetic pages: **780.47 MiB** peak process-tree RSS.
- Electron runtime disk footprint: **286.96 MB** (`node_modules/electron/dist`), producing **108–166 MB** release installers.

Our goal is a Go-first native desktop workstation with **no HTML/CSS/JS/WebView/Chromium** in the target runtime, preserving `.khungthoai` v1–v6 compatibility, KTR1 native worker contracts, Harness v3, security boundaries, and C# image kernels where they show measured advantage.

## Empirical G1 UI Toolkit Spike (Gio `v0.10.3` vs Fyne `v2.8.5`)

Both toolkits were built and benchmarked on the same Linux x64 machine (Go `1.24.3`, `1366×768` Xvfb + Mesa `LIBGL_ALWAYS_SOFTWARE=1`, real `test/fixtures/comic/lettered.png`, Vietnamese + Japanese text, 10 zoom/pan frames, `n=5` runs):

| Metric | Electron `45.5.0` | Fyne `v2.8.5` | **Gio `v0.10.3`** |
|---|---:|---:|---:|
| Cold compile time | 1.60 s (Vite only) | 305.55 s (`go-gl` CGo) | **1.95 s** |
| Binary / runtime size | 287 MB + 3.3 MB `dist` | 31 MB | **12 MB** |
| First-frame startup (p50) | 806.43 ms (empty) | 425.47 ms | **328.57 ms** (`112.8 ms` app init) |
| Peak process-tree RSS (p50) | 627.05 MiB (empty) / 780.47 MiB (10p) | 153.11 MiB | **126.02 MiB** (Go heap **31.28 MiB**) |
| Process count | 6 | 1 | **1** |
| Zoom/pan frame time (CPU Mesa) | 25.36 ms p50 | 52–931 ms first spike, then <1 ms | **12.1–23.9 ms** steady |
| CJK & Vietnamese IME | Chromium native | Risky: GLFW `#618`/`#4546` | **Native Win/macOS + Linux X11 (IBus) & Wayland (`zwp_text_input_v3`)** |
| Cancellable window close | Yes | Yes (`SetCloseIntercept`) | **Yes (`*app.ClosingEvent.Abort()`)** |

**Font-loading lesson from spike:** Eagerly parsing all 10 faces of the 19 MB `NotoSansCJK-Regular.ttc` collection pushed Gio heap to 253 MiB and startup to 658 ms. Loading compact faces (`DejaVuSans.ttf` / bundled fonts) and lazy-loading single CJK subfaces cut Go heap to **31.28 MiB** and startup to **112.8 ms** (328.6 ms including Mesa EGL init).

## Decision

1. **Adopt `gioui.org v0.10.3`** as the native Go desktop UI toolkit (no Wails/WebView/Electron in the target binary).
2. **Module layout (unidirectional dependencies into `internal/domain`):**
   - `cmd/nixio` — Native desktop executable, single-instance lock, CLI headless/test-mode flags.
   - `internal/domain` — Pure `.khungthoai` v1–v6 schema, balloon/layer/script-sync/placement/readiness models (Go stdlib only).
   - `internal/document` — Single-writer document engine, atomic commands, Undo/Redo with shared immutable scan bytes, stale-revision guards.
   - `internal/storage` — Streaming `.khungthoai` IO, atomic save + `.bak`, `RecoveryCatalog`, deterministic PNG/ZIP export, `userData` migration.
   - `internal/jobs` — Bounded interactive/batch priority scheduler with `context.Context` cancellation and leak-free shutdown.
   - `internal/imagebridge` — Strict KTR1 v1 stdio client communicating with the local C# worker child process (no HTTP server).
   - `internal/provider` — Typed Gemini, OpenAI-compatible, Anthropic, and ChatGPT OAuth transports, incremental SSE parser, SSRF guard, secret redaction, OS keyring boundary.
   - `internal/agent` — Harness v3, 75-tool registry parity, deterministic layered system prompt v4.0, draft review/diff, 35-case offline golden eval.
   - `internal/update` — Ed25519-signed native update verifier (`desktop/release-key.pub`), staged atomic apply, rollback, `v1.4.4` migration.
   - `internal/i18n` — Embedded `vi`/`en`/`ja` catalogues synced with `locales/*.js`.
   - `internal/platform` & `internal/ui` — Native Gio workstation shell, custom GPU manga canvas, panels, chat dock, dialogs.
3. **Retain C#/.NET 10 (`KhungThoai.Redraw --rpc`) for pixel/OCR engines:**
   - Keep `PatchMatchInpaint.cs`, `PoissonBlend.cs`, `WebtoonImaging.cs`, `ImageDiff.cs`, `RegionAnalysis.cs`, `QaMetrics.cs`, `RawCleanup.cs`, `ScanGeometry.cs`, `SpatialFilter.cs`, `RankFilter.cs`, `PageTone.cs`, `MaskFilters.cs`, `BubbleDetection.cs`, `TextureRedraw.cs`, `GradientRedraw.cs`, and `LocalOcr.cs` (measured 2.1×–3.4× faster than JS and 100% verified by 1782/1782 tests + 8/8 redraw & 2/2 OCR CER=0 benchmarks).
   - Move `.khungthoai` file streaming and deterministic ZIP export directly into Go `internal/storage` to eliminate the persistent file-worker process and 4 MiB IPC chunk copies while preserving KTR1 v1 compatibility.

## Packaging Reality & Known Limitations

- **Not a zero-dependency single static binary:** Linux links against system `libEGL`, `libwayland-client`, `libxkbcommon`, `libX11`, `libXcursor` (standard desktop libs; no Go/Node/.NET SDK needed by end users). The self-contained C# pixel/OCR worker (`16 MB` on `linux-x64`) ships beside `nixio`. Tesseract OCR + language data are either bundled via `KHUNG_THOAI_OCR_BUNDLE` or provided by the OS.
- **Accessibility gap (Gio `v0.10.3`):** Keyboard navigation, focus traversal, and scoped shortcuts are supported, but Gio `v0.10` does not yet expose full desktop AT-SPI/UIA/NSAccessibility roles (dialog, heading, live-region). Documented as a known limitation rather than claimed as complete.
- **PSD editable export (`ag-psd`):** Pure Go does not yet provide full editable Photoshop text-layer export parity. `internal/storage.ExportEditablePSD` explicitly blocks rather than silently rasterizing text layers; legacy Electron/JS remains on the branch as the oracle until PSD parity and 3-OS installer rehearsal pass cutover criteria.
- **GPU-less fallback:** Relies on Mesa `llvmpipe` (Linux), WARP (Windows), or Metal (macOS); verified working under Xvfb + `LIBGL_ALWAYS_SOFTWARE=1`.

## Rollback Strategy

Legacy Electron + JS (`desktop/`, `src/`, `package.json`) remains completely intact and passing (`REQUIRE_NATIVE=1 npm test`: 1782/1782) throughout the migration branch. Release `v1.4.4` is untouched. Rolling back requires only discarding the `refactor/go-native-desktop` branch or keeping Go builds in dev-only mode until all cutover gates pass.
