import { terminalReviewBudgetSpent } from "./failEdgeBudget";
import { laneStopKind, type LaneStopKind } from "./laneStop";
import { latestAttempt } from "./stageChip";
import type { Pipeline, PipelineStageAttempt } from "./types";

/*
 * Why a lane stopped, as one short reason a person reads in «Needs you»
 * (docs/design/needs-attention.md §5.1). `laneStopKind` names the class; this
 * refines it with what the record itself holds: the provider's cut and its
 * reset time, an agent that never started, a preparation that parked, a stage
 * that reported it did not pass. The engine compares the same kind when it
 * parks a lane that is parked already, so a lane dismissed for one reason asks
 * again for another. Pure and browser-safe.
 */

export type LaneStopCauseKind = Exclude<LaneStopKind, "capacity"> | "limit" | "no-account" | "launch" | "failed";

export interface LaneStopCause {
  kind: LaneStopCauseKind;
  /** The engine a limit, a missing account or a lost sign-in is about. */
  engine: string | null;
  /** When the limit resets, epoch ms, as far as the record says. */
  resetsAtMs: number | null;
}

/** The provider's cut this attempt stands on; one it already acted on is history. */
function providerCut(attempt: PipelineStageAttempt | null) {
  const wait = attempt?.providerWait;
  return wait && !wait.actionAt && !attempt.verdict && !attempt.report ? wait : null;
}

/** `projectBindings.ts` writes the reset of an exhausted binding into its refusal, which is all a stage refused before its launch keeps. */
const REFUSAL_RESET = /\bresetsAt=(\S+)/;

function limitReset(attempt: PipelineStageAttempt | null, engine: string | null, text: string): number | null {
  const cut = providerCut(attempt);
  if (cut?.resetsAt) return cut.resetsAt * 1000;
  const stated = Date.parse(REFUSAL_RESET.exec(text)?.[1] ?? "");
  if (Number.isFinite(stated)) return stated;
  const resets = [...attempt?.usageLimitedAccounts?.filter((entry) => (entry.engine ?? engine) === engine) ?? [], ...attempt?.accountHolds ?? []]
    .flatMap((entry) => (entry.resetsAt ? [entry.resetsAt] : []));
  return resets.length ? Math.min(...resets) * 1000 : null;
}

/** The reason a lane stands stopped on, or null when it stands on none. */
export function laneStopCause(pipeline: Pipeline): LaneStopCause | null {
  const stop = laneStopKind(pipeline);
  if (!stop) return null;
  const attempt = stop.stageId && pipeline.state === "needs_decision" ? latestAttempt(pipeline, stop.stageId) : null;
  const engine = attempt?.effectiveRole?.engine ?? pipeline.stages.find((stage) => stage.id === stop.stageId)?.effectiveRole?.engine ?? null;
  const cause = (kind: LaneStopCauseKind, resetsAtMs: number | null = null): LaneStopCause => ({ kind, engine, resetsAtMs });
  const text = [attempt?.error, pipeline.stateDetail].filter(Boolean).join("\n");
  if (stop.kind === "question") return cause(terminalReviewBudgetSpent(attempt) ? "review" : "question");
  if (stop.kind === "capacity") return /has capacity/.test(text) ? cause("limit", limitReset(attempt, engine, text)) : cause("no-account");
  if (stop.kind !== "other" && stop.kind !== "transport") return cause(stop.kind);
  if (terminalReviewBudgetSpent(attempt)) return cause("review");
  const cut = providerCut(attempt);
  if (cut?.condition.kind === "usage_limit") return cause("limit", limitReset(attempt, engine, text));
  if (cut?.condition.kind === "auth_required") return cause("auth");
  if ((attempt?.verdict ?? attempt?.report?.verdict)?.status === "fail") return cause("failed");
  if (pipeline.provisioningStep?.status === "parked" || pipeline.provisioningJob?.status === "parked") return cause("provisioning");
  /* No transcript was ever found for it: the agent never started. */
  if (attempt && attempt.error && !attempt.agentPath && !attempt.cloud && !attempt.verdict && !attempt.report) return cause("launch");
  return cause(stop.kind);
}
