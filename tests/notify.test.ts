import { describe, expect, test } from "bun:test";
import {
  ACTION_DISMISS_MS,
  dismissNotice,
  INFO_DISMISS_MS,
  WARNING_DISMISS_MS,
  errorMessage,
  noticeRole,
  pushNotice,
  toNotice,
} from "../src/lib/notify";

describe("toNotice", () => {
  test("a plain string is an info notice that fades out", () => {
    expect(toNotice("已保存", 1)).toEqual({
      id: 1,
      key: "info:已保存",
      level: "info",
      message: "已保存",
      action: undefined,
      sticky: false,
      onExpire: undefined,
      dismissAfterMs: INFO_DISMISS_MS,
    });
  });

  test("errors stay until closed, even with an action", () => {
    const retry = { label: "重试", run: () => {} };
    expect(toNotice({ level: "error", message: "保存失败" }, 2).dismissAfterMs).toBeNull();
    expect(toNotice({ level: "error", message: "同步失败", action: retry }, 3).dismissAfterMs).toBeNull();
  });

  test("warnings and notices with an action stay longer", () => {
    expect(toNotice({ level: "warning", message: "注意" }, 4).dismissAfterMs).toBe(WARNING_DISMISS_MS);
    const undo = { label: "撤销", run: () => {} };
    expect(toNotice({ level: "success", message: "已放弃草稿", action: undo }, 5).dismissAfterMs).toBe(ACTION_DISMISS_MS);
  });
});

describe("pushNotice", () => {
  test("keeps newest last and caps the stack", () => {
    let list = [toNotice("a", 1), toNotice("b", 2), toNotice("c", 3)];
    list = pushNotice(list, toNotice("d", 4));
    expect(list.map((n) => n.message)).toEqual(["b", "c", "d"]);
  });

  test("an unread error is not pushed out by confirmations", () => {
    let list = [toNotice({ level: "error", message: "合并失败" }, 1)];
    for (let i = 2; i <= 5; i++) list = pushNotice(list, toNotice(`ok ${i}`, i));
    expect(list[0]!.message).toBe("合并失败");
    expect(list).toHaveLength(3);
  });

  test("the same message replaces its older copy", () => {
    let list = [toNotice("已同步", 1), toNotice("b", 2)];
    list = pushNotice(list, toNotice("已同步", 3));
    expect(list.map((n) => n.id)).toEqual([2, 3]);
  });
});

describe("helpers", () => {
  test("errors use role=alert, the rest role=status", () => {
    expect(noticeRole("error")).toBe("alert");
    expect(noticeRole("success")).toBe("status");
  });

  test("errorMessage formats thrown values", () => {
    expect(errorMessage("保存失败", new Error("磁盘已满"))).toBe("保存失败：磁盘已满");
    expect(errorMessage("", "boom")).toBe("boom");
  });
});

describe("undo notices (review finding 3)", () => {
  const undo = (id: number, key: string) =>
    toNotice({ level: "success", message: "已放弃草稿「周报」", key, sticky: true, durationMs: 10000, action: { label: "撤销", run: () => {} } }, id);

  test("a sticky undo is never pushed out by newer notices", () => {
    let list = [undo(1, "discard:/repo::t1")];
    for (let i = 2; i <= 8; i++) list = pushNotice(list, toNotice(`ok ${i}`, i));
    expect(list.some((n) => n.id === 1)).toBe(true);
  });

  test("two drafts with the same title keep two separate undos", () => {
    let list = [undo(1, "discard:/repo::t1")];
    list = pushNotice(list, undo(2, "discard:/repo::t2"));
    expect(list.map((n) => n.id)).toEqual([1, 2]);
  });

  test("onExpire runs on timeout or close, not when the action was used or it was removed", () => {
    let expired = 0;
    const n = toNotice({ message: "x", onExpire: () => expired++ }, 1);
    for (const reason of ["timeout", "close"] as const) dismissNotice([n], 1, reason).expire?.();
    for (const reason of ["action", "removed"] as const) dismissNotice([n], 1, reason).expire?.();
    expect(expired).toBe(2);
    expect(dismissNotice([n], 1, "action").list).toEqual([]);
  });
});
