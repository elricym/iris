"""Run production React, CodeMirror, NSH AppKit, Rust, and real disposable Git.
The probe code is compiled out of normal builds. No live agent, network,
credential store or pre-existing repository is needed.
"""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path


def smoke(binary):
    with tempfile.TemporaryDirectory(prefix="iris-smoke-") as temp:
        root = Path(temp).resolve()
        tools = root / "tools"
        tools.mkdir()
        cli = tools / "codex"
        cli.write_text("""#!/bin/sh
set -eu
case "$PWD" in "$HOME/.iris-rust/worktrees/"*) ;; *) exit 9 ;; esac
case "$*" in
  *iris-cancel*) echo 'stoppable'; sleep 40 ;;
  *iris-agent*) echo '# Agent result' > 'proof.md'; echo 'streamed result' ;;
  *) echo 'files staged' ;;
esac
""")
        cli.chmod(0o700)
        # The mock gh command must never have access to a real account.
        gh = tools / "gh"
        probe = Path("scripts/smoke.js").read_text().replace("__PROFILE__", json.dumps(str(root)))
        probe = probe.replace("__ALLOW_SUSPENDED_FRAMES__", json.dumps(os.getenv("IRIS_SMOKE_NO_DISPLAY") == "1"))
        env = dict(HOME=str(root), CFFIXED_USER_HOME=str(root), GIT_CEILING_DIRECTORIES=str(root),
                   GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="file",
                   PATH=str(tools) + ":/usr/bin:/bin:/usr/sbin:/sbin",
                   TMPDIR=str(root), IRIS_CREDENTIAL_STORE="file", IRIS_PROBE=probe)
        gh.write_text("""#!/bin/sh
set -eu
case "$PWD" in "$HOME/source"|"$HOME/.iris-rust/worktrees/"*) ;; *) exit 9 ;; esac
case "$1 $2" in
 "pr create") git branch --show-current > "$HOME/pr-branch" ;;
 "pr view"|"pr list")
  test -f "$HOME/pr-branch" || exit 1
  if [ "$2" = "list" ]; then printf '['; fi
  printf '{"number":987,"title":"sample","state":"OPEN","headRefName":"%s","url":"https://example.invalid/pr/987","mergeable":"MERGEABLE"}' "$(cat "$HOME/pr-branch")"
  if [ "$2" = "list" ]; then printf ']'; fi
  ;;
 *) exit 1 ;;
esac
""")
        gh.chmod(0o700)
        # Exercise Git push against a real, local-only bare repository. The
        # process cannot use SSH/HTTP and the mock gh only accepts our paths.
        def git(*args):
            return subprocess.run(["/usr/bin/git", *args], env=env, cwd=root, check=True, capture_output=True)

        git("init","--bare","-b","main","remote.git")
        git("init","-b","main","source")
        (root/"source/README.md").write_text("original")
        (root/"source/example.html").write_text('<script>parent.postMessage(typeof window.mygo==="undefined"?"rendered":"unexpected","*")</script>')
        (root/"source/sample.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" width="27" height="23"><rect width="27" height="23"/></svg>')
        git("-C","source","config","user.name","Fixture")
        git("-C","source","config","user.email","test@example.invalid")
        git("-C","source","add","-A")
        git("-C","source","commit","-qm","base")
        git("-C","source","remote","add","origin",str(root/"remote.git"))
        git("-C","source","push","-u","origin","main")
        proc = subprocess.Popen([str(binary.resolve())], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True)
        try:
            import selectors
            import time
            poll = selectors.DefaultSelector()
            poll.register(proc.stdout, selectors.EVENT_READ)
            deadline = time.monotonic() + 120
            output = ""
            while proc.poll() is None and time.monotonic() < deadline:
                if not poll.select(0.5):
                    continue
                chunk = os.read(proc.stdout.fileno(), 65536).decode("utf-8", errors="replace")
                output += chunk
                for line in output.splitlines(keepends=True):
                    if not line.endswith("\n"):
                        continue
                    if line.startswith("IRIS_PROBE "):
                        result = json.loads(line[len("IRIS_PROBE "):])[0]
                        print(json.dumps(result, ensure_ascii=False))
                        if result.get("ok") is not True:
                            raise RuntimeError("Iris UI smoke failed")
                        demo = root / ".iris-rust/demo-vault"
                        if not (demo / ".git").is_dir():
                            raise RuntimeError("demo was not isolated")
                        if "IRIS-DISK-OK" not in (demo / "README.md").read_text():
                            raise RuntimeError("CodeMirror change was not saved to disk")
                        branch=(root/"pr-branch").read_text().strip()
                        if git("-C", "remote.git", "show", branch+":check.md").stdout != b"approved":
                            raise RuntimeError("Draft was not pushed to local origin")
                        if git("-C", "remote.git", "show", "main:README.md").stdout != b"Committed":
                            raise RuntimeError("Main commit missing from local origin")
                        print("Verified contents of two file-only Git refs")
                        return
            raise RuntimeError(f"Missing test result, code={proc.poll()}\n{output[-2200:]}")
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


if __name__ == "__main__":
    smoke(Path(sys.argv[1]))
