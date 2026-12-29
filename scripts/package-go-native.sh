#!/usr/bin/env bash
set -euo pipefail
umask 022

# Build a reproducible Linux x64 Go-native Nixio bundle under artifacts/.
# Keeps the C#/.NET KTR1 pixel/OCR worker alongside the Gio desktop binary.
# Does not claim a static binary: runtime requires X11/Wayland + OpenGL/EGL
# system libraries and optional system tesseract-ocr for local OCR.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

VERSION="$(node scripts/package-go-native.mjs version)"
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-1766620800}"
OUT_BASE="${1-$ROOT_DIR/artifacts/go-native-linux-x64}"
[[ -n "$OUT_BASE" ]] || { echo 'error: empty output path' >&2; exit 1; }
[[ "$OUT_BASE" = /* ]] || OUT_BASE="$ROOT_DIR/$OUT_BASE"
STAGE_NAME="nixio-${VERSION}-linux-x64"
STAGE_DIR="$OUT_BASE/$STAGE_NAME"
TARBALL="$OUT_BASE/nixio-go-native-${VERSION}-linux-x64.tar.gz"
WORKER_BIN="$ROOT_DIR/native/out/linux-x64/native-worker/KhungThoai.Redraw"

if [[ $# -gt 1 || ! "$SOURCE_DATE_EPOCH" =~ ^[0-9]+$ || $(uname -s) != Linux || $(uname -m) != x86_64 ]]; then
  echo "error: Linux x64, a numeric SOURCE_DATE_EPOCH and at most one output directory are required" >&2
  exit 1
fi
if [[ ! -x "$WORKER_BIN" || ! -f "$WORKER_BIN" || -L "$WORKER_BIN" ]]; then
  echo "error: expected a prebuilt Linux x64 C# worker at $WORKER_BIN" >&2
  exit 1
fi

mkdir -p -- "$OUT_BASE"
if [[ -L "$OUT_BASE" || -e "$TARBALL" || -L "$TARBALL" || -e "$TARBALL.sha256" || -L "$TARBALL.sha256" ]]; then
  echo "error: expected a real output directory and unused archive names" >&2
  exit 1
fi
# Exclusive directory creation preserves previous output including dangling links.
mkdir -- "$STAGE_DIR"
node scripts/package-go-native.mjs stage-fonts "$STAGE_DIR"
mkdir -- "$STAGE_DIR/native-worker" "$STAGE_DIR/assets"

echo "[1/4] Building Go native binary (cmd/nixio)..."
GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o "$STAGE_DIR/nixio" ./cmd/nixio

echo "[2/4] Copying C# KTR1 worker, desktop icon, launcher, and third-party notices..."
cp "$WORKER_BIN" "$STAGE_DIR/native-worker/KhungThoai.Redraw"
chmod 755 "$STAGE_DIR/native-worker/KhungThoai.Redraw"
cp "$ROOT_DIR/desktop/assets/icon.png" "$STAGE_DIR/assets/icon.png"
node scripts/package-go-native.mjs check-linux "$STAGE_DIR/nixio" "$STAGE_DIR/native-worker/KhungThoai.Redraw"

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
- Bundled font files and OFL notices live under fonts/ beside nixio.
- Copies of the original OFL notices are preserved under licenses/.
EOF

echo "[3/4] Writing SHA256SUMS.txt..."
(
  cd "$STAGE_DIR"
  find . -type f ! -name SHA256SUMS.txt -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > SHA256SUMS.txt
  sha256sum -c SHA256SUMS.txt
)

echo "[4/4] Creating deterministic tar.gz (SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH})..."
TMP_DIR="$(mktemp -d -- "$OUT_BASE/.package-go-native.XXXXXXXX")"
ARCHIVE_NAME="${TARBALL##*/}"
trap 'rm -f -- "$TMP_DIR/$ARCHIVE_NAME" "$TMP_DIR/checksum"; rmdir -- "$TMP_DIR"' EXIT
tar --sort=name --format=gnu --mtime="@${SOURCE_DATE_EPOCH}" --owner=0 --group=0 --numeric-owner \
  --mode='u+rwX,go+rX,go-w' -C "$OUT_BASE" -cf - "$STAGE_NAME" | gzip -n > "$TMP_DIR/$ARCHIVE_NAME"
gzip -t "$TMP_DIR/$ARCHIVE_NAME"
(cd "$TMP_DIR" && sha256sum "$ARCHIVE_NAME" > checksum)

# Publish verified files with exclusive hard links on the output filesystem.
ln -T -- "$TMP_DIR/$ARCHIVE_NAME" "$TARBALL"
ln -T -- "$TMP_DIR/checksum" "$TARBALL.sha256"
(cd "$OUT_BASE" && sha256sum -c "$ARCHIVE_NAME.sha256")

echo "Packaged:"
ls -lh "$STAGE_DIR/nixio" "$STAGE_DIR/native-worker/KhungThoai.Redraw" "$TARBALL"
cat "$TARBALL.sha256"
