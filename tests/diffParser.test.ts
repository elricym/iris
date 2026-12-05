import { describe, expect, test } from "bun:test";
import { computeInlineDiff, filesForSelection, parseDiffGitPaths, parseUnifiedDiff, unquoteGitPath } from "../src/lib/diffParser";

describe("computeInlineDiff", () => {
  test("returns null for identical, blank, oversized, or mostly dissimilar lines", () => {
    expect(computeInlineDiff("same line", "same line")).toBeNull();
    expect(computeInlineDiff("   ", "non-empty")).toBeNull();
    expect(computeInlineDiff("non-empty", "   ")).toBeNull();
    expect(computeInlineDiff("a".repeat(1001), "a".repeat(1000) + "b")).toBeNull();
    expect(computeInlineDiff("completely different alpha", "12345 67890 xyz")).toBeNull();
  });

  test("highlights English word-level edits while preserving shared prefix and suffix", () => {
    const res = computeInlineDiff(
      "const timeout = 3000; // old default",
      "const timeout = 5000; // new default"
    );
    expect(res).not.toBeNull();
    expect(res!.left).toEqual([
      { text: "const timeout = ", emphasized: false },
      { text: "3000", emphasized: true },
      { text: "; // ", emphasized: false },
      { text: "old", emphasized: true },
      { text: " default", emphasized: false },
    ]);
    expect(res!.right).toEqual([
      { text: "const timeout = ", emphasized: false },
      { text: "5000", emphasized: true },
      { text: "; // ", emphasized: false },
      { text: "new", emphasized: true },
      { text: " default", emphasized: false },
    ]);
  });

  test("highlights CJK character-level edits accurately", () => {
    const res = computeInlineDiff(
      "这是旧版知识库协作文档说明",
      "这是新版知识库协作指南说明"
    );
    expect(res).not.toBeNull();
    expect(res!.left.filter((s) => s.emphasized).map((s) => s.text)).toEqual(["旧", "文档"]);
    expect(res!.right.filter((s) => s.emphasized).map((s) => s.text)).toEqual(["新", "指南"]);
    expect(res!.left.map((s) => s.text).join("")).toBe("这是旧版知识库协作文档说明");
    expect(res!.right.map((s) => s.text).join("")).toBe("这是新版知识库协作指南说明");
  });

  test("handles pure middle insertion and pure middle deletion", () => {
    const inserted = computeInlineDiff("hello world", "hello brave world");
    expect(inserted).not.toBeNull();
    expect(inserted!.left).toEqual([{ text: "hello world", emphasized: false }]);
    expect(inserted!.right).toEqual([
      { text: "hello ", emphasized: false },
      { text: "brave ", emphasized: true },
      { text: "world", emphasized: false },
    ]);

    const deleted = computeInlineDiff("hello brave world", "hello world");
    expect(deleted).not.toBeNull();
    expect(deleted!.left).toEqual([
      { text: "hello ", emphasized: false },
      { text: "brave ", emphasized: true },
      { text: "world", emphasized: false },
    ]);
    expect(deleted!.right).toEqual([{ text: "hello world", emphasized: false }]);
  });
});

describe("parseUnifiedDiff", () => {
  test("returns unstructured empty result for blank or non-diff text", () => {
    expect(parseUnifiedDiff("")).toEqual({
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      isStructured: false,
    });
    expect(parseUnifiedDiff("just a plain note\nwithout diff markers")).toEqual({
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      isStructured: false,
    });
  });

  test("parses multi-file unified diff with split pairing, line numbers, and inline segments", () => {
    const diff = [
      "diff --git a/README.md b/README.md",
      "index 1111111..2222222 100644",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1,4 +1,5 @@ # Iris",
      " # Iris",
      "-old subtitle text",
      "+new subtitle text",
      "+extra added line",
      " unchanged tail",
      "\\ No newline at end of file",
      "diff --git a/docs/old.md b/docs/new.md",
      "similarity index 100%",
      "rename from docs/old.md",
      "rename to docs/new.md",
      "diff --git a/assets/logo.png b/assets/logo.png",
      "Binary files a/assets/logo.png and b/assets/logo.png differ",
      "",
    ].join("\r\n");

    const parsed = parseUnifiedDiff(diff);
    expect(parsed.isStructured).toBe(true);
    expect(parsed.files).toHaveLength(3);
    expect(parsed.totalAdditions).toBe(2);
    expect(parsed.totalDeletions).toBe(1);

    const readme = parsed.files[0]!;
    expect(readme.displayPath).toBe("README.md");
    expect(readme.status).toBe("modified");
    expect(readme.additions).toBe(2);
    expect(readme.deletions).toBe(1);
    expect(readme.hunks).toHaveLength(1);

    const hunk = readme.hunks[0]!;
    expect(hunk.contextHeading).toBe("# Iris");
    expect(hunk.splitRows.map((r) => r.kind)).toEqual(["context", "modified", "added", "context"]);
    expect(hunk.splitRows[1]!.left?.lineNo).toBe(2);
    expect(hunk.splitRows[1]!.right?.lineNo).toBe(2);
    expect(hunk.splitRows[1]!.left?.segments?.some((s) => s.emphasized && s.text === "old")).toBe(true);
    expect(hunk.splitRows[1]!.right?.segments?.some((s) => s.emphasized && s.text === "new")).toBe(true);
    expect(hunk.splitRows[2]!.left).toBeNull();
    expect(hunk.splitRows[2]!.right?.lineNo).toBe(3);

    // Unified lines preserve canonical order (removed before added)
    expect(hunk.unifiedLines.map((l) => [l.type, l.oldLineNo, l.newLineNo])).toEqual([
      ["context", 1, 1],
      ["removed", 2, null],
      ["added", null, 2],
      ["added", null, 3],
      ["context", 3, 4],
    ]);

    const renamed = parsed.files[1]!;
    expect(renamed.status).toBe("renamed");
    expect(renamed.oldPath).toBe("docs/old.md");
    expect(renamed.newPath).toBe("docs/new.md");
    expect(renamed.displayPath).toBe("docs/new.md");

    const binary = parsed.files[2]!;
    expect(binary.isBinary).toBe(true);
    expect(binary.displayPath).toBe("assets/logo.png");
  });

  test("parses headerless untracked file diff emitted by gitcli.WorktreeDiff", () => {
    const untracked = [
      "--- /dev/null",
      "+++ b/notes/draft.md",
      "+# Draft",
      "+First paragraph",
      "",
    ].join("\n");

    const parsed = parseUnifiedDiff(untracked);
    expect(parsed.isStructured).toBe(true);
    expect(parsed.files).toHaveLength(1);
    const file = parsed.files[0]!;
    expect(file.status).toBe("added");
    expect(file.displayPath).toBe("notes/draft.md");
    expect(file.additions).toBe(2);
    expect(file.deletions).toBe(0);
    expect(file.hunks).toHaveLength(1);
    expect(file.hunks[0]!.splitRows.map((r) => [r.kind, r.right?.lineNo, r.right?.text])).toEqual([
      ["added", 1, "# Draft"],
      ["added", 2, "First paragraph"],
    ]);
  });

  test("parses deleted file with omitted hunk counts", () => {
    const deletedDiff = [
      "diff --git a/obsolete.md b/obsolete.md",
      "deleted file mode 100644",
      "--- a/obsolete.md",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-goodbye",
    ].join("\n");

    const parsed = parseUnifiedDiff(deletedDiff);
    expect(parsed.isStructured).toBe(true);
    expect(parsed.files[0]!.status).toBe("deleted");
    expect(parsed.files[0]!.displayPath).toBe("obsolete.md");
    expect(parsed.files[0]!.hunks[0]!.oldCount).toBe(1);
    expect(parsed.files[0]!.hunks[0]!.newCount).toBe(0);
    expect(parsed.totalDeletions).toBe(1);
  });
});

describe("filesForSelection", () => {
  const two = parseUnifiedDiff(`diff --git a/a.md b/a.md
--- a/a.md
+++ b/a.md
@@ -1 +1 @@
-old
+new
diff --git a/b.md b/b.md
--- a/b.md
+++ b/b.md
@@ -1 +1 @@
-x
+y
`);

  test("keeps only the selected file", () => {
    expect(filesForSelection(two.files, "b.md").map((f) => f.displayPath)).toEqual(["b.md"]);
  });

  test("never shows another file's hunks for a file without changes", () => {
    expect(filesForSelection(two.files, "README.md")).toEqual([]);
  });

  test("no selection shows everything", () => {
    expect(filesForSelection(two.files, "")).toHaveLength(2);
  });
});

describe("Git path quoting (review finding 10)", () => {
  test("C-quoted Chinese paths decode to the real name", () => {
    // `git diff` with core.quotePath=true prints 文件.md like this.
    expect(unquoteGitPath('"a/\\346\\226\\207\\344\\273\\266.md"')).toBe("a/文件.md");
    expect(unquoteGitPath('"a/tab\\there.md"')).toBe("a/tab\there.md");
    expect(unquoteGitPath("plain.md")).toBe("plain.md");
  });

  test("diff --git headers with quoted, mixed and plain paths", () => {
    expect(parseDiffGitPaths('"a/\\346\\226\\207.md" "b/\\346\\226\\207.md"')).toEqual({ oldPath: "文.md", newPath: "文.md" });
    expect(parseDiffGitPaths('a/README.md "b/\\346\\226\\207.md"')).toEqual({ oldPath: "README.md", newPath: "文.md" });
    expect(parseDiffGitPaths("a/项目规划/路线图.md b/项目规划/路线图.md")).toEqual({
      oldPath: "项目规划/路线图.md",
      newPath: "项目规划/路线图.md",
    });
  });

  test("a quoted diff is matched to the selected (unquoted) file", () => {
    const quoted = parseUnifiedDiff(`diff --git "a/\\346\\226\\207.md" "b/\\346\\226\\207.md"
--- "a/\\346\\226\\207.md"
+++ "b/\\346\\226\\207.md"
@@ -1 +1 @@
-old
+new
`);
    expect(quoted.files[0]!.displayPath).toBe("文.md");
    expect(filesForSelection(quoted.files, "文.md")).toHaveLength(1);
  });
});

describe("odd file names from real Git output (review round 3, H)", () => {
  // Captured from: git -c core.quotePath=false diff --no-index -- /dev/null <name>
  test("names with spaces keep trailing spaces; only Git's TAB is dropped", () => {
    const d = parseUnifiedDiff("diff --git a/trail .md b/trail .md\nnew file mode 100644\n--- /dev/null\n+++ b/trail .md\t\n@@ -0,0 +1 @@\n+x\n");
    expect(d.files[0]!.displayPath).toBe("trail .md");
    const t = parseUnifiedDiff("diff --git a/x  b/x \nnew file mode 100644\n--- /dev/null\n+++ b/x \t\n@@ -0,0 +1 @@\n+x\n");
    expect(t.files[0]!.displayPath).toBe("x ");
  });

  test("a name with a newline is quoted by Git and decodes back", () => {
    const d = parseUnifiedDiff('diff --git "a/new\\nline.md" "b/new\\nline.md"\nnew file mode 100644\n--- /dev/null\n+++ "b/new\\nline.md"\n@@ -0,0 +1 @@\n+y\n');
    expect(d.files[0]!.displayPath).toBe("new\nline.md");
    expect(filesForSelection(d.files, "new\nline.md")).toHaveLength(1);
  });

  test("raw emoji inside a quoted name is not split into replacement characters", () => {
    expect(unquoteGitPath('"b/😀 tab\\there.md"')).toBe("b/😀 tab\there.md");
    expect(unquoteGitPath('"a/\\360\\237\\230\\200 表情.md"')).toBe("a/😀 表情.md");
  });
});
