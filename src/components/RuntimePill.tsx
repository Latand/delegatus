"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Check, ChevronLeft, ChevronRight, Loader2, X } from "@/components/icons";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useOverlayEscape } from "@/hooks/useOverlayEscape";
import { Z } from "@/components/layers";
import { type AccountLimits, useAccountName, useEngineAccounts } from "@/hooks/useEngineAccounts";
import { usePipelineRecord } from "@/hooks/useFiles";
import { accountIdFromPath } from "@/lib/accounts/badge";
import { conversationIdentity } from "@/lib/accounts/identity";
import {
  isQuietReconfigureFailure, onAccountChoiceRequest, pickApplying, readPickedAccount, requestAccountChoice, setPickedAccount, useIntendedAccount,
} from "@/lib/accounts/intendedAccount";
import { acceptsEffort, effortAfterPersistent, effortScale, PERSISTENT_EFFORT, registerCopilotEffortScales } from "@/lib/agent/efforts";
import { ENGINE_MODELS, listedModels, modelDisplayName } from "@/lib/agent/models";
import type { AgentModelOption } from "@/lib/agent/models";
import type { CopilotModelEntry } from "@/lib/agent/copilotModels";
import { requestFilesRefresh } from "@/lib/filesEvents";
import { useLocale, type TFunction } from "@/lib/i18n";
import type { RuntimeSettingsCapability } from "@/lib/runtime/contracts";
import type { FileEntry, RateLimitState } from "@/lib/types";

import { accountWeeklyLeft, WeeklyColumn, weeklyLeftAria, weeklyLeftHint, type WeeklyLeft } from "./accountWeekly";
import type { StripSurface } from "./agentCapabilities";
import type { SendMenuAction } from "./ComposerBar";
import { speedRefusalText, ULTRA_TIER, ultraRowOf, useCodexTierOffer, usePersistentOffer, type UltraRow } from "./codexTierOffer";
import { reasoningTierLabel } from "./reasoningTier";
import { EffortScale } from "./EffortPills";
import { EngineMark } from "./EngineMark";
import { browserPipelinePorts } from "./kanban/pipelinePorts";
import type { RuntimeSession } from "./runtime/runtimeModel";
import { stagePipelineId, stageRunOf, stageSwitchRequest, switchFailureText, switchOpen, switchRefusalText, turnEndChangeOf, type StageRun } from "./stageRuntimeSwitch";
import { pushTaskToast } from "./tasks/taskToast";
import { engineTintOf } from "./utils";
import {
  adoptRuntimeProfile,
  defaults,
  effectiveProfile,
  launchedModelId,
  modelHoldMessage,
  observedModelId,
  phaseKey,
  phaseOperationKey,
  phaseRollbackKey,
  profileKey,
  readDraft,
  readProfile,
  readResumeDraft,
  storageKey,
  unlistedModelName,
  writeProfile,
  draftWithEffort,
  dropResumeSelection,
  dropStoredSelection,
  resumeSelectionApplied,
  writeResumeProfile,
  type RuntimeDraft,
  type RuntimeProfile,
} from "./runtimeProfile";

/** The three conversation surfaces the pill mounts on; every other surface hides
    the runtime control (capability matrix), so the pill never reaches them. */
type PillSurface = "structured" | "resume" | "live-root";

type ApplyState = "idle" | "saving" | "pending" | "confirming" | "applied" | "error";

interface BrowserProfileRollback {
  operationId: string | null;
  supersededOperationId: string | null;
  runtimeRevision: number | null;
  draft: RuntimeDraft;
  profile: RuntimeProfile | null;
}

function readBrowserProfileRollback(file: FileEntry): BrowserProfileRollback | null {
  try {
    const value = JSON.parse(localStorage.getItem(phaseRollbackKey(file)) ?? "null") as Partial<BrowserProfileRollback> | null;
    const draft = value?.draft;
    if (!draft || typeof draft.model !== "string" || typeof draft.effort !== "string" || typeof draft.fast !== "boolean") return null;
    const profile = value?.profile;
    if (profile !== null && (typeof profile !== "object" || Array.isArray(profile))) return null;
    const runtimeRevision = value?.runtimeRevision;
    return {
      operationId: typeof value?.operationId === "string" ? value.operationId : null,
      supersededOperationId: typeof value?.supersededOperationId === "string" ? value.supersededOperationId : null,
      runtimeRevision: Number.isSafeInteger(runtimeRevision) && runtimeRevision! >= 0 ? runtimeRevision! : null,
      draft,
      profile: profile ?? null,
    };
  } catch {
    return null;
  }
}

function writeBrowserProfileRollback(file: FileEntry, rollback: BrowserProfileRollback): void {
  try { localStorage.setItem(phaseRollbackKey(file), JSON.stringify(rollback)); } catch { /* best-effort browser recovery */ }
}

/** A speed row's choice: Standard, Fast (the priority tier) or Ultra (ultrafast). */
export type SpeedTier = "default" | "priority" | typeof ULTRA_TIER;

/** The speed a draft runs at: `fast` splits standard from the rest, and the tier
    names which of the rest (a plain `fast` is priority). */
export function speedTierOf(draft: RuntimeDraft): string {
  if (!draft.fast) return "default";
  const tier = draft.serviceTier ?? null;
  return tier && tier !== "default" && tier !== "standard" ? tier : "priority";
}

/** The draft fields a speed choice sets: the tier is named only where `fast` cannot say it. */
export function speedPatch(tier: SpeedTier): Pick<RuntimeDraft, "fast" | "serviceTier"> {
  return { fast: tier !== "default", serviceTier: tier === ULTRA_TIER ? ULTRA_TIER : null };
}

function modelShortLabel(engine: "claude" | "codex" | "copilot" | "antigravity", modelId: string): string {
  return ENGINE_MODELS[engine].find((m) => m.id === modelId)?.shortLabel ?? modelId;
}

function modelLabel(engine: "claude" | "codex" | "copilot" | "antigravity", modelId: string): string {
  return ENGINE_MODELS[engine].find((m) => m.id === modelId)?.label ?? modelId;
}

/**
 * The compact model/reasoning pill in the composer's quiet bottom row (issue
 * #390). One face — `⚡ 5.6-Sol · Light ▾` — opens a Codex-desktop-style popover
 * (desktop) or a stacked bottom sheet (390px). Every selection auto-applies:
 * structured persists the per-conversation profile that rides the next send,
 * resume persists the on-resume profile, and a live host runs the
 * reconfigure lifecycle. There is no Apply, no draft-pending dot, and no Full
 * access control anywhere.
 */
export function RuntimePill({
  file,
  surface,
  runtimeSettings,
  runtimeSession,
  delivery = null,
}: {
  file: FileEntry;
  /** The strip surface for this conversation; the pill renders on exactly the
      three that keep the runtime control visible. */
  surface: StripSurface;
  /** The structured host's negotiated per-turn capability. Launch-level
      changes use durable turn-boundary reconfiguration. */
  runtimeSettings?: RuntimeSettingsCapability | null;
  runtimeSession?: RuntimeSession | null;
  /** How the next message is delivered: rows of the phone's sheet. The desktop
      has them in the row of tools and under «⋯». */
  delivery?: readonly SendMenuAction[] | null;
}) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  const engine = file.engine === "claude" || file.engine === "codex" || file.engine === "copilot" || file.engine === "antigravity" ? file.engine : null;
  /* Any pipeline's conversation changes speed through its stage, never the conversation's own speed action. */
  const stageBound = Boolean(file.durableLineage?.memberships.some((item) => item.kind === "pipeline"));
  const pillSurface: PillSurface | null =
    surface === "structured" ? "structured"
    : surface === "resume" ? "resume"
    : surface === "live-root" ? "live-root"
    : null;

  // ---- durable reconfigure lifecycle ----------------------------------------
  // The initializer must not synthesize defaults for an engine outside the
  // catalog — the component renders null for those below, after the hooks.
  const [liveDraft, setLiveDraft] = useState<RuntimeDraft>(() =>
    engine ? defaults(file) : { model: "", effort: "", fast: false });
  const liveDraftRef = useRef(liveDraft);
  const [applyState, setApplyState] = useState<ApplyState>("idle");
  const [error, setError] = useState("");
  /* The refusal of a speed choice, which the phone's sheet says beside the speed rows. */
  const [speedError, setSpeedError] = useState("");
  /* The speed choice whose action has not answered yet, marked on its row in the phone's sheet. */
  const [speedPending, setSpeedPending] = useState<SpeedTier | null>(null);
  const revisionRef = useRef(0);
  const operationRef = useRef<string | null>(null);
  const rollbackRef = useRef<BrowserProfileRollback | null>(null);

  // ---- persisted-profile face (structured / resume) -------------------------
  // Bumped on every commit to re-read the identity-scoped profile so the pill,
  // the popover checks and the sheet checks read one source of truth.
  const [version, setVersion] = useState(0);

  const [open, setOpen] = useState(false);
  /* Read when a speed answer lands: a refusal with no panel open to say it goes to a toast. */
  const openRef = useRef(open);
  useEffect(() => { openRef.current = open; }, [open]);
  /* Where the popover goes when it opens, measured off the pill: it renders
     through a portal, because the composer's own box is bounded and scrolls its
     content (#1629) and an in-flow popover is clipped by exactly that. */
  const [popoverAt, setPopoverAt] = useState<{ bottom: number; left: number } | null>(null);
  const [panel, setPanel] = useState<Panel>("root");
  const [announce, setAnnounce] = useState("");
  const pillRef = useRef<HTMLButtonElement>(null);

  const cardId = conversationIdentity(file);
  /* The account this conversation actually runs on, read off the live
     transcript path exactly as the card's account badge reads it (#229). No
     runtime surface named it before, so the operator could not tell which
     account a message was about to go to (#1795). */
  const runsOnAccount = accountIdFromPath(file.path);
  const [copilotModels, setCopilotModels] = useState<CopilotModelEntry[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (engine !== "copilot" || !runsOnAccount) { setCopilotModels(null); return; }
    setCopilotModels(null);
    void fetch(`/api/accounts/copilot/models?account=${encodeURIComponent(runsOnAccount)}`)
      .then(async (response) => {
        if (!response.ok || cancelled) return;
        const body = await response.json() as { models?: unknown };
        if (!Array.isArray(body.models)) return;
        const models = body.models.filter((item): item is CopilotModelEntry => Boolean(item)
          && typeof item === "object" && typeof (item as CopilotModelEntry).id === "string"
          && typeof (item as CopilotModelEntry).name === "string");
        registerCopilotEffortScales(models);
        setCopilotModels(models);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [engine, runsOnAccount]);
  const effortScaleForModel = useCallback((model: string | null | undefined) => {
    const catalogEfforts = engine === "copilot" ? copilotModels?.find((entry) => entry.id === model)?.efforts : null;
    return engine ? effortScale(engine, model, catalogEfforts) ?? [] : [];
  }, [engine, copilotModels]);
  /* #1846: the account the operator picked for this conversation, shown the moment it is tapped. It stands
     until the runtime session projects the same choice, which every other page then reads too.
     The pick is shared with the page's other account surfaces, so the header and the card badge say it too. */
  const projectedIntent = pillSurface === "structured" ? runtimeSession?.pendingReconfigure?.accountId ?? null : null;
  /** Where the next message goes: the intended account while one waits, else the one it runs on. */
  const { next: nextAccount } = useIntendedAccount(cardId, runsOnAccount, projectedIntent);
  /* Accounts are named by label on every surface, the id only for one the list does not enumerate. */
  const nameOf = useAccountName(engine === "codex" ? "codex" : "claude");
  const moving = nextAccount !== runsOnAccount;
  /* A pick a message already engaged is moving the conversation: too late to take back (#1846 review). */
  const switchApplying = pillSurface === "structured" && pickApplying(runtimeSession, file);

  /* The conversation of a pipeline stage's running attempt: its runtime is the
     attempt's, so a choice here goes to the pipeline and the same attempt
     continues on it. Any other conversation keeps its own reconfigure. */
  const stagePipeline = usePipelineRecord(pillSurface === "structured" ? stagePipelineId(file) : null);
  const stageRun = useMemo(
    () => (pillSurface === "structured" ? stageRunOf(file, stagePipeline) : null),
    // The membership and the identity are what bind the conversation to its attempt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pillSurface, stagePipeline, file.path, file.conversationId, file.durableLineage],
  );
  const stageRoute = stageRun?.live ? stageRun : null;
  const stageSwitch = stageRun?.attempt.runtimeSwitches?.at(-1) ?? null;
  const turnEndChange = turnEndChangeOf(stageRun?.attempt);
  const stageMoving = (switchOpen(stageSwitch) || turnEndChange?.phase === "waiting") && stageRun?.attempt.state !== "needs_decision";
  const stageFailure = useMemo(
    () => (stageRun ? switchFailureText(t, stageRun, { account: nameOf, effort: (tier) => reasoningTierLabel(t, tier) }) : null),
    [nameOf, stageRun, t],
  );

  /* eslint-disable react-hooks/set-state-in-effect -- reloading the persisted
     draft/phase from localStorage when the conversation identity changes is a
     sync-from-external-store, same pattern as the composer's draft reload. */
  useEffect(() => {
    if (!engine) return;
    if (pillSurface !== "live-root" && pillSurface !== "structured") return;
    const phase = localStorage.getItem(phaseKey(file));
    const inFlight = phase === "pending" || phase === "confirming";
    /* A structured face is what the conversation runs. Only a reconfigure the
       operator still has in flight restores the stored draft. */
    const observed = pillSurface === "structured" && !inFlight;
    if (observed) dropStoredSelection(file);
    const stored = observed ? defaults(file) : readDraft(file);
    liveDraftRef.current = stored;
    setLiveDraft(stored);
    operationRef.current = localStorage.getItem(phaseOperationKey(file));
    rollbackRef.current = readBrowserProfileRollback(file);
    setApplyState(phase === "pending" || phase === "confirming" ? phase : "idle");
    setError("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, file.path, pillSurface]);
  /* eslint-enable react-hooks/set-state-in-effect */

  /* The draft is persisted ONLY on an explicit selection commit (below) and on
     an error rollback — never as a render side effect. A persist-on-render
     wrote the mount commit's synthesized defaults before the load effect's
     corrective state landed, and the runtime plane's staged resolution
     (bus-off → unresolved → structured) unmounts the pill mid-correction: the
     user's stored selection was silently reverted on pane load (issue #499). */

  // A poll can adopt a provisional identity to the canonical one while mounted;
  // carry the persisted selection along so it is never silently orphaned. Only
  // the same transcript adopts: a rotation changes the path too, and the
  // predecessor's selection stays with the predecessor.
  const identityRef = useRef({ id: cardId, path: file.path });
  const runtimeConversationId = runtimeSession?.conversationId;
  useEffect(() => {
    const previous = identityRef.current;
    if (previous.id !== cardId) {
      if (previous.path === file.path) adoptRuntimeProfile(previous.id, cardId);
      setVersion((v) => v + 1);
    }
    identityRef.current = { id: cardId, path: file.path };
  }, [cardId, file.path]);

  /* The structured face follows what the conversation runs. A poll that brings
     a different runtime replaces the face unless the operator's own change is
     still in flight; an applied change stands until the runtime moves. */
  const observedKey = `${file.model ?? ""}|${file.launchModel ?? ""}|${file.effort ?? ""}|${file.effortBeforePersistent ?? ""}|${file.fast ?? ""}|${file.serviceTier ?? ""}`;
  const seenObserved = useRef({ key: observedKey, path: file.path });
  /* eslint-disable react-hooks/set-state-in-effect -- syncing the face to the
     runtime the poll observed, the same external-store sync as the load above. */
  useEffect(() => {
    const seen = seenObserved.current;
    seenObserved.current = { key: observedKey, path: file.path };
    /* A new path reloads the face in the effect above. */
    if (seen.key === observedKey || seen.path !== file.path) return;
    if (!engine || pillSurface !== "structured") return;
    if (applyState !== "idle" && applyState !== "applied") return;
    dropStoredSelection(file);
    const observed = defaults(file);
    liveDraftRef.current = observed;
    setLiveDraft(observed);
    if (applyState === "applied") setApplyState("idle");
    // The observed runtime is the trigger; the rest of `file` is not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [observedKey, file.path]);
  /* eslint-enable react-hooks/set-state-in-effect */

  /* The choice saved for a resume is spent once the live conversation runs on it, and
     void once a later choice took. A resume that failed leaves it for the next try. */
  const seenApplyState = useRef(applyState);
  useEffect(() => {
    const took = applyState === "applied" && seenApplyState.current !== "applied";
    seenApplyState.current = applyState;
    if (!engine || (pillSurface !== "structured" && pillSurface !== "live-root")) return;
    if (took || resumeSelectionApplied(file)) dropResumeSelection(file);
    // The observed runtime and the settled phase are the triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [observedKey, file.path, pillSurface, applyState]);

  const clearBrowserProfileRollback = useCallback((operationId: string | null = null) => {
    const rollback = rollbackRef.current ?? readBrowserProfileRollback(file);
    if (operationId && rollback?.operationId !== operationId) return;
    rollbackRef.current = null;
    localStorage.removeItem(phaseRollbackKey(file));
  }, [file]);

  const restoreBrowserProfile = useCallback((rollback: BrowserProfileRollback) => {
    liveDraftRef.current = rollback.draft;
    setLiveDraft(rollback.draft);
    try {
      localStorage.setItem(storageKey(file), JSON.stringify(rollback.draft));
      if (rollback.profile) localStorage.setItem(profileKey(file), JSON.stringify(rollback.profile));
      else localStorage.removeItem(profileKey(file));
    } catch { /* the in-memory rollback still restores this mount */ }
    clearBrowserProfileRollback(rollback.operationId);
  }, [clearBrowserProfileRollback, file]);

  const applyReconfigure = useCallback(async (draft: RuntimeDraft) => {
    const revision = revisionRef.current;
    setApplyState("saving");
    /* What saves now is this change: a speed choice it superseded is no longer pending. */
    setSpeedPending(null);
    setError("");
    try {
      const response = await fetch("/api/conversation-host", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "reconfigure",
          path: file.path,
          conversationId: runtimeConversationId,
          model: draft.model,
          effort: draft.effort,
          fast: engine === "codex" ? draft.fast : undefined,
        }),
      });
      const body = (await response.json()) as {
        ok?: boolean;
        outcome?: string;
        operationId?: string;
        receipt?: { operationId: string; status: string };
        error?: string;
      };
      if (revision !== revisionRef.current) return;
      if (!response.ok || !body.ok) throw new Error(body.error ?? t("runtimeConfig.failed"));
      operationRef.current = body.operationId ?? body.receipt?.operationId ?? null;
      const rollback = rollbackRef.current;
      if (rollback) {
        rollbackRef.current = { ...rollback, operationId: operationRef.current };
        writeBrowserProfileRollback(file, rollbackRef.current);
      }
      const phase = pillSurface === "structured" || body.outcome === "pending" ? "pending" : "confirming";
      localStorage.setItem(phaseKey(file), phase);
      if (operationRef.current) localStorage.setItem(phaseOperationKey(file), operationRef.current);
      else localStorage.removeItem(phaseOperationKey(file));
      setApplyState(phase);
    } catch (cause) {
      if (revision !== revisionRef.current) return;
      const rollback = rollbackRef.current;
      if (rollback) restoreBrowserProfile(rollback);
      setError(cause instanceof Error ? cause.message : t("runtimeConfig.failed"));
      setApplyState("error");
    }
  }, [engine, file, pillSurface, restoreBrowserProfile, runtimeConversationId, t]);

  /* A running stage: the pipeline takes the choice and continues the attempt on
     it. Nothing is kept in the browser profile, so a switch that does not take
     leaves the face on what the conversation runs. */
  const applyStageSwitch = useCallback(async (run: StageRun, draft: RuntimeDraft, accountId?: string, speedChanged = false, atTurnEnd = false): Promise<boolean> => {
    if (!engine) return false;
    const revision = revisionRef.current;
    setApplyState("saving");
    setSpeedPending(null);
    setError("");
    const displayedTier = !speedChanged && engine === "codex" && file.serviceTier && draft.fast === !["default", "standard"].includes(file.serviceTier) ? file.serviceTier : null;
    const answer = await browserPipelinePorts.patch(run.pipeline.id, stageSwitchRequest(run, engine, draft, accountId, displayedTier, atTurnEnd));
    if (revision !== revisionRef.current) return answer.ok;
    if (!answer.ok) {
      const refusal = switchRefusalText(t, answer);
      liveDraftRef.current = defaults(file);
      setLiveDraft(liveDraftRef.current);
      setError(refusal);
      setApplyState("error");
      pushTaskToast("err", refusal);
      return false;
    }
    /* The record the answer carries shows the switch under way and is watched below; with none, the attempt
       already runs on the choice. */
    const attempt = stageRunOf(file, answer.pipeline)?.attempt;
    setApplyState(switchOpen(attempt?.runtimeSwitches?.at(-1)) || turnEndChangeOf(attempt)?.phase === "waiting" ? "idle" : "applied");
    return true;
  }, [engine, file, t]);

  /* A Codex conversation's speed is a thread setting changed in place: no host
     restarts and no turn is cut. The rows show the choice at once; a refusal
     returns the face to what the conversation runs and says why. Applied means
     the tier the next poll reads back. The answer says whether the choice took,
     or whether a later choice superseded it. */
  const applySpeed = useCallback(async (tier: SpeedTier, patch: Partial<RuntimeDraft>): Promise<"applied" | "refused" | "superseded"> => {
    revisionRef.current += 1;
    const revision = revisionRef.current;
    const next = { ...liveDraftRef.current, ...patch };
    liveDraftRef.current = next;
    setLiveDraft(next);
    setApplyState("saving");
    setError("");
    setSpeedError("");
    setSpeedPending(tier);
    const conversationId = file.conversationId ?? runtimeConversationId;
    let failure: string | null = null;
    try {
      const response = await fetch("/api/conversation-host", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: file.path,
          ...(conversationId ? { conversationId } : {}),
          action: "speed",
          serviceTier: tier,
        }),
      });
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string; code?: string };
      /* An unavailable tier is said as the Ultra row's own reason says it, in the operator's language. */
      if (!response.ok || body.ok !== true) failure = speedRefusalText(t, body, (slug) => engine ? modelLabel(engine, slug) : slug) ?? t("runtimeConfig.failed");
    } catch (cause) {
      failure = cause instanceof Error ? cause.message : t("runtimeConfig.failed");
    }
    if (revision !== revisionRef.current) return "superseded";
    setSpeedPending(null);
    if (failure) {
      liveDraftRef.current = defaults(file);
      setLiveDraft(liveDraftRef.current);
      setError(failure);
      setSpeedError(failure);
      setApplyState("error");
      /* The speed rows say it while they are open; closed, it must still be read. */
      if (!openRef.current) pushTaskToast("err", failure);
      return "refused";
    }
    setApplyState("applied");
    requestFilesRefresh();
    return "applied";
  }, [engine, file, runtimeConversationId, t]);

  /* The switch this page watched settle. One that was already over when the
     page opened is only shown, never announced again. */
  const followed = turnEndChange ?? stageSwitch;
  const stageSwitchKey = followed ? `${followed.id}|${followed.phase}|${stageRun?.attempt.state ?? ""}` : null;
  const seenStageSwitch = useRef<string | null>(stageSwitchKey);
  /* eslint-disable react-hooks/set-state-in-effect -- settling the face on the
     switch record the poll brought, the same external-store sync as above. */
  useEffect(() => {
    const seen = seenStageSwitch.current;
    seenStageSwitch.current = stageSwitchKey;
    if (!followed || seen === stageSwitchKey || !seen?.startsWith(`${followed.id}|`)) return;
    if (followed.phase === "committed" || followed.phase === "applied") {
      setApplyState("applied");
      pushTaskToast("ok", t("runtimeConfig.applied"));
    } else if (followed.phase === "superseded") {
      setApplyState("idle");
    } else if (stageFailure) {
      liveDraftRef.current = defaults(file);
      setLiveDraft(liveDraftRef.current);
      setPickedAccount(cardId, null);
      setError(stageFailure);
      setApplyState("error");
      pushTaskToast("err", stageFailure);
    }
    // The record's phase is the trigger; the rest only words it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stageSwitchKey]);
  /* eslint-enable react-hooks/set-state-in-effect */

  // Pending re-apply loop and confirm-by-observation, ported from the retired
  // AgentRuntimeControls lifecycle (the trigger is now a selection, not Apply).
  useEffect(() => {
    if (pillSurface !== "live-root" || applyState !== "pending") return;
    const id = window.setInterval(() => void applyReconfigure(liveDraft), 1500);
    return () => window.clearInterval(id);
  }, [pillSurface, applyState, applyReconfigure, liveDraft]);

  useEffect(() => {
    if (pillSurface !== "structured") return;
    /* A live stage's switch reconfigures its conversation under the pipeline's own operation; its record settles
       it. A parked stage's choice is the conversation's own reconfigure, settled by its receipt below. */
    if (stageRoute) return;
    const pending = runtimeSession?.pendingReconfigure;
    /* #1846: an account pick is the conversation's choice, shown as «next on» until a message engages it.
       The pill never adopts it as an apply in flight: no pending phase is written for a later page to restore
       as a spinner, and its withdrawal or replacement is nothing to report. */
    if (pending?.accountId) return;
    if (pending) {
      const rollback = rollbackRef.current;
      const pendingRevision = runtimeSession.revision;
      const ownsNewerRevision = rollback !== null
        && (rollback.runtimeRevision === null || pendingRevision > rollback.runtimeRevision);
      const canAdoptPending = rollback === null
        || (rollback.supersededOperationId !== pending.operationId
          && (rollback.operationId === pending.operationId || ownsNewerRevision));
      if (!canAdoptPending) return;
      operationRef.current = pending.operationId;
      if (rollback) {
        rollbackRef.current = {
          ...rollback,
          operationId: pending.operationId,
          runtimeRevision: Math.max(rollback.runtimeRevision ?? pendingRevision, pendingRevision),
        };
        writeBrowserProfileRollback(file, rollbackRef.current);
      }
      localStorage.setItem(phaseKey(file), "pending");
      localStorage.setItem(phaseOperationKey(file), pending.operationId);
      setApplyState("pending");
      return;
    }
    const trackedOperationId = operationRef.current;
    const storedPhase = localStorage.getItem(phaseKey(file));
    const recoveringStoredPhase = !trackedOperationId
      && (storedPhase === "pending" || storedPhase === "confirming");
    const receipt = runtimeSession?.recentReceipts.find((candidate) =>
      candidate.kind === "reconfigure"
      && (trackedOperationId
        ? candidate.operationId === trackedOperationId
        : recoveringStoredPhase && (candidate.status === "applied"
          || candidate.status === "failed" || candidate.status === "rejected")));
    if (!receipt) return;
    localStorage.removeItem(phaseKey(file));
    localStorage.removeItem(phaseOperationKey(file));
    if (receipt.status === "failed" && isQuietReconfigureFailure(receipt.reason)) {
      /* Taken back or replaced by the operator's own later choice: settled, never a failure (#1846). */
      clearBrowserProfileRollback(receipt.operationId);
      operationRef.current = null;
      setApplyState("idle");
    } else if (receipt.status === "applied") {
      clearBrowserProfileRollback(receipt.operationId);
      operationRef.current = null;
      setApplyState("applied");
      if (trackedOperationId) pushTaskToast("ok", t("runtimeConfig.applied"));
    } else if (receipt.status === "failed" || receipt.status === "rejected") {
      const rollback = rollbackRef.current ?? readBrowserProfileRollback(file);
      if (rollback?.operationId === receipt.operationId) restoreBrowserProfile(rollback);
      operationRef.current = null;
      setApplyState("error");
      setError(receipt.reason ?? t("runtimeConfig.failed"));
      if (trackedOperationId) pushTaskToast("err", receipt.reason ?? t("runtimeConfig.failed"));
    }
  }, [clearBrowserProfileRollback, file, pillSurface, restoreBrowserProfile, runtimeSession, stageRoute, t]);

  /* eslint-disable react-hooks/set-state-in-effect -- confirm-by-observation:
     the poll updates `file`, and matching observed runtime settles the phase
     (ported verbatim from the retired AgentRuntimeControls lifecycle). */
  useEffect(() => {
    if (pillSurface !== "live-root" || applyState !== "confirming") return;
    /* A pinned release the transcript names and the alias the launch asked for are one model. */
    const modelMatches = observedModelId(file) === liveDraft.model || launchedModelId(file) === liveDraft.model;
    const effortMatches = file.effort === liveDraft.effort;
    const speedMatches = engine === "claude" || file.fast === liveDraft.fast;
    if (!modelMatches || !effortMatches || !speedMatches) return;
    localStorage.removeItem(phaseKey(file));
    localStorage.removeItem(phaseOperationKey(file));
    clearBrowserProfileRollback(operationRef.current);
    operationRef.current = null;
    setApplyState("applied");
  }, [applyState, clearBrowserProfileRollback, engine, file, liveDraft, pillSurface]);
  /* eslint-enable react-hooks/set-state-in-effect */

  /* An account pick waits for the next message, however long that is (#1846): it is the conversation's
     choice, shown as «next on», and nothing is being applied while it waits. */
  const waitingForEngagement = pillSurface === "structured" && Boolean(runtimeSession?.pendingReconfigure?.accountId);
  const applying = stageRoute
    ? applyState === "saving" || stageMoving
    : !waitingForEngagement && (applyState === "saving"
      || applyState === "pending"
      || applyState === "confirming"
      || Boolean(pillSurface === "structured" && runtimeSession?.pendingReconfigure));
  /* The pill's one error: its own failed change, else a stage switch that did not take. */
  const shownError = applyState === "error" && error ? error : !applying ? stageFailure : null;
  const failed = applyState === "error" || Boolean(shownError);
  const shownSpeedError = speedError && shownError === speedError ? speedError : null;

  // ---- the effective face (single source of truth) --------------------------
  const face: RuntimeDraft = useMemo(() => {
    if (!engine) return { model: "", effort: "", fast: false };
    // A failed live reconfigure reverts the face to the observed runtime (§6) —
    // the pill never keeps advertising a draft the pane rejected.
    const draft = pillSurface === "live-root" || pillSurface === "structured"
      ? applyState === "error" ? defaults(file) : liveDraft
      : pillSurface === "resume" ? readResumeDraft(file) : effectiveProfile(file);
    if (engine !== "copilot" || !copilotModels) return draft;
    const scale = effortScaleForModel(draft.model);
    return scale.includes(draft.effort) ? draft : { ...draft, effort: scale[0] ?? draft.effort };
    // version re-reads the persisted profile after a commit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, pillSurface, applyState, liveDraft, file, version, copilotModels, effortScaleForModel]);

  /* The face's model and the one the transcript reports stay listed even when
     retired from fresh menus, so a saved choice is shown checked and the
     running model can be picked back. */
  const modelOptions: readonly AgentModelOption[] = engine === "copilot" && copilotModels
    ? [
        ...copilotModels.map((model) => ({ id: model.id, label: model.name, shortLabel: model.name, use: "general" as const })),
        ...(file.model && !copilotModels.some((model) => model.id === file.model)
          ? [{ id: file.model, label: file.model, shortLabel: file.model, use: "general" as const }]
          : []),
      ]
    : engine ? listedModels(engine, [face.model, observedModelId(file)]) : [];
  const efforts = useMemo(() => effortScaleForModel(face.model), [effortScaleForModel, face.model]);
  const speedShown = engine === "codex";
  const faceSpeed = speedTierOf(face);
  /* Ultra is a thread setting a structured Codex conversation changes in place (a
     running stage through its switch); it is offered where the account's own
     catalog lists it for the model, read only while the speed rows are open. */
  const ultraShown = speedShown && pillSurface === "structured" && (Boolean(stageRoute) || !stageBound);
  const ultraOffer = useCodexTierOffer({
    account: runsOnAccount,
    model: face.model,
    enabled: ultraShown && open && (isMobile || panel === "speed"),
  });
  const ultraRow: UltraRow | null = ultraShown && engine ? ultraRowOf(t, ultraOffer, modelLabel(engine, face.model), faceSpeed === ULTRA_TIER) : null;

  // Structured reconfigure restarts at an idle boundary, so every launch-level
  // setting remains available while a turn is running. Per-turn capabilities
  // still describe message-scoped overrides elsewhere in the composer.
  void runtimeSettings;
  /* A reconfigure names a catalogue model (the server refuses one without), so a
     conversation whose model is not known holds the edits that would send one
     until a model is picked. A stage switch and a resume send no model. */
  const modelUnknown = !face.model && !stageRoute && pillSurface !== "resume";
  const effortLocked = modelUnknown;
  const modelLocked = false;
  const speedLocked = modelUnknown;
  /* A face with no model holds the edits even when the file has since listed one, so the line always says why. */
  const modelHold = modelUnknown ? modelHoldMessage(t, file) ?? t("runtimeConfig.modelUnknown") : null;
  const lockReason = modelHold ?? t("composer.settingsNextResume");

  /* Persistent mode is a switch beside the reasoning levels. Turning it off goes
     back to the effort it replaced, which the shown choice carries: this page's own
     while it is unsaved, the server's once it is what the conversation runs. */
  const persistentOn = face.effort === PERSISTENT_EFFORT;
  // Asked of the account the next message goes to, which a waiting pick may have changed.
  const persistentOffered = usePersistentOffer({ engine: engine ?? "", model: face.model, account: nextAccount, enabled: open && !persistentOn });
  const keptEffort = useCallback((model: string, { effort: current, effortBeforePersistent }: RuntimeDraft) => {
    const scale = effortScaleForModel(model);
    return engine && acceptsEffort(engine, model, current, scale) ? current
      : current === PERSISTENT_EFFORT && scale.length ? effortAfterPersistent(scale, effortBeforePersistent)
        : scale[0] ?? current;
  }, [effortScaleForModel, engine]);

  const announceCommit = useCallback((next: RuntimeDraft) => {
    const model = next.model ? (engine ? modelLabel(engine, next.model) : next.model) : unlistedModelName(file);
    const effort = reasoningTierLabel(t, next.effort);
    setAnnounce(model ? t("composer.nextMessageUses", { model, effort }) : t("composer.nextMessageUsesNoModel", { effort }));
  }, [engine, file, t]);

  const commit = useCallback((patch: Partial<RuntimeDraft>) => {
    if (!engine) return;
    if (stageRoute) {
      revisionRef.current += 1;
      const current = liveDraftRef.current;
      const next = draftWithEffort({ ...current, ...patch, effort: current.effort }, patch.effort ?? keptEffort(patch.model ?? current.model, current));
      liveDraftRef.current = next;
      setLiveDraft(next);
      const modeAlone = Object.keys(patch).length === 1 && (next.effort === PERSISTENT_EFFORT) !== (current.effort === PERSISTENT_EFFORT);
      void applyStageSwitch(stageRoute, next, undefined, patch.fast !== undefined, modeAlone);
      return;
    }
    if (pillSurface === "live-root" || pillSurface === "structured") {
      revisionRef.current += 1;
      operationRef.current = null;
      localStorage.removeItem(phaseKey(file));
      localStorage.removeItem(phaseOperationKey(file));
      const current = liveDraftRef.current;
      const previousRollback = rollbackRef.current;
      const observedRevision = Number.isSafeInteger(runtimeSession?.revision) ? runtimeSession!.revision : null;
      const runtimeRevision = previousRollback?.runtimeRevision === null || previousRollback?.runtimeRevision === undefined
        ? observedRevision
        : observedRevision === null
          ? previousRollback.runtimeRevision
          : Math.max(previousRollback.runtimeRevision, observedRevision);
      const rollback: BrowserProfileRollback = {
        operationId: null,
        supersededOperationId: previousRollback?.operationId
          ?? previousRollback?.supersededOperationId
          ?? null,
        runtimeRevision,
        draft: previousRollback?.draft ?? current,
        profile: previousRollback ? previousRollback.profile : readProfile(file),
      };
      rollbackRef.current = rollback;
      writeBrowserProfileRollback(file, rollback);
      const next = draftWithEffort({ ...current, ...patch, effort: current.effort }, patch.effort ?? keptEffort(patch.model ?? current.model, current));
      liveDraftRef.current = next;
      setLiveDraft(next);
      try {
        localStorage.setItem(storageKey(file), JSON.stringify(next));
      } catch { /* quota/opaque-origin: the in-memory selection still applies */ }
      announceCommit(next);
      if (pillSurface === "structured") writeProfile(file, patch);
      void applyReconfigure(next);
      return;
    }
    // Resume keeps a client-side profile that the next host launch consumes.
    if (pillSurface === "resume") {
      const kept = keptEffort(patch.model ?? face.model, face);
      const nextPatch = patch.model && patch.effort === undefined && kept !== face.effort
        ? { ...patch, effort: kept }
        : patch;
      announceCommit(writeResumeProfile(file, nextPatch));
    } else {
      writeProfile(file, patch);
      announceCommit(effectiveProfile(file));
    }
    setVersion((v) => v + 1);
  }, [engine, pillSurface, file, announceCommit, applyReconfigure, applyStageSwitch, runtimeSession, keptEffort, face, stageRoute]);

  /**
   * #1846: an account pick for THIS conversation. It is shown in the same frame and sent as the
   * conversation's reconfigure, which records it as the intended account; the conversation moves when its
   * next message goes. Picking the account it runs on withdraws a pick that is still waiting.
   */
  const pickAccount = useCallback(async (accountId: string) => {
    if (!engine || accountId === nextAccount || (switchApplying && accountId === runsOnAccount)) return;
    /* The move is a reconfigure, and a reconfigure names a model. */
    if (!stageRoute && !liveDraftRef.current.model) {
      pushTaskToast("err", modelHoldMessage(t, file, "move") ?? t("runtimeConfig.moveModelUnknown"));
      return;
    }
    const previous = readPickedAccount(cardId);
    setPickedAccount(cardId, accountId);
    if (stageRoute) {
      /* A running stage moves at once: the same attempt continues on the picked account. */
      revisionRef.current += 1;
      const taken = await applyStageSwitch(stageRoute, liveDraftRef.current, accountId);
      if (!taken && readPickedAccount(cardId) === accountId) setPickedAccount(cardId, previous);
      return;
    }
    /* The pick carries the draft, so a model change still waiting is folded into it and ends quietly. */
    operationRef.current = null;
    localStorage.removeItem(phaseKey(file));
    localStorage.removeItem(phaseOperationKey(file));
    setApplyState((state) => (state === "pending" || state === "confirming" || state === "error" ? "idle" : state));
    setAnnounce(accountId === runsOnAccount
      ? t("mobile2.composer.accountRunsOn", { account: nameOf(accountId) })
      : t("mobile2.composer.accountRunsOnNext", { account: nameOf(runsOnAccount), next: nameOf(accountId) }));
    const draft = liveDraftRef.current;
    try {
      const response = await fetch("/api/conversation-host", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "reconfigure",
          path: file.path,
          conversationId: runtimeConversationId,
          model: draft.model,
          effort: draft.effort,
          fast: engine === "codex" ? draft.fast : undefined,
          accountId,
        }),
      });
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!response.ok || !body.ok) throw new Error(body.error ?? t("runtimeConfig.failed"));
    } catch (cause) {
      if (readPickedAccount(cardId) === accountId) setPickedAccount(cardId, previous);
      pushTaskToast("err", cause instanceof Error ? cause.message : t("runtimeConfig.failed"));
    }
  }, [applyStageSwitch, cardId, engine, file, nameOf, nextAccount, runsOnAccount, runtimeConversationId, stageRoute, switchApplying, t]);

  const closePopover = useCallback(() => {
    setOpen(false);
    setPanel("root");
    pillRef.current?.focus();
  }, []);

  const accountChoice: AccountChoice | null = pillSurface === "structured" && engine !== "copilot" && engine !== "antigravity"
    ? {
        runsOn: runsOnAccount,
        next: nextAccount,
        applying: switchApplying,
        immediate: Boolean(stageRoute),
        pick: (accountId) => {
          void pickAccount(accountId);
          if (!isMobile) closePopover();
        },
      }
    : null;

  /* The popover opens where the pill is, in viewport coordinates, because it is
     portalled out of the composer's scrolling box (#1629). */
  const openPopover = useCallback(() => {
    const rect = pillRef.current?.getBoundingClientRect();
    const view = pillRef.current?.ownerDocument.defaultView;
    if (rect && view) {
      setPopoverAt({ bottom: Math.max(8, view.innerHeight - rect.top + 6), left: Math.max(8, rect.left) });
    }
    setOpen(true);
  }, []);

  /* «Pick another account» on a held message opens this conversation's account choice (#1846). */
  useEffect(() => {
    if (pillSurface !== "structured") return;
    return onAccountChoiceRequest(cardId, () => {
      setPanel(isMobile ? "root" : "account");
      openPopover();
    });
  }, [cardId, isMobile, openPopover, pillSurface]);

  /* Choosing what the face already reads is not a change, so it applies
     nothing, sends nothing and just closes (#1795): `commit` would otherwise
     reconfigure the conversation onto the tier it is already running. */
  const selectEffort = (tier: string) => {
    if (effortLocked) return;
    if (face.effort === tier) return closePopover();
    commit({ effort: tier });
    if (!isMobile) closePopover();
  };
  const persistentMode: PersistentMode | null = persistentOn || persistentOffered ? {
    on: persistentOn,
    toggle: () => selectEffort(persistentOn ? effortAfterPersistent(efforts, face.effortBeforePersistent) : PERSISTENT_EFFORT),
  } : null;
  const selectModel = (id: string) => {
    if (modelLocked) return;
    if (face.model === id) return closePopover();
    commit({ model: id });
    if (!isMobile) closePopover();
  };
  const selectSpeed = (tier: SpeedTier) => {
    if (speedLocked) return;
    if (faceSpeed === tier) return closePopover();
    if (tier === ULTRA_TIER && !ultraRow?.enabled) return;
    if (pillSurface === "structured" && !stageBound) {
      /* The speed rows stay open until the action answers, so a refusal is said
         beside them; a choice that took closes them as any other pick does. */
      void applySpeed(tier, speedPatch(tier)).then((result) => {
        if (result === "applied" && !isMobile && openRef.current) closePopover();
      });
      return;
    }
    commit(speedPatch(tier));
    if (!isMobile) closePopover();
  };

  if (!engine || !pillSurface) return null;

  const unlistedName = unlistedModelName(file);
  /* No model known: the chip says so with the group's own name, never a model nobody ran. */
  const faceModelShort = face.model ? modelShortLabel(engine, face.model) : unlistedName || t("composer.modelGroup");
  const faceModelLong = face.model ? modelLabel(engine, face.model) : unlistedName || t("composer.modelGroup");
  const faceTier = reasoningTierLabel(t, face.effort);
  /* A tier is named once the conversation reports one or a choice set one; a
     plain fast flag stays «Fast». */
  const serviceTier = engine === "codex" && (face.serviceTier || faceSpeed === ULTRA_TIER) && faceSpeed !== "default" ? faceSpeed : null;
  const namedTier = serviceTier ? serviceTier.charAt(0).toUpperCase() + serviceTier.slice(1) : null;
  const speedDetail = serviceTier === "priority" ? t("composer.speedFastTier")
    : serviceTier ? t("composer.speedTierNamed", { tier: namedTier! })
    : face.fast ? t("composer.speedFastTier") : t("composer.speedStandard");
  const tierSuffix = namedTier ? ` · ${namedTier}` : "";
  const accessibleLabel = stageRoute
    ? `${t("mobile2.composer.stageSheetTitle")} — ${t("mobile2.composer.stageNow")}`
    : t("composer.runtimePill");
  const faceLabel = `${accessibleLabel} — ${faceModelLong}, ${faceTier}${tierSuffix}`;
  /* At the account's limit the chip stops offering a reasoning tier the next
     message cannot use and names the wall instead (mobile v2 §4.2, §4.4); its
     sheet leads with the accounts that can take the message. */
  const limitedAccount = isMobile ? file.rateLimit?.accountId ?? null : null;
  const chipText = limitedAccount
    ? t("mobile2.composer.chipAtLimit", { model: faceModelShort, account: limitedAccount })
    : `${faceModelShort} · ${faceTier}${tierSuffix}`;

  return (
    <span className="relative inline-flex min-w-0" onPointerDown={(event) => event.stopPropagation()}>
      <RuntimePillFace
        pillRef={pillRef}
        phone={isMobile}
        open={open}
        applying={applying}
        label={limitedAccount
          ? `${accessibleLabel} — ${chipText}`
          : accountChoice && moving
            ? `${faceLabel} · ${t(stageRoute ? "mobile2.composer.accountRunsOnMoving" : "mobile2.composer.accountRunsOnNext", { account: nameOf(runsOnAccount), next: nameOf(nextAccount) })}`
            : faceLabel}
        engine={engine}
        text={limitedAccount ? chipText : `${faceModelShort}${persistentOn ? ` · ${faceTier}` : ""}${tierSuffix}`}
        effort={limitedAccount ? null : face.effort}
        nextAccount={accountChoice && moving ? nameOf(nextAccount) : null}
        title={shownError ?? chipText}
        tone={failed ? "error" : limitedAccount ? "limit" : null}
        onToggle={() => (open ? closePopover() : openPopover())}
        onOpen={openPopover}
      />
      {applying ? (
        <span className="ml-1 self-center text-[10px] font-semibold text-accent" data-runtime-switch-pending>
          {t("runtimeConfig.pending")}
        </span>
      ) : null}

      {open && !isMobile && popoverAt ? (
        <RuntimePopover
          accessibleLabel={accessibleLabel}
          at={popoverAt}
          owner={pillRef.current?.ownerDocument ?? document}
          t={t}
          engine={engine}
          modelOptions={modelOptions}
          account={runsOnAccount}
          nameOf={nameOf}
          accountChoice={accountChoice}
          error={shownError}
          face={face}
          modelName={unlistedName}
          efforts={efforts}
          speedShown={speedShown}
          speedDetail={speedDetail}
          panel={panel}
          setPanel={setPanel}
          effortLocked={effortLocked}
          modelLocked={modelLocked}
          speedLocked={speedLocked}
          lockReason={lockReason}
          hold={modelHold}
          onSelectEffort={selectEffort}
          persistent={persistentMode}
          onSelectModel={selectModel}
          onSelectSpeed={selectSpeed}
          ultra={ultraRow}
          speedError={shownSpeedError}
          onClose={closePopover}
        />
      ) : null}

      {open && isMobile ? (
        <RuntimeSheet
          accessibleLabel={accessibleLabel}
          t={t}
          engine={engine}
          modelOptions={modelOptions}
          account={runsOnAccount}
          nameOf={nameOf}
          accountChoice={accountChoice}
          error={shownSpeedError ? null : shownError}
          speedError={shownSpeedError}
          owner={pillRef.current?.ownerDocument ?? document}
          face={face}
          modelName={unlistedName}
          efforts={efforts}
          speedShown={speedShown}
          speedDetail={speedDetail}
          effortLocked={effortLocked}
          modelLocked={modelLocked}
          speedLocked={speedLocked}
          lockReason={lockReason}
          hold={modelHold}
          limit={file.rateLimit ?? null}
          tierName={namedTier}
          speedPending={applyState === "saving" ? speedPending : null}
          delivery={delivery}
          onSelectEffort={selectEffort}
          persistent={persistentMode}
          onSelectModel={selectModel}
          onSelectSpeed={selectSpeed}
          ultra={ultraRow}
          onClose={closePopover}
        />
      ) : null}

      {/* Commit announcements (§9): a polite region every selection updates. */}
      <span className="sr-only" role="status" aria-live="polite" data-runtime-pill-status>
        {announce}
      </span>
      {shownError ? (
        <span className="sr-only" role="status" aria-live="assertive" data-runtime-pill-error>{shownError}</span>
      ) : null}
    </span>
  );
}

/**
 * The pill's face: the one button a conversation's composer and a new agent's
 * composer both show. What it says is its caller's — a conversation reads its
 * runtime, a draft reads its own launch parameters (`DraftRuntimePill`).
 */
export function RuntimePillFace({
  pillRef, phone, open, applying = false, disabled = false, label, engine, text, effort = null, nextAccount = null, tone = null, title, onToggle, onOpen,
}: {
  pillRef: React.Ref<HTMLButtonElement>;
  phone: boolean;
  open: boolean;
  applying?: boolean;
  disabled?: boolean;
  /** The accessible name: the model and its reasoning in words. */
  label: string;
  engine: "claude" | "codex" | "copilot" | "antigravity";
  /** The model, and what is unusual about how it runs. */
  text: string;
  /** Its reasoning, drawn as bars; null where the face has something more
      pressing to say. */
  effort?: string | null;
  /** The account a pick moves to, named after an arrow on the desktop face. */
  nextAccount?: string | null;
  tone?: "error" | "limit" | null;
  title?: string;
  onToggle: () => void;
  onOpen: () => void;
}) {
  return (
    <button
      ref={pillRef}
      type="button"
      disabled={disabled || undefined}
      aria-haspopup={phone ? "dialog" : "menu"}
      aria-expanded={open}
      aria-busy={applying || undefined}
      aria-label={label}
      title={title}
      data-runtime-pill
      data-tone={tone ?? undefined}
      /* On the phone it opens the «Next message» sheet (mobile v2 §4.4), the
         one model and reasoning surface there. */
      data-mobile2-open={phone ? "model" : undefined}
      onClick={onToggle}
      onKeyDown={(event) => {
        if (!open && (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onOpen();
        }
      }}
      className="fld-word fld-model"
    >
      <EngineMark engine={engine} size={16} />
      <span className="fld-cut">{text}</span>
      {effort ? <EffortScale effort={effort} color={engineTintOf(engine).color} /> : null}
      {/* A pick waiting for the next message marks the control it was made on,
          so the answer to «did it take» stays where the tap was (#1846). */}
      {nextAccount && !phone ? <span className="fld-cut fld-next" data-runtime-pill-next-account>→ {nextAccount}</span> : null}
      {applying ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden /> : null}
    </button>
  );
}

/**
 * #1846: a move that failed when a message engaged it holds that message — unsent, nothing sent twice —
 * and says why, with the two obvious ways on: send it on the account the conversation runs on, or pick
 * another account. It takes its own full-width line above the composer's row, so the reason reads in one
 * or two lines and each way on is a full-size target on a phone.
 */
export function RuntimeSwitchHold({ file }: { file: FileEntry }) {
  const { t } = useLocale();
  const [released, setReleased] = useState<string | null>(null);
  const nameOf = useAccountName(file.engine === "codex" ? "codex" : "claude");
  const hold = file.switchHold && file.switchHold.since !== released ? file.switchHold : null;
  if (!hold) return null;
  const runsOn = accountIdFromPath(file.path);
  const keepCurrent = async () => {
    if (!file.conversationId) return;
    setReleased(hold.since);
    try {
      const response = await fetch(`/api/conversations/${encodeURIComponent(file.conversationId)}/migration`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "keep-current" }),
      });
      if (!response.ok) throw new Error(t("runtimeConfig.failed"));
    } catch (cause) {
      setReleased(null);
      pushTaskToast("err", cause instanceof Error ? cause.message : t("runtimeConfig.failed"));
    }
  };
  const action = "inline-flex min-h-11 items-center rounded-control border border-border px-3 text-label font-semibold text-accent hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 md:min-h-8";
  return (
    <div className="flex w-full basis-full flex-col gap-1.5 rounded-control bg-danger-soft px-2.5 py-2 text-label" role="alert" data-runtime-switch-hold>
      <p className="leading-snug text-danger">
        {t("runtimeConfig.switchHeld", { account: nameOf(hold.targetAccountId), reason: switchHoldReason(t, hold.reason) })}
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="button" data-runtime-switch-hold-keep onClick={() => void keepCurrent()} className={action}>
          {t("runtimeConfig.sendOnCurrent", { account: nameOf(runsOn) })}
        </button>
        <button type="button" data-runtime-switch-hold-pick onClick={() => requestAccountChoice(conversationIdentity(file))} className={action}>
          {t("runtimeConfig.pickAnotherAccount")}
        </button>
      </div>
    </div>
  );
}

/**
 * The reason a held message gives, in the operator's language for the causes a move is known to fail on; any
 * other reason is the server's own text, shown as it came.
 */
export function switchHoldReason(t: TFunction, reason: string): string {
  if (/signed[ _-]?out|not (?:signed|logged) in|requires authentication|authentication required|unauthori[sz]ed|\b401\b/i.test(reason)) return t("runtimeConfig.switchReasonSignedOut");
  if (/usage limit|rate[ _-]?limit|limit reached|\b429\b/i.test(reason)) return t("runtimeConfig.switchReasonLimit");
  if (/refused|rejected|forbidden|\b403\b/i.test(reason)) return t("runtimeConfig.switchReasonRefused");
  return reason;
}

// ---------------------------------------------------------------------------
// Desktop popover — a WAI-APG menu with an in-place Model/Speed drill-down.
// ---------------------------------------------------------------------------

export type RuntimePanel = "root" | "model" | "speed" | "account";
type Panel = RuntimePanel;

/** A per-conversation account choice on a structured conversation (#1846). */
export interface AccountChoice {
  /** The account the conversation runs on now. */
  runsOn: string;
  /** Where the next message goes: the intended account while a pick waits, else `runsOn`. */
  next: string;
  /** A message engaged the pick and the conversation is moving now: it can no longer be taken back. */
  applying: boolean;
  /** The conversation of a running stage: a pick moves the attempt at once, with no message to wait for. */
  immediate?: boolean;
  /** A member's pool has no signed-in account: the Account row says «not signed in» in place of «automatic»,
      because no launch can start on this list. */
  noneSignedIn?: boolean;
  pick: (accountId: string) => void;
}

/** «runs on A», or «runs on A · next on B» while a pick waits for the next message (#1846), by the names the rows use. */
function accountLine(t: TFunction, account: string, choice: AccountChoice | null | undefined, nameOf: (id: string) => string): string {
  return choice && choice.next !== account
    ? t(choice.immediate ? "mobile2.composer.accountRunsOnMoving" : "mobile2.composer.accountRunsOnNext", { account: nameOf(account), next: nameOf(choice.next) })
    : t("mobile2.composer.accountRunsOn", { account: nameOf(account) });
}

/** The persistent-mode switch of the runtime panels. */
export interface PersistentMode { on: boolean; toggle: () => void }

interface PanelProps {
  accessibleLabel?: string;
  t: TFunction;
  engine: "claude" | "codex" | "copilot" | "antigravity";
  modelOptions: readonly AgentModelOption[];
  /** The account this conversation runs on, which both surfaces name (#1795). */
  account: string;
  /** The name an account goes by: its label, else its id (#1846). */
  nameOf: (id: string) => string;
  /** Present on a structured conversation, whose account is chosen per conversation (#1846). */
  accountChoice?: AccountChoice | null;
  /** The account line where nothing runs yet: a new agent's composer says which account it starts on, and
      its rows carry no «current» and «next message» marks, which are a running conversation's. */
  accountStart?: string | null;
  /** The panels' accessible name where they do not set a conversation's next message: a new agent's
      composer names what the launch starts on. */
  menuLabel?: string | null;
  /** The accounts a caller lists itself, for an engine the accounts store does not carry: a new agent on
      Copilot chooses among its draft's own. A conversation passes none and keeps the store's list. */
  ownAccounts?: readonly AccountOption[] | null;
  /** A change that did not take; the account line says it until the next choice. */
  error?: string | null;
  face: RuntimeDraft;
  /** What the model row and the sheet's summary call the running model when `face.model` names none: the
      model a transcript reports that the catalogue does not list. Empty when no model is known. */
  modelName?: string | null;
  efforts: readonly string[];
  speedShown: boolean;
  speedDetail: string;
  effortLocked: boolean;
  modelLocked: boolean;
  speedLocked: boolean;
  lockReason: string;
  /** Visible words for why reasoning and speed are held (no model, or one the pickers cannot send); absent when nothing is held. */
  hold?: string | null;
  onSelectEffort: (tier: string) => void;
  /** Codex's persistent mode, where it is offered or on; absent, there is no row. */
  persistent?: PersistentMode | null;
  onSelectModel: (id: string) => void;
  onSelectSpeed: (tier: SpeedTier) => void;
  /** The Ultra speed row, on a surface that offers it; absent, the rows are Standard and Fast. */
  ultra?: UltraRow | null;
  /** A speed choice that did not take, said beside the speed rows. */
  speedError?: string | null;
  onClose: () => void;
}

export function RuntimePopover({
  t, accessibleLabel, engine, modelOptions, account, nameOf, accountChoice, error, accountStart = null, menuLabel = null, ownAccounts = null, face, modelName = null, efforts, speedShown, speedDetail, panel, setPanel,
  effortLocked, modelLocked, speedLocked, lockReason, hold = null,
  onSelectEffort, persistent = null, onSelectModel, onSelectSpeed, ultra = null, speedError = null, onClose, at, owner,
}: PanelProps & {
  panel: Panel;
  setPanel: (p: Panel) => void;
  /* Viewport coordinates of the pill it belongs to. */
  at: { bottom: number; left: number };
  owner: Document;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  /* Read only once the Account panel opens, so the ordinary popover subscribes to no accounts store. */
  const [storeAccounts, setAccountOptions] = useState<readonly AccountOption[] | null>(null);
  const accountOptions = ownAccounts ?? storeAccounts;
  const [now] = useState(() => Date.now() / 1000);

  // Rows for the current panel (document order), each with an enabled flag.
  const rows = useMemo(() => buildRows({
    t, engine, modelOptions, face, modelName, efforts, speedShown, speedDetail, panel, effortLocked, modelLocked, speedLocked, lockReason,
    onSelectEffort, persistent, onSelectModel, onSelectSpeed, ultra, onOpenPanel: setPanel, accountChoice, accountOptions, nameOf, accountStart, now,
  }), [accountStart, now, t, engine, face, modelName, efforts, speedShown, speedDetail, panel, effortLocked, modelLocked, speedLocked, lockReason,
    onSelectEffort, persistent, onSelectModel, onSelectSpeed, ultra, setPanel, accountChoice, accountOptions, nameOf, modelOptions]);

  const focusableIndexes = useMemo(
    () => rows.map((row, index) => (row.enabled || row.unavailable ? index : -1)).filter((index) => index >= 0),
    [rows],
  );

  // On panel change, land focus on the checked row (or the first enabled row).
  /* eslint-disable react-hooks/set-state-in-effect -- roving-tabindex reset on
     panel swap must land together with the imperative focus move. */
  useEffect(() => {
    const checked = rows.findIndex((row) => row.checked && row.enabled);
    const first = checked >= 0 ? checked : focusableIndexes[0] ?? 0;
    setActiveIndex(first);
    rowRefs.current[first]?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel]);
  /* eslint-enable react-hooks/set-state-in-effect */

  useOverlayEscape(onClose);

  useEffect(() => {
    const away = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) onClose();
    };
    window.addEventListener("pointerdown", away);
    return () => window.removeEventListener("pointerdown", away);
  }, [onClose]);

  const moveTo = (index: number) => {
    setActiveIndex(index);
    rowRefs.current[index]?.focus();
  };
  const step = (delta: number) => {
    if (!focusableIndexes.length) return;
    const pos = focusableIndexes.indexOf(activeIndex);
    const nextPos = pos < 0 ? 0 : (pos + delta + focusableIndexes.length) % focusableIndexes.length;
    moveTo(focusableIndexes[nextPos]!);
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    switch (event.key) {
      case "ArrowDown": event.preventDefault(); step(1); break;
      case "ArrowUp": event.preventDefault(); step(-1); break;
      case "Home": event.preventDefault(); if (focusableIndexes.length) moveTo(focusableIndexes[0]!); break;
      case "End": event.preventDefault(); if (focusableIndexes.length) moveTo(focusableIndexes.at(-1)!); break;
      case "ArrowRight": {
        const row = rows[activeIndex];
        if (row?.submenu) { event.preventDefault(); setPanel(row.submenu); }
        break;
      }
      case "ArrowLeft": if (panel !== "root") { event.preventDefault(); setPanel("root"); } break;
      case "Escape": event.preventDefault(); onClose(); break;
      case "Enter":
      case " ": {
        event.preventDefault();
        const row = rows[activeIndex];
        if (row?.enabled) row.activate();
        break;
      }
      // WAI-APG menu: Tab closes and lets focus move on (the handler refocuses
      // the pill, so the un-prevented default advances past it).
      case "Tab": onClose(); break;
      default: break;
    }
  };

  /* PORTALLED, AND FIXED WHERE THE PILL IS. The composer's box is bounded and
     scrolls its own content (#1629), so an in-flow popover opening upward out of
     the control row lost its head above the box's top edge in a 600 x 500 card —
     with a row of the model list inside the part that was cut. It escapes the
     clip the same way the account menu escapes a card header that clips it, into
     the document this pill is actually in. */
  return createPortal(
    <div
      ref={rootRef}
      role="menu"
      aria-label={menuLabel ?? accessibleLabel ?? t("composer.runtimePill")}
      data-runtime-popover
      onKeyDown={onKeyDown}
      onPointerDown={(event) => event.stopPropagation()}
      style={{ bottom: at.bottom, left: at.left }}
      className={`fixed ${Z.popover} w-[240px] rounded-surface border border-border bg-raised p-1.5 shadow-2 motion-reduce:transition-none`}
    >
      {panel === "root" ? (
        <>
          {/* Which account the conversation runs on (#1795). The desktop card
              carries the badge in its header; the popover is where the runtime
              is chosen, so it says it here too. */}
          {(engine !== "copilot" && engine !== "antigravity" || accountStart) && (error ?? accountStart ?? accountLine(t, account, accountChoice, nameOf)) ? (
            <div className={`px-2 pb-1 pt-1.5 text-label ${error ? "break-words text-danger" : "text-muted"}`} data-runtime-popover-account>
              {error ?? accountStart ?? accountLine(t, account, accountChoice, nameOf)}
            </div>
          ) : null}
          {hold ? <p className="px-2 pb-1 text-label text-muted" data-runtime-hold>{hold}</p> : null}
          <RowGroup label={t("composer.reasoningGroup")}>
            {rows.filter((row) => row.kind === "tier").map((row) => (
              <MenuRow key={row.key} row={row} active={rows.indexOf(row) === activeIndex} refFor={(el) => { rowRefs.current[rows.indexOf(row)] = el; }} />
            ))}
          </RowGroup>
          <div className="mx-2 my-1 border-t border-border/70" role="separator" />
          {rows.filter((row) => row.kind === "mode").map((row) => (
            <div key={row.key} role="none">
              <MenuRow row={row} active={rows.indexOf(row) === activeIndex} refFor={(el) => { rowRefs.current[rows.indexOf(row)] = el; }} />
              <div className="mx-2 my-1 border-t border-border/70" role="separator" />
            </div>
          ))}
          {rows.filter((row) => row.kind === "submenu").map((row) => (
            <MenuRow key={row.key} row={row} active={rows.indexOf(row) === activeIndex} refFor={(el) => { rowRefs.current[rows.indexOf(row)] = el; }} />
          ))}
        </>
      ) : (
        <div role="group" aria-label={panel === "model" ? t("composer.modelGroup") : panel === "account" ? t("mobile2.composer.accountGroup") : t("composer.speedGroup")}>
          {panel === "account" && accountChoice && engine !== "copilot" && engine !== "antigravity" && !ownAccounts ? <EngineAccountsFeed engine={engine} onAccounts={setAccountOptions} /> : null}
          {rows.map((row, index) => (
            <MenuRow key={row.key} row={row} active={index === activeIndex} refFor={(el) => { rowRefs.current[index] = el; }} />
          ))}
          {panel === "speed" && speedError ? <p className="break-words px-2 pb-1 pt-1 text-label leading-snug text-danger" data-runtime-speed-error>{speedError}</p> : null}
        </div>
      )}
    </div>,
    owner.body,
  );
}

function RowGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      {/* §3.6 sentence-case group label, no uppercase. */}
      <div className="px-2 pb-1 pt-1.5 text-label font-semibold text-secondary">{label}</div>
      <div role="group" aria-label={label}>{children}</div>
    </>
  );
}

interface Row {
  key: string;
  kind: "tier" | "mode" | "submenu" | "back" | "model" | "speed" | "account";
  label: string;
  /** Accessible name when it must differ from the visible label (the back row:
      "Back — Model", so it never collides with the submenu row's name). */
  ariaLabel?: string;
  detail?: string;
  /** The detail names what the row does (take a waiting pick back), in the accent colour. */
  detailAction?: boolean;
  checked: boolean;
  enabled: boolean;
  /** A choice the account cannot take, kept in the arrow-key order so its note is announced; activating it does nothing. */
  unavailable?: boolean;
  reason?: string;
  /** Why the row cannot be chosen, as a visible line under it rather than a tooltip. */
  note?: string;
  submenu?: "model" | "speed" | "account";
  role: "menuitemradio" | "menuitemcheckbox" | "menuitem";
  /** An account row's weekly limit left, drawn as the footer draws it; absent without a weekly reading. */
  weekly?: WeeklyLeft | null;
  /** Some account row of the list has a weekly reading, so every account row keeps the weekly column. */
  weeklyColumn?: boolean;
  /** The pointer's hint: the weekly window with its reset. */
  hint?: string;
  activate: () => void;
}

export interface AccountOption {
  id: string;
  label: string;
  /** The account's own readings from the accounts store, which the sidebar footer draws too. */
  limits?: AccountLimits | null;
  /** False for an account of a member's pool that is not signed in: listed, but it cannot take a launch
      and offers no way to sign in. Absent means signed in. */
  signedIn?: boolean;
}

/** Feeds the popover's Account panel the engine's signed-in accounts while that panel is open. */
function EngineAccountsFeed({ engine, onAccounts }: {
  engine: "claude" | "codex";
  onAccounts: (accounts: readonly AccountOption[]) => void;
}) {
  const state = useEngineAccounts(engine);
  useEffect(() => {
    onAccounts(state.accounts
      .filter((option) => option.authPresent && (option.authHealth ?? "unknown") !== "signed_out" && !option.loginPending)
      .map((option) => ({ id: option.id, label: option.label, limits: option.limits ?? null })));
  }, [onAccounts, state.accounts]);
  return null;
}

function buildRows({
  t, engine, modelOptions, face, modelName, efforts, speedShown, speedDetail, panel, effortLocked, modelLocked, speedLocked, lockReason,
  onSelectEffort, persistent = null, onSelectModel, onSelectSpeed, ultra = null, onOpenPanel, accountChoice, accountOptions, nameOf, accountStart, now,
}: Omit<PanelProps, "onClose" | "account" | "accessibleLabel"> & {
  panel: Panel;
  onOpenPanel: (panel: Panel) => void;
  accountOptions?: readonly AccountOption[] | null;
  /** The moment the weekly readings are judged at (Unix seconds). */
  now: number;
}): Row[] {
  const back = (label: string): Row => ({
    key: "back", kind: "back", label, checked: false, enabled: true, role: "menuitem",
    // "Back — Model" / «Назад — Модель»: the visible row shows the panel name
    // (‹ Model), the accessible name says what activating it does (§9).
    ariaLabel: `${t("composer.backTo")} — ${label}`,
    activate: () => onOpenPanel("root"),
  });
  if (panel === "model") {
    return [
      back(t("composer.modelGroup")),
      ...modelOptions.map((model): Row => ({
        key: model.id,
        kind: "model",
        label: model.label,
        checked: face.model === model.id,
        enabled: !modelLocked,
        reason: modelLocked ? lockReason : undefined,
        role: "menuitemradio",
        activate: () => onSelectModel(model.id),
      })),
    ];
  }
  if (panel === "account" && accountChoice) {
    /* The account it runs on is always a row, so a waiting pick can be taken back even when that account is
       the legacy home the accounts list does not enumerate. */
    const options = accountOptions ?? [];
    /* A new agent that has picked nothing runs on no account yet: there is no row to take back. */
    const listed: readonly AccountOption[] = !accountChoice.runsOn || options.some((option) => option.id === accountChoice.runsOn)
      ? options
      : [{ id: accountChoice.runsOn, label: nameOf(accountChoice.runsOn) }, ...options];
    const tint = engineTintOf(engine).color;
    const weeklies = listed.map((option) => engine === "copilot" || engine === "antigravity" ? null : accountWeeklyLeft(option.limits, now, tint));
    const weeklyColumn = weeklies.some(Boolean);
    return [
      back(t("mobile2.composer.accountGroup")),
      ...listed.map((option, index): Row => {
        const weekly = weeklies[index];
        /* While a pick waits, the running account is the way back, and says so as the action it is: the head
           above already names it as the one the conversation runs on (#1846 critique). */
        const detail: Pick<Row, "detail" | "detailAction"> = option.id !== accountChoice.runsOn || accountStart !== null
          ? {}
          : accountChoice.next === accountChoice.runsOn
            ? { detail: t("mobile2.composer.accountCurrent") }
            : accountChoice.applying
              ? { detail: t("mobile2.composer.accountSwitching") }
              : { detail: t("mobile2.composer.accountCancelSwitch"), detailAction: true };
        return {
          key: `account-${option.id}`,
          kind: "account",
          label: option.label,
          ...detail,
          /* The weekly limit left, as the footer and the launch chips draw it; the name says it in words. */
          weekly,
          weeklyColumn,
          ...(weekly ? { hint: weeklyLeftHint(t, weekly, now), ariaLabel: [option.label, weeklyLeftAria(t, weekly), detail.detail].filter(Boolean).join(" · ") } : {}),
          checked: option.id === accountChoice.next,
          /* A move under way cannot be taken back, so the account it leaves is not a choice until it lands.
             A pool account that is not signed in is listed and cannot be chosen: a member has no sign-in. */
          enabled: option.signedIn !== false && !(accountChoice.applying && option.id === accountChoice.runsOn && accountChoice.next !== accountChoice.runsOn),
          ...(option.signedIn === false ? { unavailable: true, note: t("draft.accountNotSignedIn") } : {}),
          role: "menuitemradio",
          activate: () => accountChoice.pick(option.id),
        };
      }),
    ];
  }
  if (panel === "speed") {
    const tier = speedTierOf(face);
    const lock = { enabled: !speedLocked, reason: speedLocked ? lockReason : undefined };
    return [
      back(t("composer.speedGroup")),
      { key: "standard", kind: "speed", label: t("composer.speedStandard"), checked: tier === "default", ...lock, role: "menuitemradio", activate: () => onSelectSpeed("default") },
      { key: "fast", kind: "speed", label: t("composer.speedFastTier"), checked: tier !== "default" && !(ultra && tier === ULTRA_TIER), ...lock, role: "menuitemradio", activate: () => onSelectSpeed("priority") },
      ...(ultra ? [{
        key: ULTRA_TIER, kind: "speed" as const, label: t("composer.speedUltraTier"), checked: tier === ULTRA_TIER,
        enabled: lock.enabled && ultra.enabled, unavailable: lock.enabled && !ultra.enabled,
        reason: lock.reason, note: lock.reason ? undefined : ultra.reason ?? undefined,
        role: "menuitemradio" as const, activate: () => onSelectSpeed(ULTRA_TIER),
      }] : []),
    ];
  }
  const tiers = efforts.map((tier): Row => ({
    key: `tier-${tier}`,
    kind: "tier",
    label: reasoningTierLabel(t, tier),
    checked: face.effort === tier,
    enabled: !effortLocked,
    reason: effortLocked ? lockReason : undefined,
    role: "menuitemradio",
    activate: () => onSelectEffort(tier),
  }));
  const submenus: Row[] = [
    {
      key: "model", kind: "submenu", label: t("composer.modelGroup"),
      detail: face.model ? modelOptions.find((m) => m.id === face.model)?.shortLabel ?? face.model : modelName ?? "",
      checked: false, enabled: true, submenu: "model", role: "menuitem", activate: () => onOpenPanel("model"),
    },
  ];
  if (speedShown) {
    submenus.push({
      key: "speed", kind: "submenu", label: t("composer.speedGroup"),
      detail: speedDetail,
      checked: false, enabled: true, submenu: "speed", role: "menuitem", activate: () => onOpenPanel("speed"),
    });
  }
  /* A structured conversation chooses its own account here, and the row says where the next message goes. */
  if (accountChoice) {
    submenus.push({
      key: "account", kind: "submenu", label: t("mobile2.composer.accountGroup"),
      detail: accountChoice.next ? nameOf(accountChoice.next) : t(accountChoice.noneSignedIn ? "draft.accountNotSignedIn" : "draft.accountAutomatic"),
      checked: false, enabled: true, submenu: "account", role: "menuitem", activate: () => onOpenPanel("account"),
    });
  }
  const mode: Row[] = persistent ? [{
    key: "persistent", kind: "mode", label: t("reasoningTier.persistent"), note: t("reasoningTier.persistentHint"),
    checked: persistent.on, enabled: !effortLocked, reason: effortLocked ? lockReason : undefined,
    role: "menuitemcheckbox", activate: persistent.toggle,
  }] : [];
  return [...tiers, ...mode, ...submenus];
}

/** A single popover row; the container wires `activate` and the roving-focus
    ref through props so this stays purely presentational and testable. */
function MenuRow({
  row, active, refFor,
}: {
  row: Row;
  active: boolean;
  refFor: (el: HTMLButtonElement | null) => void;
}) {
  const accessibleName = row.reason ? `${row.label} — ${row.reason}` : row.label;
  const noteId = useId();
  if (row.kind === "back") {
    return (
      <button
        ref={refFor}
        type="button"
        role="menuitem"
        tabIndex={active ? 0 : -1}
        aria-label={row.ariaLabel}
        onClick={row.activate}
        data-runtime-row="back"
        className="flex w-full items-center gap-1 rounded-control px-2 py-1.5 text-left text-ui font-semibold text-secondary hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
      >
        <ChevronLeft className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
        {row.label}
      </button>
    );
  }
  const isSubmenu = row.kind === "submenu";
  return (
    <>
    <button
      ref={refFor}
      type="button"
      role={row.role}
      aria-checked={row.role !== "menuitem" ? row.checked : undefined}
      aria-haspopup={isSubmenu ? "menu" : undefined}
      aria-disabled={!row.enabled || undefined}
      disabled={!row.enabled && !row.unavailable}
      tabIndex={active ? 0 : -1}
      aria-label={row.reason ? accessibleName : row.ariaLabel}
      aria-describedby={row.note ? noteId : undefined}
      title={row.reason ?? row.hint}
      onClick={row.enabled ? row.activate : undefined}
      data-runtime-row={row.kind}
      data-runtime-value={row.key}
      className={`flex min-h-[28px] w-full items-center gap-2 rounded-control px-2 py-1 text-left text-ui hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 ${
        row.checked ? "text-primary" : "text-secondary"
      }`}
    >
      {/* An account is named by its label and nothing else tells two of them apart, so a long one wraps between words. */}
      <span className={`min-w-0 flex-1 ${row.kind === "account" ? "break-words" : "truncate"}`} data-runtime-row-label>{row.label}</span>
      {row.detail ? (
        <span className={`shrink-0 text-caption ${row.detailAction ? "font-semibold text-accent" : "text-muted"}`} data-runtime-row-detail={row.detailAction ? "action" : undefined}>{row.detail}</span>
      ) : null}
      {row.checked ? <Check className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden /> : null}
      {isSubmenu ? <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden /> : null}
      {row.kind === "account" ? <WeeklyColumn weekly={row.weekly} shown={Boolean(row.weeklyColumn)} /> : null}
    </button>
    {/* Outside the button, so the reason keeps full contrast while the row is dimmed. */}
    {row.note ? <span id={noteId} role="none" className="block px-2 pb-1 text-caption leading-snug text-muted" data-runtime-row-note>{row.note}</span> : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// The phone's «Next message» sheet (mobile v2 §4.4) — the chip inside the
// composer box opens this and nothing else: an Account group first while the
// account is at its limit, then Model, Reasoning, and Speed for Codex. Stacked
// radio rows, no submenu, stays open on select.
// ---------------------------------------------------------------------------

export function RuntimeSheet({
  t, accessibleLabel, engine, modelOptions, account, nameOf, accountChoice, error, accountStart = null, menuLabel = null, ownAccounts = null, owner, face, modelName = null, efforts, speedShown, speedDetail,
  effortLocked, modelLocked, speedLocked, lockReason, hold = null, limit = null, heading = null, tierName = null, speedPending = null,
  onSelectEffort, persistent = null, onSelectModel, onSelectSpeed, ultra = null, speedError = null, delivery = null, onClose,
}: PanelProps & {
  /** How the next message is delivered: its switches stand first, the other
      ways to send it last. */
  delivery?: readonly SendMenuAction[] | null;
  limit?: RateLimitState | null;
  /** A non-standard tier the conversation runs at, named in the summary as the desktop face names it. */
  tierName?: string | null;
  /** A speed choice whose action is still answering: its row says so until it does. */
  speedPending?: SpeedTier | null;
  owner: Document;
  /** What the sheet is called and what its rows apply to, where that is not a conversation's next message:
      a new agent's composer names the agent it is about to start. */
  heading?: { title: string; summary: string } | null;
}) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const speedErrorRef = useRef<HTMLParagraphElement>(null);
  const immediate = Boolean(accountChoice?.immediate);
  const speed = speedTierOf(face);
  /* The sheet covers the face and its «switch pending»: the row that was tapped says it instead. */
  const pendingWords = t("runtimeConfig.pending");

  useOverlayEscape(onClose);

  /* A refusal lands under the last Speed row, which the operator scrolled to
     in order to tap it, so its lines grow below the sheet's bottom edge:
     bring the whole reason into view when it appears, with the section's and
     the sheet's bottom padding below it (scroll-mb-5). */
  useEffect(() => {
    if (speedError) speedErrorRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [speedError]);

  useEffect(() => {
    sheetRef.current?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [onClose]);

  /* PORTALLED, LIKE THE POPOVER BESIDE IT. `fixed` is measured against the
     nearest ancestor that establishes a containing block, and the phone's
     conversation pane has one, so the sheet was laid out inside the PANE: its
     grab bar, its title and most of the Model group sat above the visible area
     and the backdrop that closes it was clipped away with them (#1795). It
     escapes the same way the popover escaped the composer's scrolling box
     (#1629) — into the document the pill is actually in. */
  return createPortal(
    <div
      className={`fixed inset-0 ${Z.popover} flex items-end justify-center bg-black/40`}
      role="presentation"
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={heading?.title ?? menuLabel ?? accessibleLabel ?? t("composer.runtimePill")}
        tabIndex={-1}
        data-runtime-sheet
        data-mobile2-sheet="model"
        className="max-h-[80vh] w-full max-w-[440px] overflow-y-auto rounded-t-[16px] bg-card p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-2 focus-visible:outline-none"
      >
        {/* The grab bar and the header stay put while the groups scroll under
            them: a Codex sheet (Model, Reasoning, Speed) or a fourth account
            pushed the title and the way out off the top of the scroller. It
            sticks over the scroller's top padding too, or a scrolled row shows
            through that band above it. */}
        <div className="sticky -top-3 z-[1] -mx-3 -mt-3 bg-card px-3 pt-3" data-runtime-sheet-header>
          <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-border" aria-hidden />
          <div className="mb-2 flex items-start gap-2">
            <div className="min-w-0 flex-1">
              {/* The sheet names itself (§4.4) — it is not «settings», it is
                  what the NEXT message will be sent with. */}
              <h2 className="px-1 text-title font-semibold leading-tight text-primary">{heading?.title ?? t(immediate ? "mobile2.composer.stageSheetTitle" : "mobile2.composer.sheetTitle")}</h2>
              {/* What the sheet is FOR, in one line (§4.4): every row below
                  changes the next message, never the turn already running. */}
              <p className="px-1 text-label leading-snug text-secondary" data-mobile2-next-message>
                {/* A running stage has no next message to wait for: the tap stops its turn. */}
                {heading?.summary ?? (immediate
                  ? t("mobile2.composer.stageNow")
                  : (face.model || modelName)
                    ? t("mobile2.composer.nextMessage", { model: face.model ? modelShortLabel(engine, face.model) : modelName!, effort: `${reasoningTierLabel(t, face.effort)}${tierName ? ` · ${tierName}` : ""}` })
                    : t("mobile2.composer.nextMessageNoModel", { effort: `${reasoningTierLabel(t, face.effort)}${tierName ? ` · ${tierName}` : ""}` }))}
              </p>
            </div>
            {/* A phone has no Escape and the backdrop is a guess, so the way out
                is a control the operator can see (#1795). */}
            <button
              type="button"
              data-runtime-sheet-close
              aria-label={t("common.close")}
              onClick={onClose}
              className="-mr-1 flex h-11 w-11 shrink-0 items-center justify-center rounded-control text-secondary active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            >
              <X className="h-5 w-5" aria-hidden />
            </button>
          </div>
        </div>

        {delivery?.filter((action) => action.checked !== undefined).map((action) => <DeliveryRow key={action.id} action={action} onClose={onClose} />)}

        {engine !== "copilot" && engine !== "antigravity" ? (
          <AccountSection t={t} engine={engine} account={account} nameOf={nameOf} limit={limit} choice={accountChoice ?? null} start={accountStart} error={error ?? null} listed={ownAccounts} />
        ) : ownAccounts && accountChoice ? (
          <div data-runtime-sheet-accounts>
            <SheetSection label={t("mobile2.composer.accountGroup")}>
              {ownAccounts.map((option) => (
                <SheetRow key={option.id} label={option.label} checked={option.id === accountChoice.next} onSelect={() => accountChoice.pick(option.id)} />
              ))}
            </SheetSection>
          </div>
        ) : null}

        {hold ? <p className="mb-2 px-1 text-label text-muted" data-runtime-hold>{hold}</p> : null}

        <SheetSection label={t("composer.modelGroup")}>
          {modelOptions.map((model) => (
            <SheetRow
              key={model.id}
              label={model.label}
              checked={face.model === model.id}
              disabled={modelLocked}
              reason={modelLocked ? lockReason : undefined}
              onSelect={() => onSelectModel(model.id)}
            />
          ))}
        </SheetSection>

        <SheetSection label={t("composer.reasoningGroup")}>
          {efforts.map((tier) => (
            <SheetRow
              key={tier}
              label={reasoningTierLabel(t, tier)}
              checked={face.effort === tier}
              disabled={effortLocked}
              reason={effortLocked ? lockReason : undefined}
              onSelect={() => onSelectEffort(tier)}
            />
          ))}
        </SheetSection>

        {persistent ? (
          <div className="mb-2 border-t border-border pt-2" data-runtime-persistent>
            <SheetRow role="switch" label={t("reasoningTier.persistent")} note={t("reasoningTier.persistentHint")} checked={persistent.on}
              disabled={effortLocked} reason={effortLocked ? lockReason : undefined} onSelect={persistent.toggle} />
          </div>
        ) : null}

        {speedShown ? (
          <SheetSection label={t("composer.speedGroup")}>
            <SheetRow label={t("composer.speedStandard")} checked={speed === "default"} disabled={speedLocked} reason={speedLocked ? lockReason : undefined} pending={speedPending === "default" ? pendingWords : undefined} onSelect={() => onSelectSpeed("default")} />
            <SheetRow
              label={speedDetail === t("composer.speedStandard") || (ultra && speed === ULTRA_TIER) ? t("composer.speedFastTier") : speedDetail}
              checked={speed !== "default" && !(ultra && speed === ULTRA_TIER)}
              disabled={speedLocked}
              reason={speedLocked ? lockReason : undefined}
              pending={speedPending === "priority" ? pendingWords : undefined}
              onSelect={() => onSelectSpeed("priority")}
            />
            {ultra ? (
              <SheetRow
                label={t("composer.speedUltraTier")}
                checked={speed === ULTRA_TIER}
                disabled={speedLocked}
                unavailable={!speedLocked && !ultra.enabled}
                reason={speedLocked ? lockReason : undefined}
                note={speedLocked ? undefined : ultra.reason ?? undefined}
                pending={speedPending === ULTRA_TIER ? pendingWords : undefined}
                value={ULTRA_TIER}
                onSelect={() => onSelectSpeed(ULTRA_TIER)}
              />
            ) : null}
            {speedError ? <p ref={speedErrorRef} className="break-words scroll-mb-5 px-2 pt-1 text-label leading-snug text-danger" data-runtime-speed-error>{speedError}</p> : null}
          </SheetSection>
        ) : null}

        {delivery?.some((action) => action.checked === undefined) ? (
          <div data-runtime-sheet-delivery>
            <div className="mb-1 px-1 text-label font-semibold text-secondary">{t("composer.sendMenuTitle")}</div>
            {delivery.filter((action) => action.checked === undefined).map((action) => <DeliveryRow key={action.id} action={action} onClose={onClose} />)}
          </div>
        ) : null}
      </div>
    </div>,
    owner.body,
  );
}

/** One way to deliver the next message: a switch, or an action that sends it. */
function DeliveryRow({ action, onClose }: { action: SendMenuAction; onClose: () => void }) {
  const setting = action.checked !== undefined;
  return (
    <button
      type="button"
      role={setting ? "switch" : undefined}
      aria-checked={action.checked}
      disabled={action.disabled}
      data-delivery={action.id}
      onClick={() => {
        action.onSelect();
        if (!setting) onClose();
      }}
      className="mb-1 flex min-h-11 w-full items-center gap-3 rounded-control px-2 py-1 text-left hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-body text-primary">{action.label}</span>
        {action.description ? <span className="block text-label leading-snug text-secondary">{action.description}</span> : null}
      </span>
      {setting ? <SwitchTrack on={action.checked!} /> : null}
    </button>
  );
}

/** The track every switch of the sheet draws, in both of its states. */
function SwitchTrack({ on }: { on: boolean }) {
  return (
    <span aria-hidden data-runtime-switch={on ? "on" : "off"} className={`relative inline-flex h-6 w-10 shrink-0 rounded-full transition-colors ${on ? "bg-accent" : "bg-muted"}`}>
      <span className={`absolute top-[3px] h-[18px] w-[18px] rounded-full bg-card transition-[left] ${on ? "left-[19px]" : "left-[3px]"}`} />
    </span>
  );
}

function SheetSection({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mb-2" role="radiogroup" aria-label={label}>
      <div className="mb-1 px-1 text-label font-semibold text-secondary">{label}</div>
      {children}
    </div>
  );
}

/** The reset wall as a clock, or null when the engine reported no time. */
function limitResetClock(limit: RateLimitState): string | null {
  if (limit.resetAt === null) return null;
  const at = new Date(limit.resetAt * 1000);
  if (Number.isNaN(at.getTime())) return null;
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

/**
 * The Account group the sheet leads with (mobile v2 §4.4, P2-8, #1795). It is
 * always present, because «which account is this going to» is a question the
 * operator had no answer to anywhere on the phone, and it names the account
 * this conversation runs on even when that account is the legacy home and so
 * has no row of its own. Four row kinds, and the rule P2-8 is about is the
 * last one:
 *
 *  - the blocked account, naming its wall (`limit · resets 16:40`), inert;
 *  - an account that is not signed in as a `sign in →` row, WHATEVER ELSE it
 *    is. It opens the device sign-in and NEVER becomes the launch target on
 *    that tap: the limit stays until an authenticated account is chosen,
 *    because an account whose credentials have not come back cannot take a
 *    message — and one that is still selected after a sign-out needs that row
 *    more than any other, not a marker saying the next message goes there;
 *  - the account the next message WILL go to, checked and inert — choosing
 *    what is already chosen changes nothing, exactly as a re-tapped model row;
 *  - every other AUTHENTICATED account as a `ready` row — one tap sends the
 *    next message there, the same `select` the accounts screen uses.
 *
 * The account this conversation RUNS ON carries its own quiet tag on whichever
 * of those rows it lands.
 *
 * The sign-in row exists exactly where the accounts screen's does — Claude's
 * `retryLogin`. Codex has no in-place sign-in for an existing account there
 * either, so its signed-out row states the fact and stays inert rather than
 * offering a tap that would do nothing.
 *
 * Mounted with the sheet and nothing else, so the ordinary chip still
 * subscribes to the accounts store only while the sheet is open.
 */
function AccountSection(props: AccountSectionProps & {
  /** The accounts of a member's pool, for a surface that lists them itself: no accounts store is read, and no
      sign-in or choice outside `choice` is offered (a member has neither). */
  listed?: readonly AccountOption[] | null;
}) {
  const { listed, ...rest } = props;
  return listed ? <ListedAccountSection {...rest} listed={listed} /> : <StoreAccountSection {...rest} />;
}

interface AccountSectionProps {
  t: TFunction;
  engine: "claude" | "codex";
  /** The account this conversation runs on. */
  account: string;
  nameOf: (id: string) => string;
  limit: RateLimitState | null;
  /** A structured conversation chooses its own account (#1846): a tap records its intended account at once,
      and the conversation moves there with its next message. Absent, a tap moves the engine's launch account. */
  choice: AccountChoice | null;
  /** See `PanelProps.accountStart`. */
  start?: string | null;
  error: string | null;
}

/** One account row of the sheet, whichever store or list it came from. */
interface SheetAccount {
  id: string;
  label: string;
  /** Signed in and able to take a message. */
  authenticated: boolean;
  limits?: AccountLimits | null;
}

/** What the rows may do. A list the caller owns offers no sign-in and no engine-wide select. */
interface SheetAccountActions {
  /** The engine's launch account, where a tap moves it. */
  active: string;
  /** An account change is under way: the rows wait. */
  mutating: boolean;
  signIn: ((id: string) => void) | null;
  select: ((id: string) => void) | null;
  challenge: { code: string } | null;
}

function StoreAccountSection(props: AccountSectionProps) {
  const state = useEngineAccounts(props.engine);
  const rows = state.accounts.map((option): SheetAccount => ({
    id: option.id, label: option.label, limits: option.limits,
    authenticated: option.authPresent && (option.authHealth ?? "unknown") !== "signed_out" && !option.loginPending,
  }));
  return (
    <AccountSectionRows
      {...props}
      rows={rows}
      actions={{
        active: state.active, mutating: state.mutation !== null,
        signIn: (id) => { void state.retryLogin(id); },
        select: (id) => { void state.select(id); },
        challenge: state.challenge,
      }}
    />
  );
}

function ListedAccountSection({ listed, ...props }: AccountSectionProps & { listed: readonly AccountOption[] }) {
  const rows = listed.map((option): SheetAccount => ({ id: option.id, label: option.label, limits: option.limits, authenticated: option.signedIn !== false }));
  return <AccountSectionRows {...props} rows={rows} actions={{ active: props.choice?.next ?? "", mutating: false, signIn: null, select: null, challenge: null }} />;
}

function AccountSectionRows({ t, engine, account, nameOf, limit, choice, start = null, error, rows, actions }: AccountSectionProps & {
  rows: readonly SheetAccount[];
  actions: SheetAccountActions;
}) {
  const reset = limit ? limitResetClock(limit) : null;
  const [now] = useState(() => Date.now() / 1000);
  const tint = engineTintOf(engine).color;
  /* The wall first, then the account this conversation runs on, then the rest
     in the order the accounts screen lists them. */
  const rank = (id: string) => (limit && id === limit.accountId ? 0 : id === account ? 1 : 2);
  const ordered = [...rows].sort((a, b) => rank(a.id) - rank(b.id));
  const authenticatedOf = (option: SheetAccount) => option.authenticated;
  /* An account that cannot take a message shows its state instead of its weekly reading. */
  const weeklies = ordered.map((option) => authenticatedOf(option) ? accountWeeklyLeft(option.limits, now, tint) : null);
  const weeklyColumn = weeklies.some(Boolean);
  return (
    <div className="mb-2" data-runtime-sheet-accounts>
      <div className="mb-1 flex min-w-0 items-baseline gap-2 px-1">
        <span className="shrink-0 text-label font-semibold text-secondary">{t("mobile2.composer.accountGroup")}</span>
        {/* Named even when no row carries it: the legacy home is an account
            the accounts list does not enumerate. */}
        <span className={`min-w-0 text-label ${error ? "break-words text-danger" : start !== null ? "break-words text-muted" : "truncate text-muted"}`} data-runtime-sheet-account-current>
          {error ?? start ?? accountLine(t, account, choice, nameOf)}
        </span>
      </div>
      {ordered.map((option, index) => {
        const blocked = limit !== null && option.id === limit.accountId;
        /* Two different facts, and the sheet was only telling one of them: where
           this conversation RUNS (its transcript's account) and where the NEXT
           message goes (the account the engine launches from, which the select
           below moves). A tap that moved the second one changed nothing on
           screen while only the first was marked (#1795 critique P1). */
        const current = option.id === account;
        const authenticated = authenticatedOf(option);
        const signInReachable = !authenticated && engine === "claude" && actions.signIn !== null;
        /* Credentials outrank the selection. The accounts API keeps an account
           selected across a sign-out and a credential expiry, so the account
           the engine would launch from can be one that cannot take a message:
           marking it «next message» and making it inert took its sign-in row
           away, which is the one thing that could fix it (#1795 review P2). */
        const next = !blocked && authenticated && option.id === (choice ? choice.next : actions.active);
        /* Already the target, or walled, or unreachable: nothing to send. */
        /* While a pick waits, the account it runs on is the way back, and says so (#1846); once a message
           engaged the pick and the move is under way, it is too late for that. */
        const leaving = Boolean(choice) && current && !next && choice!.next !== account;
        const switching = leaving && choice!.applying;
        const cancels = leaving && !switching;
        /* A list the caller owns has no engine-wide select: without a choice its rows are only read. */
        const inert = blocked || next || switching || (!authenticated && !signInReachable) || (!choice && actions.select === null);
        /* The weekly limit left, as the footer and the launch chips draw it. */
        const weekly = weeklies[index];
        const stateName = blocked
          ? t("mobile2.composer.accountAtLimit", { account: option.label, time: reset ?? "" }).trim()
          : !authenticated
            ? t("mobile2.composer.accountSignInAria", { account: option.label })
            : next
              ? start !== null ? option.label : t(choice?.immediate ? "mobile2.composer.accountStageAria" : "mobile2.composer.accountNextAria", { account: option.label })
              : switching
                ? t("mobile2.composer.accountSwitchingAria", { account: option.label })
                : cancels
                ? t("mobile2.composer.accountCancelSwitchAria", { account: option.label })
                : start !== null
                ? t("draft.accountStartAria", { account: option.label })
                : t(choice?.immediate ? "mobile2.composer.accountStageReadyAria" : "mobile2.composer.accountReadyAria", { account: option.label });
        return (
          <button
            key={option.id}
            type="button"
            data-runtime-sheet-account={option.id}
            data-runtime-account-state={blocked ? "limit" : !authenticated ? "needs-sign-in" : current ? "current" : "ready"}
            data-runtime-account-next={next ? "true" : undefined}
            disabled={inert || (!choice && actions.mutating)}
            aria-disabled={inert || undefined}
            aria-label={weekly ? `${stateName} · ${weeklyLeftAria(t, weekly)}` : stateName}
            title={weekly ? weeklyLeftHint(t, weekly, now) : undefined}
            onClick={() => {
              if (inert) return;
              /* An account that is not signed in goes to the device sign-in and
                 stays out of the launch: `select` is never reached from here. */
              if (!authenticated) actions.signIn?.(option.id);
              else if (choice) choice.pick(option.id);
              else actions.select?.(option.id);
            }}
            className={`flex min-h-11 w-full items-center gap-2 rounded-control px-2 py-1.5 text-left text-body focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-100 ${
              blocked || (!authenticated && !signInReachable) ? "text-secondary" : "text-primary"
            } ${inert ? "" : "active:bg-sunken"}`}
          >
            {/* The weekly column takes room the label had, so a long name wraps between words instead of losing its end. */}
            <span className="min-w-0 flex-1 break-words" data-runtime-account-label>{option.label}</span>
            {/* Where the conversation runs, wherever that row ends up. */}
            {current && start === null ? (
              <span className="shrink-0 text-label font-semibold text-muted" data-runtime-account-current-tag>
                {t("mobile2.composer.accountCurrent")}
              </span>
            ) : null}
            {blocked ? (
              <span className="shrink-0 rounded-full bg-warning-soft px-2 py-0.5 text-caption font-bold text-warning">
                {reset === null ? t("mobile2.composer.accountLimitBadge") : t("mobile2.composer.accountLimitBadgeAt", { time: reset })}
              </span>
            ) : signInReachable ? (
              <span className="inline-flex shrink-0 items-center gap-1 text-label font-semibold text-accent">
                {t("mobile2.composer.accountSignIn")}
                <ChevronRight className="h-3.5 w-3.5" aria-hidden />
              </span>
            ) : !authenticated && actions.signIn === null ? (
              /* A member has no sign-in: the state is named and carries no action's weight (workspaces W1). */
              <span className="shrink-0 text-label text-muted" data-runtime-account-not-signed-in>{t("draft.accountNotSignedIn")}</span>
            ) : !authenticated ? (
              <span className="shrink-0 text-label font-semibold text-muted">{t("mobile2.composer.accountNeedsSignIn")}</span>
            ) : next ? (
              <>
                {start !== null ? null : <span className="shrink-0 text-label font-semibold text-accent">{t(choice?.immediate ? "mobile2.composer.accountStage" : "mobile2.composer.accountNext")}</span>}
                <Check className="h-4 w-4 shrink-0 text-accent" aria-hidden />
              </>
            ) : switching ? (
              <span className="shrink-0 text-label font-semibold text-muted" data-runtime-account-switching>{t("mobile2.composer.accountSwitching")}</span>
            ) : cancels ? (
              <span className="shrink-0 text-label font-semibold text-accent" data-runtime-account-cancel>{t("mobile2.composer.accountCancelSwitch")}</span>
            ) : (
              <span className="shrink-0 text-label font-semibold text-muted">{t("mobile2.composer.accountReady")}</span>
            )}
            <WeeklyColumn weekly={weekly} shown={weeklyColumn} />
          </button>
        );
      })}
      {actions.challenge ? (
        <p className="px-2 py-1 text-label leading-snug text-secondary" data-runtime-sheet-device-auth>
          {t("mobile2.composer.deviceCode", { code: actions.challenge.code })}
        </p>
      ) : null}
    </div>
  );
}

function SheetRow({
  label, checked, disabled = false, unavailable = false, reason, note, pending, value, onSelect, role = "radio",
}: {
  role?: "radio" | "switch";
  label: string;
  checked: boolean;
  disabled?: boolean;
  /** A choice the account cannot take: still reached by Tab so its note is read, and choosing it does nothing. */
  unavailable?: boolean;
  reason?: string;
  /** Why the row cannot be chosen, as visible text under it: a phone has no tooltip. */
  note?: string;
  /** The words a choice still being applied carries, beside a spinner in place of its check. */
  pending?: string;
  value?: string;
  onSelect: () => void;
}) {
  const noteId = useId();
  return (
    <>
    <button
      type="button"
      role={role}
      aria-checked={checked}
      aria-disabled={disabled || unavailable || undefined}
      disabled={disabled}
      aria-label={reason ? `${label} — ${reason}` : undefined}
      aria-describedby={note ? noteId : undefined}
      aria-busy={pending ? true : undefined}
      title={reason}
      onClick={unavailable ? undefined : onSelect}
      data-runtime-sheet-row
      data-runtime-sheet-value={value}
      className={`flex min-h-11 w-full items-center gap-2 rounded-control px-2 text-left text-body hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50 aria-disabled:opacity-50 ${
        checked || role === "switch" ? "text-primary" : "text-secondary"
      }`}
    >
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {pending ? (
        <>
          {/* A word break in the row's name; a flex row draws no space for it. */}
          {" "}
          <span className="shrink-0 text-label font-semibold text-accent" data-runtime-sheet-pending>{pending}</span>
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent motion-reduce:animate-none" aria-hidden />
        </>
      ) : role === "switch" ? <SwitchTrack on={checked} /> : checked ? <Check className="h-4 w-4 shrink-0 text-accent" aria-hidden /> : null}
    </button>
    {/* Outside the button, so the reason keeps full contrast while the row is dimmed. */}
    {note ? <span id={noteId} role="none" className="-mt-1 block px-2 pb-1.5 text-label leading-snug text-muted" data-runtime-row-note>{note}</span> : null}
    </>
  );
}
