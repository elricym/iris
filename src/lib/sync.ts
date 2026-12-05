import type { SyncResult } from "../mygo";

/**
 * What to tell the person after a sync (review finding 8). The backend reports a failed
 * fetch as a successful call with `failed` set, so the UI must look at the result, not only
 * at thrown errors.
 */
export type SyncOutcome =
  | { kind: "failed"; message: string }
  | { kind: "updated"; message: string }
  | { kind: "unchanged"; message: string };

export function syncOutcome(result: Pick<SyncResult, "failed" | "error" | "updated" | "message">): SyncOutcome {
  if (result.failed) {
    const reason = (result.error ?? "").trim();
    return { kind: "failed", message: reason ? `同步失败：${reason}` : result.message || "同步失败" };
  }
  if (result.updated) return { kind: "updated", message: `已同步：${result.message}` };
  return { kind: "unchanged", message: result.message || "已是最新版本" };
}
