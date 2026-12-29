#!/bin/bash
# Run a production WKWebView against a disposable copy of the current commit.
set -euo pipefail
if [[ $(uname -s) != Darwin || $# -gt 1 || ($# == 1 && ! ${1:-} =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$) ]]; then
  echo "Usage on macOS: $0 [v1.0.0-beta.18]" >&2
  exit 2
fi

cd "$(git rev-parse --show-toplevel)"
trial=$(mktemp -d /private/tmp/iris-mygo-smoke.XXXXXXXX)
trap 'rm -rf "$trial"' EXIT
mkdir "$trial/app" "$trial/home" "$trial/tmp"
git archive HEAD | tar -x -C "$trial/app"
cp benchmarks/desktop/_mygo_smoke.go "$trial/app/smoke.go"
cd "$trial/app"
unset MACOS_SIGNING_IDENTITY NOTARY_KEYCHAIN IRIS_UPDATE_PUBLIC_KEY
export CGO_ENABLED=0
if [[ $# == 1 ]]; then
  go get "github.com/egoist/mygo@$1"
  go mod tidy
  MYGO_VERSION=${1#v} bun -e '
    const pkg = await Bun.file("package.json").json();
    pkg.dependencies["mygo-runtime"] = pkg.devDependencies["mygo-cli"] = Bun.env.MYGO_VERSION;
    await Bun.write("package.json", JSON.stringify(pkg));
  '
  bun install
else
  bun install --frozen-lockfile
fi

# Only this copy exposes the generated client to the probe. Isolate app state
# and launch the executable directly without registering it as a file handler.
sed -i '' 's/com\.iris\.app/com.iris.mygo-smoke/' mygo.config.ts
sed -i '' '/win := mygo.NewWindow(mygo.WindowOptions{/a\
            Hidden: true,
' main.go
echo 'Object.assign(window, { irisSmokeService: AppService });' >> src/main.tsx
bun run build:app
bundle="build/darwin-$(go env GOARCH)/Iris.app"
codesign --verify --deep --strict "$bundle"
exe="$bundle/Contents/MacOS/Iris"
linked=$(go version -m "$exe" | awk '$1 == "dep" && $2 == "github.com/egoist/mygo" {print $3}')
echo "Linked MyGo $linked"
[[ -n "$linked" && "$linked" == "${1:-$linked}" ]] || exit 1
HOME="$trial/home" CFFIXED_USER_HOME="$trial/home" TMPDIR="$trial/tmp/" \
  IRIS_CREDENTIAL_STORE=file "$exe" 2>&1 | tee "$trial/result.log"
grep -q 'PASS: WebView' "$trial/result.log"
