import type { CompanionEvent, CompanionMode, CompanionUsage, Delivery, Id, Proposal, Recipient, ResumableCall } from "./contract";
import { admitDelegationProposal, type GateRefusal } from "./gate";
import { liveProposalRefusal, VOICE_ASK_ENVELOPE_CHARS } from "./liveGate";

/**
 * The one reducer the voice companion reads (#2519, design note §6). It joins
 * the normalized events into what the companion draws: the character's phase,
 * the mouth level, the speech lines, the tool calls and the delegation.
 *
 * Runtime rules it enforces, whatever adapter produced the stream:
 *  - a duplicate `eventId` and an event of a retired generation change nothing;
 *  - transcripts are keyed by speaker and item, and a final replaces the
 *    provisional text;
 *  - a companion line's text is what the model generated; whether it was
 *    heard is a separate fact, read only from playback events, and a line
 *    whose playback was cut keeps its generated text marked as cut, with the
 *    milliseconds that played;
 *  - the mouth stays active until playback stops, whenever generation ended;
 *  - input speech interrupts playback and leaves delivered work alone;
 *  - Live proposals carry server admission; optional input refusals veto them.
 *    The simulator retains its completed-input gate. An admitted delegation
 *    is sent at once; one the model asked to confirm waits for the operator's
 *    spoken answer or a tap, and is withdrawn by speech that takes it back;
 *  - a tool result, a settlement and an answer count only
 *    when they bind the whole frozen delivery: proposal, call, message key,
 *    recipient and operation.
 */

export type CompanionPhase = "offline" | "reconnecting" | "idle" | "listening" | "thinking" | "speaking";

export type LineSpeaker = "operator" | "companion";

/** How much of a companion line's audio played. An operator line is `none`. */
export type LinePlayback = "none" | "pending" | "playing" | "played" | "cut";

export interface SpeechLine {
  /** `speaker:itemId`, stable while the text streams. */
  key: string;
  speaker: LineSpeaker;
  itemId: Id;
  /** The transcript as generated (companion) or recognized (operator). */
  text: string;
  final: boolean;
  playback: LinePlayback;
  /** Audio that played before a cut; null unless `playback` is `cut`. */
  playedMs: number | null;
  /** Bumps when the line changes, so a view can expire it from its last change. */
  revision: number;
}

export interface ToolCallView {
  callId: Id;
  name: string;
  summary: string;
  status: "running" | "done" | "failed";
  result: string | null;
  revision: number;
}

export type DelegationStage =
  | "proposed"
  | "awaiting-confirmation"
  | "sending"
  | "queued"
  | "delivered"
  | "unknown"
  | "answered"
  | "refused"
  | "cancelled"
  | "failed";

export type OrchestratorAnswer = { reportId: Id; status: "progress" | "result" | "question" | "blocked"; text: string; order: number };
export type OrchestratorReport = Omit<OrchestratorAnswer, "status"> & { status: OrchestratorAnswer["status"] | "message"; at: number; project: string };

export interface DelegationView {
  notice: "REPLY_PENDING" | "DELIVERY_UNCONFIRMED" | "DELIVERY_FAILED" | `DELIVERY_REFUSED:${string}` | null;
  callId: Id;
  instruction: string;
  stage: DelegationStage;
  proposal: Proposal | null;
  /** The source input as it read when the proposal froze. */
  sourceText: string | null;
  delivery: Delivery | null;
  /** Why a delegation was refused, or why a waiting confirmation ended with nothing sent. */
  refusal: GateRefusal | string | null;
  /** Latest answer retained for consumers of the original contract. */
  answer: OrchestratorAnswer | null;
  answers: readonly OrchestratorAnswer[];
}

export interface CompanionState {
  usage: CompanionUsage | null;
  orchestratorReports: readonly OrchestratorReport[];
  closure: { reason: Extract<CompanionEvent, { type: "session.closed" }>["reason"]; incomplete: boolean } | null;
  handsFree: boolean;
  mode: CompanionMode | null;
  generation: number;
  phase: CompanionPhase;
  /** The media or Viewer is recovering while the provider session stays open. */
  connectionUnsteady: boolean;
  /** Played-audio level in [0, 1]; changes every frame while speaking. */
  mouth: number;
  /** Milliseconds of the playing response that have played; moves with the mouth. */
  playedMs: number;
  /** Bumps on every change other than the level samples, so a view can skip
      rendering for a level sample. */
  revision: number;
  lines: readonly SpeechLine[];
  calls: readonly ToolCallView[];
  delegation: DelegationView | null;
  /** Confirmed requests retain their own cards while newer proposals arrive. */
  deliveryCards: readonly DelegationView[];
  /** The response whose audio is playing, for an interrupt. */
  playing: { responseId: Id; itemId: Id } | null;
  error: string | null;
  /** When a refused plan limit resets (Unix seconds), for the error that names it. */
  errorResetsAt: number | null;
  seen: ReadonlySet<Id>;
  levelSeq: number;
  reports: ReadonlySet<Id>;
  /** The call dropped and can go on as the same conversation; set by the store, never by an event. */
  resumable: ResumableCall | null;
  /** This session continues a call that dropped; set by the store. */
  reconnected: boolean;
}

/** Lines kept for the static transcript; the companion shows only the newest. */
export const LINE_HISTORY = 40;
const CALL_HISTORY = 12;
const TEXT_LIMIT = 4_000;
const ID_LIMIT = 200;

export const INITIAL_COMPANION_STATE: CompanionState = {
  usage: null, orchestratorReports: [], closure: null,
  handsFree: false, mode: null, generation: 0, phase: "offline", connectionUnsteady: false, mouth: 0, playedMs: 0, revision: 0, lines: [], calls: [], delegation: null,
  playing: null, error: null, errorResetsAt: null, seen: new Set(), levelSeq: -1, reports: new Set(), deliveryCards: [], resumable: null, reconnected: false,
};

const validId = (value: unknown): value is Id => typeof value === "string" && value.length > 0 && value.length <= ID_LIMIT;
const clamp01 = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);
const boundedAsk = (text: string) => text.slice(0, 2 * VOICE_ASK_ENVELOPE_CHARS);
const bounded = (text: string) => (text.length > TEXT_LIMIT ? text.slice(0, TEXT_LIMIT) : text);
const ms = (value: number) => (Number.isFinite(value) && value >= 0 ? Math.round(value) : 0);

function wellFormed(event: CompanionEvent): boolean {
  return event.version === 1 && validId(event.sessionId) && validId(event.eventId)
    && Number.isInteger(event.generation) && event.generation >= 0
    && Number.isInteger(event.seq) && event.seq >= 0
    && Number.isFinite(event.atMs) && event.atMs >= 0;
}

/** `fresh`: how a companion line that does not exist yet starts; null leaves a missing line missing. */
function upsertLine(lines: readonly SpeechLine[], speaker: LineSpeaker, itemId: Id, revision: number, change: (line: SpeechLine) => Partial<SpeechLine>,
  fresh: LinePlayback | null = "pending"): readonly SpeechLine[] {
  const key = `${speaker}:${itemId}`;
  const index = lines.findIndex((line) => line.key === key);
  if (index === -1 && fresh === null) return lines;
  const current: SpeechLine = index === -1
    ? { key, speaker, itemId, text: "", final: false, playback: speaker === "operator" ? "none" : fresh ?? "pending", playedMs: null, revision }
    : lines[index]!;
  const next = { ...current, ...change(current), revision };
  if (index === -1) return [...lines, next].slice(-LINE_HISTORY);
  const copy = [...lines];
  copy[index] = next;
  return copy;
}

function upsertCall(calls: readonly ToolCallView[], callId: Id, revision: number, change: (call: ToolCallView | null) => ToolCallView | null): readonly ToolCallView[] {
  const index = calls.findIndex((call) => call.callId === callId);
  const next = change(index === -1 ? null : calls[index]!);
  if (!next) return calls;
  if (index === -1) return [...calls, { ...next, revision }].slice(-CALL_HISTORY);
  const copy = [...calls];
  copy[index] = { ...next, revision };
  return copy;
}

const sameRecipient = (left: Recipient, right: Recipient) =>
  left.project === right.project && left.conversationId === right.conversationId && left.seatEpoch === right.seatEpoch && left.engine === right.engine;

/** The frozen identity of a delivery, without its operation. */
const sameBinding = (left: Delivery, right: Delivery) =>
  left.clientMessageId === right.clientMessageId && left.proposalId === right.proposalId && left.callId === right.callId && sameRecipient(left.recipient, right.recipient);

/**
 * A settlement joins the confirmed delivery when its whole binding matches.
 * While the outcome is unknown (no operation yet), only a settlement that
 * recovers the original receipt, with its operation, is accepted.
 */
function settles(current: Delivery | null, incoming: Delivery): boolean {
  if (!current || !sameBinding(current, incoming) || !validId(incoming.operationId)) return false;
  return current.operationId === null || current.operationId === incoming.operationId;
}

/** An answer joins only a delivery whose operation is known and identical. */
const answers = (current: Delivery | null, incoming: Delivery) =>
  !!current && current.operationId !== null && sameBinding(current, incoming) && incoming.operationId === current.operationId;

const operatorInputs = (lines: readonly SpeechLine[]) =>
  lines.filter((line) => line.speaker === "operator").map((line) => ({ itemId: line.itemId, text: line.text, final: line.final }));

/**
 * A waiting proposal, read against the operator's lines as they are now. It is
 * withdrawn once its admission rule refuses it. Live uses only a soft veto;
 * the simulator also checks the completed request's identity and wording.
 */
function standing(delegation: DelegationView | null, lines: readonly SpeechLine[]): DelegationView | null {
  if (!delegation?.proposal || delegation.stage !== "awaiting-confirmation") return delegation;
  const { proposal } = delegation;
  if (proposal.authority === "live-model") {
    const reason = liveProposalRefusal(proposal.instruction, operatorInputs(lines));
    return reason ? { ...delegation, stage: "cancelled", refusal: reason } : delegation;
  }
  const verdict = admitDelegationProposal({
    sourceItemId: proposal.sourceItemId, instruction: proposal.instruction, inputs: operatorInputs(lines), waiting: true,
    ...(delegation.sourceText === null ? {} : { frozenSourceText: delegation.sourceText }),
  });
  return verdict.admit ? delegation : { ...delegation, stage: "cancelled", refusal: verdict.reason };
}

/** Marks the companion line that was playing as cut, keeping its generated text. */
/* Playback marks only a line whose words have arrived; audio whose words have not names no line yet. */
function cut(lines: readonly SpeechLine[], itemId: Id, playedMs: number, revision: number) {
  return upsertLine(lines, "companion", itemId, revision, (line) => (line.playback === "played" ? {} : { playback: "cut", playedMs: ms(playedMs) }), null);
}

export function reduceCompanion(state: CompanionState, event: CompanionEvent): CompanionState {
  const next = reduceCurrent(state, event);
  if (next === state) return state;
  const deliveryEvent = ["delegation.tool.result", "delegation.delivery.settled", "orchestrator.answer"].includes(event.type);
  const retainedCardEvent = event.type === "delegation.confirmed" || event.type === "delegation.retargeted" || deliveryEvent;
  if (next.delegation === state.delegation && !retainedCardEvent) return next;
  const cards = [...state.deliveryCards];
  const reports = new Set(next.reports);
  if (event.type === "delegation.tool.called" && state.delegation?.stage === "sending"
    && state.delegation.callId !== event.callId && !cards.some(card => card.callId === state.delegation!.callId)) {
    // Keep the in-flight card even before its transport returns a delivery key.
    cards.push(state.delegation);
  } else if (event.type === "delegation.tool.called" && state.delegation?.stage === "awaiting-confirmation"
    && state.delegation.callId !== event.callId && !cards.some(card => card.callId === state.delegation!.callId)) {
    // A backend turn can replace the current proposal before the spoken
    // answer for this one arrives. Keep it addressable by proposal identity.
    cards.push(state.delegation);
  }
  if (retainedCardEvent) {
    for (let i = 0; i < cards.length; i++) {
      if (cards[i].callId === next.delegation?.callId) { cards[i] = next.delegation; continue; }
      // Apply events to their retained proposal by identity. Delivery events
      // still pass the complete frozen-binding checks in reduceCurrent.
      const reduced = reduceCurrent({ ...state, delegation: cards[i] }, event);
      cards[i] = reduced.delegation ?? cards[i];
      for (const report of reduced.reports) reports.add(report);
    }
  }
  if (next.delegation?.delivery) {
    const index = cards.findIndex(row => row.callId === next.delegation!.callId);
    if (index < 0) cards.push(next.delegation);
    else cards[index] = next.delegation;
  }
  return { ...next, deliveryCards: cards.slice(-CALL_HISTORY), reports };
}

/** A companion line whose words arrive while its audio already plays starts playing. */
const freshLine = (state: CompanionState, itemId: Id): LinePlayback => (state.playing?.itemId === itemId ? "playing" : "pending");

function reduceCurrent(state: CompanionState, event: CompanionEvent): CompanionState {
  if (!wellFormed(event)) return state;
  if (event.generation < state.generation) return state;
  let base = state;
  if (event.generation > state.generation) {
    /* A reconnect retires proposal authority and every provisional line;
       delivered work stays visible and can still be answered. */
    const delegation = state.delegation && ["sending", "queued", "delivered", "unknown", "answered"].includes(state.delegation.stage) ? state.delegation : null;
    const lines = state.lines.filter((line) => line.final || line.playback === "cut")
      .map((line) => (line.playback === "playing" || line.playback === "pending" ? { ...line, playback: "cut" as const, playedMs: line.playback === "playing" ? state.playedMs : 0 } : line));
    base = { ...state, generation: event.generation, seen: new Set(), levelSeq: -1, playing: null, mouth: 0, playedMs: 0, delegation, lines,
      calls: state.calls.map((call) => (call.status === "running" ? { ...call, status: "failed" as const, result: null } : call)),
      phase: state.phase === "offline" ? "offline" : "idle" };
  }
  // Poll snapshots are local observations, outside the persisted event ring and its deduplication set.
  if (event.type === "usage.updated") {
    if (base.usage && JSON.stringify(base.usage) === JSON.stringify(event.usage)) return base;
    return { ...base, usage: event.usage, revision: base.revision + 1 };
  }
  if (event.type === "context.updated") return base.error === "CONTEXT_UNCONFIRMED"
    ? { ...base, error: null, revision: base.revision + 1 } : base;
  if (event.type === "connection.unsteady") return base.connectionUnsteady === event.unsteady ? base
    : { ...base, connectionUnsteady: event.unsteady, revision: base.revision + 1 };
  if (event.type === "playback.level") {
    if (event.seq <= base.levelSeq || base.playing?.responseId !== event.responseId) return base;
    return { ...base, mouth: clamp01(event.rms), playedMs: ms(event.playedMs), levelSeq: event.seq };
  }
  if (base.seen.has(event.eventId)) return base;
  const revision = base.revision + 1;
  const next = (change: Partial<CompanionState>): CompanionState =>
    ({ ...base, ...change, seen: new Set(base.seen).add(event.eventId), revision });

  switch (event.type) {
    case "hands-free.updated":
      return typeof event.enabled === "boolean" ? next({ handsFree: event.enabled }) : base;
    case "session.ready":
      return next({ mode: event.mode, handsFree: event.handsFree === true, phase: "idle", connectionUnsteady: false, error: null, errorResetsAt: null, closure: null });
    case "session.closed": {
      const lines = base.playing ? cut(base.lines, base.playing.itemId, base.playedMs, revision) : base.lines;
      const delegation = base.delegation && ["proposed", "awaiting-confirmation"].includes(base.delegation.stage)
        ? { ...base.delegation, stage: "cancelled" as const, refusal: "session_closed" } : base.delegation;
      return next({ phase: "offline", handsFree: false, connectionUnsteady: false, playing: null, mouth: 0, lines, closure: { reason: event.reason, incomplete: event.incomplete ?? false },
        delegation,
        error: ["operator", "tool"].includes(event.reason) ? null : event.reason === "cap" ? "CAP_REACHED" : event.reason === "limit" ? "CODEX_LIMIT_ENDED"
          : event.reason === "content" ? "CONTENT_BLOCKED" : base.error ?? "CONNECTION_LOST",
        errorResetsAt: null });
    }
    case "input.speech.started": {
      /* Barge-in: the mouth stops at once. The line keeps the text that was
         generated, marked cut at the audio that had played; delivered work
         is untouched. */
      if (!validId(event.itemId)) return base;
      const cutLines = base.playing ? cut(base.lines, base.playing.itemId, base.playedMs, revision) : base.lines;
      const lines = upsertLine(cutLines, "operator", event.itemId, revision, () => ({}));
      return next({ phase: "listening", playing: null, mouth: 0, lines, delegation: standing(base.delegation, lines) });
    }
    case "input.speech.stopped":
      return next({ phase: base.phase === "listening" ? "thinking" : base.phase });
    case "transcript.delta": {
      if (!validId(event.itemId)) return base;
      const existing = base.lines.find((line) => line.key === `${event.speaker}:${event.itemId}`);
      if (existing?.final) return next({});
      const lines = upsertLine(base.lines, event.speaker, event.itemId, revision, (line) => ({ text: bounded(line.text + event.delta) }), freshLine(base, event.itemId));
      return next({ lines, delegation: event.speaker === "operator" ? standing(base.delegation, lines) : base.delegation });
    }
    case "transcript.final":
    case "transcript.snapshot": {
      if (!validId(event.itemId)) return base;
      /* The final transcript replaces the provisional text. It says nothing
         about playback, so a cut line stays cut. */
      const lines = upsertLine(base.lines, event.speaker, event.itemId, revision, () => ({ text: bounded(event.text), final: event.type === "transcript.final" || event.final }), freshLine(base, event.itemId));
      return next({ lines, delegation: event.speaker === "operator" ? standing(base.delegation, lines) : base.delegation });
    }
    case "response.started":
      return next({ phase: base.phase === "listening" ? "listening" : base.phase === "speaking" ? "speaking" : "thinking" });
    case "response.generated":
      /* Generation ending says nothing about playback: the mouth follows the
         audio that is still being played. */
      return next(event.status === "failed" && !base.playing ? { phase: "idle" } : {});
    case "playback.started": {
      if (!validId(event.itemId)) return base;
      const lines = upsertLine(base.lines, "companion", event.itemId, revision, () => ({ playback: "playing", playedMs: null }), null);
      /* The playing response named the line its audio belongs to: the mouth and the count carry on. */
      if (base.playing?.responseId === event.responseId)
        return next({ playing: { responseId: event.responseId, itemId: event.itemId }, playedMs: ms(event.playedMs ?? base.playedMs), lines });
      return next({ phase: "speaking", playing: { responseId: event.responseId, itemId: event.itemId }, playedMs: ms(event.playedMs ?? 0), lines });
    }
    case "playback.stopped": {
      const line = base.lines.find((candidate) => candidate.key === `companion:${event.itemId}`);
      if (base.playing?.responseId !== event.responseId) {
        /* A barge-in already cut this line; the player's own count of what played is the better number. */
        if (line?.playback === "cut" && event.reason !== "ended") return next({ lines: upsertLine(base.lines, "companion", event.itemId, revision, () => ({ playedMs: ms(event.playedMs) })) });
        /* Audio that finished before its words arrived: the line takes how it ended. */
        if (line?.playback === "pending") return next({ lines: event.reason === "ended"
          ? upsertLine(base.lines, "companion", event.itemId, revision, () => ({ playback: "played", playedMs: null }))
          : cut(base.lines, event.itemId, event.playedMs, revision) });
        return next({});
      }
      const lines = event.reason === "ended"
        ? upsertLine(base.lines, "companion", event.itemId, revision, () => ({ playback: "played", playedMs: null }), null)
        : cut(base.lines, event.itemId, event.playedMs, revision);
      return next({ phase: "idle", playing: null, mouth: 0, lines });
    }
    case "tool.called":
      if (!validId(event.callId)) return base;
      return next({ phase: base.phase === "speaking" ? "speaking" : "thinking",
        calls: upsertCall(base.calls, event.callId, revision, (call) => call ?? { callId: event.callId, name: bounded(event.name).slice(0, 80), summary: bounded(event.summary).slice(0, 240), status: "running", result: null, revision }) });
    case "tool.result":
      return next({ calls: upsertCall(base.calls, event.callId, revision, (call) => (call && call.status === "running" ? { ...call, status: event.status, result: bounded(event.summary).slice(0, 240) } : null)) });
    case "delegation.tool.called": {
      if (!validId(event.callId)) return base;
      /* A tool call is a candidate and nothing more: it opens no delivery. */
      return next({ delegation: { callId: event.callId, instruction: boundedAsk(event.instruction), stage: "proposed", proposal: null, sourceText: null, delivery: null, refusal: null, answer: null, answers: [], notice: null } });
    }
    case "delegation.sending": {
      const { proposal } = event;
      if (base.delegation?.callId !== proposal.callId || base.delegation.stage !== "proposed") return next({});
      /* The send has started where the event came from, so the card says so:
         a second reading of the gate here could only show a sent request as refused. */
      return next({ delegation: { ...base.delegation, stage: "sending", proposal, instruction: boundedAsk(proposal.instruction) } });
    }
    case "delegation.confirmation.required": {
      const { proposal } = event;
      if (base.delegation?.callId !== proposal.callId || base.delegation.stage !== "proposed") return next({});
      /* The same gate the adapter applied, read against the lines this reducer
         holds: a confirmation for anything but an explicit request is refused. */
      const inputs = operatorInputs(base.lines);
      const reason = proposal.authority === "live-model" ? liveProposalRefusal(proposal.instruction, inputs) : null;
      const verdict = proposal.authority === "live-model" ? (reason ? { admit: false as const, reason } : { admit: true as const })
        : admitDelegationProposal({ sourceItemId: proposal.sourceItemId, instruction: proposal.instruction, inputs });
      if (!verdict.admit) return next({ delegation: { ...base.delegation, stage: "refused", refusal: verdict.reason } });
      const sourceText = inputs.find((input) => input.itemId === proposal.sourceItemId)?.text ?? null;
      return next({ delegation: { ...base.delegation, stage: "awaiting-confirmation", proposal, sourceText, instruction: boundedAsk(proposal.instruction) } });
    }
    case "delegation.retargeted": {
      const current = base.delegation;
      if (!current?.proposal || current.proposal.proposalId !== event.proposalId || current.proposal.recipient.project !== event.recipient.project) return next({});
      const pending = ["proposed", "awaiting-confirmation", "sending"].includes(current.stage) && !current.delivery;
      const refusedSeat = ["refused", "failed"].includes(current.stage) && current.refusal === "voice_seat_changed" && !current.delivery?.operationId;
      // A server retarget event also proves a refused seat for an earlier delivery with no operation.
      const unknownSeat = current.stage === "unknown" && current.delivery?.operationId === null;
      if (!pending && !refusedSeat && !unknownSeat) return next({});
      return next({ delegation: { ...current, proposal: { ...current.proposal, recipient: event.recipient },
        ...(refusedSeat || unknownSeat ? { stage: "sending", delivery: null, refusal: null, notice: null } : {}) } });
    }
    case "delegation.confirmed": {
      const current = base.delegation;
      if (!current?.proposal || current.proposal.proposalId !== event.proposalId || current.stage !== "awaiting-confirmation") return next({});
      /* A tap on the card or the operator's spoken answer, which the model passed on through its tool. */
      return next({ delegation: { ...current, stage: "sending" } });
    }
    case "delegation.tool.result": {
      const current = base.delegation;
      if (!current || current.callId !== event.callId) return next({});
      const { result } = event;
      if (!("delivery" in result)) {
        /* Cancel before admission has zero sends; after admission the work
           is already out and this result cannot recall it. */
        if (current.delivery || current.stage === "answered") return next({});
        return next({ delegation: { ...current, stage: result.status, refusal: result.code } });
      }
      /* A delivery exists only for the proposal the operator confirmed, to
         the recipient frozen in it, and a queued or delivered one names its operation. */
      const { delivery } = result;
      const proposal = current.proposal;
      const recovering = current.stage === "unknown" && result.status !== "unknown" && settles(current.delivery, delivery);
      if ((current.stage !== "sending" && !recovering) || !proposal || delivery.proposalId !== proposal.proposalId || delivery.callId !== proposal.callId
        || event.callId !== proposal.callId || !sameRecipient(delivery.recipient, proposal.recipient) || !validId(delivery.clientMessageId)
        || (result.status !== "unknown" && !validId(delivery.operationId))) return next({});
      return next({ delegation: { ...current, stage: result.status, delivery, notice: result.status === "unknown" ? "DELIVERY_UNCONFIRMED" : "REPLY_PENDING" } });
    }
    case "delegation.delivery.settled": {
      const current = base.delegation;
      if (!current || current.stage === "answered") return next({});
      const sendingRefusal = current.stage === "sending" && current.proposal?.proposalId === event.delivery.proposalId
        && current.callId === event.delivery.callId && validId(event.delivery.clientMessageId) && sameRecipient(current.proposal.recipient, event.delivery.recipient);
      if (!sendingRefusal && !settles(current.delivery, event.delivery)) return next({});
      return next({ delegation: { ...current, stage: event.status, delivery: event.delivery, refusal: event.code ?? current.refusal, notice: event.status === "failed" ? (event.code ? `DELIVERY_REFUSED:${event.code}` : "DELIVERY_FAILED") : "REPLY_PENDING" } });
    }
    case "orchestrator.report": {
      if (!validId(event.reportId) || base.reports.has(event.reportId)) return next({});
      const report = { reportId: event.reportId, status: event.status, text: event.status === "message" ? event.text.slice(0, 16000) : bounded(event.text), order: event.seq, at: event.at, project: event.project };
      return next({ reports: new Set(base.reports).add(event.reportId), orchestratorReports: [...base.orchestratorReports, report] });
    }
    case "orchestrator.answer": {
      const current = base.delegation;
      /* Correlation is the whole delivery identity; a fresh report elsewhere
         in the conversation is not an answer to this request. */
      if (!current || !answers(current.delivery, event.delivery) || !validId(event.reportId) || base.reports.has(event.reportId)) return next({});
      return next({
        reports: new Set(base.reports).add(event.reportId),
        delegation: { ...current, stage: "answered", notice: null, answer: { reportId: event.reportId, status: event.status, text: bounded(event.text), order: event.seq },
          answers: [...current.answers, { reportId: event.reportId, status: event.status, text: bounded(event.text), order: event.seq }] },
      });
    }
    case "timer.fired":
      return state;
    case "error":
      return next({ error: event.code, errorResetsAt: typeof event.resetsAt === "number" ? event.resetsAt : null, ...(event.recoverable ? {} : { phase: "offline", playing: null, mouth: 0 }) });
  }
}
