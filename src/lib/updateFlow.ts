import type { State as UpdateState } from "../mygo";

/**
 * What the app does after an updater state change.
 * - `relaunch`: the user already chose to update, so restart without asking again.
 * - `ready`: an update is staged but nobody is waiting for it; only tell the user.
 * - `download-failed`: report it, and drop the pending restart.
 */
export type UpdateFollowUp = "relaunch" | "ready" | "download-failed" | null;

export function updateFollowUp(
  prev: string | null,
  next: Pick<UpdateState, "status">,
  relaunchRequested: boolean
): UpdateFollowUp {
  if (next.status === "ready") {
    if (relaunchRequested) return "relaunch";
    return prev === "downloading" ? "ready" : null;
  }
  if (next.status === "error" && prev === "downloading") return "download-failed";
  return null;
}
