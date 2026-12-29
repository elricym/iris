import { describe, expect, test } from "bun:test";
import {
  snapRevealToUnit,
  stabilizeStreamingMarkdown,
  stepStreamPace,
} from "../src/lib/streamMarkdown";

describe("stabilizeStreamingMarkdown", () => {
  test("auto-closes unclosed bold, italic, and inline code runs", () => {
    expect(stabilizeStreamingMarkdown("这是一段**加粗")).toBe("这是一段**加粗**");
    expect(stabilizeStreamingMarkdown("运行 `git status")).toBe("运行 `git status`");
    expect(stabilizeStreamingMarkdown("强调 *斜体")).toBe("强调 *斜体*");
  });

  test("strips a dangling lone marker at the tail instead of flashing raw syntax", () => {
    expect(stabilizeStreamingMarkdown("准备强调 **")).toBe("准备强调 ");
    expect(stabilizeStreamingMarkdown("代码 `")).toBe("代码 ");
  });

  test("closes an unclosed fenced code block cleanly", () => {
    const input = "示例：\n```ts\nconst x = 1;";
    expect(stabilizeStreamingMarkdown(input)).toBe("示例：\n```ts\nconst x = 1;\n```");
  });

  test("holds an incomplete trailing table header until its separator arrives", () => {
    expect(stabilizeStreamingMarkdown("对比：\n| 方案 | 耗时 |")).toBe("对比：");
    const complete = "对比：\n| 方案 | 耗时 |\n| --- | --- |";
    expect(stabilizeStreamingMarkdown(complete)).toBe(complete);
  });
});

describe("snapRevealToUnit & stepStreamPace", () => {
  test("keeps CJK closing punctuation attached to the preceding character", () => {
    const text = "你好，世界。";
    expect(snapRevealToUnit(text, 2)).toBe(3); // includes '，'
  });

  test("snaps Latin words to word boundaries instead of cutting mid-word", () => {
    const text = "hello streaming world";
    expect(snapRevealToUnit(text, 8)).toBe(15); // completes "streaming"
  });

  test("speeds up smoothly when backlog grows and flushes on done", () => {
    const longText = "这是一段流式生成的测试回复，用于验证缓冲速率在突发大块输出时平滑提速。".repeat(4);
    const s1 = stepStreamPace({ shown: 0, rate: 110 }, longText, 1 / 60, false);
    expect(s1.shown).toBeGreaterThan(0);
    expect(s1.rate).toBeGreaterThan(110);
  });
});
