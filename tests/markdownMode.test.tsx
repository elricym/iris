import { expect, test } from "bun:test";
import React, { useRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EditorState } from "@codemirror/state";
import { history, undoDepth } from "@codemirror/commands";
import { useMarkdownMode } from "../src/hooks/useMarkdownMode";
import { formatBlock, formatInline } from "../src/lib/markdownFormat";
import { editableRoot } from "../src/lib/drafts";

function InitialMode({ fileKey, canEdit }: { fileKey: string; canEdit: boolean }) {
  const mode = useMarkdownMode(fileKey, canEdit, useRef(null), async () => true);
  return <div data-mode={mode.active ? "edit" : "read"} data-writable={!!mode.start} />;
}

test("all Markdown contexts open in reading view and only writable roots offer editing", () => {
  const repo = { isGitRepo: true, path: "main" };
  const user = { owner: "user" as const, worktreePath: "draft" };
  const external = { ...user, owner: "external" as const };
  for (const [fileKey, root, allowed] of [
    ["main::a.md", editableRoot("main", repo, null), true],
    ["draft::a.md", editableRoot("task", repo, user), true],
    ["external::a.md", editableRoot("task", repo, external), false],
    ["folder::a.md", editableRoot("main", { ...repo, isGitRepo: false }, null), false],
    ["", repo.path, false],
  ] as const) {
    const html = renderToStaticMarkup(<InitialMode fileKey={fileKey} canEdit={Boolean(root)} />);
    expect(html).toContain('data-mode="read"');
    expect(html).toContain(`data-writable="${allowed}"`);
  }
});

test("reader selection transfers to an undoable editor command with UTF-16 offsets and CRLF", () => {
  const doc = "标题\r\n😀hello";
  const selection = { anchor: 5, head: 10 };
  const reader = EditorState.create({ doc: doc.replace(/\r\n/g, "\n"), selection });
  const editor = EditorState.create({ doc, selection, extensions: [history()] });
  const bold = editor.update(formatInline(reader, "bold")!).state;
  expect(bold.doc.toString()).toBe("标题\n😀**hello**");
  expect(undoDepth(bold)).toBe(1);
  const heading = editor.update(formatBlock(reader, 2)).state;
  expect(heading.doc.toString()).toBe("标题\n## 😀hello");
  expect(undoDepth(heading)).toBe(1);
});
