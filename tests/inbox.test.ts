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

import { relativeInside, resolveDroppedFile, splitPath } from "../src/lib/inbox";

describe("dropped file routing", () => {
  test("relativeInside", () => {
    expect(relativeInside("/repo", "/repo/docs/a.md")).toBe("docs/a.md");
    expect(relativeInside("/repo/", "/repo")).toBe("");
    expect(relativeInside("/repo", "/repo2/a.md")).toBeNull();
    expect(relativeInside("", "/repo/a.md")).toBeNull();
  });
  test("splitPath", () => {
    expect(splitPath("/Users/me/Downloads/报告.pdf")).toEqual({ dir: "/Users/me/Downloads", name: "报告.pdf" });
    expect(splitPath("/a.md")).toEqual({ dir: "/", name: "a.md" });
  });
  test("resolveDroppedFile prefers the open draft, then main, then external", () => {
    const wt = "/home/.iris/worktrees/x/task-1";
    expect(resolveDroppedFile(`${wt}/docs/a.md`, wt, "/repo")).toEqual({ kind: "active", rel: "docs/a.md" });
    expect(resolveDroppedFile("/repo/docs/a.md", wt, "/repo")).toEqual({ kind: "main", rel: "docs/a.md" });
    expect(resolveDroppedFile("/Users/me/x.pdf", wt, "/repo")).toEqual({
      kind: "external",
      path: "/Users/me/x.pdf",
      dir: "/Users/me",
      name: "x.pdf",
    });
    // Dropping the root folder itself is not "a file inside" it.
    expect(resolveDroppedFile("/repo", "/repo", "/repo").kind).toBe("external");
  });
});

import { payloadFromDrop } from "../src/lib/inbox";

describe("payloadFromDrop", () => {
  const dt = (data: Record<string, string>, files: File[] = []) => ({
    types: [...(files.length ? ["Files"] : []), ...Object.keys(data)],
    files: files as unknown as FileList,
    getData: (k: string) => data[k] ?? "",
  });
  const f = new File(["x"], "a.pdf");
  test("Finder drags yield nothing in MyGo (paths come natively), files in the browser", () => {
    const finder = dt({ "text/uri-list": "file:///Users/me/a.pdf", "text/plain": "/Users/me/a.pdf" }, [f]);
    expect(payloadFromDrop(finder, false)).toEqual({});
    expect(payloadFromDrop(finder, true)).toEqual({ files: [f] });
  });
  test("links and text", () => {
    expect(payloadFromDrop(dt({ "text/uri-list": "https://a.com/x", "text/plain": "https://a.com/x" }), false)).toEqual({
      urls: ["https://a.com/x"],
    });
    expect(payloadFromDrop(dt({ "text/plain": "一段笔记" }), false)).toEqual({ urls: [], texts: ["一段笔记"] });
    expect(payloadFromDrop(null, true)).toEqual({});
  });
});

import { decideDropAction } from "../src/lib/inbox";

test("decideDropAction", () => {
  const base = { sheetOpen: false, zone: null, zoneAgeMs: 0, onInboxTarget: false };
  expect(decideDropAction(base)).toBe("view");
  expect(decideDropAction({ ...base, zone: "import", zoneAgeMs: 120 })).toBe("import");
  expect(decideDropAction({ ...base, zone: "view", zoneAgeMs: 120, onInboxTarget: true })).toBe("view");
  // A stale zone from an earlier drag is ignored.
  expect(decideDropAction({ ...base, zone: "import", zoneAgeMs: 10_000 })).toBe("view");
  expect(decideDropAction({ ...base, sheetOpen: true, zone: "view", zoneAgeMs: 50 })).toBe("import");
  expect(decideDropAction({ ...base, onInboxTarget: true })).toBe("import");
});

describe("pickDefaultRunner follows the default AI setting (review finding 11)", () => {
  const env = {
    agy: { available: true, path: "", version: "" },
    claude: { available: true, path: "", version: "" },
    codex: { available: false, path: "", version: "" },
    gemini: { available: false, path: "", version: "" },
  } as unknown as Parameters<typeof pickDefaultRunner>[0];
  test("uses the preferred assistant when installed, else the first installed one", () => {
    expect(pickDefaultRunner(env, "claude")).toBe("claude");
    expect(pickDefaultRunner(env, "codex")).toBe("agy");
    expect(pickDefaultRunner(env)).toBe("agy");
  });
});
