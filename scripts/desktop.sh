#!/bin/bash
# One native Rust host and the existing Vite release bundle. No JS host or Go
# process. The only development instrumentation lives in the probe binary.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(uname -s)" == Darwin ]] || { echo 'AppKit builds require macOS' >&2; exit 1; }
action=${1:-build}
export IRIS_VERSION="${IRIS_VERSION:-$(bun -p 'require("./package.json").version')}"
export MACOSX_DEPLOYMENT_TARGET=14.0
export IRIS_NSH=1
case "$action" in
  build|start|dmg|test|arm64|bench|dev) ;;
  *) echo 'Expected build, start, test, arm64, bench, dev or dmg' >&2; exit 1 ;;
esac
arch=$(uname -m)
args=(--locked --release)
target="${CARGO_TARGET_DIR:-target}/release"
if [[ "$action" == arm64 || "$action" == dmg ]]; then
  arch=arm64
  if [[ "$(uname -m)" != arm64 ]]; then
    args+=(--target aarch64-apple-darwin)
    target="${CARGO_TARGET_DIR:-target}/aarch64-apple-darwin/release"
    export CC_aarch64_apple_darwin="$(xcrun --find clang)"
    export CFLAGS_aarch64_apple_darwin="-arch arm64 -mmacosx-version-min=14.0"
  fi
fi
if [[ "$action" == test ]]; then args+=(--features probe); fi
cargo build "${args[@]}"
if [[ "$action" == bench ]]; then
  shift
  export IRIS_NATIVE_EXE="$PWD/$target/iris-desktop"
  exec bun benchmarks/nsh/prepare.ts "$@"
fi
bun run build:web
if [[ "$action" == test ]]; then
  exec python3 scripts/smoke.py "$target/iris-desktop"
fi
out="$PWD/build/darwin-$arch"
app="$out/Iris Rust.app"
python3 scripts/bundle.py "$target/iris-desktop" "$PWD/dist" "$app"
lipo "$app/Contents/MacOS/Iris" -verify_arch "$arch"
if [[ "$action" == start || "$action" == dev ]]; then
  open -n "$app"
elif [[ "$action" == dmg ]]; then
  stage=$(mktemp -d "$out/image.XXXXXXXX")
  trap 'rm -rf "$stage"' EXIT
  ditto "$app" "$stage/Iris Rust.app"
  ln -s /Applications "$stage/Applications"
  dmg="$out/iris-$IRIS_VERSION-arm64.dmg"
  hdiutil create -quiet -ov -srcfolder "$stage" -volname "Iris Rust" -format UDZO "$dmg"
  if [[ -n "${MACOS_SIGNING_IDENTITY:-}" ]]; then
    codesign --force --timestamp --sign "$MACOS_SIGNING_IDENTITY" "$dmg"
    if [[ -n "${NOTARY_KEYCHAIN:-}" ]]; then
      xcrun notarytool submit "$dmg" --keychain-profile notary --keychain "$NOTARY_KEYCHAIN" --wait
      xcrun stapler staple "$dmg"
    fi
  fi
  hdiutil verify "$dmg"
fi
