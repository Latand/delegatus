import { seatMessageKeys } from "@/lib/orchestrator/seatDeliveryKeys";
import { createHash } from "node:crypto";
import { operatorLocale, operatorTimeZone } from "@/lib/operator/settings";
import { bridgeReportsEnabled, reportHeaderName } from "@/lib/projects/settings";
import { activeDrain } from "@/lib/selfUpdate/drain";
import { delegatusMessageOrigin } from "@/lib/runtime/agentMessageAuthor";
import type { deliverConversationMessage } from "@/lib/delivery";
import { DeliveryAdmissionRefusedError } from "@/lib/deliveryAdmission";
import type { executeOrchestratorRotation, SeatCommandResult } from "@/lib/orchestrator/seatCommand";
import { automaticReplacementHold } from "@/lib/orchestrator/seatTurnFence";
import { contextWindowPolicyFor } from "@/lib/orchestrator/contextPolicy";
import { scanAutoCompactions, type AutoCompactionScan } from "@/lib/orchestrator/compactionScan";
import { contextReading, firstReportedContextTokens, readOrchestratorTranscriptFacts } from "@/lib/orchestrator/health";
import { AUTO_ROTATE_COMPACTION_MARGIN, AUTO_ROTATE_COOLDOWN_MS, AUTO_ROTATE_IDLE_REPLACEMENTS, AUTO_ROTATE_NUDGE_AFTER_MS, AUTO_ROTATE_WORK_SHARE } from "./seatTick";
import { fallbackAccountIdsForProject } from "@/lib/accounts/projectBindings";
import { redactBounded, redactMonitorText } from "./redact";
import { autoRotateMaxAgeHours, type EffectiveSeatTickSettings } from "./seatTickSettings";
import type { readSeatTickState, writeSeatTickState } from "./seatTickState";
import type { SeatTickSources } from "./seatTickSources";
import type { SeatTickCard, SeatTickCheckInput, SeatTickProjectState, SeatTickSeatInput } from "./types";

export interface SeatContextUsage {
  engine: "claude" | "codex";
  model: string | null;
  tokens: number | null;
  windowTokens: number | null;
  estimated: boolean;
  /** Context its first turn reported: what the conversation started with. */
  startTokens?: number | null;
  /** When the seat's conversation began: its first generation's creation. */
  startedAt?: string | null;
  /** Claude's own automatic compactions in the conversation's current transcript. */
  compaction?: AutoCompactionScan | null;
}
/** What made the seat due: its context reached the threshold, Claude already
    compacted the conversation, or the conversation grew older than the age limit. */
export type AutoRotationReason = "context" | "compaction" | "age";
export interface AutoRotationAttempt {
  id: string;
  seatEpoch: number;
  conversationId: string;
  startedAt: string;
  /** Admission/outcome clock; a held attempt keeps its key without spending cooldown. */
  cooldownAt?: string;
  /** Provider-reported context when the attempt started; for a compaction, the
      size Claude compacted at. Null when no provider figure was known. */
  tokens: number | null;
  windowTokens: number | null;
  thresholdPercent: number;
  /** Absent on attempts recorded before other reasons existed: context. */
  reason?: AutoRotationReason;
  /** The age limit an age rotation crossed. */
  maxAgeHours?: number;
  /** The context size that was the trigger when a context rotation fired.
      Absent on attempts an earlier release recorded: their size says how far
      the context got, never which trigger it crossed on the way (#5490). */
  triggerTokens?: number;
  /** Set when that trigger sat below the configured percentage: the trigger,
      and the compaction point it was lowered for. */
  lowered?: { triggerTokens: number; compactAtTokens: number };
  /** Automatic replacements in a row, this one included, of seats that had
      done no work. Absent when this one had. */
  idleReplacements?: number;
  state: "pending" | "rotated" | "failed" | "superseded";
  successorConversationId?: string;
  error?: string;
  told: { report: boolean; card: boolean; opened?: true; boardRefused?: true; reportRefused?: true };
}
/** The wrap-up message as it was handed to the transport, kept while nobody can
    say whether it arrived. The same key and the same bytes go out again only
    once its holder proves the first send lost. */
export interface AutoRotationNudgeSend {
  clientMessageId: string;
  text: string;
  operationId: string | null;
  lost?: true;
}
export interface SeatAutoRotationState {
  overSince?: { seatEpoch: number; at: string };
  nudged?: { seatEpoch: number; at: string; send?: AutoRotationNudgeSend };
  lastAttempt?: AutoRotationAttempt;
  /** Undelivered effects survive replacement of the cooldown record. */
  pendingNotices?: AutoRotationAttempt[];
  noticeRefusal?: Partial<Record<"board" | "report", string>>;
  wakeRefusal?: string;
  failureTold?: { seatEpoch: number; id: string; resolved: boolean };
  /** The context size at which Claude last compacted this project's seat on
      its own, kept across rotations so a fresh seat on the same model rotates
      before reaching it. */
  compactionPoint?: { model: string | null; tokens: number; at: string };
  /** The seat conversation in charge: its context when it started, and how many
      automatic replacements in a row before it replaced a seat that had done no
      work. Persisted, so a restart keeps the bound (#5490). */
  tenure?: { conversationId: string; startTokens: number | null; idleReplacements: number };
  /** The pause the operator's open card describes. */
  pauseTold?: string;
}
export interface SeatAutoRotationPorts { rotate?: typeof executeOrchestratorRotation }

export { normalizeSeatAutoRotation } from "./seatAutoRotationState";

export function seatAutoRotationKey(id: string): string {
  return `seat-autorotate-${createHash("sha256").update(id).digest("hex")}`;
}

export function autoRotationRetryAt(attempt: AutoRotationAttempt): string {
  return new Date(Math.max(Date.parse(attempt.startedAt), Date.parse(attempt.cooldownAt ?? attempt.startedAt)) + AUTO_ROTATE_COOLDOWN_MS).toISOString();
}

function advanceCooldown(attempt: AutoRotationAttempt, at: string): void {
  attempt.cooldownAt = new Date(Math.max(Date.parse(attempt.cooldownAt ?? attempt.startedAt), Date.parse(at))).toISOString();
}

/** The seat's context reading for automatic rotation, from the registry's
    record of its conversation. */
export function readSeatContextUsage(conversation: {
  engine: string;
  generations: readonly { path: string; createdAt?: string; launchProfile?: { model?: string | null } | null }[];
} | null): SeatContextUsage | null {
  const generation = conversation?.generations.at(-1);
  const engine = conversation?.engine;
  if (!conversation || !generation || (engine !== "claude" && engine !== "codex")) return null;
  const model = generation.launchProfile?.model ?? null;
  const facts = readOrchestratorTranscriptFacts(generation.path, null);
  const policy = contextWindowPolicyFor(engine, model, facts);
  const reading = contextReading({ policy, facts });
  const startedAt = conversation.generations[0]?.createdAt;
  return { engine, model, tokens: reading.tokens, windowTokens: reading.limit, estimated: reading.estimated,
    startTokens: firstReportedContextTokens(generation.path),
    startedAt: typeof startedAt === "string" && Number.isFinite(Date.parse(startedAt)) ? startedAt : null,
    compaction: engine === "claude" ? scanAutoCompactions(generation.path) : null };
}

/** The context size that triggers a rotation. The threshold is a share of the
    model's registered window; when Claude is known to compact this model's
    seat below that, the trigger moves under the compaction point so the
    rotation can happen before Claude resets the context. */
export function autoRotationTriggerTokens(windowTokens: number, thresholdPercent: number, compactAtTokens: number | null): { tokens: number; clamped: boolean } {
  const nominal = windowTokens * thresholdPercent / 100;
  const clamp = compactAtTokens && compactAtTokens > 0 ? Math.floor(compactAtTokens * AUTO_ROTATE_COMPACTION_MARGIN) : null;
  return clamp !== null && clamp < nominal ? { tokens: clamp, clamped: true } : { tokens: nominal, clamped: false };
}

/** When the learned compaction point moves the trigger below the threshold,
    where each sits, for the panel's one line. Null when the threshold governs. */
export function autoRotationCompactionClamp(state: SeatAutoRotationState | undefined, engine: string | null, model: string | null,
  thresholdPercent: number): { compactAtTokens: number; rotateAtTokens: number } | null {
  const point = state?.compactionPoint;
  const windowTokens = contextWindowPolicyFor(engine, model)?.windowTokens;
  if (!point || point.model !== model || !windowTokens) return null;
  const trigger = autoRotationTriggerTokens(windowTokens, thresholdPercent, point.tokens);
  return trigger.clamped ? { compactAtTokens: point.tokens, rotateAtTokens: trigger.tokens } : null;
}

function attemptUsage(a: AutoRotationAttempt): string {
  return a.tokens !== null && a.windowTokens
    ? `${Math.round(a.tokens / a.windowTokens * 100)}% (${a.tokens} of ${a.windowTokens} tokens, provider-reported)`
    : a.tokens !== null ? `${a.tokens} tokens, provider-reported` : "not reported";
}

/** A context rotation of a release that did not record its trigger. A delayed
    check can find the context far past a lowered trigger and past the
    configured percentage too, so the size settles neither. */
function triggerUnrecorded(a: AutoRotationAttempt): boolean {
  return (a.reason ?? "context") === "context" && !a.lowered && a.triggerTokens === undefined;
}

/** The configured percentage, and the trigger in force when that was lower. */
function thresholdWords(a: AutoRotationAttempt, locale: "en" | "uk"): string {
  const percent = locale === "en" ? `threshold ${a.thresholdPercent}%` : `поріг ${a.thresholdPercent}%`;
  if (triggerUnrecorded(a)) return locale === "en" ? `${percent}, trigger in force not recorded` : `${percent}, межу, що діяла тоді, не записано`;
  if (!a.lowered) return percent;
  return locale === "en"
    ? `${percent}, trigger lowered to ${a.lowered.triggerTokens} tokens below Claude's compaction at ${a.lowered.compactAtTokens}`
    : `${percent}, знижений до ${a.lowered.triggerTokens} токенів, бо Claude стискає контекст на ${a.lowered.compactAtTokens}`;
}

function attemptCause(a: AutoRotationAttempt): string {
  if (a.reason === "compaction") return `Claude had already compacted this conversation on its own${a.tokens !== null ? ` at ${a.tokens} tokens` : ""}`;
  if (a.reason === "age") return `the conversation was older than ${a.maxAgeHours ?? "the configured"} hours`;
  if (a.lowered) return `the context reached the rotation trigger of ${a.lowered.triggerTokens} tokens, lowered from the ${a.thresholdPercent}% threshold to stay under the ${a.lowered.compactAtTokens} tokens at which Claude compacted this model's seat`;
  if (triggerUnrecorded(a)) return `the context had reached ${a.tokens} tokens; the trigger in force then was not recorded`;
  return `the context reached the threshold of ${a.thresholdPercent}%`;
}

export interface AutoRotationCardNotice {
  /** The card's text: a short title, then one sentence on what happened and what comes next. */
  text: string;
  /** The agent-facing record for the card's details: ids, token counts and the engine's error. */
  record: string;
}

/** What the board card says about a settled attempt. The operator reads a title
    and one sentence in their language; ids, figures and the engine's English
    error stay in the record, which the card keeps folded in its details. */
export function autoRotationCardNotice(a: AutoRotationAttempt, locale: "en" | "uk", timeZone: string | null): AutoRotationCardNotice {
  const usage = attemptUsage(a);
  const retry = autoRotationRetryAt(a);
  if (a.state === "rotated") {
    const reached = triggerUnrecorded(a) ? Math.round(a.tokens! / a.windowTokens! * 100) : a.thresholdPercent;
    const why = a.reason === "compaction"
      ? locale === "en" ? "Claude had already compacted its context" : "Claude уже стискав його контекст"
      : a.reason === "age"
        ? locale === "en" ? `Its conversation was older than ${a.maxAgeHours} h` : `Його розмова триває понад ${a.maxAgeHours} год`
        : a.lowered
          ? locale === "en" ? "Context neared the size at which Claude compacts it" : "Контекст наблизився до розміру, на якому Claude його стискає"
          : locale === "en" ? `Context reached ${reached}%` : `Контекст досяг ${reached}%`;
    return {
      text: locale === "en"
        ? `Orchestrator replaced\n${why}; a fresh orchestrator took over with a handoff.`
        : `Оркестратора замінено\n${why}, тож справи передано новому оркестратору.`,
      record: `Automatic rotation because ${attemptCause(a)}: context ${usage}; threshold ${a.thresholdPercent}%. Previous orchestrator: ${a.conversationId}. New: ${a.successorConversationId ?? "pending"}.`,
    };
  }
  const next = new Intl.DateTimeFormat("en-GB", { timeZone: timeZone ?? undefined, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(retry));
  return {
    text: locale === "en"
      ? `Automatic rotation failed\nThe current orchestrator keeps working. Next try after ${next}.`
      : `Ротація не вдалася\nПоточний оркестратор працює далі. Наступна спроба після ${next}.`,
    record: `Automatic rotation failed: ${a.error ?? "unknown error"}. Context ${usage}; ${thresholdWords(a, "en")}. Current orchestrator ${a.conversationId} stays in charge. Next attempt after ${retry}.`,
  };
}

/** What the board card says while automatic replacement is paused. */
function pauseCardNotice(tenure: NonNullable<SeatAutoRotationState["tenure"]>, usage: SeatContextUsage | null, locale: "en" | "uk", maxAgeHours: number): AutoRotationCardNotice {
  const count = tenure.idleReplacements;
  const age = !maxAgeHours ? "" : locale === "en" ? ` or its conversation is ${maxAgeHours} h old` : ` чи його розмові не мине ${maxAgeHours} год`;
  return {
    text: locale === "en"
      ? `Automatic rotation paused\nThe last ${count} orchestrators filled up before doing any work. The current one stays until it has worked${age}, or until you change the rotation setting.`
      : `Автоматичну ротацію призупинено\nОстанні ${count} оркестратори заповнилися, ще не попрацювавши. Поточний лишається, доки не попрацює${age} або доки ви не зміните налаштування ротації.`,
    record: `Automatic rotation paused after ${count} replacements in a row without work between them. Current orchestrator: ${tenure.conversationId}; context at its start ${tenure.startTokens ?? "not reported"}, now ${usage?.tokens ?? "not reported"} of ${usage?.windowTokens ?? "unknown"} tokens.`,
  };
}

type AutoRotationDecision = { kind: "none" | "wait" | "nudge" | "rotate"; detail: string | null; next: SeatAutoRotationState | undefined;
  reason?: AutoRotationReason; triggerTokens?: number | null; lowered?: AutoRotationAttempt["lowered"];
  /** What this replacement would record; past the bound it waits instead. */
  idleReplacements?: number; paused?: true };

/** Silence is no proof of completion. Liveness may correct a stale busy row
 * only when it positively observed an idle turn. */
function rotationTurnSettled(seat: SeatTickSeatInput): boolean {
  return seat.turn === "idle" || seat.turn === "terminal"
    || (seat.turn === "busy" && seat.activity?.turnState === "idle");
}

/** Only the controller's observations enter this decision; no store, clock or transport. */
export function autoRotationStep(input: {
  settings: EffectiveSeatTickSettings;
  seat: SeatTickSeatInput | null;
  pendingSeat: boolean;
  state: SeatTickProjectState;
  usage: SeatContextUsage | null;
  now: number;
  drainHeld: boolean;
  authIncidentOpen: boolean;
}): AutoRotationDecision {
  const { settings, seat, usage, now } = input;
  let next = input.state.autoRotation;
  let reason: AutoRotationReason | undefined;
  let triggerTokens: number | null = null;
  let lowered: AutoRotationAttempt["lowered"];
  let idleReplacements = 0;
  const answer = (kind: AutoRotationDecision["kind"], detail: string | null): AutoRotationDecision =>
    ({ kind, detail, next, ...(kind === "rotate" && idleReplacements ? { idleReplacements } : {}), ...(reason ? { reason, triggerTokens, ...(reason === "context" && lowered ? { lowered } : {}) } : {}) });
  if (settings.autoRotate?.enabled !== true) return answer("none", null);
  if (!seat || seat.path === null || input.pendingSeat) return answer("wait", "a rotation is already pending or the seat is not readable");
  if (input.authIncidentOpen) return answer("wait", "authentication recovery owns this seat");
  // Learn where Claude compacts this model's seat; the record outlives the conversation.
  const observed = usage?.compaction?.lastPreTokens ?? null;
  const known = next?.compactionPoint;
  if (usage && observed !== null && (!known || known.tokens !== observed || known.model !== usage.model)) {
    next = { ...next, compactionPoint: { model: usage.model, tokens: observed, at: usage.compaction?.lastAt ?? new Date(now).toISOString() } };
  }
  const measured = !!usage && !usage.estimated && usage.tokens !== null && Number.isFinite(usage.tokens);
  /* One compaction teaches a point that would lower the threshold for good. A
     seat of the same model measured past it, in a transcript read to its end
     with no automatic compaction, shows Claude does not compact there (#5490).
     The next real compaction teaches the point again. */
  const learned = next?.compactionPoint;
  if (learned && measured && learned.model === usage!.model && usage!.tokens! > learned.tokens
    && usage!.compaction?.complete === true && usage!.compaction.count === 0) next = { ...next, compactionPoint: undefined };
  const attempt = next?.lastAttempt;
  let tenure = next?.tenure;
  if (tenure?.conversationId !== seat.conversationId) {
    // The successor of an automatic replacement carries its count on; a seat restored by a rollback was not replaced.
    const count = attempt?.idleReplacements ?? 0;
    tenure = { conversationId: seat.conversationId, startTokens: null,
      idleReplacements: attempt?.state === "rotated" && attempt.successorConversationId === seat.conversationId ? count
        : attempt?.state === "failed" && attempt.conversationId === seat.conversationId ? Math.max(0, count - 1) : 0 };
  }
  // A changed setting is the operator's answer to the pause: count afresh.
  if (tenure.idleReplacements && attempt && Date.parse(settings.autoRotate.updatedAt) > Date.parse(attempt.startedAt)) tenure = { ...tenure, idleReplacements: 0 };
  if (tenure.startTokens === null) {
    // The first turn's own figure; a reading taken after a compaction is no start.
    const first = usage?.startTokens ?? (measured ? usage!.tokens : null);
    if (first !== null) tenure = { ...tenure, startTokens: first };
  }
  if (tenure !== next?.tenure) next = { ...next, tenure };
  const compactAt = usage && next?.compactionPoint?.model === usage.model ? next.compactionPoint.tokens : null;
  const windowKnown = !!usage?.windowTokens && Number.isFinite(usage.windowTokens);
  if (windowKnown) {
    const trigger = autoRotationTriggerTokens(usage!.windowTokens!, settings.autoRotate.thresholdPercent, compactAt);
    triggerTokens = trigger.tokens;
    if (trigger.clamped) lowered = { triggerTokens: trigger.tokens, compactAtTokens: compactAt! };
  }
  const maxAgeHours = autoRotateMaxAgeHours(settings.autoRotate);
  const started = usage?.startedAt ? Date.parse(usage.startedAt) : NaN;
  const aged = maxAgeHours > 0 && Number.isFinite(started) && now - started >= maxAgeHours * 3_600_000;
  if (windowKnown && measured && usage!.tokens! >= triggerTokens!) reason = "context";
  else if ((usage?.compaction?.count ?? 0) > 0) reason = "compaction";
  else if (aged) reason = "age";
  if (!reason) {
    if (!windowKnown) return answer("none", `no context window is known for ${usage?.engine ?? "unknown"} ${usage?.model ?? "unknown"}`);
    if (!measured) return answer("wait", "usage is an estimate; waiting for a provider-reported figure");
    next = next ? { ...next, overSince: undefined, nudged: undefined } : next;
    return answer("none", null);
  }
  if (reason !== "age" && next?.overSince?.seatEpoch !== seat.seatEpoch) next = { ...next, overSince: { seatEpoch: seat.seatEpoch, at: new Date(now).toISOString() } };
  /* With no wait after a success, a seat that starts near its trigger would be
     replaced again and again (#5490). The age limit is its own bound. */
  const peak = Math.max(measured ? usage!.tokens! : 0, usage?.compaction?.lastPreTokens ?? 0);
  const worked = tenure.startTokens !== null && peak - tenure.startTokens >= (triggerTokens ?? peak) * AUTO_ROTATE_WORK_SHARE;
  idleReplacements = reason === "age" ? tenure.idleReplacements : worked ? 0 : tenure.idleReplacements + 1;
  if (reason !== "age" && idleReplacements > AUTO_ROTATE_IDLE_REPLACEMENTS) {
    if (!aged) return { ...answer("wait", `paused: the last ${tenure.idleReplacements} automatic replacements had no work between them`), paused: true };
    // The pause holds what the context asks for. The age limit is hours apart and still due.
    reason = "age";
    idleReplacements = tenure.idleReplacements;
  }
  /* The hour stops retry loops. A rotation that succeeded has nothing to retry,
     and holding its successor let a fresh seat run far past its trigger (#5490). */
  if (attempt && attempt.state !== "rotated" && Date.parse(autoRotationRetryAt(attempt)) > now) return answer("wait", `cooldown until ${autoRotationRetryAt(attempt)}`);
  if (input.drainHeld) return answer("wait", "held for the automatic update");
  const settled = rotationTurnSettled(seat);
  const busy = !settled && (seat.turn === "busy" || seat.activity?.turnState === "busy");
  if (settled && input.state.outstandingWake?.conversationId !== seat.conversationId) {
    return answer("rotate", reason === "compaction" ? "Claude already compacted this conversation; rotating at an idle point"
      : reason === "age" ? `conversation older than ${maxAgeHours} hours; rotating at an idle point` : "context threshold reached at an idle point");
  }
  // An old conversation waits for its next idle moment; only context pressure asks the seat to wrap up.
  if (reason !== "age" && busy && settings.enabled && (next?.nudged?.seatEpoch !== seat.seatEpoch || next.nudged.send?.lost)
    && now - Date.parse(next!.overSince!.at) >= AUTO_ROTATE_NUDGE_AFTER_MS) {
    next = { ...next, nudged: { seatEpoch: seat.seatEpoch, at: new Date(now).toISOString() } };
    return answer("nudge", "seat is mid-turn; asking it to finish and hand off");
  }
  return answer("wait", busy ? "seat is mid-turn" : "turn state is unknown or a wake is in flight");
}

/** Claude stays pinned. Other automatic picks only retain a named fallback
    when it already holds this seat. */
function rotationAccount(sources: SeatTickSources, project: string, conversationId: string): string | null {
  const engine = sources.seatFor(project).active?.engine;
  if (engine !== "claude" && engine !== "codex") return null;
  const id = sources.registry().conversation(conversationId as `conversation_${string}`)?.generations.at(-1)?.accountId;
  return id && (engine === "claude" || fallbackAccountIdsForProject(project, engine).includes(id)) ? id : null;
}

/** Persist intent before effects. The normal rotation command owns handoff and authority. */
export async function runSeatAutoRotation(
  input: SeatTickCheckInput, sources: SeatTickSources,
  readState: typeof readSeatTickState, writeState: typeof writeSeatTickState,
  ensureCard: (project: string, card: SeatTickCard, at: string) => boolean,
  deliver: typeof deliverConversationMessage, ports: SeatAutoRotationPorts,
): Promise<string | null> {
  let auto = input.state.autoRotation;
  const at = new Date(input.now).toISOString();
  const persist = () => {
    input.state = { ...input.state, autoRotation: auto };
    writeState(input.project, input.state);
    input.state = { ...input.state, accounting: readState(input.project).accounting };
  };
  const refused = (source: "board" | "report", error: unknown, notice?: AutoRotationAttempt) => {
    const detail = error instanceof Error ? error.message || error.name : String(error);
    const reason = `${source}: ${redactBounded(detail, 300) || "write refused"}`;
    // Logs follow the reason across attempts. Each new occurrence still
    // owes the seat one wake, even when it hits the same outage.
    const changed = auto?.noticeRefusal?.[source] !== reason;
    const receipt = source === "board" ? "boardRefused" : "reportRefused";
    if (!changed && (!notice || notice.told[receipt])) return;
    if (notice) notice.told[receipt] = true;
    auto = { ...auto, noticeRefusal: { ...auto?.noticeRefusal, [source]: reason }, wakeRefusal: reason };
    persist();
    if (changed) console.error("[seat auto-rotation] rotation notice refused", reason);
  };
  const card = (id: string, notice: AutoRotationCardNotice | null, state: "open" | "resolved", occurrence?: AutoRotationAttempt) => {
    try {
      if (ensureCard(input.project, { ref: "seat-auto-rotation", kind: "auto-rotation", instance: id,
        // A provisional success and its rollback share a card, with distinct facts.
        attempt: occurrence?.state === "failed" ? id + ":failed" : undefined, detail: notice?.text ?? "", record: notice?.record, state }, at)) return true;
    } catch (error) { refused("board", error, occurrence); return false; }
    refused("board", "card write refused", occurrence);
    return false;
  };
  const closeFailure = () => {
    const failure = auto?.failureTold;
    if (!failure || failure.resolved) return;
    if (auto?.lastAttempt?.id === failure.id && !auto.lastAttempt.told.card
      || auto?.pendingNotices?.some(a => a.id === failure.id && !a.told.card)) return;
    if (card(failure.id, null, "resolved")) { auto = { ...auto, failureTold: { ...failure, resolved: true } }; persist(); }
  };
  const closePause = (keep: string | null = null) => {
    if (auto?.pauseTold && auto.pauseTold !== keep && card(auto.pauseTold, null, "resolved")) { auto = { ...auto, pauseTold: undefined }; persist(); }
  };
  const attempt = auto?.lastAttempt;
  const owed = attempt && (attempt.state === "rotated" || attempt.state === "failed") && (!attempt.told.report || !attempt.told.card);
  if (!input.settings.autoRotate?.enabled && !auto?.pendingNotices?.length && !owed) { closeFailure(); closePause(); return null; }
  let current = sources.seatFor(input.project).active;
  if (auto?.failureTold && auto.failureTold.seatEpoch !== current?.seatEpoch) closeFailure();
  const terminal = attempt?.state === "pending" && sources.seatFor(input.project).history?.find(row => row.seat.intent.clientRequestId === seatAutoRotationKey(attempt.id));
  // A restored predecessor proves the accepted successor failed even when
  // bounded seat history no longer contains that launch's diagnostic.
  if (attempt?.state === "pending" && terminal) {
    attempt.state = "failed";
    advanceCooldown(attempt, terminal.terminalizedAt);
    attempt.error = redactMonitorText(terminal.seat.intent.error ?? "automatic replacement failed").slice(0, 500);
    persist();
  } else if ((attempt?.state === "pending" || attempt?.state === "rotated") && current?.conversationId === attempt.conversationId && current.seatEpoch !== attempt.seatEpoch) {
    attempt.state = "failed";
    advanceCooldown(attempt, current.activatedAt ?? new Date(sources.now()).toISOString());
    attempt.error = redactMonitorText(sources.seatFor(input.project).history?.find(row => row.seat.intent.clientRequestId === seatAutoRotationKey(attempt.id))?.seat.intent.error ?? "successor launch failed; the predecessor was restored").slice(0, 500);
    attempt.told = { report: false, card: false }; persist();
  } else if (attempt?.state === "pending" && current?.intent.clientRequestId === seatAutoRotationKey(attempt.id) && current.seatEpoch !== attempt.seatEpoch) {
    // Recover a lost result write from the seat's accepted idempotency key.
    attempt.state = "rotated"; attempt.successorConversationId = current.conversationId ?? undefined;
    advanceCooldown(attempt, current.activatedAt ?? new Date(sources.now()).toISOString()); persist();
  } else if (attempt?.state === "pending" && current?.seatEpoch !== attempt.seatEpoch) {
    attempt.state = "superseded"; persist();
  }
  const tell = async (a: AutoRotationAttempt | undefined): Promise<boolean> => {
    if (!a || (a.state !== "rotated" && a.state !== "failed")) return true;
    if (a.state === "failed" && auto?.failureTold?.seatEpoch === a.seatEpoch && auto.failureTold.id !== a.id) return true;
    if (a.told.card && a.told.report) return true;
    const locale = operatorLocale() === "en" ? "en" : "uk";
    const name = reportHeaderName(input.project, locale);
    const usage = a.tokens !== null && a.windowTokens
      ? `${Math.round(a.tokens / a.windowTokens * 100)}% (${a.tokens.toLocaleString(locale)} / ${a.windowTokens.toLocaleString(locale)})`
      : a.tokens !== null ? a.tokens.toLocaleString(locale) : locale === "en" ? "not reported" : "невідомо";
    const retry = autoRotationRetryAt(a);
    const cause = a.reason === "compaction"
      ? locale === "en" ? "after Claude compacted its context on its own" : "після того, як Claude сам стиснув його контекст"
      : a.reason === "age"
        ? locale === "en" ? `because its conversation was older than ${a.maxAgeHours} h` : `бо його розмова триває понад ${a.maxAgeHours} год`
        : a.lowered
          ? locale === "en" ? "ahead of Claude's compaction" : "перед стисканням контексту в Claude"
          : triggerUnrecorded(a) ? locale === "en" ? "at a context trigger that was not recorded" : "за межею контексту, яку не записано"
            : locale === "en" ? "at the context threshold" : "за порогом контексту";
    const detail = a.state === "rotated"
      ? locale === "en" ? `Orchestrator for “${name}” automatically rotated ${cause}: ${usage} tokens, provider-reported; ${thresholdWords(a, "en")}. Previous: ${a.conversationId}. New: ${a.successorConversationId ?? "pending"}.`
        : `Оркестратора проєкту «${name}» автоматично ротовано ${cause}: ${usage} токенів, за даними провайдера; ${thresholdWords(a, "uk")}. Попередній: ${a.conversationId}. Новий: ${a.successorConversationId ?? "очікується"}.`
      : locale === "en" ? `Automatic rotation for “${name}” failed: ${a.error}. Context ${usage}, ${thresholdWords(a, "en")}. Current orchestrator ${a.conversationId} stays in charge. Next attempt after ${retry}.`
        : `Автоматична ротація оркестратора проєкту «${name}» не вдалася: ${a.error}. Контекст ${usage}, ${thresholdWords(a, "uk")}. Поточний оркестратор ${a.conversationId} лишається на місці. Наступна спроба після ${retry}.`;
    if (!a.told.report) {
      try {
        if (bridgeReportsEnabled(input.project)) {
          const { renderReport, renderPlain } = await import("@/lib/bridge/reportRender");
          const { recordManagerReport } = await import("@/lib/bridge/service");
          const { findBridgeReport, scopedReportId } = await import("@/lib/bridge/store");
          const reportClass = a.state === "rotated" ? "status" : "failed";
          const rendered = renderReport({ class: reportClass, name: "Delegatus", at: new Date(a.startedAt), locale, timeZone: operatorTimeZone(), summary: locale === "en" ? "Automatic orchestrator rotation" : "Автоматична ротація оркестратора" });
          // A provisional success can later roll back. Retain that accepted
          // status and append its one failure under a separate stable receipt.
          const previous = findBridgeReport(scopedReportId(input.project, a.id));
          const reportKey = reportClass === "failed" && previous?.class === "status" ? `${a.id}:failed` : a.id;
          const recorded = recordManagerReport({ key: reportKey, origin: { kind: "agent", role: "seat-tick", conversationId: null }, project: input.project,
            targetSeatConversationId: a.conversationId, class: reportClass, at,
            // This controller notice stays in the local bridge. The public
            // report renderer drops context figures and conversation ids;
            // its header precedes the operator's required local audit sentence.
            body: `${renderPlain(rendered.cut)}\n${detail}` }) ?? findBridgeReport(scopedReportId(input.project, reportKey));
          if (!recorded) throw new Error("report write refused");
        }
        a.told.report = true; persist();
      } catch (error) { refused("report", error, a); }
    }
    const notice = autoRotationCardNotice(a, locale, operatorTimeZone());
    const resolved = !input.settings.autoRotate?.enabled || a.state === "rotated" || current?.conversationId !== a.conversationId;
    if (!a.told.card && (a.told.opened || card(a.id, notice, "open", a))) {
      if (resolved && !card(a.id, notice, "resolved", a)) {
        if (!a.told.opened) { a.told.opened = true; persist(); }
      } else {
        a.told.card = true;
        if (resolved && auto?.failureTold?.id === a.id) auto.failureTold.resolved = true;
        delete a.told.opened;
        persist();
      }
    }
    if (!resolved && a.state === "failed" && auto?.failureTold?.id !== a.id) {
      auto = { ...auto, failureTold: { seatEpoch: current?.conversationId === a.conversationId ? current.seatEpoch : a.seatEpoch, id: a.id, resolved: false } }; persist();
    }
    return a.told.report && a.told.card;
  };
  // Retry one older obligation per tick. Its receipt and the current
  // attempt's receipts are independent of admission and of each other.
  const older = auto?.pendingNotices?.[0];
  if (older && auto?.pendingNotices) {
    const delivered = await tell(older);
    const rest = auto.pendingNotices.slice(1);
    if (!delivered) rest.push(older);
    if (delivered || rest.length > 1) { auto = { ...auto, pendingNotices: rest }; persist(); }
  }
  const told = await tell(attempt);
  if (!input.settings.autoRotate?.enabled) { closeFailure(); closePause(); return null; }
  /* A send that named an operation and reached nobody yet is asked about, by
     the holder's own evidence, until it landed or is proven lost (#5490). Any
     other answer keeps it: sending twice is worse than waiting. */
  const nudged = auto?.nudged;
  if (nudged?.send && !nudged.send.lost && input.seat && nudged.seatEpoch === input.seat.seatEpoch) {
    const { send, ...settled } = nudged;
    let fate: string | null = null;
    try {
      const answer = await sources.wakeState({ clientMessageId: send.clientMessageId, conversationId: input.seat.conversationId, seatEpoch: nudged.seatEpoch,
        operationId: send.operationId, text: send.text, preparedAt: nudged.at,
        commit: { proposal: false, reasons: [], fingerprint: "auto-rotation-nudge", eventsThrough: input.state.eventsThrough ?? 0, children: [] } });
      fate = typeof answer === "string" ? answer : answer.state;
    } catch { /* A holder that cannot answer proves nothing. */ }
    if (fate === "landed" || fate === "dropped") { auto = { ...auto, nudged: fate === "landed" ? settled : { ...settled, send: { ...send, lost: true } } }; persist(); }
  }
  const usage = input.seat ? sources.seatContextUsage?.(input.seat.conversationId) ?? null : null;
  const decision = autoRotationStep({ settings: input.settings, seat: input.seat,
    pendingSeat: !!sources.seatFor(input.project).pending, state: input.state, usage, now: input.now,
    drainHeld: !!activeDrain(), authIncidentOpen: !!input.state.authIncident && input.state.authIncident.recoveredThrough === undefined });
  // A nudge is recorded once its delivery is known, below.
  const next = decision.kind === "nudge" ? { ...decision.next, nudged: auto?.nudged } : decision.next;
  if (JSON.stringify(auto) !== JSON.stringify(next)) { auto = next; persist(); }
  const pauseId = auto?.tenure ? `seat-autorotate-paused:${input.project}:${auto.tenure.conversationId}` : null;
  const pause = decision.paused ? pauseId : null;
  // Over once this seat may rotate or no longer needs to; a check that could not tell leaves the card.
  closePause(decision.kind === "rotate" || (decision.kind === "none" && usage?.estimated === false) ? null : pauseId);
  if (pause && auto?.pauseTold !== pause && card(pause, pauseCardNotice(auto!.tenure!, usage, operatorLocale() === "en" ? "en" : "uk", autoRotateMaxAgeHours(input.settings.autoRotate)), "open")) {
    auto = { ...auto, pauseTold: pause }; persist();
  }
  if (decision.kind === "nudge" && input.seat && usage) {
    const incumbent = input.seat;
    /* Asked at transport admission, after every wait before it: the message is
       for the seat this check read, and for no seat a launch is replacing. */
    const stillIncumbent = () => {
      const { active } = sources.seatFor(input.project);
      if (active?.conversationId !== incumbent.conversationId || active.seatEpoch !== incumbent.seatEpoch) throw new DeliveryAdmissionRefusedError("seat-rotated");
    };
    const pressure = decision.reason === "compaction"
      ? "Claude has already compacted your context on its own, so this conversation has reached the engine's limit."
      : `Delegatus auto-rotation: your context is at ${Math.round(usage.tokens! / usage.windowTokens! * 100)}% of the window (provider-reported), over this project's auto-rotation trigger (threshold ${input.settings.autoRotate!.thresholdPercent}%${decision.lowered
        ? `, lowered to ${decision.lowered.triggerTokens} tokens because Claude compacts at ${decision.lowered.compactAtTokens}`
        : decision.triggerTokens != null ? `, ${Math.round(decision.triggerTokens)} tokens` : ""}).`;
    const lost = auto?.nudged?.seatEpoch === incumbent.seatEpoch && auto.nudged.send?.lost ? auto.nudged.send : null;
    const send: AutoRotationNudgeSend = { operationId: null,
      clientMessageId: lost?.clientMessageId ?? `${seatMessageKeys.nudge}${createHash("sha256").update(`${input.project}:${incumbent.seatEpoch}`).digest("hex")}`,
      text: lost?.text ?? `${decision.reason === "compaction" ? "Delegatus auto-rotation: " : ""}${pressure} Delegatus rotates this seat through the normal rotation at your next idle point. Finish or park the current step, record what your successor must know in your monitor note (seat_tick_settings appendLine), and end your turn. If you prefer to write the handoff yourself, call rotate_orchestrator with handoffNotes as your last action. Start no new long work.` };
    const record = (unresolved: AutoRotationNudgeSend | null) => {
      auto = { ...auto, nudged: { seatEpoch: incumbent.seatEpoch, at, ...(unresolved ? { send: unresolved } : {}) } }; persist();
    };
    let outcome: Awaited<ReturnType<typeof deliver>>;
    /* A send that starts a fresh host writes its recovery record into this row.
       Store what this check holds first, then go on from the row as it stands. */
    persist();
    try {
      try { outcome = await deliver({ conversationId: incumbent.conversationId, path: incumbent.path ?? "", pid: null,
        clientMessageId: send.clientMessageId, text: send.text, images: [], origin: delegatusMessageOrigin("seat-tick", input.project), policy: "steer-or-queue",
        admissionGuard: stillIncumbent, recoveryAuthorityGuard: stillIncumbent }); }
      finally { input.state = readState(input.project); }
    } catch (error) {
      if (!(error instanceof DeliveryAdmissionRefusedError)) {
        // Its fate is unknown: record it as sent, so one failing transport cannot fail every later check here.
        record(send);
        throw error;
      }
      outcome = { ok: false, outcome: "failed", status: 409, code: error.code, error: error.message, admission: "refused" };
    }
    // Only a refusal that reserved nothing leaves the message owed to the next check.
    if (!outcome.ok && !outcome.operationId && outcome.actuation !== "started" && outcome.resend !== "verify-first") {
      return `auto-rotation: the wrap-up message was not delivered (${redactMonitorText(outcome.code ?? outcome.error).slice(0, 200)}); the next check retries it`;
    }
    record(outcome.ok && !["held", "queued", "delivering", "pending"].includes(outcome.outcome ?? "") ? null : { ...send, operationId: outcome.operationId ?? null });
  }
  const pending = auto?.lastAttempt?.state === "pending" ? auto.lastAttempt : undefined;
  const pendingSeat = sources.seatFor(input.project).pending;
  // A held admission replays its key once the same safe point is available;
  // it consumes no second attempt, even inside the persisted cooldown.
  const replaySafe = pending && input.seat?.seatEpoch === pending.seatEpoch && input.seat.path !== null
    && (!pendingSeat || pendingSeat.intent.clientRequestId === seatAutoRotationKey(pending.id)) && !activeDrain()
    && (!input.state.authIncident || input.state.authIncident.recoveredThrough !== undefined)
    && rotationTurnSettled(input.seat)
    && input.state.outstandingWake?.conversationId !== input.seat.conversationId;
  if ((decision.kind === "rotate" || replaySafe) && input.seat && usage) {
    const reason = decision.reason ?? "context";
    const reported = !usage.estimated && usage.tokens !== null && Number.isFinite(usage.tokens) ? usage.tokens : null;
    const a: AutoRotationAttempt = pending ? { ...pending } : {
      id: `seat-autorotate:${input.project}:${input.seat.seatEpoch}:${at}`, seatEpoch: input.seat.seatEpoch,
      conversationId: input.seat.conversationId, startedAt: at,
      tokens: reason === "compaction" ? usage.compaction?.lastPreTokens ?? reported : reported,
      windowTokens: usage.windowTokens && Number.isFinite(usage.windowTokens) ? usage.windowTokens : null,
      thresholdPercent: input.settings.autoRotate!.thresholdPercent, reason,
      ...(reason === "age" ? { maxAgeHours: autoRotateMaxAgeHours(input.settings.autoRotate) } : {}),
      ...(decision.triggerTokens != null && reason === "context" ? { triggerTokens: decision.triggerTokens } : {}),
      ...(decision.lowered && reason === "context" ? { lowered: decision.lowered } : {}),
      ...(decision.idleReplacements ? { idleReplacements: decision.idleReplacements } : {}),
      state: "pending", told: { report: false, card: false },
    };
    a.startedAt = new Date(sources.now()).toISOString();
    advanceCooldown(a, a.startedAt);
    auto = { ...auto, lastAttempt: a,
      ...(!told && attempt ? { pendingNotices: [...auto?.pendingNotices ?? [], attempt] } : {}) };
    persist();
    /* The launch outlived the request that made it: its intent still stands
       under this attempt's key, and only its settlement says how it ended. */
    const launchOpen = () => {
      const open = sources.seatFor(input.project).pending;
      return open?.intent.clientRequestId === seatAutoRotationKey(a.id) && open.intent.error === null;
    };
    try {
      // This fence travels through the normal command. Idle registry evidence
      // is synchronous; only a stale busy row needs a fresh liveness reading.
      const replacementHold = (): SeatCommandResult | null | Promise<SeatCommandResult | null> => {
        return automaticReplacementHold(a.conversationId, sources, input.policy.stallAfterMs);
      };
      const rotate = ports.rotate ?? (await import("@/lib/orchestrator/seatCommand")).executeOrchestratorRotation;
      /* A context rotation renews the seat's context only. A Claude successor
         keeps the incumbent's account (operator decision, 2026-12-19); the
         capacity pick never moves the seat to another Claude account. */
      const accountId = rotationAccount(sources, input.project, a.conversationId);
      const result = await rotate({ project: input.project, clientRequestId: seatAutoRotationKey(a.id), expectedIncumbentSeatEpoch: a.seatEpoch,
        ...(accountId ? { accountId } : {}),
        handoffNotes: `Automatic rotation because ${attemptCause(a)}: context ${attemptUsage(a)}; threshold ${a.thresholdPercent}%.` }, undefined, null,
      { autonomous: true, seatRecovery: true, replacementHold, automaticReplacement: { conversationId: a.conversationId, seatEpoch: a.seatEpoch,
        recheckCapacity: true, capacityPolicy: "headroom" } });
      if (result.body.code === "rotation_launch_pending") return "auto-rotation: successor launch pending";
      current = sources.seatFor(input.project).active;
      if (result.body.code === "launch_held_for_update" || result.body.code === "AUTO_UPDATE_DRAIN") return "auto-rotation: held for the automatic update";
      if (result.body.code === "rotation_turn_unsettled") return "auto-rotation: waiting for the incumbent turn to end";
      // The seat record decides: a replay whose launch settled first is answered as a changed incumbent.
      if (current?.intent.clientRequestId === seatAutoRotationKey(a.id) && current.seatEpoch !== a.seatEpoch) {
        a.state = "rotated"; a.successorConversationId = current.conversationId ?? undefined;
      } else if (result.body.code === "incumbent_changed" || current?.seatEpoch !== a.seatEpoch) a.state = "superseded";
      else if (launchOpen()) return "auto-rotation: successor launched; it takes the seat once the launch settles at an idle point";
      else {
        a.state = "failed";
        // A poll may have terminalized this launch before its request returned.
        const terminalError = sources.seatFor(input.project).history?.find(row => row.seat.intent.clientRequestId === seatAutoRotationKey(a.id))?.seat.intent.error;
        a.error = redactMonitorText(String(terminalError ?? result.body.error ?? "rotation failed")).slice(0, 500);
      }
    } catch (error) {
      if (launchOpen()) return "auto-rotation: the rotation request was lost; its launch is still settling";
      a.state = "failed"; a.error = redactMonitorText(error instanceof Error ? error.message : "rotation failed").slice(0, 500);
    }
    advanceCooldown(a, new Date(sources.now()).toISOString());
    persist(); await tell(a);
    if (a.state === "rotated") closeFailure();
    return `auto-rotation: ${a.state} ${a.id}${a.error ? `: ${a.error}` : ""}${a.successorConversationId ? ` → ${a.successorConversationId}` : ""}`;
  }
  return decision.detail ? `auto-rotation: ${decision.detail}` : null;
}
