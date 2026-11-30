import React, { useEffect, useState } from "react";
import { FileDiff } from "lucide-react";
import { AppService, type TaskInfo } from "../mygo";
import { NativeDialog } from "./NativeDialog";

interface DiffModalProps {
  open: boolean;
  onClose: () => void;
  task: TaskInfo | null;
}

export function DiffModal({ open, onClose, task }: DiffModalProps) {
  const [selectedFile, setSelectedFile] = useState("");
  const [diffText, setDiffText] = useState("");
  const [loading, setLoading] = useState(false);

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

  if (!task) return null;

  return (
    <NativeDialog
      open={open}
      onClose={onClose}
      lightDismiss
      title={
        <>
          <FileDiff size={17} />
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
        <pre className="diff-pre scroller">
          {diffText.split("\n").map((line, idx) => {
            let cls = "diff-line-ctx";
            if (line.startsWith("+") && !line.startsWith("+++")) cls = "diff-line-add";
            else if (line.startsWith("-") && !line.startsWith("---")) cls = "diff-line-del";
            else if (line.startsWith("@@") || line.startsWith("diff --git")) cls = "diff-line-hunk";
            return (
              <span key={idx} className={cls}>
                {line || " "}
              </span>
            );
          })}
        </pre>
      )}
    </NativeDialog>
  );
}
