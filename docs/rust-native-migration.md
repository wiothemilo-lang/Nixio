# Nixio Rust-native migration — Phase 0–1 report

Date: 2026-12-27 (Asia/Ho_Chi_Minh). Branch `freebuff/5a310d8bf60d5551e3e313b4`.
Base `main`: `e0e7a1427872b3a5ad02fd61b456ed097f0590b2` (#235).
Previous ledger/PR: B01–B02 baseline in PR #236.

This is an experimental spike, not a replacement for Electron v1.4.4 or Go/Gio.
Nothing here publishes a release, changes a tag, merges a branch or edits PR #153.

## 1. Change map

| Area | Files | Purpose |
|---|---|---|
| B01–B02 fix (PR #236) | `internal/agent/session/spill.go`, `spill_bounds_test.go` | Clamp spill entry to the smallest byte budget; bound entry counts per run/global with LRU eviction. |
| Headless core | `cmd/nixio-core/main.go` | stdin/stdout desktop-v1 server. No Gio import, no localhost port. |
| Wire protocol | `internal/ipc/` | 4-byte length + kind frames (JSON/binary), strict caps, duplicate/unknown request rejection, typed errors, sequenced events, bounded coalescing event queue. |
| Application facade | `internal/desktopapi/` | Versioned DTOs and method ledger over `appcore.Controller`; cursor checks (`documentId`, `generation`, `expectedRevision`); preview attachment tokens with TTL and count cap; command union. |
| Offline sample | `internal/appcore/sample.go`, `internal/ui/sample.go` | Sample fixture moved to `appcore` so the headless core and Gio serve the same 2-page practice chapter without importing UI code. |
| Fonts | `desktop-rust/crates/ui/src/app.rs`, `internal/render/scene.go`, `internal/render/fonts_env_test.go` | Rust shell loads a Vietnamese-capable UI font from `NIXIO_UI_FONT` or common OS paths as an egui fallback; the worker forwards `NIXIO_FONT_PATHS` to the core, and `internal/render` accepts extra font files/directories from that env for preview and export. |
| Contract | `contracts/desktop-v1/` | Frame/envelope documentation, method ledger, error codes, JSON schema and golden fixtures shared by Rust and Go tests. |
| Rust workspace | `desktop-rust/` | 4 crates: `protocol` (typed DTOs + framing), `core-client` (absolute-path launcher, allowlisted env, correlation, event cursor filter), `platform` (profile path, window defaults, log redaction, bundle path check), `ui` (egui/eframe shell). Cargo workspace root, `Cargo.lock` committed. |
| Runtime bridge | `desktop-rust/crates/ui/src/worker.rs` | Worker thread owns the core client; UI thread talks over channels and never blocks on IPC. |
| Native shell | `desktop-rust/crates/ui/src/app.rs` | Home actions (sample/new/open), pages/layers, box selection, multiline text edit, preview texture from Go PNG, Undo/Redo, save, PNG/ZIP export, status/error bar. |
| J02 partial port | `internal/storage/handoff.go`, `handoff_test.go` | Stored-ZIP directory validator and manifest verifier ported from `src/handoff.js` (allowlist, duplicates, traversal, compression, contiguous data, size limits, SHA-256 records, profiles). |
| Guards | `docs/architecture/policy.json` | New modules `ipc`, `desktopapi`, `core`. `cmd/nixio-core` may reach only `desktopapi` and `ipc`; `appcore`/`ui`/`desktop` cannot reach the new desktop modules; `core` forbids `ui`, `desktop`, `archguard`, `smoke` and all external modules, so `gioui.org` cannot compile in. |
| Tooling | `scripts/test-desktop-contract.sh` | Builds `nixio-core`, runs Go IPC/facade/arch guards and Rust contract tests against that real binary. |

## 2. Architecture rules enforced

- Rust owns GUI, windowing, input, presentation cache, dialogs and IPC adapter.
- Go owns document, render scene, storage, workflow, settings, jobs, provider, agent, updater policy and KTR1 worker lifecycle.
- The Rust shell never spawns the C# worker. It calls `render_preview` and receives canonical Go PNG bytes in a binary frame.
- No Chromium, Electron, WebView, Tauri, WASM, HTML/CSS/JS runtime, or localhost HTTP server exists in `desktop-rust/`.
- The launcher accepts only an absolute core binary path without `.`/`..`; it does not search `PATH`, the current directory, or use `go run`. Environment is cleared and rebuilt from an allowlist.
- `cmd/nixio-core` cannot import `gioui.org`, `internal/ui` or any UI module. `internal/appcore` cannot import `internal/ipc` or `internal/desktopapi`.

## 3. What works now (verified)

- `nixio-core` builds headless and serves handshake, sample open, page list, text edit with cursor check, undo/redo, preview binary frame, save, reopen, PNG export, ZIP export, settings and shutdown.
- Cross-language test (`core-client` test with `NIXIO_CORE_BIN`) launches the real Go binary and completes: handshake → sample → edit → stale rejection → preview PNG → undo → save → close/reopen → export PNG → export ZIP → unknown method error → shutdown.
- Protocol fixtures decode on Rust; Go tests cover malformed/truncated/oversize frames, duplicate IDs, unknown methods, event coalescing and terminal-event protection.
- Rust shell (`nixio-ui`) builds with `cargo build --locked`. It uses egui/eframe 0.38.1 with `glow`, `wgpu` and `x11` only (no `wayland` or `accesskit` feature). `NIXIO_RENDERER=wgpu` selects the wgpu backend; default is `glow`.
- **Real window run under a virtual X11 display** (Xvfb + Mesa lavapipe Vulkan, no GPU). The window opened at 1280×768 and completed with the real `nixio-core`: sample open → select box → text edit `Redo test` → preview update → undo → redo → save (`chapter.khungthoai`, 17,027 bytes) → export PNG (900×1280, 25,990 bytes) → export ZIP (2 pages + manifest, 42,335 bytes) → reopen saved file and see `Redo test` restored. Screenshots are in `.tools/ui-out/` (gitignored).
- **Defects seen in that first run and fixed in the follow-up**: Vietnamese diacritics showed missing-glyph boxes because the default egui font lacked Vietnamese coverage (now the shell loads a Vietnamese-capable fallback font, and the core accepts `NIXIO_FONT_PATHS`); inspector text draft was not resynced after undo/redo (now resynced when the model text changes while an unsaved draft on plain refresh is kept); status bar kept the previous “Exported …” message after open/new (now cleared and replaced with the open/new result); open-project field was hidden when the document had no pages (now always shown). No native dialogs yet (paths typed).
- **Follow-up real-window run (same Xvfb + lavapipe setup, `NIXIO_UI_FONT` and `NIXIO_FONT_PATHS` set to DejaVu Sans)**: home screen showed the open-project field with no pages; Sample opened with Vietnamese text drawn correctly in the preview, inspector list and text box (`Giữ đèn hải đăng sáng nhé!`, `Bão sắp đổ bộ rồi...`); edit to `Redo test` → Apply → Undo restored the Vietnamese text in both preview and inspector draft → Redo restored `Redo test` in both; Save wrote `chapter.khungthoai` (17,027 bytes, status `Saved 17027 bytes.`); Export PNG wrote 900×1280 `page.png` (26,978 bytes) with Vietnamese glyphs present; Export ZIP wrote 43,176 bytes (`page-01.png`, `page-02.png`, `manifest.json`, fixed 1980-01-01); New chapter cleared the old status to `New chapter created.` and kept the open-project field; reopening the saved file restored title `chapter.khungthoai`, `Redo test`, status `Opened project file.` and cleared the old selection. Remaining visual limit in this host: Japanese source text in the Inspector shows boxes because no CJK font is installed.

## 4. What is NOT done / known limits

- **Visual run was software-only under Xvfb** (lavapipe Vulkan). No real GPU, real window manager, IME, clipboard or accessibility run; `glow` could not open EGL on Xvfb, so `wgpu` was used.
- **Rust UI scope is a first ladder slice**: sample/new/open by typed path, page selection, text edit, Undo/Redo, save, PNG/ZIP export, preview. It does not yet implement native file dialogs, drag/resize/rotate handles, retouch brush, OCR inbox, script dialog, QA list, AI dock, multi-agent timeline, jobs panel, settings search, themes, i18n catalogues, keyboard-only traversal or accessibility tree. No default runtime cutover.
- **No production packaging/installer/updater cohort.** No bundle manifest, no signed update rehearsal for Rust+Go+C#, no Windows/macOS build.
- **Rust README:** see `desktop-rust/README.md` for build/run.
- **B03–B10 are not all closed.** B03 stale cursor is covered in Go tests and Rust round-trip, but reconnect/restart idempotency is not implemented. B04 memory/RSS, B05 IME/close edge cases, B06 export collision, B07 Rust GPU pixel comparison (no Rust renderer; preview is Go PNG), B08 provider stress, B09 artifact smoke, B10 legacy audit are not done here.
- **J02–J12 are mostly not ported.** Only the handoff directory/manifest domain landed in Go; no differential JS runner was added for it yet, and no legacy module was deleted.
- **Benchmarks not measured**: cold/warm build, startup, idle/peak RSS, input latency, 50-page/4K stress, 1-hour open/close. No claim is made against Gio.
- **Cargo fmt/clippy unavailable**: the minimal Rust toolchain has no `rustfmt`/`clippy` components installed. `cargo test` and `cargo check --locked` pass; formatting/clippy remain unverified.
- **Missing toolchain on host**: no .NET SDK, no Tesseract, no sudo. Live C# worker/OCR tests remain skipped as in Phase 0.
- **Gio `cmd/nixio` and `internal/ui` still cannot build on this host** (missing `xkbcommon`/`wayland-client`), unchanged from Phase 0.

## 5. JavaScript → Go inventory (current status)

| Legacy module | Owner | Status | Fixtures/tests | Consumers | Blocker | Deletable? |
|---|---|---|---|---|---|---|
| `src/project.js`, `history.js`, `layers.js`, `io.js` | domain/document/storage | Mostly ported before this work (J01) | Go storage/domain tests + JS interop | Both runtimes | PSD, remaining option parity | No |
| `src/handoff.js` | storage (`internal/storage/handoff.go`) | **Partial** — directory + manifest validation ported | `TestValidateHandoffDirectory*`, `TestHandoffNameAllowlist` | None yet (no IPC method) | `buildHandoff`/`readHandoff` full flow, assets, differential Node fixture | No |
| `src/script-sync.js`, translation memory, glossary | domain/appcore | Mostly ported (J04) | Go domain/appcore tests | Gio + core | Remaining suggestion/cache parity | No |
| `src/box-text.js`, `text-layout.js`, `balloon.js`, `linter.js`, `terminology-graph.js`, `qa-review.js` | render/domain | Partial (canonical scene; QA/linter parity incomplete) | Go render/domain tests | Gio + core | Typography edge fixtures vi/ja, terminology graph | No |
| `src/pixel-ops.js`, `mask-ops.js`, `page-tone.js`, `raw-cleanup.js`, `redraw.js` | imagebridge (C# kernel) / appcore | Not ported in Go; kept in C# worker | Legacy JS tests only | Electron + Gio via worker | Performance evidence; ROI/mask parity | No |
| PSD editable export | none | Blocked (Go refuses explicitly) | Legacy Electron tests | Electron only | Go editable-text writer | No |
| Provider registry, reasoning effort, token accounting | provider | Mostly ported; legacy modules remain oracle | Go provider tests | Gio + core | SSE/state parity gaps | No |
| `src/agent-tools.js`, harness, review, pipeline | agent | Go harness v4 (65/84 active, 19 unavailable) | Go 24 + 35 golden cases | Gio + core | 19 UI/KTR1/web tools | No |
| `src/personal-preferences.js`, `theme.js`, `i18n.js`, onboarding, storage | appcore/ui (Rust later) | Not ported to Rust; Go has partial settings | Go i18n/settings tests | Gio | Shared catalogue generation for Rust | No |
| `desktop/updater-core.mjs`, `src/updater.js` | update | Go updater backend only | Go update tests | Electron stable | Rust+Go+C# cohort updater | No |
| Packaging helpers | scripts | Unchanged | Existing CI | Both | Multi-OS packaging | No |

## 6. Verification evidence (this host)

Environment: Linux x86_64 container, Node v24.22.1, Go 1.24.3, Rust 1.101.0 in `.tools/`.
No display, no sudo, no .NET, no Tesseract; `libxkbcommon-dev`/`libwayland-dev` absent.

| Command | Result |
|---|---|
| `go run ./cmd/archguard check` | See final run section below. |
| `go test -race -count=1 ./internal/ipc ./internal/desktopapi ./internal/architecture` | Pass. |
| `go test -race -run 'TestValidateHandoff\|TestHandoff' ./internal/storage` | Pass. |
| `go build -trimpath -o .tools/bin/nixio-core ./cmd/nixio-core` | Pass; `--version` prints protocol desktop-v1. |
| `go list -deps ./cmd/nixio-core \| grep -E 'gioui\|internal/ui'` | No match (exit 1). |
| `cargo test --locked -p nixio-protocol -p nixio-core-client -p nixio-platform` with `NIXIO_CORE_BIN` | Pass (protocol 7, platform 4, core-client 3 including real-core round trip). |
| `cargo check --locked -p nixio-ui` | Pass (after removing the `accesskit` feature that pulled `wayland-sys`). |
| `cargo build --locked -p nixio-ui` | Pass (debug, 250 MB binary without strip); window run verified under Xvfb as above. |
| `cargo test --locked -p nixio-protocol -p nixio-core-client -p nixio-platform` (follow-up, after font/UI fixes) | Pass (protocol 7, core-client 3 with real core, platform 4). |
| `go test -race -count=1 ./internal/render ./internal/desktopapi` (follow-up) | Pass; `internal/render` includes new `NIXIO_FONT_PATHS` tests. |
| `go test -race -count=1 ./internal/architecture` and `go run ./cmd/archguard check` (follow-up) | Pass (24 modules, 164 Go files, 48 contracts). |
| Rebase onto main `fdb6e23` (post-rebase check) | `go run ./cmd/archguard check` pass (24 modules, 164 Go files, 48 contracts); `go test -race -count=1` pass for `internal/render`, `internal/desktopapi`, `internal/ipc`, `internal/architecture`, `internal/agent/session`, `internal/appcore`, `internal/storage`; `cargo build --locked -p nixio-ui` and `cargo test --locked` pass (protocol 7, platform 4, ui 1, core-client 3 with real core). |
| `go test -race -count=1 -json ./...` | 488 pass, 1 fail (`TestMangaWorkflowsC01ThroughC11`, host font), 3 skip; `internal/ui`/`cmd/nixio` build fail on missing xkbcommon/wayland-client. |
| `npm test` | 1807 pass, 0 fail, 47 skip (1854 total), exit 0. |

## 7. Rollback

- B01/B02: revert `internal/agent/session/spill.go` and its test.
- Headless core seam: remove `cmd/nixio-core`, `internal/ipc`, `internal/desktopapi`, `contracts/desktop-v1`, the three module blocks in `policy.json`, and the `appcore/sample.go` move (restore `ui/sample.go` body).
- Rust spike: delete `desktop-rust/`; no existing Go/Gio or Electron path imports it.
- J02 partial: remove `internal/storage/handoff.go` and test; no caller depends on it yet.
- No data format, `.khungthoai` schema, tag or release asset changed.

## 8. Recommendation

Continue the spike, do not adopt yet. The Go headless core and stdio contract are working and testable. The Rust shell compiles and has one real end-to-end slice in the cross-language test plus a software-rendered window run under Xvfb, but it has not been seen on a real GPU/display, has no accessibility/IME/dialog/retouch/OCR/QA/AI surfaces, and has no packaging or benchmark evidence. Keep Gio as native default and Electron v1.4.4 as stable oracle. Next gate: run the Rust window on a machine with X11/Wayland + GPU drivers, complete S01–S14 interaction and benchmark checks against Gio, then decide.


### Preview retention gate

The experimental preview path retains at most one PNG (24 MiB cap) in the
Go attachment store and one current-request Rust attachment. The client transfers
ownership to an atomic latest-view mailbox, replacing superseded PNGs without
re-decoding them. The stream reader is backpressured with one queued inbound
frame. Preview identity is bound to the document ID, generation, revision and
selected page; closing/replacing a document invalidates its stored attachment.
Control messages remain a separate ordered channel.
These are source-level limits and regression tests, not a measurement of total RSS
or GPU memory; a real 50-page 4K performance comparison remains outstanding.
The separate Verify experimental Rust desktop contract workflow builds Go and
executes Rust contract and mailbox tests on Linux, without changing release gates.
