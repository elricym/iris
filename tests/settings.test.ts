import { describe, expect, test } from "bun:test";
import { DEFAULT_SETTINGS, parseSettings, resolveRunner } from "../src/lib/settings";

describe("parseSettings", () => {
  test("missing or broken storage falls back to defaults", () => {
    expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings("{oops")).toEqual(DEFAULT_SETTINGS);
  });

  test("keeps known values and drops unknown ones", () => {
    expect(parseSettings(JSON.stringify({ theme: "dark", runner: "codex", proseSize: "huge", extra: 1 }))).toEqual({
      ...DEFAULT_SETTINGS,
      theme: "dark",
      runner: "codex",
    });
  });
});

describe("resolveRunner", () => {
  const order = ["agy", "claude", "codex", "gemini"] as const;
  const avail = { agy: false, claude: true, codex: true, gemini: false };

  test("uses the preferred assistant when it is installed", () => {
    expect(resolveRunner("codex", avail, order)).toBe("codex");
  });

  test("falls back to the first installed one", () => {
    expect(resolveRunner("gemini", avail, order)).toBe("claude");
    expect(resolveRunner("auto", avail, order)).toBe("claude");
  });
});
