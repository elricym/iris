/**
 * Toast notices with levels. Errors stay until the user closes them and look like
 * errors; warnings stay a little longer; everything else fades out on its own.
 * Purely presentational: a notice never runs anything.
 */

export type NoticeLevel = "info" | "success" | "warning" | "error";

export type Notify = (message: string, level?: NoticeLevel, source?: Notice["source"]) => void;

export interface Notice {
  id: number;
  source?: "save";
  level: NoticeLevel;
  message: string;
  /** Auto-dismiss delay in ms; `null` means it stays until closed. */
  dismissAfterMs: number | null;
}

export const INFO_DISMISS_MS = 3600;
export const WARNING_DISMISS_MS = 8000;
export const MAX_NOTICES = 3;

export function dismissDelay(level: NoticeLevel): number | null {
  if (level === "error") return null;
  if (level === "warning") return WARNING_DISMISS_MS;
  return INFO_DISMISS_MS;
}

export function toNotice(message: string, level: NoticeLevel, id: number): Notice {
  return { id, level, message, dismissAfterMs: dismissDelay(level) };
}

/**
 * Add a notice to the stack (newest last). The same message replaces its older copy
 * instead of stacking, and when the stack is full the oldest non-error goes first,
 * so an unread error is never pushed out by a confirmation.
 */
export function pushNotice(list: readonly Notice[], notice: Notice, max = MAX_NOTICES): Notice[] {
  const next = list.filter((n) => !(n.level === notice.level && n.message === notice.message));
  next.push(notice);
  while (next.length > max) {
    const dropAt = next.findIndex((n) => n.level !== "error" && n !== notice);
    if (dropAt < 0) break;
    next.splice(dropAt, 1);
  }
  return next;
}

/** Errors interrupt screen readers; everything else is announced politely. */
export function noticeRole(level: NoticeLevel): "alert" | "status" {
  return level === "error" ? "alert" : "status";
}
