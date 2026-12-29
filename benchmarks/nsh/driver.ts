// Test-only code. The runner copies this module into disposable build trees.
// Measure the real UI switch and wait for a nonempty layout of the new body.
import type { FileNode, SearchHit } from "../../src/mygo";
import config from "./experiment.json";

type Port = {
  open(dir: string): Promise<unknown>;
  change(path: string): Promise<unknown>;
  tree(dir: string): Promise<FileNode[]>;
  read(dir: string, path: string): Promise<string>;
  search(dir: string, q: string): Promise<SearchHit[]>;
  write(dir: string, name: string, value: string): Promise<string>;
  frame(): Promise<void>;
  flush(): Promise<unknown>;
};
type Sample = { scenario: string; fixture: string; ms: number };
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
let waiting: { path: string; resolve: () => void } | undefined;
const samples: Sample[] = [];
let started = false;
let insert: (() => void) | undefined;
let changed: ((n: number) => void) | undefined;
export function editorReady(callback: () => void) {
  insert = callback;
}
export function editorChanged(length: number) {
  changed?.(length);
}
async function typeOne(size: number) {
  return new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("No change event")), 5000);
    changed = (n) => {
      const end = performance.now();
      clearTimeout(timer);
      changed = undefined;
      if (n !== size + 1) reject(Error("Unexpected edit size " + n + " expected " + (size + 1)));
      else resolve(end);
    };
    if (!insert) throw new Error("No active editor");
    insert();
  });
}

export function laidOut(path: string, marker: string, height: number) {
  const token = path[0] === "a" ? "ALPHA" : "BRAVO";
  if (!waiting || path !== waiting.path || !(height > 0) || !marker.includes(token)) return;
  const { resolve } = waiting;
  waiting = undefined;
  resolve();
  return true;
}
async function openBody(port: Port, path: string) {
  return new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("No layout for " + path)), 45000);
    waiting = {
      path,
      resolve: () => {
        clearTimeout(timer);
        resolve(performance.now());
      },
    };
    port.change(path).catch(reject);
  });
}
export function bench(port: Port) {
  if (started) return;
  started = true;
  const write = (key: string, payload: unknown) => port.write(config.out, key + ".json", JSON.stringify(payload));
  async function run() {
    await write("ready", {});
    const plan = JSON.parse(await port.read(config.out, "plan.json")) as { fixtures: string[]; rpc: boolean };
    await delay(1050);
    await port.open(config.small);
    await delay(1100);
    const count = config.count;
    for (const fixture of plan.fixtures) {
      for (let i = -4; i < count; i++) {
        if (i === 0) {
          await write("before-" + fixture, {});
          await delay(200);
        }
        const path = (i % 2 === 0 ? "a-" : "b-") + fixture;
        const begin = performance.now();
        const end = await openBody(port, path);
        if (i >= 0) samples.push({ scenario: "switch.layout", fixture, ms: end - begin });
        let frame = 0;
        if (i >= 0)
          void port.frame().then(() => {
            frame = performance.now() - begin;
          });
        // Both processes get the same settling window. A display tick may be
        // suspended by macOS. A missing frame is not a zero-duration frame.
        await delay(240);
        if (frame) samples.push({ scenario: "switch.twoFrames", fixture, ms: frame });
      }
      await write("after-" + fixture, {});
      await delay(950);
      // A rapid switch may cancel background parsing. Measure navigation
      // away from an already expanded large document separately.
      if (fixture === "mixed-1m.md") {
        for (let i = 0; i < 500 && document.querySelector(".md-reader-continuation"); i++) await delay(20);
        if (document.querySelector(".md-reader-continuation")) throw Error("Full article not ready");
        await delay(500);
        const start = performance.now();
        const end = await openBody(port, (count % 2 === 0 ? "a-" : "b-") + fixture);
        samples.push({ scenario: "switch.expanded", fixture, ms: end - start });
      }
      if (fixture.endsWith(".txt")) {
        const path = "a-edit-" + fixture;
        await openBody(port, path);
        await delay(100);
        const original = await port.read(config.small, path);
        for (let i = 0; i < count + 2; i++) {
          const start = performance.now();
          const end = await typeOne(original.length + i);
          if (i >= 2) samples.push({ scenario: "editor.change", fixture, ms: end - start });
          await delay(55);
          const saving = performance.now();
          await port.flush();
          if (i >= 2) samples.push({ scenario: "editor.flush", fixture, ms: performance.now() - saving });
          const copy = await port.read(config.small, path);
          if (copy.length !== original.length + i + 1 || !copy.startsWith("X".repeat(i + 1)))
            throw Error("Save mismatch: " + path);
        }
      }
    }
    if (!plan.rpc) {
      await write("done", samples);
      return;
    }
    for (const fixture of ["small", "large"] as const) {
      const dir = config[fixture];
      for (let i = -2; i < count; i++) {
        let start = performance.now();
        const tree = await port.tree(dir);
        const end = performance.now();
        if (!tree.some((node) => node.path === "00-alpha.md")) throw new Error("missing fixture");
        if (i >= 0) samples.push({ scenario: "rpc.list", fixture, ms: end - start });
        start = performance.now();
        const hits = await port.search(dir, "note-00001.md");
        const done = performance.now();
        if (!hits[0]?.path.endsWith("note-00001.md")) throw new Error("wrong search result");
        if (i >= 0) samples.push({ scenario: "rpc.search", fixture, ms: done - start });
      }
    }
    for (const fixture of ["00-alpha.md", "mixed-100k.md", "mixed-1m.md"]) {
      for (let i = -2; i < count; i++) {
        const start = performance.now();
        const text = await port.read(config.small, fixture);
        const end = performance.now();
        if (!text.startsWith("# ")) throw new Error("missing body");
        if (i >= 0) samples.push({ scenario: "rpc.read", fixture, ms: end - start });
      }
    }
    await write("done", samples);
  }
  void run().catch((error) => write("error", String(error)));
}
