import { describe, expect, test } from "bun:test";

import { laneStoppedSinceMs } from "./laneMovement";
import type { Pipeline } from "./types";

const at = (hour: number) => new Date(Date.UTC(2026, 8, 1, hour)).toISOString();
const lane = (over: Partial<Pipeline>): Pipeline => ({
  id: "lane", state: "needs_decision", pausedState: null, createdAt: at(0), closedAt: null,
  runs: [{ stageId: "build", attempts: [{ n: 1, state: "needs_decision", startedAt: at(1), completedAt: at(2) }] }],
  ...over,
}) as unknown as Pipeline;

describe("since when a lane has stood stopped", () => {
  test("a parked lane stands since its last movement, and one that never ran since it was created", () => {
    expect(laneStoppedSinceMs(lane({}))).toBe(Date.parse(at(2)));
    expect(laneStoppedSinceMs(lane({ runs: [] }))).toBe(Date.parse(at(0)));
  });

  test("a lane with an unreviewed head stands since the fix that wrote it", () => {
    expect(laneStoppedSinceMs(lane({ state: "needs_review" }))).toBe(Date.parse(at(2)));
  });

  test("a pause begins at pausedAt, and a pause of a parked lane keeps the earlier park", () => {
    expect(laneStoppedSinceMs(lane({ state: "paused", pausedState: "running", pausedAt: at(7) }))).toBe(Date.parse(at(7)));
    expect(laneStoppedSinceMs(lane({ state: "paused", pausedState: "needs_decision", pausedAt: at(7) }))).toBe(Date.parse(at(2)));
    expect(laneStoppedSinceMs(lane({ state: "paused", pausedState: "needs_review", pausedAt: at(7) }))).toBe(Date.parse(at(2)));
    /* A legacy pause with no instant falls back to the lane's own movement. */
    expect(laneStoppedSinceMs(lane({ state: "paused", pausedState: "running" }))).toBe(Date.parse(at(2)));
  });

  test("a lane that moves, closes or is discarded is not stopped", () => {
    for (const state of ["running", "provisioning", "draft", "completed", "closed"] as const) expect(laneStoppedSinceMs(lane({ state }))).toBeNull();
    expect(laneStoppedSinceMs(lane({ closedAt: at(3) }))).toBeNull();
    expect(laneStoppedSinceMs(lane({ hiddenAt: at(3) }))).toBeNull();
  });
});
