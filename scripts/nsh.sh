#!/bin/bash
# Use the pinned TSX runtime by default, even if cargo is installed.
set -euo pipefail
cd "$(dirname "$0")/.."
version=0.11.1
host=$(uname -m)
command=${1:-build}
shift || true
if [[ "$(uname -s)" != Darwin ]]; then
  echo 'The native desktop currently targets macOS.' >&2
  exit 1
fi

# Return the pinned CLI directory and its runtime for the requested CPU.
function iris_nsh_distribution() {
  local arch="$1" digest base archive
  case "$arch" in
    arm64)  digest=d9256eac09a4ace10a65efadf1b0251a7bd8da655676c7fa828d42bcad7ecbbd ;;
    x86_64) digest=e55aea7dc651340f83a15d0a3e35955ccd40bd8e31e25bb5a3bed71bae8aa607 ;;
    *) echo "Unsupported macOS CPU: $arch" >&2; return 1 ;;
  esac
  base="$PWD/build/tools/nsh-$version-$arch"
  archive="nsh-macos-$arch.tar.gz"
  if [[ ! -x "$base/nsh/bin/nsh" ]]; then
    mkdir -p "$base" || return 1
    curl --fail --silent --show-error --location --retry 3 "https://github.com/longbridge/nsh/releases/download/v$version/$archive" -o "$base/$archive" || return 1
    echo "$digest  $base/$archive" | shasum -a 256 -c - >&2 || return 1
    tar xzf "$base/$archive" -C "$base" || return 1
  fi
  echo "$base/nsh"
}
if [[ -z "${NSH_BIN:-}" ]]; then
  if command -v nsh >/dev/null && [[ "$(nsh --version)" == "nsh $version "* ]]; then
    NSH_BIN=$(command -v nsh)
  else
    tools=$(iris_nsh_distribution "$host")
    NSH_BIN="$tools/bin/nsh"
  fi
fi
[[ "$("$NSH_BIN" --version)" == "nsh $version "* ]] || { echo "Expected nsh $version" >&2; exit 1; }
export NSH_RUNTIME="${NSH_RUNTIME:-$(dirname "$(realpath "$NSH_BIN")")/../runtime}"
bun scripts/nsh-icons.ts
if [[ "$command" == check ]]; then
  exec "$NSH_BIN" check nsh
fi
target="$host"
if [[ "$command" == arm64 && "$host" != arm64 ]]; then
  # Keep Apple Silicon package verification when AppKit tests run on Intel.
  # The optional arm64 rust-lld link kit cannot run on an Intel host.
  target=arm64
  tools=$(iris_nsh_distribution "$target")
  mkdir -p "$tools/cross/macos"
  cp "$tools/runtime/macos/nsh-macos-app" "$tools/cross/macos/"
  export NSH_RUNTIME="$tools/cross"
fi
goarch=arm64
if [[ "$target" == x86_64 ]]; then goarch=amd64; fi
CGO_ENABLED=0 GOARCH="$goarch" go build -tags nsh -trimpath -ldflags="-s -w" -o nsh/iris-service .
if [[ "$command" == build || "$command" == arm64 || "$command" == launch || "$command" == lto || "$command" == bench ]]; then
  mkdir -p nsh/notices
  cp LICENSE nsh/notices/Iris.txt
  cp node_modules/lucide-react/LICENSE nsh/notices/Lucide.txt
  cp "$NSH_RUNTIME/../LICENSE-APACHE" nsh/notices/NativeShell.txt
fi
case "$command" in
  build|launch|lto|arm64)
    output="$PWD/build/nsh"
    if [[ "$command" == lto ]]; then
      command -v cargo >/dev/null || { echo "Install Rust to build the LTO runner." >&2; exit 1; }
      unset NSH_RUNTIME
      export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}"
      output="$PWD/build/nsh-lto"
    elif [[ "$command" == arm64 ]]; then
      output="$PWD/build/nsh-arm64"
    fi
    "$NSH_BIN" package nsh --target macos --arch "$target" --sign - -o "$output"
    app="$output/Iris NSH.app"
    codesign --verify --deep --strict "$app"
    lipo "$app/Contents/MacOS/IrisNSH" -verify_arch "$target"
    lipo "$app/Contents/Resources/nsh/assets/iris-service" -verify_arch "$target"
    if [[ "$command" == launch ]]; then open "$app"; fi
    ;;
  bench) export NSH_BIN; exec bun benchmarks/nsh/prepare.ts "$@" ;;
  run|test)
    # The development host serves assets over HTTP. Give ONLY this temporary
    # manifest permission to run the just-built local executable.
    dev="$PWD/nsh/.nsh/$command"
    mkdir -p "$dev"
    bun scripts/nsh-dev.ts "$dev" "$command"
    if [[ "$command" == run ]]; then
      exec "$NSH_BIN" run "$dev" --target macos "$@"
    fi
    export NSH_HOME="${NSH_HOME:-$HOME/.nsh}"
    for suite in editor workspace; do
      export HOME="$(cd "$(mktemp -d "${TMPDIR:-/tmp}/iris-nsh-test.XXXXXXXX")" && pwd -P)"
      printf '%s\n' "$HOME" > "$dev/test-home"
      echo "NSH $suite test profile: $HOME" >&2
      "$NSH_BIN" test "$dev/$suite.test.ts" --target macos "$@"
    done
    ;;
  *) echo "Expected build, arm64, lto, launch, check, bench, run or test" >&2; exit 2 ;;
esac
