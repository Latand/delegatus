import { seatMessageKeys } from "@/lib/orchestrator/seatDeliveryKeys";
import { createHash } from "node:crypto";
import { operatorLocale, operatorTimeZone } from "@/lib/operator/settings";
import { bridgeReportsEnabled, reportHeaderName } from "@/lib/projects/settings";
import { activeDrain } from "@/lib/selfUpdate/drain";
import { delegatusMessageOrigin } from "@/lib/runtime/agentMessageAuthor";
import type { deliverConversationMessage } from "@/lib/delivery";
import type { executeOrchestratorRotation, SeatCommandResult } from "@/lib/orchestrator/seatCommand";
import { automaticReplacementHold } from "@/lib/orchestrator/seatTurnFence";
import { contextWindowPolicyFor } from "@/lib/orchestrator/contextPolicy";
import { scanAutoCompactions, type AutoCompactionScan } from "@/lib/orchestrator/compactionScan";
import { contextReading, readOrchestratorTranscriptFacts } from "@/lib/orchestrator/health";
import { AUTO_ROTATE_COMPACTION_MARGIN, AUTO_ROTATE_COOLDOWN_MS, AUTO_ROTATE_NUDGE_AFTER_MS } from "./seatTick";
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
  state: "pending" | "rotated" | "failed" | "superseded";
  successorConversationId?: string;
  error?: string;
  told: { report: boolean; card: boolean; opened?: true; boardRefused?: true; reportRefused?: true };
}
export interface SeatAutoRotationState {
  overSince?: { seatEpoch: number; at: string };
  nudged?: { seatEpoch: number; at: string };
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

function attemptCause(a: AutoRotationAttempt): string {
  if (a.reason === "compaction") return `Claude had already compacted this conversation on its own${a.tokens !== null ? ` at ${a.tokens} tokens` : ""}`;
  if (a.reason === "age") return `the conversation was older than ${a.maxAgeHours ?? "the configured"} hours`;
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
    const why = a.reason === "compaction"
      ? locale === "en" ? "Claude had already compacted its context" : "Claude уже стискав його контекст"
      : a.reason === "age"
        ? locale === "en" ? `Its conversation was older than ${a.maxAgeHours} h` : `Його розмова триває понад ${a.maxAgeHours} год`
        : locale === "en" ? `Context reached ${a.thresholdPercent}%` : `Контекст досяг ${a.thresholdPercent}%`;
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
    record: `Automatic rotation failed: ${a.error ?? "unknown error"}. Context ${usage}; threshold ${a.thresholdPercent}%. Current orchestrator ${a.conversationId} stays in charge. Next attempt after ${retry}.`,
  };
}

type AutoRotationDecision = { kind: "none" | "wait" | "nudge" | "rotate"; detail: string | null; next: SeatAutoRotationState | undefined;
  reason?: AutoRotationReason; triggerTokens?: number | null };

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
  const answer = (kind: AutoRotationDecision["kind"], detail: string | null): AutoRotationDecision =>
    ({ kind, detail, next, ...(reason ? { reason, triggerTokens } : {}) });
  if (settings.autoRotate?.enabled !== true) return answer("none", null);
  if (!seat || seat.path === null || input.pendingSeat) return answer("wait", "a rotation is already pending or the seat is not readable");
  if (input.authIncidentOpen) return answer("wait", "authentication recovery owns this seat");
  // Learn where Claude compacts this model's seat; the record outlives the conversation.
  const observed = usage?.compaction?.lastPreTokens ?? null;
  const known = next?.compactionPoint;
  if (usage && observed !== null && (!known || known.tokens !== observed || known.model !== usage.model)) {
    next = { ...next, compactionPoint: { model: usage.model, tokens: observed, at: usage.compaction?.lastAt ?? new Date(now).toISOString() } };
  }
  const compactAt = usage && next?.compactionPoint?.model === usage.model ? next.compactionPoint.tokens : null;
  const windowKnown = !!usage?.windowTokens && Number.isFinite(usage.windowTokens);
  const measured = !!usage && !usage.estimated && usage.tokens !== null && Number.isFinite(usage.tokens);
  if (windowKnown) triggerTokens = autoRotationTriggerTokens(usage!.windowTokens!, settings.autoRotate.thresholdPercent, compactAt).tokens;
  const maxAgeHours = autoRotateMaxAgeHours(settings.autoRotate);
  const started = usage?.startedAt ? Date.parse(usage.startedAt) : NaN;
  if (windowKnown && measured && usage!.tokens! >= triggerTokens!) reason = "context";
  else if ((usage?.compaction?.count ?? 0) > 0) reason = "compaction";
  else if (maxAgeHours > 0 && Number.isFinite(started) && now - started >= maxAgeHours * 3_600_000) reason = "age";
  if (!reason) {
    if (!windowKnown) return answer("none", `no context window is known for ${usage?.engine ?? "unknown"} ${usage?.model ?? "unknown"}`);
    if (!measured) return answer("wait", "usage is an estimate; waiting for a provider-reported figure");
    next = next ? { ...next, overSince: undefined, nudged: undefined } : next;
    return answer("none", null);
  }
  if (reason !== "age" && next?.overSince?.seatEpoch !== seat.seatEpoch) next = { ...next, overSince: { seatEpoch: seat.seatEpoch, at: new Date(now).toISOString() } };
  const attempt = next?.lastAttempt;
  if (attempt && Date.parse(autoRotationRetryAt(attempt)) > now) return answer("wait", `cooldown until ${autoRotationRetryAt(attempt)}`);
  if (input.drainHeld) return answer("wait", "held for the automatic update");
  const settled = rotationTurnSettled(seat);
  const busy = !settled && (seat.turn === "busy" || seat.activity?.turnState === "busy");
  if (settled && input.state.outstandingWake?.conversationId !== seat.conversationId) {
    return answer("rotate", reason === "compaction" ? "Claude already compacted this conversation; rotating at an idle point"
      : reason === "age" ? `conversation older than ${maxAgeHours} hours; rotating at an idle point` : "context threshold reached at an idle point");
  }
  // An old conversation waits for its next idle moment; only context pressure asks the seat to wrap up.
  if (reason !== "age" && busy && settings.enabled && next?.nudged?.seatEpoch !== seat.seatEpoch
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
  const attempt = auto?.lastAttempt;
  const owed = attempt && (attempt.state === "rotated" || attempt.state === "failed") && (!attempt.told.report || !attempt.told.card);
  if (!input.settings.autoRotate?.enabled && !auto?.pendingNotices?.length && !owed) { closeFailure(); return null; }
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
        : locale === "en" ? "at the context threshold" : "за порогом контексту";
    const detail = a.state === "rotated"
      ? locale === "en" ? `Orchestrator for “${name}” automatically rotated ${cause}: ${usage} tokens, provider-reported; threshold ${a.thresholdPercent}%. Previous: ${a.conversationId}. New: ${a.successorConversationId ?? "pending"}.`
        : `Оркестратора проєкту «${name}» автоматично ротовано ${cause}: ${usage} токенів, за даними провайдера; поріг ${a.thresholdPercent}%. Попередній: ${a.conversationId}. Новий: ${a.successorConversationId ?? "очікується"}.`
      : locale === "en" ? `Automatic rotation for “${name}” failed: ${a.error}. Context ${usage}, threshold ${a.thresholdPercent}%. Current orchestrator ${a.conversationId} stays in charge. Next attempt after ${retry}.`
        : `Автоматична ротація оркестратора проєкту «${name}» не вдалася: ${a.error}. Контекст ${usage}, поріг ${a.thresholdPercent}%. Поточний оркестратор ${a.conversationId} лишається на місці. Наступна спроба після ${retry}.`;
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
  if (!input.settings.autoRotate?.enabled) { closeFailure(); return null; }
  const usage = input.seat ? sources.seatContextUsage?.(input.seat.conversationId) ?? null : null;
  const decision = autoRotationStep({ settings: input.settings, seat: input.seat,
    pendingSeat: !!sources.seatFor(input.project).pending, state: input.state, usage, now: input.now,
    drainHeld: !!activeDrain(), authIncidentOpen: !!input.state.authIncident && input.state.authIncident.recoveredThrough === undefined });
  if (JSON.stringify(auto) !== JSON.stringify(decision.next)) { auto = decision.next; persist(); }
  if (decision.kind === "nudge" && input.seat && usage) {
    const pressure = decision.reason === "compaction"
      ? "Claude has already compacted your context on its own, so this conversation has reached the engine's limit."
      : `Delegatus auto-rotation: your context is at ${Math.round(usage.tokens! / usage.windowTokens! * 100)}% of the window (provider-reported), over this project's auto-rotation trigger (threshold ${input.settings.autoRotate!.thresholdPercent}%${decision.triggerTokens != null ? `, ${Math.round(decision.triggerTokens)} tokens` : ""}).`;
    await deliver({ conversationId: input.seat.conversationId, path: input.seat.path ?? "", pid: null,
      clientMessageId: `${seatMessageKeys.nudge}${createHash("sha256").update(`${input.project}:${input.seat.seatEpoch}`).digest("hex")}`,
      text: `${decision.reason === "compaction" ? "Delegatus auto-rotation: " : ""}${pressure} Delegatus rotates this seat through the normal rotation at your next idle point. Finish or park the current step, record what your successor must know in your monitor note (seat_tick_settings appendLine), and end your turn. If you prefer to write the handoff yourself, call rotate_orchestrator with handoffNotes as your last action. Start no new long work.`,
      images: [], origin: delegatusMessageOrigin("seat-tick", input.project), policy: "steer-or-queue" });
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
      state: "pending", told: { report: false, card: false },
    };
    a.startedAt = new Date(sources.now()).toISOString();
    advanceCooldown(a, a.startedAt);
    auto = { ...auto, lastAttempt: a,
      ...(!told && attempt ? { pendingNotices: [...auto?.pendingNotices ?? [], attempt] } : {}) };
    persist();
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
      if (current?.intent.clientRequestId === seatAutoRotationKey(a.id) && current.seatEpoch !== a.seatEpoch && result.status >= 200 && result.status < 300 && result.body.ok !== false) {
        a.state = "rotated"; a.successorConversationId = current.conversationId ?? undefined;
      } else if (result.body.code === "incumbent_changed" || current?.seatEpoch !== a.seatEpoch) a.state = "superseded";
      else {
        a.state = "failed";
        // A poll may have terminalized this launch before its request returned.
        const terminalError = sources.seatFor(input.project).history?.find(row => row.seat.intent.clientRequestId === seatAutoRotationKey(a.id))?.seat.intent.error;
        a.error = redactMonitorText(String(terminalError ?? result.body.error ?? "rotation failed")).slice(0, 500);
      }
    } catch (error) { a.state = "failed"; a.error = redactMonitorText(error instanceof Error ? error.message : "rotation failed").slice(0, 500); }
    advanceCooldown(a, new Date(sources.now()).toISOString());
    persist(); await tell(a);
    if (a.state === "rotated") closeFailure();
    return `auto-rotation: ${a.state} ${a.id}${a.error ? `: ${a.error}` : ""}${a.successorConversationId ? ` → ${a.successorConversationId}` : ""}`;
  }
  return decision.detail ? `auto-rotation: ${decision.detail}` : null;
}
