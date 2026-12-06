import { describe, expect, test } from "bun:test";
import { cleanSearchSnippet, isMarkdownPath } from "../src/lib/searchSnippet";

const cp = (s: string) => Array.from(s).length;

describe("cleanSearchSnippet", () => {
  test("strips bold markers and keeps the highlight on the same words", () => {
    const raw = "2. **保持双链有效**：重命名时自动更新";
    const start = raw.indexOf("双链");
    const res = cleanSearchSnippet(raw, [{ start: cp(raw.slice(0, start)), end: cp(raw.slice(0, start)) + 2 }]);
    expect(res.text).toBe("保持双链有效：重命名时自动更新");
    const hl = Array.from(res.text).slice(res.ranges[0]!.start, res.ranges[0]!.end).join("");
    expect(hl).toBe("双链");
  });

  test("wiki links show their label or target", () => {
    expect(cleanSearchSnippet("- 查看 [[产品路线图]]").text).toBe("查看 产品路线图");
    expect(cleanSearchSnippet("见 [[roadmap|路线图]] 一节").text).toBe("见 路线图 一节");
  });

  test("links, headings, quotes and inline code", () => {
    expect(cleanSearchSnippet("## 核心工作方式").text).toBe("核心工作方式");
    expect(cleanSearchSnippet("> 访问 [MyGo 仓库](https://example.com)").text).toBe("访问 MyGo 仓库");
    expect(cleanSearchSnippet("运行 `go test ./...` 即可").text).toBe("运行 go test ./... 即可");
    expect(cleanSearchSnippet("- [x] 完成 *重点* 检查").text).toBe("完成 重点 检查");
  });

  test("a highlight that only covered markup disappears; plain text is untouched", () => {
    expect(cleanSearchSnippet("**粗体**", [{ start: 0, end: 2 }]).ranges).toEqual([]);
    expect(cleanSearchSnippet("a * b = c", [{ start: 0, end: 1 }])).toEqual({
      text: "a * b = c",
      ranges: [{ start: 0, end: 1 }],
    });
  });

  test("ranges are code-point based (emoji counts as one)", () => {
    const res = cleanSearchSnippet("🚀 **发布**清单", [{ start: 4, end: 6 }]);
    expect(res.text).toBe("🚀 发布清单");
    expect(Array.from(res.text).slice(res.ranges[0]!.start, res.ranges[0]!.end).join("")).toBe("发布");
  });
});

describe("code is left alone (review finding 11)", () => {
  test("only Markdown files are cleaned", () => {
    expect(isMarkdownPath("docs/说明.md")).toBe(true);
    expect(isMarkdownPath("server.go")).toBe(false);
    expect(isMarkdownPath("app/__init__.py")).toBe(false);
  });

  test("a lone __, ** or * survives even in Markdown", () => {
    expect(cleanSearchSnippet("用 __dirname 拼路径").text).toBe("用 __dirname 拼路径");
    expect(cleanSearchSnippet("指数 2 ** 10 很大").text).toBe("指数 2 ** 10 很大");
    expect(cleanSearchSnippet("这是 __重点__ 内容").text).toBe("这是 重点 内容");
    expect(cleanSearchSnippet("指针 char *ptr = NULL").text).toBe("指针 char *ptr = NULL");
    expect(cleanSearchSnippet("单个 *a* 仍可去斜体").text).toBe("单个 a 仍可去斜体");
  });

  test("inline code protects Markdown-like syntax inside backticks", () => {
    const raw = "运行 `**bold**` 和 `[a](b)` 以及 `[[wiki]]`";
    const start = cp(raw.slice(0, raw.indexOf("bold")));
    const res = cleanSearchSnippet(raw, [{ start, end: start + 4 }]);
    expect(res.text).toBe("运行 **bold** 和 [a](b) 以及 [[wiki]]");
    expect(Array.from(res.text).slice(res.ranges[0]!.start, res.ranges[0]!.end).join("")).toBe("bold");
  });
});
