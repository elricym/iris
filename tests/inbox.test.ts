import { describe, expect, test } from "bun:test";
import type { EnvStatus } from "../src/mygo";
import {
  basename,
  emptyPayload,
  extractUrls,
  isEditableTarget,
  isExternalDragTypes,
  mergePayload,
  parseUriList,
  payloadCount,
  pickDefaultRunner,
  splitPastedText,
} from "../src/lib/inbox";

describe("extractUrls", () => {
  test("finds http(s) links and trims trailing punctuation", () => {
    expect(extractUrls("看这个 https://a.com/x?y=1, 还有 http://b.io/p)。和 ftp://c")).toEqual([
      "https://a.com/x?y=1",
      "http://b.io/p",
    ]);
  });
  test("dedupes", () => {
    expect(extractUrls("https://a.com https://a.com")).toEqual(["https://a.com"]);
  });
});

describe("splitPastedText", () => {
  test("a list of links becomes links", () => {
    expect(splitPastedText(" https://a.com\n\nhttps://b.com/p \n")).toEqual({
      urls: ["https://a.com", "https://b.com/p"],
      texts: [],
    });
  });
  test("prose with links stays one text note", () => {
    expect(splitPastedText("会议纪要\n参考 https://a.com")).toEqual({
      urls: [],
      texts: ["会议纪要\n参考 https://a.com"],
    });
  });
  test("blank text is nothing", () => {
    expect(splitPastedText("  \n ")).toEqual({ urls: [], texts: [] });
  });
});

test("parseUriList skips comments and file urls", () => {
  expect(parseUriList("# comment\nhttps://a.com/x\r\nfile:///Users/me/a.pdf")).toEqual(["https://a.com/x"]);
});

test("isExternalDragTypes", () => {
  expect(isExternalDragTypes(["Files"])).toBe(true);
  expect(isExternalDragTypes(["text/uri-list", "text/plain"])).toBe(true);
  expect(isExternalDragTypes(["application/x-iris-internal"])).toBe(false);
  expect(isExternalDragTypes(undefined)).toBe(false);
});

test("mergePayload dedupes and drops blank text", () => {
  const f = new File(["x"], "a.png", { type: "image/png", lastModified: 1 });
  const merged = mergePayload(
    { ...emptyPayload(), paths: ["/a"], urls: ["https://a.com"], files: [f] },
    { paths: ["/a", "/b"], urls: ["https://a.com"], texts: [" ", "hi"], files: [f] }
  );
  expect(merged.paths).toEqual(["/a", "/b"]);
  expect(merged.urls).toEqual(["https://a.com"]);
  expect(merged.texts).toEqual(["hi"]);
  expect(merged.files.length).toBe(1);
  expect(payloadCount(merged)).toBe(5);
});

test("isEditableTarget", () => {
  const fake = (match: string | null, editable = false) =>
    ({
      isContentEditable: editable,
      closest: (sel: string) => {
        if (sel === "[data-inbox-paste-zone]") return match === "zone" ? {} : null;
        return match === "input" ? {} : null;
      },
    }) as unknown as EventTarget;
  expect(isEditableTarget(null)).toBe(false);
  expect(isEditableTarget(fake("input"))).toBe(true);
  expect(isEditableTarget(fake(null, true))).toBe(true);
  expect(isEditableTarget(fake("zone"))).toBe(false);
  expect(isEditableTarget(fake(null))).toBe(false);
});

test("pickDefaultRunner prefers the first available CLI", () => {
  const tool = (available: boolean) => ({ available, path: "", version: "" });
  const env = { agy: tool(false), claude: tool(true), codex: tool(true), gemini: tool(false) } as unknown as EnvStatus;
  expect(pickDefaultRunner(env)).toBe("claude");
  expect(pickDefaultRunner(null)).toBe("agy");
});

test("basename", () => {
  expect(basename("/Users/me/Downloads/报告.pdf")).toBe("报告.pdf");
  expect(basename("/Users/me/folder/")).toBe("folder");
});
