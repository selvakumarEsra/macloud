#!/bin/bash
# Build the macloud app on this Mac and install it to /Applications.
#   ./build-mac.sh            build + install
#   ./build-mac.sh --no-install
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

[[ "$(uname -s)" == Darwin ]] || { echo "Build this on the Mac (macOS)."; exit 1; }
missing=0
xcode-select -p >/dev/null 2>&1 || { echo "• Xcode Command Line Tools:  xcode-select --install"; missing=1; }
command -v cargo >/dev/null    || { echo "• Rust:  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh   (then open a new terminal)"; missing=1; }
command -v npm >/dev/null      || { echo "• Node.js:  brew install node"; missing=1; }
[[ "$missing" == 0 ]] || { echo "Install the above, then run ./build-mac.sh again."; exit 1; }

echo "==> Installing the Tauri CLI"
npm install --no-audit --no-fund
echo "==> Building macloud.app (first build takes a few minutes)"
npx tauri build --bundles app,dmg
app="src-tauri/target/release/bundle/macos/macloud.app"
[[ -d "$app" ]] || { echo "Build finished but $app is missing."; exit 1; }
echo "Built: $app"
ls src-tauri/target/release/bundle/dmg/*.dmg 2>/dev/null | sed 's/^/Disk image: /' || true

if [[ "${1:-}" != "--no-install" ]]; then
  if pgrep -xq macloud; then osascript -e 'quit app "macloud"' 2>/dev/null || true; sleep 1; fi
  rm -rf /Applications/macloud.app
  cp -R "$app" /Applications/
  echo "Installed: /Applications/macloud.app"
  open /Applications/macloud.app
fi
