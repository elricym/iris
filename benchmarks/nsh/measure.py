"""Launch only the two disposable builds created by prepare.ts."""
import ctypes
import json
import os
import platform
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(sys.argv[1]).resolve()
CONFIG = json.loads((ROOT / "experiment.json").read_text())
STAGING = ROOT / "staging"
APPS = {
    "mygo": ROOT / "mygo/build/darwin-arm64/Iris.app",
    "nsh": ROOT / "bundle/Iris Rust.app",
}
LIBPROC = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
OUT = ROOT / "results.jsonl"
TIMEBASE = (ctypes.c_uint32 * 2)()
ctypes.CDLL("/usr/lib/libSystem.B.dylib").mach_timebase_info(ctypes.byref(TIMEBASE))


def processes():
    rows = subprocess.check_output(["ps", "-Ax", "-o", "pid=,ppid=,comm="], text=True).splitlines()
    return {int(parts[0]): (int(parts[1]), parts[2]) for row in rows if len(parts := row.split(None, 2)) == 3}


def memory(pid):
    # Darwin's rusage_info_v2, including the 16-byte UUID before the counters.
    data = (ctypes.c_uint64 * 20)()
    if LIBPROC.proc_pid_rusage(pid, 2, ctypes.byref(data)):
        raise OSError(ctypes.get_errno(), "proc_pid_rusage")
    return {"footprint": data[9], "rss": data[8], "pid": pid,
            "cpu_ms": (data[2] + data[3]) * TIMEBASE[0] / TIMEBASE[1] / 1e6}


class AmbiguousProcesses(ValueError):
    """A new, unrelated WebKit process made attribution uncertain."""


def sample_processes(app, pid, before):
    now = processes()
    group = {"app": pid}
    for role in ["WebContent", "Networking", "GPU"]:
        ids = [p for p, (_, path) in now.items()
               if p not in before and path.endswith("/com.apple.WebKit." + role)]
        if len(ids) != 1:
            raise AmbiguousProcesses(f"Ambiguous WebKit {role} process count: {len(ids)}")
        group[role] = ids[0]
    if any(parent == pid and path.endswith("/iris-service") for parent, path in now.values()):
        raise ValueError("Unexpected service process")
    return {name: memory(i) for name, i in group.items()}


def launch(app, index, fixtures, rpc):
    run = ROOT / f"{index:02d}-{app}"
    run.mkdir()
    profile = run / "home"
    profile.mkdir()
    tools = profile / "bin"
    tools.mkdir()
    gh = tools / "gh"
    gh.write_text("#!/bin/sh\nexit 1\n")
    gh.chmod(0o700)
    env = dict(PATH=str(tools)+":/usr/bin:/bin:/usr/sbin:/sbin", TMPDIR=str(profile), HOME=str(profile), CFFIXED_USER_HOME=str(profile), IRIS_CREDENTIAL_STORE="file", GH_CONFIG_DIR=str(profile / "gh"), GIT_CONFIG_GLOBAL="/dev/null")
    exe = APPS[app] / "Contents/MacOS" / "Iris"
    (STAGING / "plan.json").write_text(json.dumps({"fixtures":fixtures,"rpc":rpc}))
    if fixtures:
        small = ROOT / "small"
        for fixture in CONFIG["files"]:
            if fixture.endswith(".txt"):
                (small / ("a-edit-" + fixture)).write_bytes((small / ("a-" + fixture)).read_bytes())
    for name in ["GH_TOKEN","GITHUB_TOKEN","IRIS_GDRIVE_CLIENT_ID","IRIS_GDRIVE_CLIENT_SECRET","IRIS_PROBE"]:
        env.pop(name, None)
    env.update(GIT_CEILING_DIRECTORIES=str(ROOT),GIT_ALLOW_PROTOCOL="file",GIT_CONFIG_NOSYSTEM="1")
    before = processes()
    rows = []

    def record(scenario, fixture, result, unit="ms", **extra):
        rows.append(dict(app=app, run=index, scenario=scenario, fixture=fixture, value=result, unit=unit, **extra))

    with open(run / "stderr.log", "wb") as log:
        start = time.monotonic_ns()
        proc = subprocess.Popen([exe], cwd=run, env=env, stdout=log, stderr=log)
        try:
            def wait_for(key, limit=30):
                path = STAGING / (key + ".json")
                deadline = time.monotonic() + limit
                while not path.exists():
                    if (STAGING / "error.json").exists():
                        raise ValueError((STAGING / "error.json").read_text())
                    if proc.poll() is not None or time.monotonic() > deadline:
                        raise RuntimeError(f"{app} waiting for {key}, exit={proc.poll()}, log={log.name}")
                    time.sleep(0.001 if key == "ready" else 0.02)
                elapsed = (time.monotonic_ns() - start) / 1e6
                # The file is created, then written. Never parse a partial file.
                for _ in range(200):
                    try:
                        result = json.loads(path.read_text())
                        path.replace(run / path.name)
                        return result, elapsed
                    except json.JSONDecodeError:
                        time.sleep(0.005)
                raise RuntimeError("Incomplete " + str(path))

            def sample(fixture):
                time.sleep(0.5)
                stats = sample_processes(app, proc.pid, before)
                for field in ["footprint", "rss"]:
                    record("memory." + field, fixture, sum(p[field] for p in stats.values()) / 1048576,
                           "MiB", processes={k: round(v[field] / 1048576, 2) for k, v in stats.items()})

            _, elapsed = wait_for("ready")
            print(index, app, "ready", round(elapsed, 1), "ms", flush=True)
            record("launch.ready", "welcome", elapsed)
            sample("welcome")
            if fixtures or rpc:
                for fixture in fixtures:
                    wait_for("before-" + fixture, 60)
                    first = sample_processes(app, proc.pid, before)
                    wait_for("after-" + fixture, 60 + CONFIG["count"] * 8)
                    last = sample_processes(app, proc.pid, before)
                    if {p["pid"] for p in first.values()} != {p["pid"] for p in last.values()}:
                        raise AmbiguousProcesses("Process changed during measurement")
                    cpu = {k: (v["cpu_ms"] - first[k]["cpu_ms"]) / CONFIG["count"] for k,v in last.items()}
                    record("cpu.switch", fixture, sum(cpu.values()), processes=cpu)
                    sample(fixture)
                    print(app, fixture, round(rows[-2]["value"], 1), "MiB", flush=True)
                result, _ = wait_for("done", 120)
                for row in result:
                    record(row["scenario"], row["fixture"], row["ms"])
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
    with open(OUT, "a") as stream:
        for row in rows:
            print(json.dumps(row), file=stream)


def main():
    if OUT.exists() or list(STAGING.glob("*.json")) or Path(CONFIG["out"]) != STAGING:
        raise ValueError("Expected a new benchmark directory")
    info = dict(os=platform.mac_ver()[0], arch=platform.machine(),
                cpu=subprocess.check_output(["sysctl", "-n", "machdep.cpu.brand_string"], text=True).strip())
    for key, app in APPS.items():
        subprocess.run(["codesign", "--verify", "--strict", "--deep", app], check=True)
        info[key] = sum(p.stat().st_size for p in app.rglob("*") if p.is_file())
    (ROOT / "machine.json").write_text(json.dumps(info, indent=2))
    # Isolate each workload so late layout and highlighting cannot enter the
    # next one. In stress mode the exact same workloads run back to back.
    groups = [([file],False) for file in CONFIG["files"]] + [([],True)]
    if CONFIG["mode"] == "stress":
        groups = [(CONFIG["files"],True)]
    for n in range(CONFIG["passes"]):
        order = ["mygo", "nsh"] if n % 2 == 0 else ["nsh", "mygo"]
        for j, (fixtures,rpc) in enumerate(groups):
            for app in (order if j % 2 == 0 else reversed(order)):
                index = n * len(groups) + j
                # A concurrent WebKit launch must never be counted as Iris.
                # Discard the full attempt, including all timing rows, and
                # relaunch in a clean profile. Other errors remain fatal.
                for attempt in range(3):
                    try:
                        launch(app, index, fixtures, rpc)
                        break
                    except AmbiguousProcesses as exc:
                        if attempt == 2:
                            raise
                        run = ROOT / f"{index:02d}-{app}"
                        rejected = ROOT / f"excluded-{index:02d}-{app}-{attempt}"
                        run.rename(rejected)
                        for marker in STAGING.glob("*.json"):
                            marker.rename(rejected / ("staging-" + marker.name))
                        (rejected / "reason.txt").write_text(str(exc))
                        print(f"Excluded {run.name} ({exc}), repeating this launch", flush=True)
                        time.sleep(2)
    (STAGING / "plan.json").unlink()
    print(OUT)


if __name__ == "__main__":
    main()
