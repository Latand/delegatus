/**
 * Who authored a structured/MCP-delivered message (#1117).
 *
 * Every structured delivery flows through one admission chokepoint, and the
 * feed cannot tell the operator's own words from inter-agent relays without a
 * durable authorship fact stamped there. This module is that fact's vocabulary:
 *
 *  - `operator` — typed (or spoken) by the human on a Viewer surface.
 *  - `agent`    — sent by another session through MCP `send_message`, a flow
 *    relay, or a delegated spawn's first message. `role` names the sender as
 *    the server attributed it (orchestrator, reviewer, a role preset id, …).
 *
 * Scaffold rows carry NO origin: absence means "no delivery evidence", and the
 * feed keeps rendering such rows exactly as before. Classification must never
 * guess, so parsing drops anything it cannot validate; nothing is coerced.
 *
 * Pure and dependency-free on purpose: the Codex marker decode runs in the
 * browser feed parser, so this module must not pull in Node-only helpers.
 */

import type { SelectedContextRef } from "@/lib/selection/selectedContext";

export const AUTHOR_ACCESS_LOST = "message-author-access-lost";

export const AUTHOR_NOT_FOUND = "message-author-not-found";

export function authorRefusal(reason?: string | null): reason is typeof AUTHOR_ACCESS_LOST | typeof AUTHOR_NOT_FOUND {
  return reason === AUTHOR_ACCESS_LOST || reason === AUTHOR_NOT_FOUND;
}

export interface MessageOrigin {
  kind: "operator" | "agent";
  /** Sender role for agent origins, as attributed server-side at admission.
      Bounded to one marker-safe token so it can ride the structured-user
      marker and a journaled ledger record without a second escaping scheme. */
  role?: string;
  /** Captured from the sending conversation at admission, never from message text. */
  project?: string;
  conversationId?: string;
  /** Direct send authorized by the recipient project's current seat. */
  urgent?: true;
  linkedSeat?: LinkedSeatOrigin;
  /** Server-stamped surface of the operator's confirmed instruction. */
  channel?: MessageChannel;
  /** A signed-in person other than the installation owner wrote it, or an
      agent working for one. */
  teammate?: true;
  /** Server-side identity at admission. A later author of either conversation
      cannot take over a waiting message. */
  teammateId?: string;
  /** A conversation acting for the owner at admission stays theirs. */
  ownerAgent?: true;
  /** Other members whose text was included in this order. */
  contributors?: string[];
}

/** Compare durable authorship without depending on object property order. */
export function sameMessageOrigin(left: MessageOrigin | undefined, right: MessageOrigin | undefined): boolean {
  const a = left?.linkedSeat, b = right?.linkedSeat;
  return left?.kind === right?.kind && left?.role === right?.role
    && left?.project === right?.project && left?.conversationId === right?.conversationId && left?.channel === right?.channel
    && left?.urgent === right?.urgent
    && a?.project === b?.project && a?.installationLabel === b?.installationLabel && a?.decisionScope === b?.decisionScope
    && a?.connectionId === b?.connectionId
    && a?.source?.installationId === b?.source?.installationId && a?.source?.seatEpoch === b?.source?.seatEpoch
    && a?.source?.seatId === b?.source?.seatId;
}

/** Source attested by the linked peer, with no authority on this installation.
 * The remote seat's opaque id is never a local conversation id. */
export interface LinkedSeatOrigin {
  project: string;
  installationLabel?: string;
  /** Local digest of the admitting link, retained for queued Legatus input. */
  connectionId?: string;
  decisionScope: "foreign-only";
  source?: { installationId: string; seatEpoch: number; seatId: string };
}

/**
 * The feed-facing authorship of one delivered message, keyed by the transcript
 * row's engine message id: the wire shape of `/api/log/provenance` and the
 * value the renderer resolves a delivered system row with. Client-safe on
 * purpose — the server join module and the browser share this one type.
 */
export interface InboxDeliveredPart {
  textStart: number;
  textEnd: number;
  operationId: string;
  text: string;
  imageStart: number;
  imageEnd: number;
  provenance: DeliveredMessageProvenance;
}

export interface DeliveredMessageProvenance {
  parts?: InboxDeliveredPart[];
  origin: "operator" | "agent";
  senderRole?: string;
  senderProject?: string;
  senderConversationId?: string;
  linkedSeat?: LinkedSeatOrigin;
  /** Carried through for operator rows so the bubble renders the same
      selected-card badge the composer showed at submission (#844). */
  selectedContext?: SelectedContextRef;
  /** Present when THIS delivery is an orchestrator seat's mandate (#1166).
      A seat is created by delivering its mandate, so the 8 KB lands in the
      transcript as an ordinary message; the delivery's own client-message
      identity is what sets this. Render-time only: nothing about the transcript
      or the delivery changes. */
  mandate?: MandateDelivery;
  /**
   * WHICH submission this row is the record of (#1950 round 2): the client
   * message id the delivery was admitted under — the browser's own
   * idempotency key, which is also the id of the outbox row the operator is
   * looking at. The feed binds the transcript's record into that row by this
   * and nothing else, so a document send (whose delivered text carries inbox
   * paths the row never showed), an attachment-only send (which has no text
   * at all) and two sends of the same words each bind to their own row.
   *
   * Client-safe: the key was minted in this browser and names one send of one
   * conversation. Absent when the record's own delivery cannot be named, and
   * absence binds nothing — never "probably this one".
   */
  submissionId?: string;
  /**
   * The surface an operator's message was spoken through (#2519). Today the
   * one value is the voice companion, whose confirmed delegation is the
   * operator's own instruction and reads apart from a typed one. Presentation
   * only: it grants no authority and names no agent. Nothing stamps it yet;
   * the feed draws it when delivery evidence carries it.
   */
  channel?: MessageChannel;
}

export type MessageChannel = "voice-delegatus";

export function messageChannel(value: unknown): MessageChannel | undefined {
  return value === "voice-delegatus" ? value : undefined;
}

/**
 * WHICH mandate a delivery carried, as far as the evidence proves it (#1166).
 *
 * `version` names an approved default and `custom` the operator's own text.
 * `unqualified` is the honest third answer, and the reason this is a union
 * rather than a nullable number: the delivery IS a seat's mandate — its
 * identity says so — and nothing available names which one. The card then says
 * "Mandate" and claims nothing further.
 */
export type MandateDelivery =
  | { kind: "version"; version: number }
  | { kind: "custom" }
  | { kind: "unqualified" };

/**
 * One delivered message's occurrence evidence: the join for deliveries that
 * leave no per-row identity — a legacy tmux paste on either engine, a flow
 * relay, a pre-#1117 structured send. `textDigest` is the registry's content
 * digest of the delivered text (see `messageTextDigest`) and `deliveredAt`
 * its settlement time, so the feed can attach the evidence to exactly ONE
 * transcript row: the nearest-in-time row carrying the same text. The time is
 * what makes the join occurrence-specific — an operator's own message that
 * happens to repeat a relay's text stays the operator's.
 */
export interface DeliveredMessageOccurrence extends DeliveredMessageProvenance {
  textDigest: string;
  deliveredAt: string;
  /** The delivery's stable client-message id, when its transport reserved one
      (a structured send, a flow round's relay). Server-side join key only: two
      evidence stores that recorded the same delivery agree on it, so their
      occurrences collapse to one before serialization. Stripped from the
      wire shape. */
  clientMessageId?: string;
}

/** What the composer routes stamp on a caller that is not a Viewer page: a
    script or an agent holding the operator's token. Admitted the same, but
    never the operator's words. */
export const API_CLIENT_ORIGIN: MessageOrigin = { kind: "agent", role: "api-client" };

/** Same grammar as the other opaque marker tokens: no whitespace, no `>`. */
const ROLE_TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;
const CONVERSATION_ID = /^conversation_[A-Za-z0-9_-]{1,120}$/;

export function messageOriginRole(value: unknown): string | undefined {
  return typeof value === "string" && ROLE_TOKEN.test(value) ? value : undefined;
}

export function messageOriginProject(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 120
    && !value.startsWith("/") && !value.startsWith("\\") && !/[\u0000-\u001f<>]/.test(value) ? value : undefined;
}

export function messageOriginConversationId(value: unknown): string | undefined {
  return typeof value === "string" && CONVERSATION_ID.test(value) ? value : undefined;
}

function parseLinkedSeatOrigin(value: unknown, role: string): LinkedSeatOrigin | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const body = value as Partial<LinkedSeatOrigin>;
  if (typeof body.project !== "string" || body.decisionScope !== "foreign-only") return;
  if (role === "legatus" ? body.project !== "legatus" : !/^repo-[0-9a-f]{32}$/.test(body.project)) return;
  const installationLabel = messageOriginProject(body.installationLabel);
  const source = body.source;
  return { project: body.project, decisionScope: "foreign-only", ...(installationLabel ? { installationLabel } : {}),
    ...(role === "legatus" && typeof body.connectionId === "string" && /^[0-9a-f]{64}$/.test(body.connectionId)
      ? { connectionId: body.connectionId } : {}),
    ...(installationLabel && source && typeof source.installationId === "string"
      && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(source.installationId)
      && Number.isSafeInteger(source.seatEpoch) && source.seatEpoch > 0
      && typeof source.seatId === "string" && /^[0-9a-f]{16}$/.test(source.seatId)
      ? { source: { installationId: source.installationId, seatEpoch: source.seatEpoch, seatId: source.seatId } } : {}) };
}

/**
 * Validate an untrusted origin — a request body, a journal payload, a replayed
 * record. Returns null when the value is not an origin at all; a corrupt role
 * costs only the role, never the record's authorship kind.
 */
export function parseMessageOrigin(value: unknown): MessageOrigin | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (body.kind !== "operator" && body.kind !== "agent") return null;
  const role = body.kind === "agent" ? messageOriginRole(body.role) : undefined;
  const project = body.kind === "agent" ? messageOriginProject(body.project) : undefined;
  const conversationId = body.kind === "agent" ? messageOriginConversationId(body.conversationId) : undefined;
  const channel = body.kind === "operator" ? messageChannel(body.channel) : undefined;
  const linkedSeat = role === "orchestrator" || role === "legatus" ? parseLinkedSeatOrigin(body.linkedSeat, role) : undefined;
  const localConversationId = conversationId && !linkedSeat ? conversationId : undefined;
  const contributors = Array.isArray(body.contributors) ? body.contributors.filter((id): id is string =>
    typeof id === "string" && /^m_[a-zA-Z0-9_-]{1,128}$/.test(id)) : [];
  return { kind: body.kind,
    ...(contributors.length ? { contributors } : {}),
    ...(localConversationId && body.ownerAgent === true && !body.teammate ? { ownerAgent: true as const } : {}), ...(localConversationId && body.urgent === true ? { urgent: true } : {}), ...(role ? { role } : {}), ...(project ? { project } : {}),
    ...(localConversationId ? { conversationId: localConversationId } : {}), ...(channel ? { channel } : {}), ...(body.teammate === true ? {
      teammate: true as const,
      ...(typeof body.teammateId === "string" && /^m_[a-zA-Z0-9_-]{1,128}$/.test(body.teammateId) ? { teammateId: body.teammateId } : {}),
    } : {}), ...(linkedSeat ? { linkedSeat } : {}) };
}

/** The caller supplies verified identity at the point that accepts the text.
 * A null member is an explicit installation order. Only legacy readers can
 * produce an unresolved person. */
export function admitTextAuthor(source: MessageOrigin, memberId: string | null): MessageOrigin {
  const author = parseMessageOrigin(source);
  if (!author || memberId === undefined || memberId !== null && !/^m_[a-zA-Z0-9_-]{1,128}$/.test(memberId)) {
    throw new Error("text admission requires an author");
  }
  if (author.teammate || author.ownerAgent) return author;
  if (memberId) return { ...author, teammate: true, teammateId: memberId };
  return author.conversationId ? { ...author, ownerAgent: true } : author;
}

/** Main wrote orders without an origin. Only absence permits the legacy
 * installation fallback. Invalid records and unresolved people stay marked. */
export function storedTextAuthor(author?: MessageOrigin, memberId?: string): MessageOrigin {
  if (author !== undefined) return parseMessageOrigin(author) ?? { kind: "operator", teammate: true };
  if (memberId === undefined) return { kind: "operator" };
  return parseMessageOrigin({ kind: "operator", teammate: true, teammateId: memberId })!;
}

/** A composite prompt retains its ordering author for withdrawal. Other
 * people's embedded instructions also need live access at dispatch. */
export function withContributors(author: MessageOrigin, parts: (MessageOrigin | undefined)[]): MessageOrigin {
  const members = new Set(author.contributors);
  for (const part of parts) {
    if (part?.teammate && !part.teammateId) return { kind: "operator", teammate: true };
    if (part?.teammateId) members.add(part.teammateId);
    for (const id of part?.contributors ?? []) members.add(id);
  }
  if (author.teammateId) members.delete(author.teammateId);
  return members.size ? { ...author, contributors: [...members] } : author;
}
