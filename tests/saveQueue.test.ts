import { describe, expect, test } from "bun:test";
import { SaveQueue, type BackendSaveResult } from "../src/lib/saveQueue";

/** A fake SaveFile backend with a real version check and calls we complete by hand. */
function fakeBackend(initial: string) {
  let disk = initial;
  const ver = (s: string) => `v(${s})`;
  const pending: { body: string; base: string; resolve: () => void }[] = [];
  const write = (_wt: string, _rel: string, body: string, base: string) =>
    new Promise<BackendSaveResult>((resolve) => {
      pending.push({
        body,
        base,
        resolve: () => {
          if (ver(disk) === ver(body)) return resolve({ saved: true, conflict: false, version: ver(disk) });
          if (ver(disk) !== base) return resolve({ saved: false, conflict: true, version: ver(disk) });
          disk = body;
          resolve({ saved: true, conflict: false, version: ver(disk) });
        },
      });
    });
  return { write, pending, disk: () => disk, externalWrite: (s: string) => (disk = s), ver };
}

const req = (body: string, version: number) => ({ key: "wt::A.md", worktreePath: "wt", relPath: "A.md", body, version });
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("SaveQueue async ordering (review finding A)", () => {
  test("an old retry queued behind a newer in-flight save never overwrites it", async () => {
    const be = fakeBackend("v0");
    const q = new SaveQueue(be.write);
    q.setBase("wt::A.md", be.ver("v0"));
    const newer = q.save(req("edit 2", 2)); // in flight
    const retry = q.save(req("edit 1", 1)); // the old failed save's 重试, clicked meanwhile
    await tick();
    expect(be.pending).toHaveLength(1); // the retry waits for its turn
    be.pending[0]!.resolve();
    expect(await newer).toEqual({ kind: "saved" });
    expect(await retry).toEqual({ kind: "skipped-newer" });
    expect(be.disk()).toBe("edit 2");
  });

  test("saves of one file run one at a time, each from the version the previous one wrote", async () => {
    const be = fakeBackend("v0");
    const q = new SaveQueue(be.write);
    q.setBase("wt::A.md", be.ver("v0"));
    const a = q.save(req("a", 1));
    const b = q.save(req("b", 2));
    await tick();
    be.pending[0]!.resolve();
    await a;
    await tick();
    expect(be.pending[1]!.base).toBe(be.ver("a"));
    be.pending[1]!.resolve();
    expect(await b).toEqual({ kind: "saved" });
  });

  test("an agent writing the file meanwhile makes the save a conflict, not an overwrite", async () => {
    const be = fakeBackend("v0");
    const q = new SaveQueue(be.write);
    q.setBase("wt::A.md", be.ver("v0"));
    be.externalWrite("agent text");
    const s = q.save(req("mine", 1));
    await tick();
    be.pending[0]!.resolve();
    expect(await s).toEqual({ kind: "conflict", diskVersion: be.ver("agent text") });
    expect(be.disk()).toBe("agent text");
  });

  test("a retry after a failure goes through once the disk is unchanged", async () => {
    let fail = true;
    const be = fakeBackend("v0");
    const q = new SaveQueue((wt, rel, body, base) => (fail ? Promise.reject(new Error("disk full")) : be.write(wt, rel, body, base)));
    q.setBase("wt::A.md", be.ver("v0"));
    const first = await q.save(req("edit 1", 1));
    expect(first.kind).toBe("failed");
    fail = false;
    const retry = q.save(req("edit 1", 1));
    await tick();
    be.pending[0]!.resolve();
    expect(await retry).toEqual({ kind: "saved" });
  });

  test("never saves a file it has no base version for", async () => {
    const q = new SaveQueue(fakeBackend("x").write);
    expect(await q.save(req("y", 1))).toEqual({ kind: "no-base" });
  });
});
