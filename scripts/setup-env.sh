#!/usr/bin/env bash
set -euo pipefail

# Idempotent, non-interactive Linux x64 development environment setup for Nixio.
# Invoked automatically by .agents/environment.json when a new remote VM starts,
# and safe to re-run manually after pulling dependency updates.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

REBUILD=0
if [[ "${1:-}" == "--rebuild" ]]; then
  REBUILD=1
fi

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "setup-env.sh currently supports Linux dev VMs only (detected: $(uname -s))." >&2
  exit 0
fi

# 1. System libraries for Gio (X11/Wayland/EGL/Vulkan), local OCR, Xvfb, and pinned DejaVu fonts.
APT_PACKAGES=(
  libwayland-dev
  libxkbcommon-dev
  libxkbcommon-x11-dev
  libx11-xcb-dev
  libxcursor-dev
  libegl-dev
  libgles-dev
  libvulkan-dev
  libgl-dev
  libxrandr-dev
  libxinerama-dev
  libxi-dev
  libxxf86vm-dev
  tesseract-ocr
  tesseract-ocr-eng
  tesseract-ocr-vie
  tesseract-ocr-jpn-vert
  xvfb
  fonts-dejavu-core
  fonts-dejavu-mono
)

MISSING_APT=()
for pkg in "${APT_PACKAGES[@]}"; do
  if ! dpkg -s "$pkg" >/dev/null 2>&1; then
    MISSING_APT+=("$pkg")
  fi
done

if [[ "${#MISSING_APT[@]}" -gt 0 ]]; then
  echo "[1/4] Installing missing apt packages: ${MISSING_APT[*]}"
  if command -v sudo >/dev/null 2>&1; then
    sudo env DEBIAN_FRONTEND=noninteractive apt-get update -qq
    sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${MISSING_APT[@]}"
  else
    DEBIAN_FRONTEND=noninteractive apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${MISSING_APT[@]}"
  fi
else
  echo "[1/4] System apt packages already installed."
fi

# 2. .NET SDK pinned by global.json (installed into $HOME/.dotnet).
DOTNET_VERSION="$(node -p "require('./global.json').sdk.version")"
DOTNET_DIR="${NIXIO_DOTNET_DIR:-$HOME/.dotnet}"
DOTNET_BIN="$DOTNET_DIR/dotnet"

has_pinned_dotnet() {
  local bin="$1"
  [[ -x "$bin" ]] && "$bin" --list-sdks 2>/dev/null | awk '{print $1}' | grep -qx "$DOTNET_VERSION"
}

if has_pinned_dotnet "$DOTNET_BIN"; then
  echo "[2/4] .NET SDK $DOTNET_VERSION already installed at $DOTNET_DIR."
elif command -v dotnet >/dev/null 2>&1 && has_pinned_dotnet "$(command -v dotnet)"; then
  DOTNET_BIN="$(command -v dotnet)"
  DOTNET_DIR="$(dirname "$DOTNET_BIN")"
  echo "[2/4] Using system .NET SDK $DOTNET_VERSION at $DOTNET_BIN"
else
  echo "[2/4] Installing .NET SDK $DOTNET_VERSION into $DOTNET_DIR..."
  mkdir -p "$DOTNET_DIR"
  INSTALL_SCRIPT="$(mktemp)"
  trap 'rm -f "$INSTALL_SCRIPT"' EXIT
  curl -fsSL https://dot.net/v1/dotnet-install.sh -o "$INSTALL_SCRIPT"
  bash "$INSTALL_SCRIPT" --version "$DOTNET_VERSION" --install-dir "$DOTNET_DIR" --no-path
  rm -f "$INSTALL_SCRIPT"
  trap - EXIT
fi

# Persist DOTNET exports in ~/.bashrc for future non-interactive shells.
if [[ -f "$HOME/.bashrc" ]]; then
  sed -i '/case \$- in/,/esac/d' "$HOME/.bashrc" 2>/dev/null || true
fi
for line in \
  "export DOTNET_ROOT=\"$DOTNET_DIR\"" \
  "export PATH=\"$DOTNET_DIR:\$PATH\"" \
  "export KHUNG_THOAI_DOTNET=\"$DOTNET_BIN\""; do
  grep -qxF "$line" "$HOME/.bashrc" 2>/dev/null || echo "$line" >> "$HOME/.bashrc"
done

export DOTNET_ROOT="$DOTNET_DIR"
export PATH="$DOTNET_DIR:$PATH"
export KHUNG_THOAI_DOTNET="$DOTNET_BIN"

# 3. Node.js dependencies and Go module cache.
if [[ ! -d "$ROOT_DIR/node_modules" || "$REBUILD" -eq 1 ]]; then
  echo "[3/4] Installing npm dependencies (npm ci)..."
  npm ci --prefer-offline --no-audit --no-fund
else
  echo "[3/4] node_modules already present (pass --rebuild to force npm ci)."
fi

if command -v go >/dev/null 2>&1; then
  echo "[3/4] Ensuring Go modules are downloaded..."
  go mod download
fi

# 4. C# KTR1 native worker.
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64)  RID="linux-x64" ;;
  aarch64) RID="linux-arm64" ;;
  *)       RID="" ;;
esac

if [[ -n "$RID" ]]; then
  WORKER_BIN="$ROOT_DIR/native/out/$RID/native-worker/KhungThoai.Redraw"
  if [[ ! -x "$WORKER_BIN" || "$REBUILD" -eq 1 ]]; then
    echo "[4/4] Building C# KTR1 native worker ($RID)..."
    KHUNG_THOAI_DOTNET="$DOTNET_BIN" npm run desktop:native -- "$RID"
  else
    echo "[4/4] C# native worker already built at $WORKER_BIN."
  fi
fi

echo "Nixio dev environment ready."
