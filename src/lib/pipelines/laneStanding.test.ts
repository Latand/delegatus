import { expect, test } from "bun:test";

import { cpuQueueDetail } from "@/lib/runtime/cpuQueueText";

import { laneCpuWait, lanesWait, laneStandingRow, laneWait, stageHeld } from "./laneStanding";
import type { Pipeline } from "./types";

const DONE_AT = "2026-12-03T09:56:00.000Z";
const lane = (state: Pipeline["state"], cursor: string, attempt: string, extra: Partial<Pipeline> = {}): Pipeline => ({
  id: "lane", state, stateDetail: null, cursor: { stageId: "build", state: cursor },
  stages: [{ id: "build", kind: "run", next: null }],
  runs: [{ stageId: "build", attempts: [{ n: 1, state: attempt, completedAt: attempt === "passed" ? DONE_AT : null }] }],
  ...extra,
}) as unknown as Pipeline;
const queued = cpuQueueDetail(2, 7 * 60_000);

test("a lane waits on its publication from the verdict until the commit is published, and never while its agent works", () => {
  expect(laneWait(lane("running", "committing", "passed"))).toEqual({ reason: "publishing", since: DONE_AT });
  expect(laneWait(lane("running", "committing", "committing"))).toEqual({ reason: "publishing", since: null });
  expect(laneWait(lane("running", "running", "running"))).toBeNull();
  /* A passed attempt under a cursor that already moved on is history. */
  expect(laneWait(lane("running", "pending", "passed"))).toBeNull();
  for (const state of ["paused", "needs_decision", "completed", "closed"] as const) expect(laneWait(lane(state, "committing", "passed"))).toBeNull();
});

test("the CPU queue is named over the publication it holds, and a pause over both", () => {
  expect(laneWait(lane("running", "committing", "passed", { stateDetail: queued }))?.reason).toBe("cpu-queue");
  expect(laneCpuWait(lane("running", "committing", "passed", { stateDetail: queued }))).toMatchObject({ position: 2, minutes: 7 });
  expect(laneCpuWait(lane("paused", "committing", "passed", { stateDetail: queued }))).toBeNull();
});

test("a card with several lanes names the one that publishes before the one that queues", () => {
  const publishing = lane("running", "committing", "passed"), queue = lane("running", "committing", "passed", { stateDetail: queued });
  expect(lanesWait([queue, publishing])?.reason).toBe("publishing");
  expect(lanesWait([lane("paused", "committing", "passed"), queue])?.reason).toBe("cpu-queue");
  expect(lanesWait([lane("paused", "committing", "passed")])).toBeNull();
});

test("only a live stage of a paused lane is held", () => {
  for (const state of ["running", "reviewing", "committing"] as const) {
    expect(stageHeld({ state: "paused" }, state)).toBe(true);
    expect(stageHeld({ state: "running" }, state)).toBe(false);
  }
  for (const state of ["passed", "pending", "failed"] as const) expect(stageHeld({ state: "paused" }, state)).toBe(false);
});

test("the standing an open page compares moves with the pause, the step and the wait", () => {
  const read = (pipeline: Pipeline) => JSON.stringify(laneStandingRow(pipeline));
  const working = lane("running", "running", "running");
  const moved = [working, lane("running", "committing", "committing"), lane("running", "committing", "passed"),
    lane("running", "committing", "passed", { stateDetail: queued }), lane("paused", "committing", "passed")].map(read);
  expect(new Set(moved).size).toBe(moved.length);
  /* A write that changes nothing a card draws leaves it alone. */
  expect(read({ ...working, lastPassedCommit: "another" } as Pipeline)).toBe(read(working));
});
