import { expect, test } from "bun:test";

import { captionTargetForRequest, requestMovesNoView } from "./projectBoundary";
import type { AttentionRequestV1 } from "./types";

const frame = (project: string) => ({ project, rect: { x: 0, y: 0, w: 1, h: 1 }, boardRevision: null });
const ask = (overrides: Partial<AttentionRequestV1> = {}): Pick<AttentionRequestV1, "origin" | "state" | "frameAtCreation" | "target"> => ({
  origin: "root-agent",
  state: "accepted",
  frameAtCreation: frame("repo-a"),
  target: { kind: "conversation", path: "/tmp/a.jsonl" },
  ...overrides,
});

test("an agent's request moves no view, whatever state its record is in", () => {
  for (const state of ["pending", "offered", "accepted", "following"] as const) {
    expect(requestMovesNoView(ask({ state }))).toBe(true);
  }
});

test("the operator's own command is never held back", () => {
  expect(requestMovesNoView(ask({ origin: "operator" }))).toBe(false);
});

test("the notification's click names the card, or the project when no card shows the target", () => {
  expect(captionTargetForRequest(ask())).toEqual({ kind: "conversation", path: "/tmp/a.jsonl" });
  expect(captionTargetForRequest(ask({ target: { kind: "pipeline", pipelineId: "p1" } }))).toEqual({ kind: "lane", pipelineId: "p1", project: "repo-a" });
  expect(captionTargetForRequest(ask({ target: { kind: "stage", pipelineId: "p1", stageId: "s1" } }))).toEqual({ kind: "lane", pipelineId: "p1", project: "repo-a" });
  expect(captionTargetForRequest(ask({ target: { kind: "task", taskId: "t1" } }))).toEqual({ kind: "project", project: "repo-a" });
  expect(captionTargetForRequest(ask({ target: { kind: "region", project: "repo-a", rect: { x: 0, y: 0, w: 1, h: 1 } } }))).toEqual({ kind: "project", project: "repo-a" });
});
