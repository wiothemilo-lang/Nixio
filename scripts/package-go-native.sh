#!/usr/bin/env bash
set -euo pipefail

# Build a reproducible Linux x64 Go-native Nixio bundle under artifacts/.
# Keeps the C#/.NET KTR1 pixel/OCR worker alongside the Gio desktop binary.
# Does not claim a static binary: runtime requires X11/Wayland + OpenGL/EGL
# system libraries and optional system tesseract-ocr for local OCR.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

VERSION="$(node -p "require('./package.json').version" 2>/dev/null || echo '0.0.0-dev')"
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-1766620800}"
OUT_BASE="${1:-$ROOT_DIR/artifacts/go-native-linux-x64}"
STAGE_DIR="$OUT_BASE/nixio-${VERSION}-linux-x64"
TARBALL="$OUT_BASE/nixio-go-native-${VERSION}-linux-x64.tar.gz"
WORKER_BIN="$ROOT_DIR/native/out/linux-x64/native-worker/KhungThoai.Redraw"

if [[ ! -x "$WORKER_BIN" ]]; then
  echo "error: C# native worker missing at $WORKER_BIN (run npm run desktop:native first)" >&2
  exit 1
fi

rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR/native-worker" "$STAGE_DIR/assets" "$STAGE_DIR/licenses"

echo "[1/4] Building Go native binary (cmd/nixio)..."
go build -trimpath -ldflags="-s -w" -o "$STAGE_DIR/nixio" ./cmd/nixio

echo "[2/4] Copying C# KTR1 worker, desktop icon, launcher, and third-party notices..."
cp "$WORKER_BIN" "$STAGE_DIR/native-worker/KhungThoai.Redraw"
chmod 755 "$STAGE_DIR/native-worker/KhungThoai.Redraw"
cp "$ROOT_DIR/desktop/assets/icon.png" "$STAGE_DIR/assets/icon.png"
cp "$ROOT_DIR/src/assets/fonts/"*-OFL.txt "$STAGE_DIR/licenses/" 2>/dev/null || true

cat > "$STAGE_DIR/nixio.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=Nixio (Go Native Dev)
Comment=Comic & Manga Typesetting Workstation
Exec=nixio %F
Icon=nixio
Terminal=false
Categories=Graphics;2DGraphics;
MimeType=application/x-khungthoai;
EOF

cat > "$STAGE_DIR/NOTICE-THIRD-PARTY.txt" <<EOF
Nixio Go-Native Linux x64 Development Bundle (base version ${VERSION})

Runtime components included:
- nixio: Go native desktop application built with Gio (gioui.org, Unlicense / MIT).
- native-worker/KhungThoai.Redraw: self-contained C#/.NET 10 KTR1 image/OCR worker.

System runtime dependencies (not statically embedded):
- Linux x64 glibc, X11/Wayland client libs, OpenGL/EGL/Vulkan driver (or Mesa).
- Optional local OCR: system tesseract-ocr + language data (eng, vie, jpn_vert).

Repository license notice:
- This repository does not currently contain a root LICENSE file.
- Bundled font attribution texts (OFL) are preserved under licenses/.
EOF

echo "[3/4] Writing SHA256SUMS.txt..."
(
  cd "$STAGE_DIR"
  find . -type f ! -name SHA256SUMS.txt | LC_ALL=C sort | xargs sha256sum > SHA256SUMS.txt
)

echo "[4/4] Creating deterministic tar.gz (SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH})..."
tar \
  --sort=name \
  --mtime="@${SOURCE_DATE_EPOCH}" \
  --owner=0 \
  --group=0 \
  --numeric-owner \
  -C "$OUT_BASE" \
  -cf - "nixio-${VERSION}-linux-x64" \
  | gzip -n > "$TARBALL"

(cd "$OUT_BASE" && sha256sum "$(basename "$TARBALL")" > "$(basename "$TARBALL").sha256")

echo "Packaged:"
ls -lh "$STAGE_DIR/nixio" "$STAGE_DIR/native-worker/KhungThoai.Redraw" "$TARBALL"
cat "$TARBALL.sha256"
