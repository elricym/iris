import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { FileDropOverlay } from "../src/components/FileDropOverlay";
import { SettingsMenu } from "../src/components/SettingsMenu";
import { resolveLocale, setLocale, tr } from "../src/i18n";
import en from "../src/i18n/en.json";
import { colors } from "../src/lib/annotations";
import { formatLanguageLabel } from "../src/lib/codeIcons";
import { formatRelativeTime } from "../src/lib/drafts";
import { DEFAULT_SETTINGS, parseSettings } from "../src/lib/settings";

afterEach(() => setLocale("zh-CN"));

test("system languages, overrides and old settings", () => {
  for (const tag of ["zh", "zh-Hant-TW", "ZH_cn"]) expect(resolveLocale("auto", tag)).toBe("zh-CN");
  for (const tag of ["en-US", "de", "", "zho"]) expect(resolveLocale("auto", tag)).toBe("en");
  expect(resolveLocale("en", "zh-CN")).toBe("en");
  expect(resolveLocale("zh-CN", "en-US")).toBe("zh-CN");
  expect(parseSettings('{"language":"de","theme":"dark"}')).toEqual({ ...DEFAULT_SETTINGS, theme: "dark" });
  expect(parseSettings('{"language":"en"}').language).toBe("en");
});

test("English messages preserve all argument positions and have valid plural forms", () => {
  const slots = (s: string) => [...s.matchAll(/\{(\d+)\}/g)].map((m) => m[1]).sort();
  for (const [source, text] of Object.entries(en)) {
    expect(text.trim()).not.toBe("");
    expect(text).not.toMatch(/\p{Script=Han}/u);
    expect(slots(text)).toEqual(slots(source));
    for (const [, index] of text.matchAll(/\{(\d+):[^|}]+\|[^}]+\}/g)) expect(slots(source)).toContain(index);
    expect(text.replace(/\{\d+(?::[^|}]+\|[^}]+)?\}/g, "")).not.toMatch(/[{}]/);
  }
});

test("switching in place updates helper labels, counts and accessibility text", () => {
  const settings = () => renderToStaticMarkup(<SettingsMenu settings={DEFAULT_SETTINGS} onChange={() => {}} />);
  const overlay = () => renderToStaticMarkup(<FileDropOverlay hoverZone="import" itemCount={2} isGitRepo
    onDragOverZone={() => {}} onDropZone={() => {}} />);
  expect(settings()).toContain('aria-label="应用设置"');
  expect(overlay()).toContain("松手，整理导入 2 个文件");
  setLocale("en");
  expect(settings()).toContain('aria-label="Settings"');
  expect(overlay()).toContain("Drop to import 2 files");
  expect(colors.blue).toBe("Blue");
  expect(formatLanguageLabel("")).toBe("Plain Text");
  expect(tr("{0} 个文件", 1)).toBe("1 file");
  expect(tr("{0} 个文件", 0)).toBe("0 files");
  expect(tr("文件：{0}\n{1}", "$&/{1}/文档.md", "{0}")).toBe("File: $&/{1}/文档.md\n{0}");
  expect(formatRelativeTime("2026-01-01T00:00:00Z", Date.parse("2026-01-01T01:00:00Z"))).toBe("1h ago");
  setLocale("zh-CN");
  expect(colors.blue).toBe("蓝");
  expect(tr("{0} 个文件", 2)).toBe("2 个文件");
});
