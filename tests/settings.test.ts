import { describe, expect, test } from "bun:test";
import { CODE_SIZE_RANGE, DEFAULT_SETTINGS, PROSE_SIZE_RANGE, parseSettings, resolveTheme, stepSize } from "../src/lib/settings";

describe("parseSettings", () => {
  test("missing or corrupt values fall back to defaults", () => {
    expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings("not json")).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings('{"theme":"neon","proseSize":"huge"}')).toEqual(DEFAULT_SETTINGS);
  });

  test("keeps known values", () => {
    expect(parseSettings('{"theme":"dark","proseSize":18,"codeSize":15,"proseWidth":"wide"}')).toEqual({
      language: "auto",
      theme: "dark",
      themeStyle: "default",
      proseSize: 18,
      codeSize: 15,
      proseWidth: "wide",
    });
  });

  test("an untouched old default follows the new one; a chosen size stays", () => {
    expect(parseSettings('{"proseSize":15.5,"codeSize":13}')).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings('{"proseSize":16,"codeSize":14}')).toEqual({ ...DEFAULT_SETTINGS, proseSize: 16, codeSize: 14 });
    // Saved since then, 13px code is a choice of its own.
    expect(parseSettings('{"codeSize":13,"version":2}').codeSize).toBe(13);
  });

  test("the former three text sizes keep their px value, and standard means the default", () => {
    expect(parseSettings('{"proseSize":"small"}').proseSize).toBe(14.5);
    expect(parseSettings('{"proseSize":"standard"}').proseSize).toBe(DEFAULT_SETTINGS.proseSize);
    expect(parseSettings('{"proseSize":"large"}').proseSize).toBe(17);
  });

  test("sizes stay within their range, and anything but a number is the default", () => {
    expect(parseSettings('{"proseSize":400,"codeSize":-3}')).toEqual({
      ...DEFAULT_SETTINGS,
      proseSize: PROSE_SIZE_RANGE.max,
      codeSize: CODE_SIZE_RANGE.min,
    });
    expect(parseSettings('{"proseSize":null,"codeSize":"13"}')).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings('{"proseSize":"constructor"}')).toEqual(DEFAULT_SETTINGS);
  });

  test("steps by whole px and stops at the ends", () => {
    expect(stepSize(15.5, 1, PROSE_SIZE_RANGE)).toBe(16);
    expect(stepSize(15.5, -1, PROSE_SIZE_RANGE)).toBe(15);
    expect(stepSize(16, 1, PROSE_SIZE_RANGE)).toBe(17);
    expect(stepSize(24, 1, PROSE_SIZE_RANGE)).toBe(24);
    expect(stepSize(10, -1, CODE_SIZE_RANGE)).toBe(10);
  });

  test("keeps the minimal interface style", () => {
    expect(parseSettings('{"theme":"dark","themeStyle":"minimal"}')).toEqual({
      ...DEFAULT_SETTINGS,
      theme: "dark",
      themeStyle: "minimal",
    });
  });

  test("resolves auto theme from the current system preference", () => {
    expect(resolveTheme("auto", false)).toBe("light");
    expect(resolveTheme("auto", true)).toBe("dark");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });
});
