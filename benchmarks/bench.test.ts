import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generate } from "./generate";
import { readSamples, render, summarize } from "./report";

test("fixtures preserve exact tree and byte counts, determinism and user files", () => {
  const root = mkdtempSync(join(tmpdir(), "iris-bench-"));
  const a = join(root, "a"), b = join(root, "b");
  try {
    expect(generate("small", a)).toBe(100);
    expect(generate("small", b)).toBe(100);
    const files = readdirSync(a, { recursive: true, encoding: "utf8" }).filter(f => statSync(join(a, f)).isFile());
    expect(files.length).toBe(100);
    for (const file of files) {
      const data = readFileSync(join(a, file));
      expect(data.equals(readFileSync(join(b, file)))).toBe(true);
      const suffix = /-(\d+)([km])\.md$/.exec(file);
      if (suffix) expect(data.length).toBe(Number(suffix[1]) * (suffix[2] === "m" ? 1024 ** 2 : 1024));
    }
    expect(statSync(join(a, "00-alpha.md")).size).toBe(10 * 1024);
    expect(() => generate("large", a)).toThrow("non-empty");
    expect(() => generate("unknown", b)).toThrow("Expected");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const base = { app: "iris" as const, scenario: "open", fixture: "<script>", ms: 0 };

test("report matches comparable groups only and computes nearest-rank percentiles", () => {
  const samples = Array.from({ length: 20 }, (_, i) => ({ ...base, ms: 20 - i }));
  const rows = summarize([...samples, { ...base, app: "zed" }, { ...base, unit: "MiB" },
    { ...base, fixture: "alt" }, { ...base, scenario: "type" }]);
  expect(rows.length).toBe(4);
  expect(rows[0]?.iris).toEqual({ count: 20, p50: 10, p95: 19 });
  expect(rows[0]?.zed).toEqual({ count: 1, p50: 0, p95: 0 });
  expect(rows[1]?.zed).toBeUndefined();
  const html = render([...samples, { ...base, app: "zed", ms: 5 }]);
  expect(html).toContain("2×");
  expect(html).toContain("3.8×");
  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toContain("<script>");
  expect(render([base, { ...base, app: "zed" }])).not.toMatch(/NaN|Infinity/);
});

test("invalid data is rejected with source location", () => {
  expect(readSamples(JSON.stringify({ ...base, app: "Iris" }))).toEqual([base]);
  for (const invalid of [{ ms: -1 }, { unit: "" }, { app: "unknown" }, { fixture: 4 }, { ms: "0" }]) {
    expect(() => readSamples("\n" + JSON.stringify({ ...base, ...invalid }), "bad")).toThrow("bad:2");
  }
  expect(() => render([])).toThrow("No benchmark samples");
});

test("charts show the measured mode and escape supplied metadata", () => {
  const article = { ...base, scenario: "wk.mountLayout", ms: 100 };
  const desktop = { ...base, scenario: "desktop.reopen.visibleText", ms: 50, window: "<script>" };
  const html = render([article, desktop, { ...desktop, app: "zed", ms: 25 }]);
  expect(html).toContain("挂载与布局");
  expect(html).toContain("25 ms");
  expect(html).toContain("2×");
  expect(html).not.toContain("<script>");
  expect(render([article])).not.toContain("class=\"zed\"");
});
