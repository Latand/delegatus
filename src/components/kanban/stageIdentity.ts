import { ENGINE_MODELS, defaultModelFor, modelDisplayName } from "@/lib/agent/models";
import { edgeRoundsUsed } from "@/lib/pipelines/failEdgeBudget";
import { latestAttempt } from "@/lib/pipelines/stageChip";
import type { Pipeline, PipelineEdgeKind, PipelineStage, PipelineStageAttempt } from "@/lib/pipelines/types";

import { operationalAttempts } from "./pipelineGraph";

/*
 * Who runs a stage, and how hard it thinks (#1743): the one rule every drawn
 * surface reads — the graph node on the card and in the modal, the minimized
 * chip, the modal's nav chip and the pane header.
 *
 * The rule has one shape and two sources. A stage that has launched shows the
 * values its latest own attempt was actually bound to (`attempt.effectiveRole`,
 * account-driven fallbacks included), so an edit made after the launch never
 * rewrites history. A stage that has not launched shows its configuration,
 * marked as configuration so the surface can mute it. When the two differ, the
 * launched values stay on the node and a separate `next` carries what the next
 * attempt would run — the edit is visible without pretending it already ran.
 *
 * Pure: no DOM, no React, no i18n. The components decide how to draw it.
 */

export type IdentitySource = "launched" | "configured";

export interface StageRunValues {
  engine: string;
  /** The raw model id as recorded or configured, or the engine default when blank. */
  model: string;
  /** The catalogue's short label, or the raw id for an uncatalogued model. */
  modelLabel: string;
  /** The raw CLI effort token, "" when none is recorded. */
  effort: string;
}

/** Where a cloud stage ran. */
export interface StagePlaceView {
  provider: "claude" | "codex";
  /** The cloud could not run it, and the same attempt moved to this machine. */
  movedLocal: boolean;
  reason: string | null;
}

export interface StageIdentityView extends StageRunValues {
  /** Where the drawn values came from. */
  source: IdentitySource;
  /** Absent for a stage that only ever ran on this machine. */
  place?: StagePlaceView;
  /** The model is the engine's own default, so a minimized chip may drop it. */
  modelIsDefault: boolean;
  /** Set when the stage's configuration has moved on from what last launched. */
  next: StageRunValues | null;
}

/** An attempt that was bound but never left the queue carries no launched
    truth, and neither does a skip that never started an agent: both keep the
    values of the moment they were recorded, so drawing them would show an
    engine the stage never ran on and hide the one it runs on next. */
const LAUNCHED = (attempt: PipelineStageAttempt) => attempt.state !== "pending"
  && !(attempt.state === "skipped" && !attempt.conversationId && !attempt.agentPath && !attempt.launchId);

function shortLabel(engine: string, model: string): string {
  const catalogue = engine === "claude" || engine === "codex" ? ENGINE_MODELS[engine] : [];
  return catalogue.find((option) => option.id === model)?.shortLabel ?? modelDisplayName(engine, model);
}

/** The values one role binding runs on, the engine default filling a blank model. */
export function valuesOf(role: { engine: string; model: string | null; effort: string | null }): StageRunValues {
  const engine = role.engine;
  const fallback = engine === "claude" || engine === "codex" ? defaultModelFor(engine) : "";
  const model = (role.model ?? "").trim() || fallback;
  return { engine, model, modelLabel: shortLabel(engine, model), effort: (role.effort ?? "").trim() };
}

const sameValues = (a: StageRunValues, b: StageRunValues) =>
  a.engine === b.engine && a.model === b.model && a.effort === b.effort;

const providerOf = (runtime: PipelineStage["runtime"]) => runtime === "claude-cloud" ? "claude" as const : runtime === "codex-cloud" ? "codex" as const : null;

/** Where one attempt ran. A record from before the provider existed reads as Codex. */
export function attemptPlace(attempt: PipelineStageAttempt): StagePlaceView | null {
  if (!attempt.cloud) return null;
  const movedLocal = attempt.executionRuntime === "cloud-then-local" || !!attempt.cloud.fallback;
  return { provider: providerOf(attempt.definition?.runtime) ?? "codex", movedLocal,
    reason: movedLocal ? attempt.cloud.fallback?.reason ?? attempt.cloud.error ?? attempt.error ?? null : null };
}

/**
 * Whether the lane's current stage is running in a provider's cloud right now.
 * The lane must be running and the task must be with the provider (being sent,
 * or polled). A reserved task still waits to be sent; a finished one is only
 * being collected here, even while it is still polled; a submission that failed
 * without a receipt has an unknown outcome; and a stage that moved to this
 * machine is local work. None of those is cloud work.
 */
export function cloudStageRunning(pipeline: Pipeline): boolean {
  if (pipeline.state !== "running" || !pipeline.cursor) return false;
  const attempt = latestAttempt(pipeline, pipeline.cursor.stageId);
  if (!attempt?.cloud || attempt.state !== "running" || attemptPlace(attempt)!.movedLocal) return false;
  const cloud = attempt.cloud;
  /* The engine clears the error when it dispatches, so one on a submitting record is that dispatch's failure. */
  if (cloud.phase === "submitting") return !cloud.submissionRecovery && !cloud.error;
  /* The turn's end is recorded before its diff and final message are collected, and a retry keeps polling. */
  if (cloud.observed && cloud.observed.state !== "pending") return false;
  return cloud.phase === "polling" && !cloud.save?.completed && !cloud.save?.ended;
}

/**
 * What a stage says it runs on. `launched` wins over `configured`, and a
 * configuration that has moved on since the launch becomes `next`.
 */
export function stageIdentity(pipeline: Pipeline, stage: PipelineStage): StageIdentityView {
  const configured = valuesOf(stage.effectiveRole);
  const configuredProvider = providerOf(stage.runtime);
  const configuredPlace = configuredProvider ? { place: { provider: configuredProvider, movedLocal: false, reason: null } } : {};
  const launchedAttempt = operationalAttempts(pipeline, stage.id).filter(LAUNCHED).at(-1) ?? null;
  /* An attempt recorded without the values it was bound to — an older engine
     build, a hand-repaired record — has no launched truth to show, so the
     surface falls back to the configuration AS configuration rather than
     claiming the current settings are what ran. */
  if (!launchedAttempt?.effectiveRole) {
    return { ...configured, source: "configured", ...configuredPlace, modelIsDefault: isDefaultModel(configured), next: null };
  }
  const launched = valuesOf(launchedAttempt.effectiveRole);
  const place = attemptPlace(launchedAttempt);
  return {
    ...launched,
    source: "launched",
    ...(place ? { place } : {}),
    modelIsDefault: isDefaultModel(launched),
    next: sameValues(launched, configured) ? null : configured,
  };
}

function isDefaultModel(values: StageRunValues): boolean {
  const engine = values.engine;
  if (engine !== "claude" && engine !== "codex") return false;
  return values.model === defaultModelFor(engine);
}

/* ── Edge counts ──────────────────────────────────────────────────────────── */

export interface EdgeCount {
  /** Times the edge fired, from the attempts' `activatedBy` provenance. */
  fired: number;
  /** A fail edge's configured budget; null on a pass edge, which has none. */
  max: number | null;
  /** The edge has been travelled at least once, so it is drawn as travelled. */
  travelled: boolean;
  /** A fail edge whose budget is spent: no return is left. */
  exhausted: boolean;
}

/**
 * How often an edge fired and what is left of its budget — the one reading the
 * arrow, the loop chip and the legend all draw. The count is never guessed from
 * attempt totals: it comes from {@link edgeRoundsUsed}, the engine's own rule,
 * so a manual retry of the target (a fresh attempt carrying the same activation)
 * spends no round and adds no number to the arrow.
 */
export function edgeCount(
  pipeline: Pipeline,
  edge: { from: string; to: string; kind: PipelineEdgeKind; maxRounds?: number | null },
): EdgeCount {
  const fired = edgeRoundsUsed(pipeline, edge);
  const max = edge.kind === "fail" ? edge.maxRounds ?? null : null;
  return { fired, max, travelled: fired > 0, exhausted: max !== null && fired >= max };
}

/**
 * Every fail edge that has sent work back INTO a stage, with its count — what a
 * surface that draws a pipeline as rows rather than as a graph (the phone's
 * pipeline screen) puts on the row the work returned to. Same rule, same
 * numbers as the arrow: there is no second counter.
 */
export function returnsInto(pipeline: Pipeline, stageId: string): EdgeCount[] {
  return pipeline.stages
    .filter((source) => source.onFail?.to === stageId)
    .map((source) => edgeCount(pipeline, { from: source.id, to: stageId, kind: "fail", maxRounds: source.onFail?.maxRounds ?? null }))
    .filter((count) => count.travelled);
}
