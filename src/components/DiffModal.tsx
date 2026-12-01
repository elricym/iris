import React, { useEffect, useMemo, useState } from "react";
import { FileDiff, WrapText } from "lucide-react";
import { AppService, type TaskInfo } from "../mygo";
import { NativeDialog } from "./NativeDialog";
import {
  CodeBlock,
  CodeBlockActionButton,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
  type CodeBlockLineVariant,
} from "./CodeBlock";

interface DiffModalProps {
  open: boolean;
  onClose: () => void;
  task: TaskInfo | null;
}

function classifyUnifiedDiffLine(line: string): { variant: CodeBlockLineVariant; text: string } {
  if (
    line.startsWith("@@") ||
    line.startsWith("diff --git") ||
    line.startsWith("+++") ||
    line.startsWith("---")
  ) {
    return { variant: "highlighted", text: line };
  }
  if (line.startsWith("+")) {
    return { variant: "added", text: line.slice(1) };
  }
  if (line.startsWith("-")) {
    return { variant: "removed", text: line.slice(1) };
  }
  if (line.startsWith(" ")) {
    return { variant: "default", text: line.slice(1) };
  }
  return { variant: "default", text: line };
}

export function DiffModal({ open, onClose, task }: DiffModalProps) {
  const [selectedFile, setSelectedFile] = useState("");
  const [diffText, setDiffText] = useState("");
  const [loading, setLoading] = useState(false);
  const [wrap, setWrap] = useState(false);

  useEffect(() => {
    if (!open || !task) return;
    const first = task.changedFiles[0]?.path ?? "";
    setSelectedFile(first);
  }, [open, task]);

  useEffect(() => {
    if (!open || !task) return;
    setLoading(true);
    AppService.getTaskDiff(task.worktreePath, task.baseBranch, selectedFile)
      .then((d) => setDiffText(d || "暂无可显示的文本差异。"))
      .catch((err) => setDiffText(`读取差异失败：${err instanceof Error ? err.message : String(err)}`))
      .finally(() => setLoading(false));
  }, [open, task, selectedFile]);

  const parsedLines = useMemo(
    () => diffText.replace(/\n$/, "").split("\n").map(classifyUnifiedDiffLine),
    [diffText]
  );

  if (!task) return null;

  const blockTitle = selectedFile || `全部变更 (${task.changedFiles.length} 个文件)`;

  return (
    <NativeDialog
      open={open}
      onClose={onClose}
      lightDismiss
      title={
        <>
          <FileDiff size={17} aria-hidden="true" />
          变更对比 · {task.title}
        </>
      }
      footer={
        <button type="button" className="btn" onClick={onClose}>
          关闭
        </button>
      }
    >
      {task.changedFiles.length > 0 ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginBottom: "12px" }}>
          <button
            type="button"
            className={`btn btn-sm ${selectedFile === "" ? "btn-primary" : ""}`}
            onClick={() => setSelectedFile("")}
          >
            全部文件 ({task.changedFiles.length})
          </button>
          {task.changedFiles.map((f) => (
            <button
              key={f.path}
              type="button"
              className={`btn btn-sm ${selectedFile === f.path ? "btn-primary" : ""}`}
              onClick={() => setSelectedFile(f.path)}
            >
              {f.path}
            </button>
          ))}
        </div>
      ) : null}

      {loading ? (
        <div style={{ color: "var(--text-muted)", fontSize: "13px" }}>正在计算差异…</div>
      ) : (
        <CodeBlock size="sm">
          <CodeBlockHeader>
            <CodeBlockTitle title={blockTitle}>
              <FileDiff size={14} aria-hidden="true" />
              <span className="cb-title-text">{blockTitle}</span>
            </CodeBlockTitle>
            <CodeBlockActions>
              <CodeBlockActionButton
                aria-label="切换自动换行"
                aria-pressed={wrap}
                title={wrap ? "关闭自动换行" : "开启自动换行"}
                onClick={() => setWrap((v) => !v)}
              >
                <WrapText size={14} aria-hidden="true" />
              </CodeBlockActionButton>
              <CodeBlockCopyButton value={diffText} label="复制差异内容" />
            </CodeBlockActions>
          </CodeBlockHeader>
          <CodeBlockContent wrap={wrap} className="cb-diff-content">
            {parsedLines.map((entry, idx) => (
              <CodeBlockLine key={idx} variant={entry.variant}>
                {entry.text}
              </CodeBlockLine>
            ))}
          </CodeBlockContent>
        </CodeBlock>
      )}
    </NativeDialog>
  );
}
