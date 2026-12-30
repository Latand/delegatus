import { CURATION_TURN_LIMIT_MS } from "../roleTypes";
import type { CuratorPass } from "./store";

export const LAUNCH_GRACE_MS = 15 * 60_000;
/** Why a launch has not become a running curator yet. */
export type LaunchWait = "memoryOff" | "wakesOff" | "curatorOff" | "update" | "deployment"
  | "busy" | "error" | "no-answer" | "unproven" | "unreadable";
const WAIT_TEXT: Record<LaunchWait, string> = {
  memoryOff: "waits while role memory is off", wakesOff: "waits while seat wakes are off", curatorOff: "waits while the curator is off",
  update: "waits for the automatic update to finish", deployment: "waits for the running deployment to finish",
  busy: "the state store is busy, the launch is retried", error: "the launch request broke off, its result is being checked",
  "no-answer": "the launch request has not answered yet", unproven: "the launch was accepted, but its process is not confirmed",
  unreadable: "the launch records cannot be read, so a second launch is held back",
};
const FAILURE_TEXT: Record<string, string> = {
  "launch-failed": "the launch deadline passed and no agent was started", "launch-preparation": "the launch could not be prepared, no agent was started",
  "launch-refused": "the launch was refused", "no-account": "no account is available", "no-repository": "no repository is available",
  "rules-unread": "the turn ended and no read of the rules had succeeded",
  "host-died": "the agent process stopped before finishing", "turn-error": "the agent turn failed",
};

const LEFT_TEXT: Record<NonNullable<CuratorPass["partialReason"]>, string> = {
  "timed-out": "the time limit ended the turn", interrupted: "the turn was interrupted", incomplete: "the turn ended early",
  "sweep-batch": "one archive batch is done, the next follows",
};
const failureText = (failure: string) => FAILURE_TEXT[failure] ?? failure;
function endedReason(pass: CuratorPass): string | null {
  if (pass.state === "partial" && pass.outcome) {
    const cause = pass.failure ? failureText(pass.failure) : pass.partialReason ? LEFT_TEXT[pass.partialReason] : "work is left";
    const total = new Set([...(pass.evidence?.assigned ?? []), ...Object.keys(pass.evidence?.editing ?? {}), ...(pass.unfinished ?? [])]);
    return pass.unfinished?.length ? `${cause}; ${pass.unfinished.length} of ${total.size} scopes left` : cause;
  }
  return pass.state === "failed" && pass.failure ? failureText(pass.failure) : null;
}

/** "starting" ends at the launch deadline; from then until evidence settles
 * the pass, its result is unknown and it keeps the machine's claim. */
export function launchState(pass: CuratorPass, now: number): { state: "starting" | "unknown"; wait: LaunchWait | null; deadlineAt: string } | null {
  if (pass.state !== "claimed" && pass.state !== "launching") return null;
  const deadline = pass.launchedAt ? Date.parse(pass.launchedAt) + LAUNCH_GRACE_MS : Date.parse(pass.claimedAt) + CURATION_TURN_LIMIT_MS;
  const state = now >= deadline || pass.launchWait === "unreadable" ? "unknown" : "starting";
  const wait = pass.launchWait ?? (state === "unknown" && pass.conversationId ? "unproven" : null);
  return { state, wait, deadlineAt: new Date(deadline).toISOString() };
}

/** One plain sentence for the tool answer; null when there is nothing to explain. */
export function passReason(pass: CuratorPass, now: number): string | null {
  const launch = launchState(pass, now);
  const text = launch
    ? `${launch.state === "starting" ? "still starting" : "launch result unknown"}${launch.wait ? `: ${WAIT_TEXT[launch.wait]}` : ""}`
    : endedReason(pass);
  return text && pass.launchDetail ? `${text} (${pass.launchDetail})` : text;
}
