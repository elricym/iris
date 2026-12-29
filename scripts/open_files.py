"""Check cold CLI and warm Launch Services events on a private copy of the release."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid


def run(*args):
    subprocess.run(args, check=True)


def check(app, root):
    target = root / "IrisProbe.app"
    run("ditto", app, target)
    run("plutil", "-replace", "CFBundleIdentifier", "-string",
        "com.iris.probe." + uuid.uuid4().hex, target / "Contents/Info.plist")
    run("codesign", "--force", "-s", "-", target)
    tools = root / "bin"
    tools.mkdir()
    gh = tools / "gh"
    gh.write_text("#!/bin/sh\nexit 1\n")
    gh.chmod(0o700)
    env = dict(HOME=str(root), CFFIXED_USER_HOME=str(root), GIT_CEILING_DIRECTORIES=str(root),
               GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="file",
               PATH=str(tools) + ":/usr/bin:/bin:/usr/sbin:/sbin", TMPDIR=str(root))
    docs = []
    for name in ["Alpha", "Bravo"]:
        repo = root / name
        repo.mkdir()
        subprocess.run(["git", "init", "-q", "-b", "main", repo], env=env, check=True)
        doc = repo / "README.md"
        doc.write_text("# " + name)
        docs.append(doc)

    def wait(doc):
        state = root / ".iris-rust/state.json"
        for _ in range(150):
            if state.exists() and json.loads(state.read_text())["recentRepos"][0]["path"] == str(doc.parent):
                return
            if proc.poll() is not None:
                break
            time.sleep(.1)
        raise RuntimeError(f"Open event missing for {doc.parent.name}, recent={state.read_text() if state.exists() else None}")

    proc = subprocess.Popen([target / "Contents/MacOS/Iris", docs[0]], cwd=root, env=env)
    try:
        wait(docs[0])
        # The first recent item is persisted before the UI finishes its initial sync.
        time.sleep(1.5)
        run("open", "-g", "-a", target, docs[1])
        wait(docs[1])
        print("CLI and NSWorkspace file events passed")
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="iris-open-") as temp:
        check(Path(sys.argv[1]).resolve(), Path(temp).resolve())
