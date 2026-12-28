#!/bin/bash
# Run with a local Iris release bundle and Zed stable. No Accessibility input.
set -euo pipefail
iris=${1:?provide the absolute path of Iris.app}
zed=${2:?provide the absolute path of Zed.app}
cd "$(dirname "$0")"
mkdir -p ../out
root=$(mktemp -d "$PWD/../out/reopen.XXXXXXXX")
cd -P "$root"
echo "Test directory: $PWD" >&2
swiftc -O ../../desktop/Open.swift -o open-probe
mkdir -p isolated/iris isolated/zed/data/config probe
cp -R "$iris" ProbeIris.app
cp -R "$zed" ProbeZed.app
plutil -replace CFBundleIdentifier -string com.iris.benchmark ProbeIris.app/Contents/Info.plist
plutil -replace CFBundleIdentifier -string dev.zed.benchmark ProbeZed.app/Contents/Info.plist
codesign --force -s - ProbeIris.app
codesign --force -s - ProbeZed.app
git init -q probe
python3 - <<'PY'
for prefix,label in [('a','ALPHA'),('b','BRAVO')]:
    with open('probe/'+prefix+'.txt','w') as f:
        f.write(((' '.join([label]*5)+'\n')*500)[:10240])
    with open('probe/'+prefix+'-large.txt','w') as f:
        f.write(((' '.join([label]*5)+'\n')*35000)[:1048576])
    header=(' '.join(['['+label+'](#local)']*4)+'\n\n')*8
    with open('probe/'+prefix+'.md','w') as f:
        f.write((header+('## Local\n\nText *with emphasis* and `inline code` for rendering.\n\n'*1700))[:102400])
PY
git -C probe add a.txt b.txt a-large.txt b-large.txt a.md b.md
git -C probe -c user.email=test@example.invalid -c user.name=test -c commit.gpgSign=false commit -qm probe
# Only this throwaway Zed profile can auto-open the generated project.
settings="$PWD/isolated/zed/data/config/settings.json"
cleanup() {
  for exe in ProbeIris.app/Contents/MacOS/Iris ProbeZed.app/Contents/MacOS/zed; do
    for pid in $(pgrep -x "${exe##*/}" || true); do
      if [[ "$(ps -p "$pid" -o comm= || true)" == "$PWD/$exe" ]]; then
        kill -TERM "$pid" || true
        for _ in {1..20}; do
          kill -0 "$pid" 2>/dev/null || break
          sleep .1
        done
      fi
    done
  done
  echo '{}' > "$settings"
}
trap cleanup EXIT
cat > "$settings" <<'JSON'
{"session":{"trust_all_worktrees":true},"telemetry":{"metrics":false,"diagnostics":false},"auto_update":false,"enable_language_server":false,"markdown_preview":{"open_markdown_files_in_preview":true}}
JSON
open -n -a "$PWD/ProbeIris.app" --env HOME="$PWD/isolated/iris" "$PWD/probe/a.txt"
open -n -a "$PWD/ProbeZed.app" --env HOME="$PWD/isolated/zed" --env ZED_STATELESS=1 \
  --env ZED_WINDOW_SIZE=1280,820 --env ZED_WINDOW_POSITION=100,80 \
  --args --user-data-dir "$PWD/isolated/zed/data" "$PWD/probe/a.txt"
sleep 5
for app in zed iris; do
  ./open-probe "$app" >>open.jsonl
  ./open-probe "$app" --large >>open.jsonl
done
for app in zed iris; do
  ./open-probe "$app" --markdown >>open.jsonl
done
echo "$PWD/open.jsonl"
