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
        gh.write_text("#!/bin/sh\nexit 1\n")
        gh.chmod(0o700)
        probe = Path("scripts/smoke.js").read_text().replace("__PROFILE__", json.dumps(str(root)))
        env = dict(HOME=str(root), CFFIXED_USER_HOME=str(root), GIT_CEILING_DIRECTORIES=str(root),
                   GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="file",
                   PATH=str(tools) + ":/usr/bin:/bin:/usr/sbin:/sbin",
                   TMPDIR=str(root), IRIS_CREDENTIAL_STORE="file", IRIS_PROBE=probe)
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
