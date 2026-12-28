#!/bin/bash
# The app only uses the pinned TSX runtime, even on a Mac with cargo installed.
set -euo pipefail
cd "$(dirname "$0")/.."
version=0.11.1
archive=nsh-macos-arm64.tar.gz
digest=d9256eac09a4ace10a65efadf1b0251a7bd8da655676c7fa828d42bcad7ecbbd
if [[ "$(uname -sm)" != "Darwin arm64" ]]; then
  echo 'This NSH build targets Apple Silicon macOS.' >&2
  exit 1
fi

base="$PWD/build/tools/nsh-$version"
if [[ -z "${NSH_BIN:-}" ]]; then
  if command -v nsh >/dev/null && [[ "$(nsh --version)" == "nsh $version "* ]]; then
    NSH_BIN=$(command -v nsh)
  else
    NSH_BIN="$base/nsh/bin/nsh"
    if [[ ! -x "$NSH_BIN" ]]; then
      mkdir -p "$base"
      curl --fail --silent --show-error --location --retry 3 "https://github.com/longbridge/nsh/releases/download/v$version/$archive" -o "$base/$archive"
      echo "$digest  $base/$archive" | shasum -a 256 -c -
      tar xzf "$base/$archive" -C "$base"
    fi
  fi
fi
[[ "$("$NSH_BIN" --version)" == "nsh $version "* ]] || { echo "Expected nsh $version" >&2; exit 1; }
export NSH_RUNTIME="${NSH_RUNTIME:-$(dirname "$(realpath "$NSH_BIN")")/../runtime}"
bun scripts/nsh-icons.ts
command=${1:-build}
shift || true
if [[ "$command" == check ]]; then
  exec "$NSH_BIN" check nsh
fi
CGO_ENABLED=0 go build -tags nsh -trimpath -ldflags="-s -w" -o nsh/iris-service .
if [[ "$command" == build || "$command" == launch || "$command" == lto || "$command" == bench ]]; then
  mkdir -p nsh/notices
  cp LICENSE nsh/notices/Iris.txt
  cp node_modules/lucide-react/LICENSE nsh/notices/Lucide.txt
  cp "$NSH_RUNTIME/../LICENSE-APACHE" nsh/notices/NativeShell.txt
fi
case "$command" in
  build|launch|lto)
    output="$PWD/build/nsh"
    if [[ "$command" == lto ]]; then
      command -v cargo >/dev/null || { echo "Install Rust to build the LTO runner." >&2; exit 1; }
      unset NSH_RUNTIME
      export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}"
      output="$PWD/build/nsh-lto"
    fi
    "$NSH_BIN" package nsh --target macos --sign - -o "$output"
    app="$output/Iris NSH.app"
    codesign --verify --deep --strict "$app"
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
    export HOME="$(mktemp -d "$dev/home.XXXXXXXX")"
    echo "NSH test profile: $HOME" >&2
    exec "$NSH_BIN" test "$dev/App.tsx" --target macos "$@"
    ;;
  *) echo "Expected build, lto, launch, check, bench, run or test" >&2; exit 2 ;;
esac
