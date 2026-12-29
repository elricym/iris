import { beforeEach, describe, expect, test } from "bun:test";
import { Text } from "@codemirror/state";
import { countWords, documentText, publishDocument, publishEditorSelection, publishSelection, selectedText, subscribeStats, textStats } from "../src/lib/documentStats";

describe("counting", () => {
  test("Chinese by character, other scripts by word, marks and punctuation not at all", () => {
    expect(countWords("## 欢迎来到 Iris，知识库！")).toBe(8);
    expect(countWords("don't use e-mail v1.2, **ok**")).toBe(5);
    expect(countWords("用Git管理3个repo")).toBe(7);
    expect(countWords("ひらがなカナ")).toBe(6);
    expect(countWords("--- | `` ** \n")).toBe(0);
  });

  test("lines match the code view's numbers", () => {
    expect(textStats("").lines).toBe(1);
    expect(textStats("a\nb")).toEqual({ lines: 2, words: 2 });
    expect(textStats("a\nb\n").lines).toBe(3);
  });
});

describe("what the status bar counts", () => {
  beforeEach(() => publishSelection(null));

  test("a selection covers the lines it touches, but not one it only reaches the start of", () => {
    const doc = Text.of(["one", "two", "three"]);
    publishEditorSelection(doc, 1, 6);
    expect(selectedText()).toEqual({ lines: 2, text: "ne\ntw" });
    publishEditorSelection(doc, 0, 4);
    expect(selectedText()!.lines).toBe(1);
    publishEditorSelection(doc, 2, 2);
    expect(selectedText()).toBeNull();
  });

  test("each pane keeps its own text, and repeats tell nobody", () => {
    let calls = 0;
    const stop = subscribeStats(() => calls++);
    publishDocument("left", "a");
    publishDocument("right", "b");
    publishDocument("left", "a");
    expect([documentText("left"), documentText("right"), calls]).toEqual(["a", "b", 2]);
    publishDocument("left", null);
    publishDocument("right", null);
    stop();
  });
});
