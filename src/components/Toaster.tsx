import React, { useEffect, useRef } from "react";
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from "lucide-react";
import { noticeRole, type DismissReason, type Notice } from "../lib/notify";

const LEVEL_ICON = {
  info: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  error: XCircle,
} as const;

function ToastItem({ notice, onDismiss }: { notice: Notice; onDismiss: (id: number, reason: DismissReason) => void }) {
  const timerRef = useRef<number | null>(null);
  const hoverRef = useRef(false);

  const schedule = React.useCallback(() => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    if (notice.dismissAfterMs === null) return;
    timerRef.current = window.setTimeout(() => {
      if (!hoverRef.current) onDismiss(notice.id, "timeout");
    }, notice.dismissAfterMs);
  }, [notice.dismissAfterMs, notice.id, onDismiss]);

  useEffect(() => {
    schedule();
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, [schedule]);

  const Icon = LEVEL_ICON[notice.level];
  return (
    <div
      className={`toast toast-${notice.level}`}
      role={noticeRole(notice.level)}
      onMouseEnter={() => {
        hoverRef.current = true;
      }}
      onMouseLeave={() => {
        hoverRef.current = false;
        schedule();
      }}
    >
      <Icon size={15} className="toast-icon" aria-hidden="true" />
      <span className="toast-message">{notice.message}</span>
      {notice.action ? (
        <button
          type="button"
          className="btn btn-sm toast-action"
          onClick={() => {
            notice.action?.run();
            onDismiss(notice.id, "action");
          }}
        >
          {notice.action.label}
        </button>
      ) : null}
      <button type="button" className="toast-close" aria-label="关闭提示" onClick={() => onDismiss(notice.id, "close")}>
        <X size={13} />
      </button>
    </div>
  );
}

/** Stack of toast notices at the bottom of the window (newest at the bottom). */
export function Toaster({
  notices,
  onDismiss,
}: {
  notices: Notice[];
  onDismiss: (id: number, reason: DismissReason) => void;
}) {
  if (notices.length === 0) return null;
  return (
    <div className="toast-stack">
      {notices.map((n) => (
        <ToastItem key={n.id} notice={n} onDismiss={onDismiss} />
      ))}
    </div>
  );
}
