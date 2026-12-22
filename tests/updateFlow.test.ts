import { expect, test } from "bun:test";
import { updateFollowUp } from "../src/lib/updateFlow";

test("a finished download restarts without asking when the user chose to update", () => {
  expect(updateFollowUp("downloading", { status: "ready" }, true)).toBe("relaunch");
});

test("nothing restarts while the download is still running", () => {
  expect(updateFollowUp("available", { status: "downloading" }, true)).toBeNull();
  expect(updateFollowUp("downloading", { status: "downloading" }, true)).toBeNull();
});

test("a staged update nobody is waiting for only shows a notice, once", () => {
  expect(updateFollowUp("downloading", { status: "ready" }, false)).toBe("ready");
  expect(updateFollowUp("ready", { status: "ready" }, false)).toBeNull();
});

test("a failed download is reported and never restarts", () => {
  expect(updateFollowUp("downloading", { status: "error" }, true)).toBe("download-failed");
  expect(updateFollowUp("checking", { status: "error" }, false)).toBeNull();
});
