import { describe, expect, test } from "bun:test";
import { DEFAULT_SETTINGS, parseSettings, resolveTheme } from "../src/lib/settings";

describe("parseSettings", () => {
  test("missing or corrupt values fall back to defaults", () => {
    expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings("not json")).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings('{"theme":"neon","proseSize":"huge"}')).toEqual(DEFAULT_SETTINGS);
  });

  test("keeps known values", () => {
    expect(parseSettings('{"theme":"dark","proseSize":"large","proseWidth":"wide"}')).toEqual({
      language: "auto",
      theme: "dark",
      themeStyle: "default",
      proseSize: "large",
      proseWidth: "wide",
    });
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
