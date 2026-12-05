import { describe, expect, test } from "bun:test";
import { dismissDelay, MAX_NOTICES, noticeRole, pushNotice, toNotice } from "../src/lib/notify";

describe("notify", () => {
  test("errors stay until closed, warnings stay longer than info", () => {
    expect(dismissDelay("error")).toBeNull();
    expect(dismissDelay("warning")!).toBeGreaterThan(dismissDelay("info")!);
    expect(dismissDelay("success")).toBe(dismissDelay("info"));
  });

  test("errors are announced as alerts", () => {
    expect(noticeRole("error")).toBe("alert");
    expect(noticeRole("info")).toBe("status");
  });

  test("the same message replaces its older copy", () => {
    let list = pushNotice([], toNotice("已保存", "success", 1));
    list = pushNotice(list, toNotice("已保存", "success", 2));
    expect(list.map((n) => n.id)).toEqual([2]);
  });

  test("a full stack drops the oldest non-error first", () => {
    let list = pushNotice([], toNotice("保存失败", "error", 1));
    for (let i = 2; i <= MAX_NOTICES + 1; i++) list = pushNotice(list, toNotice(`第 ${i} 条`, "info", i));
    expect(list).toHaveLength(MAX_NOTICES);
    expect(list[0]!.level).toBe("error");
    expect(list.at(-1)!.id).toBe(MAX_NOTICES + 1);
  });
});
