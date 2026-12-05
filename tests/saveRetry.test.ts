import { describe, expect, test } from "bun:test";
import { decideSaveRetry, saveKey, type FailedSave } from "../src/lib/saveRetry";

const failedA: FailedSave = {
  repoPath: "/repo",
  worktreePath: "/wt/draft-1",
  relPath: "A.md",
  body: "A v3",
  version: 3,
};

describe("decideSaveRetry", () => {
  test("after switching to B.md, retrying A writes A's text to A, not to the open file", () => {
    const d = decideSaveRetry(failedA, {
      currentRepoPath: "/repo",
      savedVersion: 0,
      openKey: saveKey("/wt/draft-1", "B.md"),
      openVersion: 9,
    });
    expect(d).toBe("write-failed-body");
  });

  test("after switching to another draft, still targets the failed draft's file", () => {
    const d = decideSaveRetry(failedA, {
      currentRepoPath: "/repo",
      savedVersion: 0,
      openKey: saveKey("/wt/draft-2", "A.md"),
      openVersion: 12,
    });
    expect(d).toBe("write-failed-body");
  });

  test("never overwrites a newer version that was saved meanwhile", () => {
    const d = decideSaveRetry(failedA, {
      currentRepoPath: "/repo",
      savedVersion: 5,
      openKey: null,
      openVersion: 0,
    });
    expect(d).toBe("skip-newer-saved");
  });

  test("if A is still open with newer unsaved edits, saves those instead of the old text", () => {
    const d = decideSaveRetry(failedA, {
      currentRepoPath: "/repo",
      savedVersion: 0,
      openKey: saveKey("/wt/draft-1", "A.md"),
      openVersion: 4,
    });
    expect(d).toBe("save-open-latest");
  });

  test("does nothing after the knowledge base was switched", () => {
    expect(
      decideSaveRetry(failedA, { currentRepoPath: "/other", savedVersion: 0, openKey: null, openVersion: 0 })
    ).toBe("skip-other-repo");
    expect(decideSaveRetry(failedA, { currentRepoPath: null, savedVersion: 0, openKey: null, openVersion: 0 })).toBe(
      "skip-other-repo"
    );
  });
});
