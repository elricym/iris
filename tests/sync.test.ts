import { describe, expect, test } from "bun:test";
import { syncOutcome } from "../src/lib/sync";

describe("syncOutcome", () => {
  test("a failed fetch (returned, not thrown) is a failure with the git reason", () => {
    // Shape returned by gitcli.SyncReadOnlyView when `git fetch` fails.
    const res = syncOutcome({
      failed: true,
      error: "git fetch --prune origin 失败: Could not resolve host: github.com",
      updated: false,
      message: "同步远端失败，正在显示本机上的版本",
    });
    expect(res.kind).toBe("failed");
    expect(res.message).toContain("Could not resolve host");
  });

  test("updates and no-ops", () => {
    expect(syncOutcome({ failed: false, updated: true, message: "已更新至最新 main" })).toEqual({
      kind: "updated",
      message: "已同步：已更新至最新 main",
    });
    expect(syncOutcome({ failed: false, updated: false, message: "" }).kind).toBe("unchanged");
  });
});
