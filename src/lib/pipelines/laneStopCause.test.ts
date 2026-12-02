import { expect, test } from "bun:test";

import { parkPipelineState } from "./engine";
import { laneStopCause } from "./laneStopCause";
import type { Pipeline, PipelineStageAttempt } from "./types";

/*
 * Why a stopped lane stands, as «Needs you» says it: from the record's own
 * state, so each producer's park lands on one reason, and a lane parked again
 * for another reason asks again after a dismissal.
 */

const at = "2026-10-12T10:00:00.000Z";
const reset = Date.parse("2026-10-12T18:00:00.000Z");

const parked = (attempt: Record<string, unknown> | null, extra: Record<string, unknown> = {}): Pipeline => ({
  id: "lane", task: "Lane", project: "project-a", state: "needs_decision", createdAt: at, stateDetail: null,
  stages: [{ id: "build", kind: "run", effectiveRole: { engine: "codex" } }], cursor: { stageId: "build" },
  runs: [{ stageId: "build", attempts: attempt ? [{ n: 1, state: "needs_decision", startedAt: at, completedAt: at, agentPath: "/t/a.jsonl", effectiveRole: { engine: "codex" }, ...attempt }] : [] }],
  ...extra,
}) as unknown as Pipeline;
const cut = (kind: string, over: Record<string, unknown> = {}) => ({ condition: { kind, scope: null, resetLabel: null, label: kind }, turnTs: 1, resetsAt: reset / 1000, ...over });
const kind = (pipeline: Pipeline) => laneStopCause(pipeline)?.kind;

test("an account limit carries its engine and its reset, from the provider's cut or from the refusal before a launch", () => {
  expect(laneStopCause(parked({ error: "stage cut by codex usage limit: no account capacity returned", providerWait: cut("usage_limit") })))
    .toEqual({ kind: "limit", engine: "codex", resetsAtMs: reset });
  const refusal = `no allowed codex account has capacity for project project-a (allowed codex accounts: one); resetsAt=${new Date(reset).toISOString()}`;
  expect(laneStopCause(parked({ error: refusal, agentPath: null }))).toEqual({ kind: "limit", engine: "codex", resetsAtMs: reset });
  /* Refused before any attempt: the stage names the engine. */
  expect(laneStopCause(parked(null, { stateDetail: refusal }))).toEqual({ kind: "limit", engine: "codex", resetsAtMs: reset });
  expect(laneStopCause(parked({ error: refusal.replace(/resetsAt=.*/, "resetsAt=unknown") }))).toEqual({ kind: "limit", engine: "codex", resetsAtMs: null });
  /* The earliest of the accounts this engine tried; another engine's reset says nothing about it. */
  expect(laneStopCause(parked({ error: "no allowed codex account has capacity for project project-a (x); resetsAt=unknown",
    usageLimitedAccounts: [{ accountId: "a", engine: "claude", resetsAt: 1 }, { accountId: "b", engine: "codex", resetsAt: reset / 1000 + 60 }, { accountId: "c", resetsAt: reset / 1000 }] }))?.resetsAtMs).toBe(reset);
  /* A cut the lane already acted on is history. */
  expect(kind(parked({ error: "something else", providerWait: cut("usage_limit", { actionAt: at }) }))).toBe("other");
});

test("each stop the operator can meet has its own reason, and an unknown one stays unnamed", () => {
  const cases: Array<[string, Pipeline]> = [
    ["review", parked({ error: "x", state: "failed" }, { stateDetail: "fail-edge budget exhausted after 3 round(s) (onExhausted: park): P1" })],
    /* The terminal re-check's park: its words are its own, its activation names the spent budget. */
    ["review", parked({ state: "failed", verdict: { status: "fail", findings: ["P1 — x"] }, activatedBy: { stageId: "fix", attempt: 1, edge: "pass", budgetRecheck: true } }, { stateDetail: "budget spent: 1 findings left (build)" })],
    ["question", parked({ verdict: { status: "needs_decision" } })],
    ["failed", parked({ state: "failed", verdict: { status: "fail", findings: ["P2 — the criterion does not hold"] }, error: "P2 — the criterion does not hold" })],
    ["auth", parked({ error: "target preflight failed", providerWait: cut("auth_required") })],
    ["no-account", parked({ error: "no allowed codex account is available for project project-a (x)", agentPath: null })],
    ["launch", parked({ error: "structured stage ended before its session was discovered", agentPath: null })],
    ["launch", parked({ error: "stage spawn recovery failed", agentPath: null })],
    ["transport", parked({ error: "stage host was lost while its turn was open" })],
    ["provisioning", parked(null, { stateDetail: "worktree could not be created" })],
    ["provisioning", parked({ error: null, agentPath: null }, { provisioningStep: { status: "parked" } })],
    ["publish", parked({ error: "publishing the passed stage: the pre-push hook refused" })],
    ["commit", parked({ error: "committing the passed stage: fatal" })],
    ["unreviewed", parked(null, { state: "needs_review", cursor: null, reviewPending: { stageId: "build" } })],
    ["other", parked({ error: "recorded check verification needs reconciliation" })],
  ];
  for (const [expected, pipeline] of cases) expect([expected, kind(pipeline)]).toEqual([expected, kind(pipeline) === expected ? expected : `got ${kind(pipeline)}`]);
  expect(laneStopCause(parked(null, { state: "running" }))).toBeNull();
});

test("a dismissed lane parked again keeps its dismissal for the same reason and asks again for another", () => {
  const dismissed = () => parked({ error: "publishing the passed stage: the hook refused (attempt 1)" },
    { stateDetail: "publishing the passed stage: the hook refused (attempt 1)", dismissedAt: at, dismissedBy: { kind: "operator" }, dismissedNote: "later" });
  const attemptOf = (lane: Pipeline): PipelineStageAttempt => lane.runs[0]!.attempts[0]!;

  const same = dismissed();
  parkPipelineState(same, "publishing the passed stage: the hook refused (attempt 2)", attemptOf(same));
  expect(same).toMatchObject({ state: "needs_decision", stateDetail: "publishing the passed stage: the hook refused (attempt 2)", dismissedAt: at, dismissedBy: { kind: "operator" }, dismissedNote: "later" });

  const other = dismissed();
  parkPipelineState(other, "stage host was lost while its turn was open", attemptOf(other));
  expect(other.dismissedAt).toBeNull();
  expect(other.dismissedBy).toBeUndefined();

  /* A new stop always asks, whatever the last one was cleared for. */
  const moved = { ...dismissed(), state: "running" } as Pipeline;
  parkPipelineState(moved, "publishing the passed stage: the hook refused (attempt 1)", attemptOf(moved));
  expect(moved).toMatchObject({ state: "needs_decision", dismissedAt: null });
});
