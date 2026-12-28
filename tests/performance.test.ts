import { describe, expect, test } from "bun:test";
import { IrisTimings } from "../src/lib/performance";

describe("Iris performance samples", () => {
  test("switch timing belongs to one pane, root and path and is single-use", () => {
    const t = new IrisTimings();
    t.beginSwitch("left", "/private-root", "secret.md", 0);
    t.beginSwitch("right", "/other", "secret.md", 1);
    expect(t.takeSwitch("left", "/private-root", "secret.md")).toBe(0);
    expect(t.takeSwitch("left", "/private-root", "secret.md")).toBeUndefined();
    expect(t.takeSwitch("right", "/private-root", "secret.md")).toBeUndefined();
    expect(t.takeSwitch("right", "/other", "secret.md")).toBeUndefined();
    const lines = t.jsonl().trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual({
      app: "iris", fixture: "internal", scenario: "internal.switch.flush", start: 0, ms: expect.any(Number),
    });
    expect(t.jsonl()).not.toMatch(/private-root|secret|other/);
  });

  test("clearing discards pending operations and late callbacks", () => {
    const t = new IrisTimings();
    t.beginSwitch("left", "root", "a", 0);
    t.clear();
    t.end("switch.frame", 0);
    expect(t.takeSwitch("left", "root", "a")).toBeUndefined();
    expect(t.jsonl()).toBe("");
  });

  test("recording retains recent samples in a bounded buffer", () => {
    const t = new IrisTimings();
    for (let i = 0; i < 10000; i++) t.end("editor.decorations", 0);
    t.end("file.read", 0);
    const lines = t.jsonl().trim().split("\n");
    expect(lines.length).toBeLessThanOrEqual(10000);
    expect(JSON.parse(lines.at(-1)!).scenario).toBe("internal.file.read");
  });
});
