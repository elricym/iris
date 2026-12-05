import { describe, expect, test } from "bun:test";
import type { DraftCleanupCheck } from "../src/mygo";
import { currentCleanupCheck, requestCleanupCheck, type CleanupCheckState } from "../src/lib/cleanupCheck";

const safe: DraftCleanupCheck = { safe: true, merged: true, uncommittedCount: 0, reason: "" };
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("cleanup dialog check (round-3 regression: button stayed disabled on first open)", () => {
  // Top bar 「清理草稿…」 and the merge tab's 「清理草稿…」 both just open the dialog for a draft;
  // opening must request the check right away, and a safe result enables the button.
  for (const entry of ["top bar", "right panel"]) {
    test(`opening from the ${entry} requests the check and a safe result enables 清理`, async () => {
      const calls: string[] = [];
      let state: CleanupCheckState | null = null;
      requestCleanupCheck(
        "/repo",
        "task-1",
        async (repoPath, taskId) => {
          calls.push(`${repoPath}::${taskId}`);
          return safe;
        },
        (s) => (state = s)
      );
      expect(calls).toEqual(["/repo::task-1"]);
      expect(currentCleanupCheck(state, "/repo", "task-1")?.result).toBeUndefined(); // still checking
      await tick();
      expect(currentCleanupCheck(state, "/repo", "task-1")?.result?.safe).toBe(true);
    });
  }

  test("a result for a closed dialog, another draft or another repo is never used", async () => {
    let state: CleanupCheckState | null = null;
    let resolve!: (r: DraftCleanupCheck) => void;
    const cancel = requestCleanupCheck("/repo", "task-1", () => new Promise((r) => (resolve = r)), (s) => (state = s));
    cancel(); // dialog closed / target changed before the answer came
    resolve(safe);
    await tick();
    expect(state!.result).toBeUndefined();
    const other = { repoPath: "/repo", taskId: "task-1", result: safe };
    expect(currentCleanupCheck(other, "/repo", "task-2")).toBeNull();
    expect(currentCleanupCheck(other, "/other", "task-1")).toBeNull();
  });

  test("a failed check is shown as an error (button stays disabled)", async () => {
    let state: CleanupCheckState | null = null;
    requestCleanupCheck("/repo", "task-1", () => Promise.reject(new Error("git 失败")), (s) => (state = s));
    await tick();
    expect(state!.error).toBe("git 失败");
    expect(state!.result).toBeUndefined();
  });
});
