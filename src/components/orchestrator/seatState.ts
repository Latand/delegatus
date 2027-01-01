import { ROTATION_THRESHOLD_FRACTION } from "@/lib/orchestrator/contextPolicy";

import { isAccountMutationContention } from "@/lib/accounts/contentionMessage";
import { currentConversationFile, isArchivedPredecessor } from "@/lib/accounts/identity";
import type { Locale, MessageKey, TFunction } from "@/lib/i18n";
import { ORCHESTRATOR_PROMPT_VERSION, ORCHESTRATOR_SYSTEM_PROMPT, orchestratorMandateStale } from "@/lib/orchestrator/prompt";
import type { OrchestratorSeat } from "@/lib/orchestrator/seats";
import type { SeatTransitionBlocker } from "@/lib/orchestrator/seatRecords";
import { currentSeatFailure, type SeatFailureRecord, type SeatHostObservation } from "@/lib/orchestrator/seatFailure";
import { parseSeatDeputyViews, type SeatDeputyView } from "@/lib/orchestrator/deputyView";
import { parseSeatRecoveryAlarmView, type SeatRecoveryAlarmView } from "@/lib/orchestrator/seatRecoveryAlarm";
import type { SeatRefs } from "@/lib/tasks/groupHide";
import { taskMotion } from "@/lib/tasks/motion";
import type { FileEntry } from "@/lib/types";

import type { StripSurface } from "../agentCapabilities";
import { diffTextLines } from "../feed/diff";
import { attentionReason, reasonAsksOperator } from "../attention";
import type { IncumbentRotationCause, IncumbentTelegramAction, OrchestratorIncumbent } from "./incumbent";

export type { SeatFailureRecord } from "@/lib/orchestrator/seatFailure";

/*
 * The orchestrator panel's state machine, as a pure module (PRD #976 slice A).
 *
 * The panel has SIX states and every one of them gets a deliberate rendering —
 * that is the operator's explicit requirement, and the reason the derivation
 * lives here rather than as branches inside JSX: a state that cannot be named
 * cannot be designed, and one that is never derived is silently unreachable.
 *
 *   empty/draft → creating → live → stalled/dead → rotation-recommended
 *                                              ↘ intent-error
 *
 * A current `intent-error` is recoverable. With no incumbent it IS
 * the panel; with one, it rides ALONGSIDE the live conversation
 * (`OrchestratorLiveState.transition`) so a failed transition can be read and
 * retried without taking the conversation away. Terminal failures whose seat
 * has recovered remain in history and clear from this state.
 */

/** `GET /api/orchestrator/seat?project=…`, as the client reads it. */
export interface OrchestratorSeatStatus {
  /** `revoked`: the record still stands and no longer grants the project, so
      its conversation does not open from here. */
  seat: (OrchestratorSeat & { revoked?: true }) | null;
  pending: OrchestratorSeat | null;
  /** What the pending intent waits on and whether it may be closed. */
  pendingBlocker?: SeatTransitionBlocker | null;
  /** The latest terminal failure that still needs attention. History remains
      durable after a healthy host or later designation clears this banner. */
  lastFailure?: SeatFailureRecord | null;
  /** The latest terminal request, including a failure whose banner cleared. */
  settledFailureRequestId?: string | null;
  hostObservation?: SeatHostObservation | null;
  /** The standing block on this seat's recovery, for the owner only. */
  recoveryAlarm?: SeatRecoveryAlarmView | null;
  /** False once the active seat's transcript has left the disk — the operator
      closed the conversation card, so the panel returns to the draft. */
  exists: boolean;
  /** Whether Claude resolves an operator-authored Viewer MCP definition for
      the project cwd. Structured spawns can supply their own definition. */
  viewerMcpRegistered: boolean;
  /** Seats that held the project before this one, newest first (#1841). Absent
      from an answer written before the route carried them. */
  previous?: PreviousSeat[];
  /** The task that keeps the CURRENT seat's notes, when one names it: its id,
      its title and whether it holds notes at all. Read from the answer so the
      phone's seat screens, which carry no task list, can still name the live
      seat and know whether to offer its notes. */
  currentTask?: SeatNotesTaskRead | null;
  /** Every conversation ANY project's seat record names (#1841), as the same
      answer carries it. Null when the record could not be read, and absent
      from an answer written before the route carried the field. */
  all?: SeatRefs | null;
  /** The active seat's deputies (docs/design/ghost-seat.md §5): the live one
      and the newest ended ones, newest first. Absent from an answer written
      before the route carried them. */
  deputies?: SeatDeputyView[];
}

/** A seat's notes task as the answer carries it. */
export interface SeatNotesTaskRead {
  taskId: string;
  title: string | null;
  hasNotes: boolean;
}

/** A seat that held the project and was revoked, as the route reports it. */
export interface PreviousSeat {
  conversationId: string;
  path: string | null;
  title: string | null;
  engine: string | null;
  /** When it took the project; null on a revocation recorded before that was kept. */
  heldFrom: string | null;
  heldTo: string;
  /** The task that keeps its notes. */
  taskId: string | null;
  /** Whether that task carries notes at all. */
  hasNotes: boolean;
}

/** Crash-safe read of the seat route's body: anything malformed reads as «no
    seat», which lands the panel on the draft rather than on a broken render. */
export function parseSeatStatus(body: unknown): OrchestratorSeatStatus {
  const raw = body as {
    seat?: unknown;
    grant?: unknown;
    pending?: unknown;
    pendingBlocker?: unknown;
    lastFailure?: unknown;
    settledFailureRequestId?: unknown;
    hostObservation?: unknown;
    recoveryAlarm?: unknown;
    exists?: unknown;
    viewerMcpRegistered?: unknown;
    previous?: unknown;
    currentTask?: unknown;
    all?: unknown;
    deputies?: unknown;
  } | null;
  const seat = seatOf(raw?.seat);
  return {
    seat: seat && raw?.grant === "revoked" ? { ...seat, revoked: true } : seat,
    pending: seatOf(raw?.pending),
    ...(seatTransitionBlockerOf(raw?.pendingBlocker) ? { pendingBlocker: seatTransitionBlockerOf(raw?.pendingBlocker) } : {}),
    lastFailure: failureOf(raw?.lastFailure),
    ...(typeof raw?.settledFailureRequestId === "string" ? { settledFailureRequestId: raw.settledFailureRequestId } : {}),
    ...(raw?.hostObservation ? { hostObservation: hostObservationOf(raw.hostObservation) } : {}),
    ...(parseSeatRecoveryAlarmView(raw?.recoveryAlarm) ? { recoveryAlarm: parseSeatRecoveryAlarmView(raw?.recoveryAlarm) } : {}),
    exists: raw?.exists !== false,
    viewerMcpRegistered: raw?.viewerMcpRegistered === true,
    previous: Array.isArray(raw?.previous) ? raw.previous.flatMap((entry) => previousSeatOf(entry) ?? []) : [],
    currentTask: seatNotesTaskOf(raw?.currentTask),
    all: seatConversationsOf(raw?.all),
    ...(Array.isArray(raw?.deputies) ? { deputies: parseSeatDeputyViews(raw.deputies) } : {}),
  };
}

const strings = (value: unknown): string[] => (
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && entry !== "") : []
);

/**
 * The cross-project seat conversations an answer carries (#1841), as the
 * surfaces that span projects read them.
 *
 * Null unless the answer carries the whole shape — `previous` included, since
 * that is what marks the record as read: the hiding rule turns itself off
 * without it, so a body that cannot supply it must not read as "no seats".
 */
export function seatConversationsOf(value: unknown): SeatRefs | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const previous = row.previous;
  if (!previous || typeof previous !== "object" || Array.isArray(previous)) return null;
  const retired = previous as Record<string, unknown>;
  const deputies = row.deputies && typeof row.deputies === "object" && !Array.isArray(row.deputies)
    ? row.deputies as Record<string, unknown>
    : null;
  return {
    conversationIds: strings(row.conversationIds),
    paths: strings(row.paths),
    previous: { conversationIds: strings(retired.conversationIds), paths: strings(retired.paths) },
    ...(deputies ? { deputies: { conversationIds: strings(deputies.conversationIds), paths: strings(deputies.paths) } } : {}),
  };
}

const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

function seatNotesTaskOf(value: unknown): SeatNotesTaskRead | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const taskId = text(row.taskId);
  if (!taskId) return null;
  return { taskId, title: text(row.title), hasNotes: row.hasNotes === true };
}

function previousSeatOf(value: unknown): PreviousSeat | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const conversationId = text(row.conversationId);
  const heldTo = text(row.heldTo);
  if (!conversationId || !heldTo) return null;
  return {
    conversationId,
    path: text(row.path),
    title: text(row.title),
    engine: text(row.engine),
    heldFrom: text(row.heldFrom),
    heldTo,
    taskId: text(row.taskId),
    hasNotes: row.hasNotes === true,
  };
}

/**
 * Every conversation the project's seat record names (#1841): the active seat,
 * a pending intent, and the seats it revoked. The board draws none of them as
 * a task band. Null while the read has not answered, so nothing is hidden on a
 * guess.
 */
export function seatRefsOf(status: OrchestratorSeatStatus | null, failed = false): SeatRefs | null {
  if (!status) return null;
  const seats = [status.seat, status.pending];
  const current = {
    conversationIds: seats.flatMap((seat) => (seat?.conversationId ? [seat.conversationId] : [])),
    paths: seats.flatMap((seat) => (seat?.path ? [seat.path] : [])),
  };
  /* A failed re-read keeps the last good answer, which may be stale: the
     bands then draw as they did before, seat included. */
  if (failed) return current;
  const previous = status.previous ?? [];
  /* The seats' deputies (docs/design/ghost-seat.md §5) leave the bands with
     the seat: every one the record names, not only the newest the answer lists. */
  const deputies = status.all?.deputies;
  return {
    ...current,
    previous: {
      conversationIds: previous.map((seat) => seat.conversationId),
      paths: previous.flatMap((seat) => (seat.path ? [seat.path] : [])),
    },
    ...(deputies ? { deputies } : {}),
  };
}

/**
 * Every transcript path a seat's deputy ran under, for the surfaces that keep
 * it out of their rows by path (the phone's board): the record's own path and
 * whatever path the conversation carries now. A failed read names none.
 */
export function seatDeputyPaths(
  status: Pick<OrchestratorSeatStatus, "all"> | null,
  files: readonly Pick<FileEntry, "path" | "conversationId">[],
): string[] {
  const deputies = status?.all?.deputies;
  if (!deputies) return [];
  const ids = new Set(deputies.conversationIds);
  const paths = new Set(deputies.paths);
  for (const file of files) if (file.conversationId && ids.has(file.conversationId)) paths.add(file.path);
  return [...paths];
}

/**
 * Every transcript path a seat the project RETIRED can be drawn under (#1841),
 * for the surfaces that keep it out of their rows by path (the phone's board).
 *
 * Both sources are taken, never one in preference to the other: a stored
 * revocation path goes stale on its own — the identity wave rekeys `seats[*]`
 * and not the revocations, and a conversation that moves accounts keeps its id
 * while its transcript path changes — so preferring it would put the retired
 * seat back on the board as a row beside product work.
 */
export function retiredSeatPaths(
  previous: readonly Pick<PreviousSeat, "conversationId" | "path">[],
  files: readonly Pick<FileEntry, "path" | "conversationId">[],
): string[] {
  if (!previous.length) return [];
  const byConversation = new Map(files.flatMap((file) => (file.conversationId ? [[file.conversationId, file.path] as const] : [])));
  const paths = new Set<string>();
  for (const seat of previous) {
    for (const path of [seat.path, byConversation.get(seat.conversationId) ?? null]) {
      if (path) paths.add(path);
    }
  }
  return [...paths];
}

function failureOf(value: unknown): SeatFailureRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const failure = value as Partial<SeatFailureRecord>;
  if (typeof failure.error !== "string" || !failure.error) return null;
  if (typeof failure.clientRequestId !== "string") return null;
  const replacement = failure.automaticReplacement;
  return {
    ...(replacement && typeof replacement.conversationId === "string" && Number.isSafeInteger(replacement.seatEpoch)
      ? { automaticReplacement: { conversationId: replacement.conversationId, seatEpoch: replacement.seatEpoch } } : {}),
    error: failure.error,
    clientRequestId: failure.clientRequestId,
    seatEpoch: typeof failure.seatEpoch === "number" ? failure.seatEpoch : 0,
    ...(typeof failure.predecessorConversationId === "string" ? { predecessorConversationId: failure.predecessorConversationId } : {}),
    designatedAt: typeof failure.designatedAt === "string" ? failure.designatedAt : "",
    terminalizedAt: typeof failure.terminalizedAt === "string" ? failure.terminalizedAt : "",
  };
}

function hostObservationOf(value: unknown): SeatHostObservation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const observation = value as Partial<SeatHostObservation>;
  return typeof observation.conversationId === "string" && typeof observation.seatEpoch === "number"
    && typeof observation.hostState === "string" && typeof observation.observedAt === "string"
    ? { conversationId: observation.conversationId, seatEpoch: observation.seatEpoch, hostState: observation.hostState, observedAt: observation.observedAt }
    : null;
}

function seatOf(value: unknown): OrchestratorSeat | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const seat = value as Partial<OrchestratorSeat>;
  const intent = seat.intent as Partial<OrchestratorSeat["intent"]> | undefined;
  if (typeof seat.project !== "string" || typeof seat.mandate !== "string") return null;
  if (seat.state !== "pending" && seat.state !== "active") return null;
  if (!intent || typeof intent.clientRequestId !== "string") return null;
  if (intent.mode !== "spawn" && intent.mode !== "existing") return null;
  return {
    project: seat.project,
    seatEpoch: typeof seat.seatEpoch === "number" ? seat.seatEpoch : 0,
    conversationId: typeof seat.conversationId === "string" ? seat.conversationId : null,
    path: typeof seat.path === "string" ? seat.path : null,
    mandate: seat.mandate,
    promptVersion: typeof seat.promptVersion === "number" ? seat.promptVersion : null,
    predecessorConversationId: typeof seat.predecessorConversationId === "string" ? seat.predecessorConversationId : null,
    state: seat.state,
    intent: {
      clientRequestId: intent.clientRequestId,
      mode: intent.mode,
      launchId: typeof intent.launchId === "string" ? intent.launchId : null,
      error: typeof intent.error === "string" ? intent.error : null,
    },
    designatedAt: typeof seat.designatedAt === "string" ? seat.designatedAt : "",
    activatedAt: typeof seat.activatedAt === "string" ? seat.activatedAt : null,
  };
}

/**
 * What the last confirm attempt proved, when it did not settle.
 *
 * TERMINAL: the server recorded the failure on the durable intent (or refused
 * before touching anything), so the next attempt must carry a FRESH
 * `clientRequestId` — replaying the old one would re-deliver the original
 * mandate rather than the corrected one, because the seat command completes the
 * ORIGINAL intent on replay.
 *
 * AMBIGUOUS: transport loss or an opaque 5xx. A worker may exist, so the retry
 * replays the SAME key and converges onto the one receipt.
 *
 * It carries the key it is ABOUT, so the durable read can retire it: an
 * ambiguous failure whose key the server later reports as landed is history,
 * and must stop riding along as a banner over the conversation it created.
 */
export type SeatSubmitFailure = {
  kind: "terminal" | "ambiguous";
  error: string;
  clientRequestId: string;
  /** Another request's pending intent refused this one: what it is and what clears it. */
  blockedBy?: SeatTransitionBlocker;
};

/** A rotation ADVISORY and nothing more (`@/lib/orchestrator/health`): reaching
    the threshold changes what the panel says, never what it does. Slice B reads
    the server's own recommendation over HTTP; with no answer yet, slice A's rule
    over the context usage the board already carries still holds the state up. */
export interface RotationHint {
  level: "recommend" | "strongly_recommend";
  /** Context usage percent behind a `strongly_recommend`, when it is known. */
  contextPercent: number | null;
  reasons: ("context" | "dead")[];
  /** Slice B: the SERVER's own reasons, as data. Each carries the number it
      crossed and whether that number is an estimate, so the banner words the
      same threshold `get_orchestrator` reports, in the operator's language.
      Absent on a client-derived hint. */
  causes?: readonly IncumbentRotationCause[];
  /** Where the advisory came from. Absent means client-derived (slice A). */
  source?: "server" | "client";
}

/**
 * What the rotation banner says under its title: one line per cause, each in
 * the operator's language with the action to take. A cause is said once. A cause the server reported as data is worded from that data; the
 * client's own two readings fill in only what the server did not name.
 */
export function rotationBannerLines(t: TFunction, locale: Locale, rotation: RotationHint): string[] {
  const number = (value: number) => value.toLocaleString(locale === "uk" ? "uk-UA" : "en-US");
  const lines: string[] = [];
  const named = new Set<IncumbentRotationCause["kind"]>();
  for (const cause of rotation.causes ?? []) {
    if (named.has(cause.kind)) continue;
    named.add(cause.kind);
    if (cause.kind === "context") {
      lines.push(t(cause.estimated ? "orchPanel.rotationContextTokensEstimated" : "orchPanel.rotationContextTokens", {
        tokens: number(cause.tokens),
        threshold: number(cause.thresholdTokens),
      }));
    } else if (cause.kind === "compactions") {
      lines.push(t("orchPanel.rotationCompactions", { count: number(cause.count), threshold: number(cause.threshold) }));
    } else if (cause.kind === "transcript") {
      lines.push(t("orchPanel.rotationTranscript", { size: number(cause.megabytes), threshold: number(cause.thresholdMegabytes) }));
    } else {
      lines.push(t("orchPanel.rotationDead"));
    }
  }
  if (rotation.reasons.includes("context") && !named.has("context")) {
    lines.push(t("orchPanel.rotationContext", { percent: String(rotation.contextPercent ?? 0) }));
  }
  if (rotation.reasons.includes("dead") && !named.has("host_gone")) lines.push(t("orchPanel.rotationDead"));
  return [...new Set(lines)];
}

/**
 * The one line the seat shows while its Telegram tool waits on the operator:
 * what happened and what to do, in the interface language. Null when nothing
 * is asked of them.
 */
export function telegramActionLine(t: TFunction, action: IncumbentTelegramAction | null | undefined): string | null {
  if (action === "sign_in") return t("orchPanel.telegramSignIn");
  if (action === "check") return t("orchPanel.telegramCheck");
  if (action === "restart") return t("orchPanel.telegramRestart");
  return null;
}

/** `ROTATION_THRESHOLD_FRACTION` (`@/lib/orchestrator/contextPolicy`) as a
    percentage — the same line the server's recommendation draws. */
export const ROTATION_CONTEXT_PERCENT = ROTATION_THRESHOLD_FRACTION * 100;

/** What a rotate draft starts from (#1452): the CURRENT built-in default when
    the incumbent's mandate is based on an older version, the incumbent's own
    text otherwise — including bespoke rules, which claim no version. The
    incumbent's text is never lost: the draft offers it as an explicit choice. */
export function rotateMandateBase(seat: Pick<OrchestratorSeat, "mandate" | "promptVersion">): string {
  return orchestratorMandateStale(seat.promptVersion) ? ORCHESTRATOR_SYSTEM_PROMPT : seat.mandate;
}

/** What the mandate text in the create draft IS: the built-in default or the
    operator's own text. One rule for the dock's summary line and the phone's
    caption. The rotate drafts say it with `rotateMandateView` instead. */
export function mandateSummaryOf(mandate: string): { key: MessageKey; params: Record<string, number> } {
  if (mandate === ORCHESTRATOR_SYSTEM_PROMPT) return { key: "orchPanel.mandateSummary", params: { version: ORCHESTRATOR_PROMPT_VERSION } };
  return { key: "orchPanel.mandateSummaryCustom", params: {} };
}

/** One end of the rotate dialog's mandate line: a prompt version, the seat's
    own rules (no version), or the operator's edit. */
export type MandateEnd = { kind: "version"; version: number } | { kind: "own" } | { kind: "edit" };

/** What the rotate dialog's mandate section shows (#2942): the successor's text
    against the incumbent's stored mandate, one line, and the button above it.
    Both rotate drafts read this, so the dock and the phone cannot disagree.

    - `changed`: the posted text differs from `seat.mandate`; the line names both
      ends and the changed-line counts of the same diff the body draws.
    - `unchanged`: the posted text IS `seat.mandate`; `label` names what it is.
    - `slot`: the incumbent's text on offer over a stale default (`keep`), or the
      way back to that default once it was chosen (`restore-default`). */
export type RotateMandateView =
  | { kind: "changed"; from: MandateEnd; to: MandateEnd; added: number; removed: number; slot: "keep" | null; staleVersion: number | null }
  | { kind: "unchanged"; what: MandateEnd | { kind: "stale"; version: number; current: number }; slot: "restore-default" | null; staleVersion: number | null };

export function rotateMandateView(seat: Pick<OrchestratorSeat, "mandate" | "promptVersion">, mandate: string): RotateMandateView {
  const current = ORCHESTRATOR_PROMPT_VERSION;
  const version = seat.promptVersion;
  const staleVersion = version !== null && orchestratorMandateStale(version) ? version : null;
  if (mandate === seat.mandate) {
    if (staleVersion !== null) {
      return { kind: "unchanged", what: { kind: "stale", version: staleVersion, current }, slot: "restore-default", staleVersion };
    }
    return { kind: "unchanged", what: version === null ? { kind: "own" } : { kind: "version", version }, slot: null, staleVersion };
  }
  let added = 0;
  let removed = 0;
  for (const line of diffTextLines(seat.mandate, mandate)) {
    if (line.t === "+") added += 1;
    else if (line.t === "-") removed += 1;
  }
  return {
    kind: "changed",
    from: version === null ? { kind: "own" } : { kind: "version", version },
    to: mandate === ORCHESTRATOR_SYSTEM_PROMPT ? { kind: "version", version: current } : { kind: "edit" },
    added,
    removed,
    slot: staleVersion !== null ? "keep" : null,
    staleVersion,
  };
}

/** The mandate line, in the interface language. */
export function rotateMandateLine(t: TFunction, view: RotateMandateView): string {
  const end = (value: MandateEnd) =>
    value.kind === "version" ? t("orchPanel.mandateDiffVersion", { version: value.version })
      : value.kind === "own" ? t("orchPanel.mandateDiffOwn")
        : t("orchPanel.mandateDiffEdited");
  if (view.kind === "changed") {
    return t("orchPanel.mandateDiffSummary", { from: end(view.from), to: end(view.to), added: view.added, removed: view.removed });
  }
  if (view.what.kind === "stale") {
    return t("orchPanel.mandateUnchangedStale", { version: view.what.version, current: view.what.current });
  }
  return t("orchPanel.mandateUnchanged", { label: end(view.what) });
}

/**
 * What the operator can do with the seat's conversation RIGHT NOW, projected
 * from the §4 capability matrix (`../agentCapabilities`) rather than guessed
 * from the transcript's activity — a finished root looks exactly as quiet as a
 * running one from the outside, and calling it «live» is the difference between
 * «it is working» and «it is waiting for you to resume it».
 *
 *  - `resolving` — no file yet, or the runtime plane has not resolved the host.
 *  - `live` / `stalled` — a hosted conversation, quiet or not.
 *  - `waiting` — a hosted conversation whose HOST is alive and whose TURN is
 *    not: the agent is awaiting input. The catalog alone cannot tell this from
 *    `live` — an idle process and a working one look equally quiet from the
 *    outside — so it comes from the lifecycle vocabulary's own `waiting`, in
 *    the status read (`../orchestrator/seat/status`). The operator asked for
 *    exactly this distinction: a green «live» over an agent that is only
 *    sitting there reads as «it is working» and is a claim nobody made.
 *  - `resumable` — finished or killed, and the composer can pick THIS
 *    conversation back up (never a second spawn).
 *  - `dead` — the host is gone, retired or unresumable; recovery is the
 *    banner's, and rotation is the way forward.
 */
export type SeatLiveness = "resolving" | "live" | "waiting" | "stalled" | "resumable" | "dead" | "missing";

/** What the dock's badge says from shared task motion, while retaining stronger
    lifecycle words for stalled, resumable, dead and unresolved seats. */
export type SeatBadge = "needs-you" | "working" | "unresponsive" | Exclude<SeatLiveness, "live">;

/**
 * What the seat's own turn asks the operator, as an attention id: a question,
 * a plan, a permission or a terminal prompt it stopped on. Its open questions
 * in the report log are its reports and its forms, and a stuck delivery or a
 * failed launch asks nobody (docs/design/legatus/build-plan.md, slice 1), so
 * none of them makes the seat «need you».
 */
export function seatTurnAsks(file: FileEntry, now?: number): string | null {
  /* An open report-log question ranks first in the queue's reading; the turn's own ask under it still counts. */
  const reason = attentionReason(file.bridgeAsks?.length || file.bridgeAsk ? { ...file, bridgeAsks: [], bridgeAsk: null } : file, now);
  if (!reason || !reasonAsksOperator(reason) || reason.kind === "delivery" || reason.kind === "launch") return null;
  return reason.id;
}

/**
 * The badge a live seat wears: shared task motion for work and attention, or
 * its lifecycle word when recovery state carries more useful information.
 *
 * Attention and a running turn are projected by `taskMotion`; lifecycle
 * recovery states remain available when neither motion applies.
 *
 * Nothing is hidden by that. The badge was never the carrier of recovery — the
 * rotation advisory, the «finished, resume it here» notice and the re-bind each
 * ride as their own banner directly under the header, one line below the badge,
 * and they keep saying what the seat needs while the badge says what the
 * OPERATOR owes it.
 */
export function seatBadgeOf(state: OrchestratorLiveState): SeatBadge {
  /* A standing loss of response outranks every word the transcript suggests:
     «working» or «finished» beside «has not responded since …» would contradict
     the alarm drawn under it. A recovered seat goes back to its own words. */
  if (seatRecoveryLost(state.recoveryAlarm)) return "unresponsive";
  const motion = taskMotion({
    status: "assigned",
    needsYou: Boolean(state.attention) || state.formsWaiting === true,
    working: state.liveness === "live" ? 1 : 0,
    inFlight: false,
    pipelines: [],
  }, 0);
  if (motion.key === "needs-you" || motion.key === "working") return motion.key;
  return state.liveness === "live" ? "working" : state.liveness;
}

/** The seat's state word, one per badge: the desktop seat header and the
    Legatus phone card read it from the same derivation, so one seat never says
    two words on two surfaces. */
export const SEAT_BADGE_WORD: Record<SeatBadge, MessageKey> = {
  "needs-you": "orchPanel.badgeNeedsYou",
  working: "orchPanel.badgeWorking",
  unresponsive: "orchPanel.badgeUnresponsive",
  waiting: "orchPanel.badgeWaiting",
  stalled: "orchPanel.badgeStalled",
  resumable: "orchPanel.badgeResumable",
  dead: "orchPanel.badgeDead",
  resolving: "orchPanel.badgeResolving",
  missing: "orchPanel.badgeTranscriptMissing",
};

/**
 * Whether Legatus's open incident takes its seat's state word. It replaces a
 * word that says the seat is well (working, waiting, finished, opening); a seat
 * that is itself silent, gone or waiting on the operator keeps its own word,
 * and the incident's section says the incident either way.
 */
export function seatIncidentShows(state: OrchestratorPanelState, incident: boolean | undefined): boolean {
  if (!incident || state.kind !== "live") return false;
  return !["needs-you", "unresponsive", "stalled", "dead", "missing"].includes(seatBadgeOf(state));
}

/**
 * Why a seat the server calls LIVE has still not reached this panel, once the
 * wait has run past {@link SEAT_BIND_TIMEOUT_MS} (issue #1182).
 *
 *  - `catalog` — nothing in the file catalog answers for the seat's
 *    conversation, on its durable id, on the registry's current path, or on the
 *    path the seat recorded.
 *  - `surface` — the transcript is here, but the runtime plane has not resolved
 *    a host for it, so the capability matrix can classify nothing.
 *
 * Null means there is nothing to explain: either the seat bound, or the wait is
 * still young, or the status read has not affirmed a live host — «opening» is
 * an honest answer in all three.
 */
export type SeatBindFailure = "catalog" | "surface" | "denied";

/**
 * How long «opening the conversation…» is allowed to stand.
 *
 * Binding normally takes one poll. Past this the panel stops narrating a
 * transition that is not happening and states what is actually missing, with a
 * re-bind — an unbounded spinner is what made a restart look like a seat that
 * had to be ROTATED away (issue #1182).
 */
export const SEAT_BIND_TIMEOUT_MS = 10_000;

/**
 * The catalog entry that CURRENTLY carries the seat's conversation (#1182).
 *
 * The seat freezes the transcript path it was activated at. A re-host or a
 * migration moves the conversation onto a successor transcript, so that path
 * ages into a HINT: matching on it alone leaves the dock waiting forever for a
 * generation that has already been replaced, which is what a rotation was
 * accidentally curing.
 *
 * The durable conversation id is the key, and it is tried through everything
 * that can resolve it:
 *
 *  1. the catalog's own current generation for that id
 *     (`currentConversationFile` — never an archived predecessor, never a
 *     launch placeholder over a materialized transcript);
 *  2. `currentPath`, the registry's newest generation for that id as
 *     `GET /api/orchestrator/seat/status` resolved it server-side — the bridge
 *     when the successor entered the catalog under its own native id;
 *  3. the seat's recorded path, last, and re-resolved through whatever
 *     conversation the entry it names belongs to.
 */
export function resolveSeatFile(input: {
  files: readonly FileEntry[];
  /** The seat's durable conversation id; null means there is no seat to bind. */
  conversationId: string | null;
  seatPath: string | null;
  currentPath: string | null;
}): FileEntry | null {
  if (!input.conversationId) return null;
  // Once status supplies an incumbent generation, a conversation-id hit may
  // still be an archived stand-in. Bind only that generation and let the
  // targeted transcript endpoint fill a board-window miss.
  if (input.currentPath) {
    const current = input.files.find((file) => file.path === input.currentPath);
    if (current && !isArchivedPredecessor(current)) return current;
    // The incumbent can still name a deleted or archived activation generation
    // while the board already holds its replacement under the same durable id.
    const recovered = currentConversationFile(input.files, input.conversationId);
    if (!recovered || isArchivedPredecessor(recovered)) return null;
    // The activation row cannot answer for another generation the incumbent
    // names: the board has simply not learnt of that one yet.
    return recovered.path === input.seatPath && input.currentPath !== input.seatPath ? null : recovered;
  }
  const byId = currentConversationFile(input.files, input.conversationId);
  if (byId && !isArchivedPredecessor(byId)) return byId;
  if (byId && isArchivedPredecessor(byId)) return null;
  for (const path of [input.currentPath, input.seatPath]) {
    if (!path) continue;
    const entry = input.files.find((file) => file.path === path);
    if (!entry) continue;
    if (isArchivedPredecessor(entry)) continue;
    /* The entry a path names may itself be a retired generation; its own id
       resolves forward to the one the operator is watching. */
    return (entry.conversationId ? currentConversationFile(input.files, entry.conversationId) : null) ?? entry;
  }
  return null;
}

/** A transition riding alongside a live incumbent, so a failed or in-flight
    designation is visible without the conversation disappearing. */
export type SeatTransition =
  | { kind: "creating"; launchId: string | null }
  | { kind: "error"; error: string; failedAt?: string };

export interface OrchestratorLiveState {
  kind: "live";
  seat: OrchestratorSeat;
  conversationId: string;
  liveness: SeatLiveness;
  /** The attention id of what the seat's own turn asks the operator (a
      question, a plan, a permission), or null when it asks nothing
      (`seatTurnAsks`). Its open questions in the report log, a stuck delivery
      and a failed launch wait on nobody here, as in «Needs you». */
  attention: string | null;
  /** A decision form of the seat's project waits for the operator: what
      «Needs you» counts (docs/design/legatus/build-plan.md, slice 1). */
  formsWaiting?: boolean;
  /** Why a `resolving` seat the server calls live has not bound, once the wait
      is past its bound; null whenever «opening» is still an honest answer. */
  bindFailure: SeatBindFailure | null;
  rotation: RotationHint | null;
  transition: SeatTransition | null;
  /** The standing block on THIS seat's recovery (`status.recoveryAlarm` for
      its own conversation); absent or null when there is none. */
  recoveryAlarm?: SeatRecoveryAlarmView | null;
}

/** The seat has lost its response and has not been confirmed back: the alarm
    says «has not responded since …», so no status word may say otherwise. */
export function seatRecoveryLost(alarm: SeatRecoveryAlarmView | null | undefined): boolean {
  return !!alarm && alarm.kind !== "unconfirmed-messages";
}

export type OrchestratorPanelState =
  /** The seat has not been read yet. */
  | { kind: "loading" }
  /** The seat route could not be read; nothing is claimed either way. */
  | { kind: "unavailable" }
  /** No orchestrator: the create draft. `vacated` distinguishes «the seat's
      conversation was closed» from «there has never been one». */
  | { kind: "draft"; vacated: boolean }
  /** A designation is in flight or durably pending with no terminal error.
      `clientRequestId` is the pending intent's own idempotency key: re-posting
      it is what converges an intent whose accepting request died, so the state
      carries a way through instead of spinning forever. */
  | { kind: "creating"; launchId: string | null; clientRequestId: string | null; designatedAt: string }
  /** A durable terminal error on the pending intent, with retry. */
  | { kind: "intent-error"; error: string; retry: "fresh" | "same"; designatedAt: string; failedAt?: string; blockedBy?: SeatTransitionBlocker }
  | OrchestratorLiveState;

export function deriveOrchestratorPanelState(input: {
  /** Null until the first `GET /api/orchestrator/seat` answers. */
  status: OrchestratorSeatStatus | null;
  statusFailed: boolean;
  /** A confirm POST is on the wire right now. */
  submitting: boolean;
  submitFailure: SeatSubmitFailure | null;
  /** The seat conversation as the files feed knows it, when it does. */
  file: FileEntry | null;
  /** The seat conversation's capability surface (`../agentCapabilities`), or
      null while there is no file to classify. */
  surface: StripSurface | null;
  /** Slice B: `GET /api/orchestrator/seat/status`, once it has answered. Null
      keeps the panel on slice A's own derivation, so the advisory never blinks
      out while the slower read catches up. */
  incumbent?: OrchestratorIncumbent | null;
  /** A cached reading survives a Viewer restart and cannot prove an exit. */
  incumbentFresh?: boolean;
  /** The status read AFFIRMS a live host for this seat (`incumbentHostLive`).
      Only then is an unbound panel a fault rather than a transition. */
  hostLive?: boolean;
  /** How long the dock has been unable to bind this seat's conversation, or
      null while it is bound (issue #1182). */
  unboundForMs?: number | null;
  /** The direct seat transcript read reached a terminal outcome without a file. */
  transcriptMissing?: boolean;
  transcriptPending?: boolean;
  transcriptUnavailable?: boolean;
  transcriptDenied?: boolean;
  /** Epoch SECONDS, for the one reading that ages: the attention queue's
      stalled tier. Defaults to the wall clock, exactly as `attentionId` does. */
  now?: number;
  /** A decision form of the seat's project waits for the operator. */
  formsWaiting?: boolean;
}): OrchestratorPanelState {
  const { status } = input;
  const active = status?.seat && (status.exists || input.file !== null || input.transcriptPending || input.transcriptMissing || input.transcriptUnavailable) ? status.seat : null;
  const pending = status?.pending ?? null;
  const clientError = unsettledClientError(status, input.submitFailure);
  const failure = currentSeatFailure(status?.lastFailure ?? null, active, status?.hostObservation ?? null);
  const pendingError = pending?.intent.error ?? failure?.error ?? null;
  const designatedAt = pending?.designatedAt ?? failure?.designatedAt ?? "";
  const failureTime = pending?.intent.error ? undefined : failure?.terminalizedAt;

  if (active?.conversationId) {
    // The runtime snapshot can still say hosted after a failed resume.
    // Correct only the badge and advisory, leaving control admission alone.
    const { incumbent, file } = input;
    const gone = input.incumbentFresh && incumbent?.designated && incumbent.liveness?.hostState === "gone"
      && incumbent.conversationId === active.conversationId && file?.conversationId === active.conversationId
      && file.path === incumbent.transcriptPath && file.proc !== "running" && !file.controlHost
      && seatHostClaimed(input.surface);
    const liveness = input.transcriptMissing ? "missing" : seatLivenessOf({
      file: input.file,
      surface: gone ? "dead" : input.surface,
      incumbent: input.incumbent ?? null,
      hostLive: input.hostLive === true,
    });
    return {
      kind: "live",
      seat: active,
      conversationId: active.conversationId,
      liveness,
      attention: input.file ? seatTurnAsks(input.file, input.now) : null,
      formsWaiting: input.formsWaiting === true,
      bindFailure: active.revoked || input.transcriptDenied ? "denied" : input.transcriptUnavailable ? "surface" : !input.file && input.transcriptMissing ? "catalog" : bindFailureOf({
        liveness,
        hostLive: input.hostLive === true,
        /* Only a confirmed miss is «not found». A conversation that is still
           starting past the bound has not been denied to exist. */
        transcriptKnown: input.file !== null || input.transcriptPending === true,
        unboundForMs: input.unboundForMs ?? null,
      }),
      rotation: rotationHintOf(input.file, liveness, input.incumbent ?? null),
      ...(status?.recoveryAlarm?.conversationId === active.conversationId && status.recoveryAlarm.seatEpoch === active.seatEpoch
        ? { recoveryAlarm: status.recoveryAlarm } : {}),
      transition: input.submitting
        ? { kind: "creating", launchId: pending?.intent.launchId ?? null }
        : pendingError
          ? { kind: "error", error: pendingError, ...(failureTime ? { failedAt: failureTime } : {}) }
          : clientError
            ? { kind: "error", error: clientError.error }
            : pending
              ? { kind: "creating", launchId: pending.intent.launchId }
              : null,
    };
  }

  if (input.submitting) {
    return {
      kind: "creating",
      launchId: pending?.intent.launchId ?? null,
      clientRequestId: pending?.intent.clientRequestId ?? null,
      designatedAt: pending?.designatedAt ?? "",
    };
  }
  if (pendingError) {
    return { kind: "intent-error", error: pendingError, retry: "fresh", designatedAt, ...(failureTime ? { failedAt: failureTime } : {}) };
  }
  if (clientError) {
    return { kind: "intent-error", error: clientError.error, retry: clientError.retry, designatedAt,
      ...(clientError.blockedBy ? { blockedBy: clientError.blockedBy } : {}) };
  }
  if (pending) {
    return {
      kind: "creating",
      launchId: pending.intent.launchId,
      clientRequestId: pending.intent.clientRequestId,
      designatedAt: pending.designatedAt,
    };
  }
  if (!status) return input.statusFailed ? { kind: "unavailable" } : { kind: "loading" };
  return { kind: "draft", vacated: seatVacated(status) };
}

/**
 * The seat is vacated: its record still stands, its conversation is gone from
 * disk. Both create forms (the dock's panel and the phone's sheet) ask this of
 * the status READ, never of the panel state a failed attempt has moved to, so
 * they cannot disagree about it and a retry sees the same answer as the first
 * attempt.
 */
export function seatVacated(status: Pick<OrchestratorSeatStatus, "seat" | "exists"> | null): boolean {
  return status !== null && Boolean(status.seat) && !status.exists;
}

/**
 * The create body's fragment for a vacated seat. The seat command refuses a
 * spawn over a designated seat as an accidental rotation unless the body says
 * `replaceIncumbent`; over a vacated seat that is exactly what the operator
 * means. The flag is bound to the seat the read showed: the status behind it
 * can be old (a failed re-read keeps the last answer), and without the epoch
 * the flag would replace whatever orchestrator is designated when the POST
 * lands. `expectedIncumbentSeatEpoch` makes the command refuse the replacement
 * when another seat has been designated since. Empty for a live seat and for no
 * seat: replacing a live orchestrator is the rotate flow's job, never a create
 * form's.
 */
export function vacatedSeatReplacement(
  status: Pick<OrchestratorSeatStatus, "seat" | "exists"> | null,
): { replaceIncumbent: true; expectedIncumbentSeatEpoch: number } | Record<string, never> {
  if (!status || !status.seat || status.exists) return {};
  return { replaceIncumbent: true, expectedIncumbentSeatEpoch: status.seat.seatEpoch };
}

/** The warning is eligible only after the mandate has produced a visible
    assistant message and a later turn has gone quiet. While the mandate is
    still awaiting its first visible status, or the current turn already
    contains that status, the operator-action warning stays hidden. */
export function orchestratorQuietBannerEligible(
  state: OrchestratorPanelState,
  file: FileEntry | null,
): boolean {
  if (state.kind !== "live" || state.liveness !== "stalled" || !file) return false;
  const turn = file.lastTurn;
  if (!turn || turn.endedAt !== null) return true;
  const assistantAt = file.lastAssistantMessageAt;
  if (typeof assistantAt === "number" && assistantAt >= turn.startedAt) return false;

  const designatedAt = Date.parse(state.seat.designatedAt);
  const mandateStillAwaitsStatus = Number.isFinite(designatedAt)
    && turn.startedAt >= designatedAt
    && (assistantAt === null || (typeof assistantAt === "number" && assistantAt < designatedAt));
  return !mandateStillAwaitsStatus;
}

/**
 * A client-side failure outranks the durable read only while the read has not
 * caught up with it: the server's own record is the truth as soon as it shows
 * the same error — or shows where that submission landed, which retires the
 * failure outright.
 */
function unsettledClientError(
  status: OrchestratorSeatStatus | null,
  failure: SeatSubmitFailure | null,
): { error: string; retry: "fresh" | "same"; blockedBy?: SeatTransitionBlocker } | null {
  if (!failure || seatRequestSettled(status, failure.clientRequestId)) return null;
  /* A refusal by another request's intent lasts only while that intent holds. */
  if (failure.blockedBy && status && status.pending?.intent.clientRequestId !== failure.blockedBy.clientRequestId) return null;
  return { error: failure.error, retry: failure.kind === "ambiguous" ? "same" : "fresh",
    ...(failure.blockedBy ? { blockedBy: failure.blockedBy } : {}) };
}

/**
 * The rotate draft's own surface (PRD #976 slice B).
 *
 * Rotation is confirmed from the SAME form the create draft renders, so it needs
 * the same two states — the plain form, and the form with the last attempt's
 * terminal error above it and retry in place. The panel state stays `live`
 * throughout: the incumbent keeps running, and a failed rotation must never take
 * its conversation off the screen.
 */
export function deriveRotateDraftState(input: {
  status: OrchestratorSeatStatus | null;
  submitFailure: SeatSubmitFailure | null;
}): Extract<OrchestratorPanelState, { kind: "draft" } | { kind: "intent-error" }> {
  const pending = input.status?.pending ?? null;
  const designatedAt = pending?.designatedAt ?? "";
  /* The server's durable record first: a rotation refused before anything ran
     is recorded on the pending intent, and it outlives this page. */
  if (pending?.intent.error) return { kind: "intent-error", error: pending.intent.error, retry: "fresh", designatedAt };
  const clientError = unsettledClientError(input.status, input.submitFailure);
  if (clientError) return { kind: "intent-error", ...clientError, designatedAt };
  return { kind: "draft", vacated: false };
}

/**
 * The liveness the panel SHOWS: is this conversation HOSTED (the capability
 * matrix), and is its TURN running (the transcript's own turn boundary).
 *
 * The two questions have different evidence and different clocks, and getting
 * the order wrong is how a badge lies in both directions.
 *
 * TURN EVIDENCE COMES FROM THE CATALOG FIRST. `lastTurn` is the boundary the
 * scanner derives from the transcript tail — `endedAt: null` while the turn is
 * still running — and it arrives on the FILE poll, seconds after the agent
 * starts or stops working. The status read's `liveness.lifecycle` says the same
 * thing in the shared vocabulary's words, but it rides the incumbent poll,
 * whose cadence is set by context-window wear (`INCUMBENT_POLL_MS`, one
 * minute) and whose own doc says the things it answers "move over tens of
 * minutes". Preferring it would hold «waiting» over an agent that started
 * working a message ago, and «live» over one that finished — the original
 * complaint, merely time-boxed to a minute.
 *
 * So `lifecycle` is the FALLBACK, for a transcript tail that carries no turn
 * boundary at all (issue #231): there the slow reading is the only reading, and
 * only an AFFIRMED one may downgrade — a cached «waiting» carried across the
 * restart the panel is waiting out is a memory, the same rule `hostLive`
 * carries for the bind bound (#1182). Catalog evidence needs no such gate: it
 * is this poll's own answer about this transcript, not a claim held over.
 *
 * Applied to `live` only. `stalled`, `resumable` and `dead` are stronger
 * statements about the HOST, and an idle turn does not soften any of them.
 */
/** The runtime snapshot still claims a host for the seat: the one surface a
    fresh incumbent read reporting the engine gone may override. */
export function seatHostClaimed(surface: StripSurface | null): boolean {
  return surface === "structured" || surface === "unresolved";
}

export function seatLivenessOf(input: {
  file: FileEntry | null;
  surface: StripSurface | null;
  incumbent: OrchestratorIncumbent | null;
  hostLive: boolean;
}): SeatLiveness {
  const liveness = livenessOf(input.file, input.surface);
  if (liveness !== "live") return liveness;
  const running = turnRunning(input.file);
  if (running !== null) return running ? "live" : "waiting";
  return input.hostLive && input.incumbent?.liveness?.lifecycle === "waiting" ? "waiting" : "live";
}

/** Whether the transcript's newest turn is still open, or null when the tail
    carries no turn boundary to read (`lastTurn` absent — issue #231). An
    explicitly null `lastTurn` is the scanner saying it derived none, which is
    the same absence of evidence. */
function turnRunning(file: FileEntry | null): boolean | null {
  const turn = file?.lastTurn;
  return turn ? turn.endedAt === null : null;
}

/**
 * Is the conversation HOSTED, and can it be picked back up? The capability
 * surface decides; `activity` only separates a hosted conversation that has
 * gone silent from one that has not. Reading `activity` FIRST is what made a
 * finished Claude session and a killed Codex thread both show «live»: they are
 * not stalled, so everything else fell through to it. Both engines reach
 * `resume` through the same matrix — a claude-projects session and a
 * codex-sessions thread with no live host are resumable in place.
 *
 * `live` here means "hosted and not silent", never "working": which of the two
 * a hosted conversation is doing is `seatLivenessOf`'s question, above.
 */
function livenessOf(file: FileEntry | null, surface: StripSurface | null): SeatLiveness {
  if (surface === "resume") return "resumable";
  /* `inert` is a finished conversation the engines cannot resume, and
     `superseded` a retired round; neither can be picked back up here. */
  if (surface === "dead" || surface === "superseded" || surface === "inert" || surface === "shell") return "dead";
  /* No file, or the plane is authoritative and has not resolved the host yet:
     say «opening» rather than claim either liveness. */
  if (!file || surface === null || surface === "unresolved") return "resolving";
  return file.activity === "stalled" ? "stalled" : "live";
}

/**
 * Whether the dock has NOT bound the seat's conversation yet — the same reading
 * `livenessOf` turns into `resolving`, exported so the panel can TIME the wait
 * without re-deriving the whole state to ask (issue #1182).
 */
export function seatBindPending(file: FileEntry | null, surface: StripSurface | null): boolean {
  return livenessOf(file, surface) === "resolving";
}

/** What an over-long wait is actually waiting for. Silent while the seat is
    bound, while the wait is young, and while the status read has not affirmed a
    live host — a slow spawn is not a fault to be reported. */
function bindFailureOf(input: {
  liveness: SeatLiveness;
  hostLive: boolean;
  transcriptKnown: boolean;
  unboundForMs: number | null;
}): SeatBindFailure | null {
  if (input.liveness !== "resolving" || !input.hostLive) return null;
  if (input.unboundForMs === null || input.unboundForMs < SEAT_BIND_TIMEOUT_MS) return null;
  /* A transcript in hand means resolution got that far and the runtime plane is
     the one still silent; nothing in hand means the catalog never answered. */
  return input.transcriptKnown ? "surface" : "catalog";
}

/**
 * The advisory the panel shows, from the best reading available.
 *
 * The SERVER's recommendation wins whenever it has answered: it knows the
 * model's real window policy and the provider-reported token count, which is the
 * exact reading `get_orchestrator` reports — two surfaces disagreeing about the
 * same seat is precisely what putting this on HTTP was for. `not recommended`
 * from the server is equally authoritative, so a client guess cannot re-raise a
 * banner the server has stood down.
 *
 * The one thing the client still contributes is a GONE host: the capability
 * matrix classifies the seat conversation from the board's own evidence, and it
 * sees a dead host the liveness plane may not have caught up with yet. That
 * reason is added, never subtracted.
 */
function rotationHintOf(file: FileEntry | null, liveness: SeatLiveness, incumbent: OrchestratorIncumbent | null): RotationHint | null {
  /* A gone host has nothing to rotate FROM but its mandate; a merely finished
     one is resumed in place, so it is not an advisory. */
  const deadHere = liveness === "dead";
  const server = incumbent?.designated ? incumbent.rotation : null;
  if (server) {
    const reasons: RotationHint["reasons"] = [];
    if (server.level === "strongly_recommend") reasons.push("context");
    if (deadHere) reasons.push("dead");
    if (!server.recommended && !reasons.length) return null;
    return {
      level: server.level === "strongly_recommend" ? "strongly_recommend" : "recommend",
      contextPercent: incumbent?.context?.percent ?? null,
      reasons,
      causes: server.causes,
      source: "server",
    };
  }

  const reasons: RotationHint["reasons"] = [];
  const percent = typeof file?.ctx?.pct === "number" ? file.ctx.pct : null;
  const capacity = file?.ctx?.windowTokens;
  /* ctx already resolved runtime metadata, launch mode and registry capacity
     together. Apply the shared Claude threshold without relabelling a registry
     capacity as runtime evidence or losing a transcript's beta mode. */
  const threshold = file?.engine === "claude" && typeof capacity === "number" && capacity > 0
    ? Math.round(capacity * ROTATION_THRESHOLD_FRACTION)
    : null;
  const tokens = file?.ctx?.usedTokens;
  if (threshold !== null && typeof tokens === "number" && tokens >= threshold) reasons.push("context");
  if (deadHere) reasons.push("dead");
  if (!reasons.length) return null;
  return {
    level: reasons.includes("context") ? "strongly_recommend" : "recommend",
    contextPercent: percent,
    reasons,
    source: "client",
  };
}

/**
 * Whether the durable read has SETTLED the fate of a submission key that was
 * kept because its own reply never came.
 *
 * A kept key is a promise to converge onto one designation; once the server's
 * own record shows where that key landed, the promise is discharged and holding
 * the key any longer turns it into a trap. The seat command completes an
 * ALREADY-COMPLETED intent on replay (`beginOrchestratorSeatIntent` →
 * `completed`), so a genuinely new submission carrying the old key is answered
 * with the old seat and creates nothing — a Confirm button that does nothing at
 * all, which is exactly what happens after the seat is later vacated. A pending
 * intent that errored is the same trap in the other direction: replaying its key
 * re-delivers the ORIGINAL mandate rather than the corrected one.
 *
 * Unknown stays unknown: a key the read cannot find anywhere may still be in
 * flight server-side, so it is kept and the retry replays it.
 */
export function seatRequestSettled(status: OrchestratorSeatStatus | null, clientRequestId: string): boolean {
  if (!status || !clientRequestId) return false;
  /* It reached an active seat — including one whose conversation has since been
     closed (`exists: false`), which is the vacancy the next draft creates into. */
  if (status.seat?.intent.clientRequestId === clientRequestId) return true;
  if (status.pending?.intent.clientRequestId === clientRequestId) return status.pending.intent.error !== null;
  /* ...or it reached the durable record as a FAILURE (#1757), which leaves the
     pending position at once. Holding the key past that is the same trap in the
     other direction: the retry would carry a key the server has already
     answered for. */
  if (status.lastFailure?.clientRequestId === clientRequestId || status.settledFailureRequestId === clientRequestId) return true;
  return false;
}

/** The idempotency key one confirm carries. Minted once per draft submission —
    never per click — and matched to the seat route's `^[A-Za-z0-9_-]{8,128}$`. */
export function newSeatRequestId(): string {
  const raw = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
  return raw.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 128).padEnd(8, "0");
}

/** How a confirm response that is not a success classifies. A 409 «already in
    progress» for this very key is this submission still settling, and the seat
    poll reports it. Held by ANOTHER request's intent, it is a refusal the
    operator must see with what holds the seat and what clears it: pressed ten
    times in silence, it looked like a button that does nothing. Nothing was
    recorded for this key, so the next attempt takes a fresh one. */
const BLOCKER_STATES: readonly SeatTransitionBlocker["state"][] = ["stranded", "launching", "unadmitted", "failing", "unknown"];

/** The route's `blockedBy`, read defensively: anything malformed names nothing. */
export function seatTransitionBlockerOf(raw: unknown): SeatTransitionBlocker | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.clientRequestId !== "string" || !value.clientRequestId) return null;
  const state = BLOCKER_STATES.find(candidate => candidate === value.state) ?? "unknown";
  return {
    clientRequestId: value.clientRequestId,
    seatEpoch: typeof value.seatEpoch === "number" && Number.isInteger(value.seatEpoch) ? value.seatEpoch : null,
    launchId: typeof value.launchId === "string" ? value.launchId : null,
    designatedAt: typeof value.designatedAt === "string" ? value.designatedAt : "",
    automatic: value.automatic === true,
    state,
    clearsAt: typeof value.clearsAt === "string" && Number.isFinite(Date.parse(value.clearsAt)) ? value.clearsAt : null,
    closable: value.closable === true,
  };
}

/** How long a pending intent waits before the panel offers to close it. The
    seat read retires an unsent launch at two minutes and an unadmitted one at
    fifteen seconds before it answers, so an offer gated on those bounds would
    never be seen: from thirty seconds a stranded launch can be closed until
    the server retires it, and an intent the server cannot retire by itself
    (a delivery, or a retirement that failed) stays closable for as long as
    the read still shows it. Earlier than this an ordinary designation is
    still on its way, so nothing flashes on every seat change. */
export const STUCK_SEAT_INTENT_AFTER_MS = 30_000;

/**
 * The pending intent the panel offers to close: no live launch holds it, it
 * still blocks the seat, and it has waited past {@link STUCK_SEAT_INTENT_AFTER_MS}.
 * The blocker must name the intent the read still shows.
 */
export function stuckSeatIntent(status: OrchestratorSeatStatus | null, now = Date.now()): SeatTransitionBlocker | null {
  const pending = status?.pending ?? null;
  const blocker = status?.pendingBlocker ?? null;
  if (!pending || pending.intent.error !== null || !blocker?.closable) return null;
  if (blocker.clientRequestId !== pending.intent.clientRequestId || blocker.seatEpoch !== pending.seatEpoch) return null;
  const age = now - Date.parse(pending.designatedAt);
  return Number.isFinite(age) && age >= STUCK_SEAT_INTENT_AFTER_MS ? blocker : null;
}

export function classifySeatFailure(
  status: number,
  body: { error?: unknown; code?: unknown; blockedBy?: unknown } | null,
  clientRequestId: string,
): SeatSubmitFailure | null {
  const error = typeof body?.error === "string" && body.error ? body.error : `the seat route answered HTTP ${status}`;
  if (status === 409 && body?.code === "seat_intent_in_progress") {
    const blockedBy = seatTransitionBlockerOf(body.blockedBy);
    return blockedBy && blockedBy.clientRequestId !== clientRequestId
      ? { kind: "terminal", error, clientRequestId, blockedBy } : null;
  }
  /* Every 4xx is a refusal the server recorded (or never started): editing and
     retrying is safe, and must carry a fresh key so the corrected mandate is
     the one delivered. A 5xx or a thrown fetch leaves worker existence unknown. */
  if (status >= 400 && status < 500) return { kind: "terminal", error, clientRequestId };
  return { kind: "ambiguous", error, clientRequestId };
}

/**
 * A designation failure the operator can be told about in their own words.
 *
 * The reason a failed designation carries is whatever the layer that failed
 * wrote: a lock's own diagnostic, a socket timeout. One of them reached an
 * operator as «account mutation is busy; held by Codex login commit (pid …)»
 * over an orchestrator they had asked to run on Claude. The causes below are
 * the ones with a plain sentence and one thing to press; anything else is
 * shown as it was recorded. Matched on the recorded text because that text is
 * what survives a reload, and records written before this carry the old
 * wording.
 */
export type SeatFailureCause = "store-busy" | "launch-timeout" | "host-unavailable";

export function seatFailureCauseOf(error: string): SeatFailureCause | null {
  if (isAccountMutationContention(error)) return "store-busy";
  if (/runtime host (request )?timed out/.test(error)) return "launch-timeout";
  if (error.includes("runtime host is unavailable")) return "host-unavailable";
  return null;
}

/** The sentence and the instruction for a known cause; null leaves the caller
    on the recorded text and its own hint. */
export function seatFailureCopy(error: string, retry: "fresh" | "same"): { text: MessageKey; hint: MessageKey } | null {
  const cause = seatFailureCauseOf(error);
  if (cause === "store-busy") {
    return { text: "orchPanel.failureStoreBusy", hint: retry === "same" ? "orchPanel.failureRetrySameHint" : "orchPanel.failureRetryHint" };
  }
  if (cause === "launch-timeout") return { text: "orchPanel.failureLaunchTimeout", hint: "orchPanel.failureLaunchHint" };
  if (cause === "host-unavailable") return { text: "orchPanel.failureHostUnavailable", hint: "orchPanel.failureLaunchHint" };
  return null;
}
