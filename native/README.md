# Native processing

The Electron renderer calls a narrow preload API. The main process validates the calling frame, owns file dialogs and resolves file paths. A persistent C# worker handles pixel operations and project streams. The browser build uses Canvas and browser downloads.

## Build and OCR

Use .NET 10 SDK and run `npm run desktop:native`. The published executable includes its .NET runtime. `KHUNG_THOAI_DOTNET` can point to a specific SDK executable.

Local OCR uses Tesseract CLI. Install Tesseract and the language data needed by the project. The UI lists installed languages. Set `KHUNG_THOAI_TESSERACT` to override the executable and `TESSDATA_PREFIX` to select a data directory. Missing OCR dependencies leave the other native operations available.

To include OCR in a desktop package, set `KHUNG_THOAI_OCR_BUNDLE` to a directory containing `tesseract` (or `tesseract.exe`), `tessdata/`, and its platform dependencies and license notices before running `desktop:package`. This directory is copied into the native worker resources. Supply binaries for the packaging target. System Tesseract is used when an embedded bundle is absent.

Tesseract TSV output is grouped by line and coordinates are mapped back through crop and scale to the original page. Low-confidence words are omitted. See the [official CLI and TSV documentation](https://github.com/tesseract-ocr/tessdoc/blob/main/Command-Line-Usage.md).

## Protocol

The legacy 24-byte redraw input remains available when launching the executable without arguments. Electron uses `--rpc`.

Each RPC frame consists of the ASCII magic `KTR1`, a uint32 little-endian JSON byte count, a uint32 little-endian payload byte count, UTF-8 JSON, then binary bytes. JSON is limited to 4 MiB and payloads to 512 MiB. Requests contain `version`, `operation`, `options` and a `protocol` range `{min, max}`. Replies contain `version`, `protocolVersion`, `minProtocol`, `maxProtocol`, `ok`, operation metadata and optional bytes. A worker whose range does not overlap the request's answers `ok: false` with `Native protocol incompatible: …` naming both ranges, and the process is not terminated: the persistent worker owns open project handles, so an older or newer binary is reported instead of killed mid-transfer. A reply that changes framing after a range was agreed fails the same way, and later requests fail with that one error until the app closes the worker. A malformed frame terminates the process. Operation failures keep the stream synchronized.

- `capabilities` returns the protocol range, the version of each operation, the supported operation categories and the installed OCR languages, so the renderer detects a feature instead of assuming it.
- `redraw` accepts sample RGBA plus an inner rectangle and returns a transparent recovered patch.
- `mask` accepts patch RGBA, original-image coordinates, brush strokes and a signed dilation/erosion radius. Stroke widths are normalized by the shorter original-image dimension.
- `tone` accepts RGBA plus `mode` (`levels`, `brightness-contrast`, `threshold`, `auto-threshold`, `contrast`, `grayscale`, `invert`, `curves`, `posterize`) and bounded parameters. It preserves alpha and invisible RGB, uses per-page histograms and parallel row transforms, and returns RGBA at the input size. `curves` interpolates through input levels 0, 64, 128, 192 and 255. The three interior outputs accept 0–255 (`curveShadows`, `curveMidtones`, `curveHighlights`) and default to their input values. `posterize` quantizes each RGB channel to the nearest of `posterizeLevels` equally spaced levels (integer 2–255, default 4).
- `scan_geometry` accepts source RGBA, `width`, `height`, `outputWidth`, `outputHeight` and `quad` (four convex, consistently ordered normalized source points corresponding to the destination corners). Source and output are each capped at 28 MP. It returns only the output RGBA, using inverse projective mapping and premultiplied bilinear sampling across parallel rows.
- `spatial_filter` accepts full-resolution RGBA and `mode` (`unsharp`, `adaptive-threshold`). Both use a repeated-edge box neighborhood (`radius` integer 1–32, default 8) and alpha compositing over white for statistics. Unsharp applies luminance detail to RGB (`amount` 0–300%, default 100; `noiseThreshold` 0–64, default 5); Sauvola uses `adaptiveK` 0.05–0.5 (default 0.2). Sliding column sums use O(width) scratch space. Output preserves alpha and invisible RGB.
- `bubbles` accepts a downsampled RGBA probe (at most 1,000,000 pixels), single-click or batch detection options, and returns up to 24 normalized rectangles with no pixel payload. The UI probes at a maximum edge of 640 pixels. Native regions retain area-priority order; the caller applies the shared JS reading-order comparator. `tolerance` and `insetRatio` can be personalized. Old or failed workers fall back to the shared Web Worker.
- `wand` accepts RGBA, a pixel seed and tolerance/contiguity/anti-alias/invert options. It returns white RGBA with the selection coverage in alpha, matching the Web flood-fill and fringe rules. Canvas retains brush rasterization and compositing order.
- `mask_adjust` accepts the rasterized mask RGBA, `expand` (-8–8) and `feather` (Gaussian sigma 0–250; UI maximum 32). It returns the same RGB with adjusted alpha. Outside-image coverage is zero for feathering and contraction. It does not multiply input alpha a second time.
- `clean_raw` includes optional `despeckle` (rounded/capped 0–3), applied once after cleanup, even at strength 0. Reply metadata reports the applied `despeckle` radius so an older worker can fall back safely without filtering twice. Median uses the same repeated-edge disc footprint and preserves alpha.
- `preprocess` returns contrast-normalized grayscale RGBA with optional cross-median denoising and 1–3× scaling. Scaling is reduced to 1× when it would exceed the 28-million-pixel limit.
- `ocr` preprocesses RGBA and returns recognized lines with integer boxes in the 0–1000 coordinate space. Supported segmentation modes are automatic page, single block and sparse text.
- `png` composites original RGBA, a transparent text/background layer and ordered cleanup patches, then encodes PNG. Font measurement and text rasterization use Canvas, shared with the preview. Editable PSD layers use ag-psd.
- `webtoon` handles banded Webtoon vertical stitching, smart-slice PNG encoding and gutter-cut parity (`action`: `stream_begin`, `stream_band`, `stream_finish`, `stream_cancel`, `encode_png`, `find_cuts`). Output dimensions follow the shared 16,384 px edge and 25 MP limits; up to 4 in-memory sessions may be active per worker with a 256 MiB compressed PNG cap. Resizing uses premultiplied bilinear sampling for upscaling and area-weighted box averaging for downscaling in 64-row parallel strips written directly into `ZLibStream`, avoiding full-strip RGBA buffers. Gutter detection (`find_cuts`) matches JS `findSmartSliceCuts` identically; because downscaled probes (`<= 512x4096`) run faster in JS than copying RGBA across KTR1 (measured via `node scripts/benchmark-webtoon.mjs`), the UI keeps probe gutter search in JS and sends band resizing/slicing and PNG encoding to C#. Web, `processingEngine: "worker"`, and older workers fall back to Canvas.
- `zipBegin`, `zipPage` and `fileCommit` stream a batch into a temporary ZIP and replace the destination only when it is finished and readable. A page name, the 50-page limit, the composition and the PNG signature are checked before the archive and the page count change, so a rejected page leaves no empty entry and the transfer still accepts the next page. A failed archive write marks the transfer damaged, and commit refuses a damaged archive.
- `zipProfileBegin`, `zipProfileEntry` and `fileCommit` stream pre-encoded PNG/JPEG profile slices and a final UTF-8 `manifest.json` into a temporary ZIP. Entries are flat and unique, stamped with the DOS epoch, and written in renderer plan order. The manifest must match those names and order. The separate session accepts up to 65,534 slices and a manifest up to 16 MiB. Commit without a valid manifest fails before replacing the destination. The renderer reaches these operations through `project-*`, using its opaque transfer ID.
- `fileBegin`, `fileAppend`, `fileCommit` and `fileCancel` write projects in chunks. A previous file can be retained as `.bak`. Commit flushes and verifies the temporary file, copies the current destination beside it, replaces the destination, and only then publishes the copy as `.bak`. The reply reports `backup` as `written`, `kept` when only the backup publication failed and the older backup stays, or `none`. Any failure before the destination replacement leaves the destination and its backup untouched, and temporary files are removed.
- `fileOpen`, `fileReadNext` and `fileClose` read in 4-MiB chunks through one open file handle. An atomic replacement during a read does not mix two project versions. `fileRead` also provides internal offset-based reads.

Only the main process can request file operations. Renderer-visible IDs are mapped to native handles. Paths are obtained from dialogs or the app recovery directory. Failed batch operations cancel the temporary transfer. A hard process crash can leave a uniquely named temporary file beside the destination, while the last committed project stays intact.

## Extending the worker

Add an operation implementation in a focused C# file and register it in `NativeRpc`. Include its category in `capabilities`. Expose it through the renderer allowlist only if it needs no filesystem access. File operations go through `ProjectFiles`, which owns their paths and handles.

Use binary payloads for images and retain structured metadata for coordinates and options. Change the protocol range on both ends (`native/NativeRpc.cs` and `src/native.js`) for incompatible framing changes. Keep optional project fields backward compatible and validate them in `src/project.js`. Test error recovery, boundaries, alpha compositing and cancellation alongside successful requests.

## Recovery

The desktop renderer snapshots the current project every 20 seconds after edits, and flushes the latest snapshot when closing an idle window. Closing during an active user operation asks the user to wait for that operation to complete. A snapshot contains the same data as the portable project and excludes the Gemini API key. The current and previous recovery snapshots appear as separate restore buttons at startup. A failed or cancelled project load leaves the current editor intact.

The main window requests a renderer flush before closing. The worker shuts down at `will-quit`, after the final committed snapshot. Images and native export layers are processed page by page. PNG ZIP output is written to disk without holding the whole chapter archive in the renderer.

## Task isolation and progress

Long image operations run through `TaskQueue` in an isolated worker process. Each has an ID, queued/running/done/error/cancelled state, progress and stage text. The RPC stream accepts optional `event: "progress"` frames before the final reply. Receivers must handle several frames arriving in one stdout chunk.

Cancelling a queued task removes it before execution. Cancelling an active task terminates that isolated process and its OCR child process tree. A separate persistent image worker handles redraw/masks, and another persistent worker owns file handles. ZIP page encoding uses the image task queue and appends the finished PNG through the file worker. A failed or cancelled page aborts the uncommitted ZIP.

The renderer controllers live in `src/controllers/`. Project persistence, translation, OCR review, export preflight and task status are initialized through explicit dependencies from the editor. Pure OCR grouping and coordinate conversion are in `src/ocr.js`.

Project recovery now stores up to ten committed snapshots per portable project ID in `userData/projects/<id>/`. A metadata catalog records recent saved-file paths and names. Snapshot writes use the existing atomic C# transfer API, while the main process owns catalog paths and atomic metadata updates. The legacy recovery file and its backup remain readable.

## Pixel equivalence and performance

`REQUIRE_NATIVE=1 node --test test/native-filters.test.js test/native-tools.test.js` compares the native kernels byte-for-byte with the Web implementations, including invisible RGB, fractional alpha, tiny images, parallel-size images, borders and RPC error recovery. `node scripts/benchmark-filters.mjs` writes `artifacts/filters-benchmark.json` after checking equal output. Native timings include KTR1 serialization/stdio copies; they exclude Electron IPC and Canvas readback/encoding. Results are machine-specific and are not a timing gate. Small LUT transforms can be dominated by transfer overhead even while moving work off the renderer improves responsiveness.

The packaged desktop smoke test applies both spatial filters and detects a synthetic bubble through the editor UI, asserting successful native IPC replies rather than merely checking capability names. Personal preferences default to automatic native routing; selecting Web Worker bypasses native for these filters, masks and bubble detection. Raw/OCR routing is unchanged.
