"use client";
import { LaneReadNotice } from "@/components/kanban/FullRecordReader";
import { AgentMemoryCapNote } from "@/components/AgentMemoryCapNote";

import { Check, ChevronLeft, ChevronRight, Loader2, SlidersHorizontal } from "lucide-react";
import { browserPipelinePorts } from "@/components/kanban/pipelinePorts";
import { useLayoutEffect, useRef, useState } from "react";

import { RuntimeControlsView, type RuntimeApplyState, type RuntimeDraft } from "@/components/AgentRuntimeControls";
import { effortTierLabel } from "@/components/builderCopy";
import { EngineRadioGroup, RoleSection, useRoleCatalog } from "@/components/DraftAgentPane";
import { X } from "@/components/icons";
import type { StageSlot } from "@/components/scheme/layout";
import { engineTintOf } from "@/components/utils";
import { isEngineEffort } from "@/lib/agent/efforts";
import { ENGINE_MODELS } from "@/lib/agent/models";
import type { FlowEngine } from "@/lib/flows/types";
import { useLocale } from "@/lib/i18n";
import type { PatchPipelineRequest, Pipeline, PipelineRoleId } from "@/lib/pipelines/types";
import { renderStagePrompt } from "@/lib/pipelines/prompts";
import { StageGlyph } from "@/components/kanban/StageGlyph";
import { stageGlyphMotion } from "@/components/kanban/pipelineGraph";
import { latestAttempt } from "@/lib/pipelines/stageChip";
import { defaultRoleParameterValues } from "@/lib/roles/parameters";

import {
  PIPELINE_ROLE_OPTIONS,
  STAGE_TONES,
  buildStagePrompt,
  optimisticRemoveStage,
  optimisticReorderStage,
  patchPipeline,
  reviewLoopChainValid,
  stageConfigurable,
  stageChipLabel,
  stageChipState,
  stagePaneTitle,
  stagePromptExtra,
  stageReceivesPrevOutput,
} from "./pipelineModel";
import { StageEdgeControls } from "./StageEdgeControls";

const PIPELINE_ROLE_ID_SET: ReadonlySet<string> = new Set(PIPELINE_ROLE_OPTIONS);

/** Trimmed, non-empty param values — matches the server's boundedText gate. */
function sanitizeParams(params: Record<string, string | number>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) out[key] = trimmed;
    } else if (value !== undefined && value !== null) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * A planned pipeline stage as the SAME window a new agent gets (issue #196):
 * the DraftAgentPane recipe — engine chips in the header, the shared
 * RoleSection (role select, params, scaffold preview), the live windows' own
 * RuntimeControlsView (model · effort · apply, exactly as BranchPane mounts
 * it), and the prompt editor at the bottom — just dashed,
 * because no agent is attached yet. Every edit is an `override-stage` PATCH
 * against the draft; server echoes re-seed the controls in place (render-phase
 * adjustment), so the pane never remounts under the operator's cursor. When
 * the stage materializes a node/deck, the layout dissolves this slot and the
 * live chat window takes over the footprint.
 */
/** The record an unstarted stage's override leaves, as far as the client can
    tell: the runtime fields and the role it names, and its first message. The
    role's own defaults are the server's to resolve, so the echo completes them. */
function predictedOverride(pipeline: Pipeline, stageId: string, body: Omit<PatchPipelineRequest, "action" | "stageId">): Pipeline {
  return {
    ...pipeline,
    stages: pipeline.stages.map((stage) => {
      if (stage.id !== stageId) return stage;
      const next = { ...stage, effectiveRole: { ...stage.effectiveRole } };
      if (body.engine !== undefined && body.engine !== null) { next.engine = body.engine; next.effectiveRole.engine = body.engine; }
      if (body.model !== undefined) { next.model = body.model; next.effectiveRole.model = body.model ?? null; }
      if (body.effort !== undefined) { next.effort = body.effort; next.effectiveRole.effort = body.effort ?? null; }
      if (body.role !== undefined) { if (body.role) next.role = body.role; else delete next.role; }
      if (typeof body.prompt === "string") next.prompt = body.prompt;
      return next;
    }),
  };
}

/** `flow`: the pane sits in a parent that scrolls (a draft's configuration on
    the card's sheet, the phone's stage sheet), so it grows with its content
    and its prompt form follows the body instead of covering its last rows. */
export function StagePlaceholderPane({ slot, interactive, flow = false }: { slot: StageSlot; interactive: boolean; flow?: boolean }) {
  const { t } = useLocale();
  const { pipeline, stage } = slot;
  const roles = useRoleCatalog();
  const state = stageChipState(pipeline, stage);
  /* The pane stands in for a conversation that is not open, so it knows of no
     agent at work: its glyph waits for the agent or holds still. */
  const motion = stageGlyphMotion(pipeline, state, latestAttempt(pipeline, stage.id), false, new Map());
  const tone = STAGE_TONES[state];
  const label = stageChipLabel(t, stage);
  /* Role first, then the stage id, then the position (#658) — never the prompt's
     first line, which is the same shared preamble on every stage. */
  const title = stagePaneTitle(t, stage, slot.index, slot.total);
  const review = stage.kind === "review-loop";
  const draft = pipeline.state === "draft";
  /* Only a stage that has never run can be re-configured — the engine snapshots
     a stage's config at its first attempt (same guard as the builder panel). */
  const editable = interactive && stageConfigurable(pipeline, stage.id);

  const effectiveModel = stage.effectiveRole.model ?? "";
  const effectiveEffort = stage.effectiveRole.effort ?? "";
  const [engine, setEngine] = useState<FlowEngine>(stage.effectiveRole.engine);
  /* The stage's runtime draft rides the SAME RuntimeControlsView the live
     conversation windows use (review round 1) — edited here, applied as an
     override-stage PATCH instead of a tmux reconfigure. */
  const [runtime, setRuntime] = useState<RuntimeDraft>({ model: effectiveModel, effort: effectiveEffort, fast: false });
  const [applyState, setApplyState] = useState<RuntimeApplyState>("idle");
  const [roleId, setRoleId] = useState(stage.role?.roleId ?? "");
  const [roleParams, setRoleParams] = useState<Record<string, string | number>>(stage.role?.params ?? {});
  /* The operator edits only the ADDITIONAL prompt — the {{task}}/{{prev.output}}
     wiring is automatic plumbing the card explains in plain words (issue #221 §5). */
  const target = JSON.stringify([pipeline.id, stage.id]);
  const promptRead = !pipeline.omitted;
  const prompt = stage.prompt;
  const [draftPrompt, setDraftPrompt] = useState<{ target: string; revision?: string; base: string; text: string } | null>(null);
  const edit = draftPrompt?.target === target ? draftPrompt : null;
  const extraPrompt = edit?.text ?? (promptRead ? stagePromptExtra(prompt) : "");
  const echoed = promptRead && edit && edit.base !== prompt && edit.text.trim() === stagePromptExtra(prompt);
  if (echoed) setDraftPrompt(null);
  const conflict = promptRead && edit && !echoed && (edit.base !== prompt || edit.revision !== pipeline.boardRevision);
  const pending = useRef<typeof edit>(null);
  useLayoutEffect(() => () => { pending.current = null; }, [target, promptRead, prompt, pipeline.boardRevision]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);

  /* Server echoes (the PATCH round-trips through the poll) re-seed the controls
     in place. Render-phase adjustments — no remount, so an in-progress prompt
     edit survives an unrelated echo: the prompt only adopts the server value
     while the local copy is not dirty. */
  const runtimeSig = `${stage.effectiveRole.engine}:${stage.effectiveRole.model ?? ""}:${stage.effectiveRole.effort ?? ""}`;
  const [seenRuntime, setSeenRuntime] = useState(runtimeSig);
  if (seenRuntime !== runtimeSig) {
    setSeenRuntime(runtimeSig);
    setEngine(stage.effectiveRole.engine);
    setRuntime({ model: effectiveModel, effort: effectiveEffort, fast: false });
  }
  const roleSig = `${stage.role?.roleId ?? ""}:${JSON.stringify(stage.role?.params ?? {})}`;
  const [seenRole, setSeenRole] = useState(roleSig);
  if (seenRole !== roleSig) {
    setSeenRole(roleSig);
    setRoleId(stage.role?.roleId ?? "");
    setRoleParams(stage.role?.params ?? {});
  }
  /* A configuration save is drawn at once on every surface through the
     pipeline overlay, with no control lock; a refusal takes the overlay back,
     which re-seeds the controls above from the stored stage (audit B11). */
  const save = async (body: Omit<PatchPipelineRequest, "action" | "stageId">): Promise<string | null> => {
    setError(null);
    setSaved(false);
    const fail = await patchPipeline(pipeline.id, "override-stage", { stageId: stage.id, ...body }, predictedOverride(pipeline, stage.id, body));
    if (fail) setError(fail);
    else setSaved(true);
    return fail;
  };
  const changeEngine = (next: FlowEngine) => {
    if (next === engine) return;
    /* Switching the engine invalidates the model and can invalidate the effort
       tier; model:null leaves the CLI model unresolved. Keep only the base
       engine tiers, matching resolvePipelineRole for an explicit null model. */
    const keepEffort = Boolean(runtime.effort && isEngineEffort(next, runtime.effort));
    setEngine(next);
    setRuntime((current) => ({ ...current, model: "", effort: keepEffort ? current.effort : "" }));
    void save({ engine: next, model: null, ...(keepEffort ? {} : { effort: null }) });
  };
  const editRuntime = (update: (current: RuntimeDraft) => RuntimeDraft) => {
    setRuntime(update);
    setApplyState("idle");
  };
  /* Apply carries only the fields that differ from the stage's resolved
     runtime, so unchanged values never pin a role default (issue #118 rule). */
  const applyRuntime = async () => {
    if (applyState === "saving") return;
    const body: Omit<PatchPipelineRequest, "action" | "stageId"> = {};
    if (runtime.model.trim() !== effectiveModel) body.model = runtime.model.trim() || null;
    if (runtime.effort !== effectiveEffort) body.effort = runtime.effort || null;
    if (!Object.keys(body).length) {
      setApplyState("applied");
      return;
    }
    setApplyState("saving");
    setError(null);
    const fail = await patchPipeline(pipeline.id, "override-stage", { stageId: stage.id, ...body }, predictedOverride(pipeline, stage.id, body));
    if (fail) {
      setError(fail);
      setApplyState("error");
    } else {
      setApplyState("applied");
    }
  };
  const selectRole = (next: string) => {
    setRoleId(next);
    const selected = roles.find((role) => role.id === next);
    const params = selected ? defaultRoleParameterValues(selected) : {};
    setRoleParams(params);
    /* A role change hands unpinned runtime back to the new role's defaults
       server-side; the echo re-seeds the pickers above. */
    void save({ role: next ? { roleId: next as PipelineRoleId, ...(Object.keys(sanitizeParams(params)).length ? { params: sanitizeParams(params) } : {}) } : null });
  };
  const setParam = (key: string, value: string | number) => {
    const next = { ...roleParams, [key]: value };
    setRoleParams(next);
    if (!roleId) return;
    const params = sanitizeParams(next);
    void save({ role: { roleId: roleId as PipelineRoleId, ...(Object.keys(params).length ? { params } : {}) } });
  };
  const promptDirty = promptRead && extraPrompt.trim() !== stagePromptExtra(prompt);
  const savePrompt = async () => {
    if (!editable || busy || !edit || !promptDirty || conflict || pending.current) return;
    pending.current = edit;
    setError(null);
    setSaved(false);
    // Compare the draft's original wiring and words before taking a digest.
    // The engine compares that digest again under the write lock.
    const read = await browserPipelinePorts.read(pipeline.id);
    if (pending.current !== edit) return;
    const current = read?.pipeline.stages.find(row => row.id === stage.id);
    const digest = read?.stageDigests[stage.id];
    if (!read || read.pipeline.id !== pipeline.id || !current || !digest) {
      setError(t("kanban.draft.failedRead"));
    } else if (current.prompt !== edit.base || (edit.revision && read.revision !== edit.revision)) {
      setError(t("kanban.draft.changed", { theirs: stagePromptExtra(current.prompt) }));
      browserPipelinePorts.refresh();
    } else {
      const fail = await patchPipeline(pipeline.id, "override-stage", {
        stageId: stage.id, expectedStageDigest: digest, prompt: buildStagePrompt(edit.base, edit.text, slot.index),
      });
      if (pending.current !== edit) return;
      if (fail) setError(fail);
      else {
        setDraftPrompt(value => value === edit ? null : value);
        setSaved(true);
      }
    }
    pending.current = null;
  };
  /* Removing this stage must keep the chain startable: a removal that would
     orphan a review loop is disabled (same guard as the builder panel). */
  const canRemove =
    draft && interactive && reviewLoopChainValid(pipeline.stages.filter((item) => item.id !== stage.id).map((item) => item.kind));
  const removeStage = () => {
    setBusy(true);
    /* Optimistic: the slot dissolves immediately; the PATCH echo confirms it,
       a failure restores it (issue #221 §3). */
    void patchPipeline(pipeline.id, "remove-stage", { stageId: stage.id }, optimisticRemoveStage(pipeline, stage.id)).then((fail) => {
      if (fail) setError(fail);
      setBusy(false);
    });
  };
  /* On-canvas reorder (#507): a draft's stage cards carry their own move
     controls so the whole graph is composed in place — no nested form. The
     chain grows left→right, so "earlier"/"later" step the stage one slot along
     that axis. A move is offered only when it keeps the chain startable
     (reviewLoopChainValid: no review-loop ahead of the first run), matching the
     guard the server enforces, and rides the same optimistic echo. */
  const reorderable = draft && interactive && pipeline.stages.length > 1;
  const kinds = pipeline.stages.map((item) => item.kind);
  const orderAfterMove = (toIndex: number) => {
    const next = [...kinds];
    const [moved] = next.splice(slot.index, 1);
    next.splice(toIndex, 0, moved!);
    return next;
  };
  const canMoveTo = (toIndex: number) =>
    reorderable && toIndex >= 0 && toIndex < pipeline.stages.length && toIndex !== slot.index && reviewLoopChainValid(orderAfterMove(toIndex));
  const moveTo = (toIndex: number) => {
    if (busy || !canMoveTo(toIndex)) return;
    setBusy(true);
    setError(null);
    void patchPipeline(pipeline.id, "reorder-stage", { stageId: stage.id, toIndex }, optimisticReorderStage(pipeline, stage.id, toIndex)).then((fail) => {
      if (fail) setError(fail);
      setBusy(false);
    });
  };

  const tint = engineTintOf(engine);
  const active = state !== "pending" && state !== "skipped";
  const hint = review
    ? t("pipelineSlot.reviewHint")
    : state === "running" || state === "reviewing" || state === "committing"
      ? t("pipelineSlot.starting", { role: label })
      : t("pipelineSlot.waiting", { role: label });
  const observedModelLabel = (ENGINE_MODELS[engine].find((option) => option.id === effectiveModel)?.label ?? effectiveModel) || t("draft.modelDefault");
  const observedEffort = effectiveEffort ? effortTierLabel(t, effectiveEffort) : t("groupOverride.effortDefault");
  const runtimePending = runtime.model !== effectiveModel || runtime.effort !== effectiveEffort;
  const previewPreviousOutput = "[The previous stage output will be inserted here]";
  const promptPreview = pipeline.omitted ? null : renderStagePrompt(pipeline, stage, stage.effectiveRole, previewPreviousOutput);

  return (
    <section
      data-pan-ignore
      data-pipeline-stage-card={`${pipeline.id}::${stage.id}`}
      data-pipeline-stage-state={state}
      aria-label={t("pipelineSlot.paneAria", { title })}
      className={`relative flex min-w-0 flex-col overflow-hidden rounded-control border-2 border-dashed bg-card shadow-1 ${flow ? "flex-none" : "h-full min-h-0 flex-1"}`}
      style={{ borderColor: active ? tone.color : "var(--border-strong)" }}
    >
      <span aria-hidden className="h-1 w-full shrink-0 opacity-60" style={{ backgroundColor: tint.color }} />
      {/* A header wider than the pane (a longer kind word, finger-sized
          controls) wraps its controls to a second line inside the pane; the
          title keeps a few words before they do. The controls wrap together,
          so no line holds a lone ×. */}
      <header className="flex min-h-10 shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-2.5 py-1" style={{ backgroundColor: tint.soft }}>
        <StageGlyph
          state={state}
          model={{ engine: stage.effectiveRole.engine, model: effectiveModel }}
          motion={motion}
          fallback="tone"
          named
          badge={false}
          title={t(`pipelineChipState.${state}`)}
        />
        {configOpen ? (
          <EngineRadioGroup engine={engine as "claude" | "codex"} disabled={!editable || busy} onChange={(next) => changeEngine(next as FlowEngine)} />
        ) : (
          <span className="shrink-0 rounded-full border border-border bg-card/70 px-1.5 py-0.5 text-caption font-bold capitalize text-muted">
            {engine}
          </span>
        )}
        <span className="min-w-16 flex-1 truncate text-ui font-semibold text-muted" title={title}>
          {title}
        </span>
        <span className="shrink-0 rounded-full border border-border bg-card/70 px-1.5 py-0.5 text-caption font-bold uppercase tracking-wide text-muted">
          {review ? `⟳ ${t("groupOverride.reviewKind")}` : t("groupOverride.runKind")}
        </span>
        {reorderable || interactive || canRemove ? (
          <span className="flex shrink-0 items-center gap-1.5" data-stage-pane-controls="">
            {reorderable ? (
              <span className="flex shrink-0 items-center gap-0.5" role="group" aria-label={t("groupOverride.stagesHeading")}>
                <button
                  type="button"
                  data-stage-move="earlier"
                  className="inline-flex h-7 w-7 items-center justify-center rounded-control border border-border bg-card/80 text-muted hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-30"
                  aria-label={t("pipelineSlot.moveEarlier", { role: label })}
                  disabled={busy || !canMoveTo(slot.index - 1)}
                  onClick={() => moveTo(slot.index - 1)}
                >
                  <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
                </button>
                <button
                  type="button"
                  data-stage-move="later"
                  className="inline-flex h-7 w-7 items-center justify-center rounded-control border border-border bg-card/80 text-muted hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-30"
                  aria-label={t("pipelineSlot.moveLater", { role: label })}
                  disabled={busy || !canMoveTo(slot.index + 1)}
                  onClick={() => moveTo(slot.index + 1)}
                >
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden />
                </button>
              </span>
            ) : null}
            {interactive ? (
              <button
                type="button"
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control border border-border bg-card/80 text-muted hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                aria-label={t("groupOverride.applyStage")}
                aria-expanded={configOpen}
                onClick={() => setConfigOpen((value) => !value)}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden />
              </button>
            ) : null}
            {canRemove ? (
              <button
                className="inline-flex shrink-0 items-center justify-center rounded-control border border-border bg-canvas px-1.5 py-0.5 text-muted hover:border-danger/40 hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-40"
                aria-label={t("groupOverride.removeStage")}
                title={t("groupOverride.removeStage")}
                disabled={busy}
                onClick={removeStage}
              >
                <X className="h-3 w-3" aria-hidden />
              </button>
            ) : null}
          </span>
        ) : null}
      </header>
      <AgentMemoryCapNote cap={slot.attempt?.memoryCap} />

      {interactive && configOpen ? (
        <RoleSection
          idPrefix={slot.key}
          roles={roles}
          roleId={roleId}
          roleParams={roleParams}
          disabled={!editable || busy}
          allowedRoleIds={PIPELINE_ROLE_ID_SET}
          compactPreview
          onSelectRole={selectRole}
          onSetParam={setParam}
        />
      ) : null}

      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-sunken px-2.5 py-1.5">
        <span className="shrink-0 text-caption font-semibold text-muted">{t("draft.reasoning")}</span>
        {interactive && configOpen ? (
          <>
            <RuntimeControlsView
              account={stage.account ?? ""}
              project={pipeline.project}
              engine={engine as "claude" | "codex"}
              draft={runtime}
              state={applyState}
              error={error ?? ""}
              observedModelLabel={observedModelLabel}
              observedEffort={observedEffort}
              draftPending={runtimePending}
              showSpeed={false}
              withDefaults
              disabled={!editable || busy}
              onEdit={editRuntime}
              onApply={() => void applyRuntime()}
            />
            {busy ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted" aria-hidden />
            ) : saved ? (
              <Check className="h-3.5 w-3.5 shrink-0 text-success" role="img" aria-label={t("pipelineSlot.saved")} />
            ) : null}
          </>
        ) : (
          <span className="min-w-0 truncate text-label font-semibold text-muted">
            {observedModelLabel}
            {effectiveEffort ? ` · ${effortTierLabel(t, effectiveEffort)}` : ""}
          </span>
        )}
      </div>
      {configOpen && error ? (
        <div className="shrink-0 px-2.5 py-1 text-label font-semibold text-danger" role="alert">
          {error}
        </div>
      ) : null}
      {interactive && configOpen && !editable ? (
        <div className="shrink-0 px-2.5 py-1 text-label font-semibold text-muted">{t("pipelineSlot.frozen")}</div>
      ) : null}
      {interactive && configOpen && pipeline.stages.length > 1 ? (
        <StageEdgeControls pipeline={pipeline} stage={stage} disabled={busy} />
      ) : null}

      {/* The placeholder body is self-contained — no nested scrollbar (#507 AC):
          the prompt renders as a bounded PREVIEW (clamped), and the card clips
          rather than scrolls. The full prompt stays editable in the config
          textarea below, so nothing is lost. */}
      <div className={`flex flex-col px-4 py-3 ${flow ? "" : "min-h-0 flex-1 overflow-hidden"}`} data-stage-pane-body="">
        <div className="mb-3 flex items-center justify-between gap-2">
          <span className="rounded-full px-3 py-1 text-body font-bold" style={{ backgroundColor: tone.soft, color: tone.color }}>
            {t(`pipelineChipState.${state}`)}
          </span>
          <span className="truncate text-label font-semibold text-muted">
            {observedModelLabel}{effectiveEffort ? ` · ${effortTierLabel(t, effectiveEffort)}` : ""}
          </span>
        </div>
        <div className="ml-auto max-w-[88%] min-h-0 overflow-hidden rounded-[14px] rounded-br-[4px] bg-accent/10 px-3 py-2.5 text-ui leading-5 text-primary shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_18%,transparent)]">
          <p className="mb-1 text-caption font-bold uppercase tracking-wide text-accent">{t("pipelineSlot.promptLabel")}</p>
          {promptPreview === null ? <LaneReadNotice id={pipeline.id} /> : <p className="line-clamp-[12] whitespace-pre-wrap break-words">{promptPreview}</p>}
        </div>
        <div className="mt-auto pt-3 text-center text-ui leading-5 text-muted">{hint}</div>
      </div>

      {interactive && configOpen ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            savePrompt();
          }}
          className="flex shrink-0 flex-col gap-1 border-t border-border bg-card px-2.5 py-2"
          aria-label={t("pipelineSlot.promptAria")}
        >
          {/* The wiring is automatic — say so in plain words instead of exposing
              {{task}}/{{prev.output}} plumbing (issue #221 §5). A review loop
              already explains itself in the pane body. */}
          {!review && promptRead ? (
            <span className="text-caption font-semibold text-secondary">
              {t(
                slot.index > 0 && stageReceivesPrevOutput(prompt)
                  ? "pipelineSlot.wiringPrev"
                  : "pipelineSlot.wiringTask",
              )}
            </span>
          ) : null}
          <label className="text-caption font-semibold text-muted" htmlFor={`slot-prompt-${slot.key}`}>
            {t("pipelineSlot.promptLabel")}
          </label>
          <textarea
            id={`slot-prompt-${slot.key}`}
            value={extraPrompt}
            disabled={!editable || busy || !promptRead}
            onChange={(event) => {
              const text = event.target.value;
              setDraftPrompt(text === stagePromptExtra(prompt) ? null : { target, revision: edit ? edit.revision : pipeline.boardRevision, base: edit?.base ?? prompt, text });
            }}
            onBlur={savePrompt}
            placeholder={t(promptRead ? "pipelineSlot.noPrompt" : "common.loadingCap")}
            className="min-h-[52px] w-full resize-y rounded-control border border-border bg-canvas px-2 py-1.5 text-ui text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60"
          />
          {conflict ? <p role="alert" className="text-label text-danger">{t("kanban.draft.changed", { theirs: stagePromptExtra(prompt) })}</p> : null}
          {promptDirty && !conflict ? (
            <div className="flex items-center justify-end">
              <button
                type="submit"
                disabled={!editable || busy}
                className="inline-flex h-7 items-center gap-1 rounded-control border border-brand bg-brand px-2.5 text-label font-bold text-on-brand hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:opacity-40"
              >
                {t("pipelineSlot.savePrompt")}
              </button>
            </div>
          ) : null}
        </form>
      ) : null}
    </section>
  );
}
