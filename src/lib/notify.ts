/**
 * Toast notices with levels. Errors stay until the user closes them (and can carry
 * a "重试 / 查看日志" action); confirmations fade out on their own.
 */

export type NoticeLevel = "info" | "success" | "warning" | "error";

export interface NoticeAction {
  label: string;
  run: () => void;
}

export interface NoticeInput {
  level?: NoticeLevel;
  message: string;
  action?: NoticeAction;
  /** Identity for de-duplication (defaults to level + message). */
  key?: string;
  /** Never pushed out of the stack by newer notices (e.g. the only 「撤销」 for a delete). */
  sticky?: boolean;
  /** Overrides the auto-dismiss delay. Closing or timing out a notice never runs anything. */
  durationMs?: number;
}

/** What callers pass to `notify`: a plain string is an info notice. */
export type NotifyInput = string | NoticeInput;

export type Notify = (input: NotifyInput) => void;

export interface Notice {
  id: number;
  key: string;
  level: NoticeLevel;
  message: string;
  action?: NoticeAction;
  sticky: boolean;
  /** Auto-dismiss delay in ms; `null` means it stays until closed. */
  dismissAfterMs: number | null;
}

export const INFO_DISMISS_MS = 3600;
export const WARNING_DISMISS_MS = 8000;
/** Notices with an action (e.g. "撤销") stay long enough to reach the button. */
export const ACTION_DISMISS_MS = 10000;
export const MAX_NOTICES = 3;

export function dismissDelay(level: NoticeLevel, hasAction: boolean): number | null {
  if (level === "error") return null;
  if (hasAction) return ACTION_DISMISS_MS;
  if (level === "warning") return WARNING_DISMISS_MS;
  return INFO_DISMISS_MS;
}

export function toNotice(input: NotifyInput, id: number): Notice {
  const src: NoticeInput = typeof input === "string" ? { message: input } : input;
  const level = src.level ?? "info";
  return {
    id,
    key: src.key ?? `${level}:${src.message}`,
    level,
    message: src.message,
    action: src.action,
    sticky: Boolean(src.sticky),
    dismissAfterMs: src.durationMs ?? dismissDelay(level, Boolean(src.action)),
  };
}

/**
 * Add a notice to the stack (newest last). The same message replaces its older copy
 * instead of stacking, and when the stack is full the oldest non-error goes first,
 * so an unread error is never pushed out by a confirmation.
 */
export function pushNotice(list: readonly Notice[], notice: Notice, max = MAX_NOTICES): Notice[] {
  const next = list.filter((n) => n.key !== notice.key);
  next.push(notice);
  while (next.length > max) {
    // Errors and sticky notices (an undo) are never pushed out; the stack may grow instead.
    const dropAt = next.findIndex((n) => n.level !== "error" && !n.sticky && n !== notice);
    if (dropAt < 0) break;
    next.splice(dropAt, 1);
  }
  return next;
}

export type DismissReason = "timeout" | "close" | "action";

/** Errors interrupt screen readers; everything else is announced politely. */
export function noticeRole(level: NoticeLevel): "alert" | "status" {
  return level === "error" ? "alert" : "status";
}

/** "保存失败：<reason>" from any thrown value. */
export function errorMessage(prefix: string, err: unknown): string {
  const reason = err instanceof Error ? err.message : String(err);
  return prefix ? `${prefix}：${reason}` : reason;
}
