import { createHash } from "node:crypto";
import fs from "node:fs";

import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import type { AgentRegistry } from "@/lib/agent/registry";
import { fileSignature } from "@/lib/agentState/transcript";
import { translate } from "@/lib/i18n/core";
import { projectTitle } from "@/lib/displayNames";
import { projectLabelOf } from "@/lib/projects/projectName";
import { operatorLocale, operatorTimeZone } from "@/lib/operator/settings";
import { seatRecoveryAlarmCardText, type SeatRecoveryAlarmView, type SeatUnconfirmedMessage, type SeatUnconfirmedMessagesView } from "@/lib/orchestrator/seatRecoveryAlarm";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { claudeArrival, type ClaudeArrival } from "@/lib/runtime/claudeTranscriptArrival";
import { decodeCodexStructuredUserText } from "@/lib/runtime/codexStructuredUserText";
import { claudeTranscriptUserFromRecord, codexRolloutUserFromRecord } from "@/lib/runtime/transcriptUserRecords";
import { normalizeSessionLine, type SessionReaderEngine } from "@/lib/session/reader";

import { redactMonitorText } from "./redact";
import type { SeatHostRecoveryAlarm } from "./seatHostRecovery";
import type { SeatTickProjectState } from "./types";

/** One page of open deliveries is the most a keyed read returns; a full page is a lower bound, not a count. */
const OPEN_DELIVERY_PAGE = 256;

type AlarmRegistry = Pick<AgentRegistry, "incomingDeliveryHealth" | "openDeliveries">;

export interface SeatRecoveryAlarmInput {
  project: string;
  state: Pick<SeatTickProjectState, "hostRecoveryAlarm" | "hostRecovery">;
  /** The seat that is designated now; an alarm for another epoch or conversation reads as none. */
  seat: { conversationId?: string | null; seatEpoch: number };
  registry: AlarmRegistry;
  projectName: string;
  now: number;
}

const attempt = <T>(read: () => T): T | null => { try { return read(); } catch { return null; } };

const KIND = { "orphan-retirement": "unfinished-session", "host-claim": "replacement-failed", "unverified-delivery": "unconfirmed-messages" } as const;

const TRANSCRIPT_PAGE_BYTES = 512 * 1024;
const MAX_TRANSCRIPT_RECORD_BYTES = 2 * TRANSCRIPT_PAGE_BYTES;
/** Pages one check reads in each direction: the appended bytes, then the history before them. */
const TRANSCRIPT_PAGES_PER_CHECK = 16;
/** An evicted scan starts over, so this stays above the transcripts one round of ticks visits. */
const TRANSCRIPT_CACHE_LIMIT = 64;
const TRANSCRIPT_ANCHOR_BYTES = 1024;

/**
 * One transcript's scan, kept between checks. A transcript grows while its
 * agent works, so the scan covers a range that widens at both ends: `after`
 * follows what is appended and `before` walks back to the first byte. Neither
 * restarts because the file grew or because another message became unconfirmed.
 */
type TranscriptScan = {
  /** The file itself, whatever its length: a replaced file is another scan. */
  identity: string;
  signature: string;
  before: number;
  /** Right-hand part of a line split by the backfill. Null means skip this line. */
  suffix: Buffer | null;
  after: number;
  /** The unfinished line before `after`. Null means skip this line. */
  tail: Buffer | null;
  /** The bytes before `after`; a file rewritten in place no longer holds them. */
  anchor: Buffer;
  /** Every user message seen: when it was recorded, and the engine's id for it. */
  messages: TranscriptMessage[];
  /** Claude records that name the exact input they are about. */
  arrivals: ClaudeArrival[];
};
export type TranscriptMessage = { digest: string; at: number; uuid: string | null };
const transcriptUsers = new Map<string, TranscriptScan>();
const utf8 = new TextDecoder("utf-8", { fatal: true });

function transcriptUser(raw: Record<string, unknown>, engine: SessionReaderEngine, generationId: string) {
  if (engine === "claude") {
    const user = claudeTranscriptUserFromRecord(raw);
    return user?.prompt && user.imageCount === 0 && (user.sessionId ?? generationId) === generationId ? user : null;
  }
  if (engine === "codex") {
    const user = codexRolloutUserFromRecord(raw);
    if (!user || user.hasImages) return null;
    return { text: decodeCodexStructuredUserText(user.text).text, timestamp: user.timestamp, uuid: null };
  }
  // These engines store the user body as a single string.
  const user = normalizeSessionLine(engine, raw).find(({ record }) => record.kind === "message" && record.role === "user")?.record;
  return user ? { text: user.text, timestamp: user.ts, uuid: null } : null;
}

const textDigest = (text: string) => createHash("sha256").update(text).digest("base64");
const fileIdentity = (stat: fs.BigIntStats) => `${stat.dev}:${stat.ino}`;

async function readRange(handle: fs.promises.FileHandle, start: number, end: number): Promise<Buffer | null> {
  const range = Buffer.alloc(end - start);
  for (let offset = 0; offset < range.length;) {
    const { bytesRead } = await handle.read(range, offset, range.length - offset, start + offset);
    if (bytesRead === 0) return null;
    offset += bytesRead;
  }
  return range;
}

/**
 * Which of these sends the scanned bytes prove by text alone, for a recipient
 * whose records name no input. A record proves one send, so two sends of the
 * same words need two records. A send already known as delivered takes its
 * record first; the others follow in admission order, each with the earliest
 * free record written after its own hand-over. `claimed` holds the records an
 * identity already gives to a particular send.
 */
export function transcriptTextProves(scan: Pick<TranscriptScan, "messages">,
  sends: readonly { id: string; text: string; since: number; delivered: boolean }[], claimed: ReadonlySet<string>): Set<string> {
  const free = new Map<string, number[]>();
  const copies = new Set<string>();
  for (const { digest, at, uuid } of scan.messages) {
    if (uuid && (claimed.has(uuid) || copies.has(uuid))) continue;
    if (uuid) copies.add(uuid);
    free.set(digest, [...free.get(digest) ?? [], at]);
  }
  for (const times of free.values()) times.sort((left, right) => left - right);
  const proven = new Set<string>();
  for (const send of [...sends].sort((left, right) => Number(right.delivered) - Number(left.delivered))) {
    const times = free.get(textDigest(send.text));
    const index = times?.findIndex(at => at >= send.since) ?? -1;
    if (index < 0) continue;
    times!.splice(index, 1);
    proven.add(send.id);
  }
  return proven;
}

/** Whether the scanned bytes are still in this file. Growth keeps them; a replaced, truncated or rewritten file does not. */
export function transcriptScanHolds(path: string, scan: Pick<TranscriptScan, "identity" | "signature" | "after" | "anchor">): boolean {
  const fd = fs.openSync(path, "r");
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (fileSignature(stat) === scan.signature) return true;
    if (fileIdentity(stat) !== scan.identity || Number(stat.size) <= scan.after) return false;
    const held = Buffer.alloc(scan.anchor.length);
    return fs.readSync(fd, held, 0, held.length, scan.after - held.length) === held.length && held.equals(scan.anchor);
  } finally { fs.closeSync(fd); }
}

export async function transcriptUserMessages(path: string, engine: SessionReaderEngine, generationId: string): Promise<TranscriptScan | null> {
  const stat = await fs.promises.stat(path, { bigint: true });
  const signature = fileSignature(stat);
  const identity = fileIdentity(stat);
  const size = Number(stat.size);
  if (!stat.isFile() || !Number.isSafeInteger(size)) return null;
  const key = JSON.stringify([engine, generationId, path]);
  const cached = transcriptUsers.get(key);
  const keep = (scan: TranscriptScan) => {
    transcriptUsers.delete(key);
    if (transcriptUsers.size >= TRANSCRIPT_CACHE_LIMIT) transcriptUsers.delete(transcriptUsers.keys().next().value!);
    transcriptUsers.set(key, scan);
    return scan;
  };
  if (cached?.signature === signature && cached.before === 0 && cached.after === size) return keep(cached);

  const messages: TranscriptMessage[] = [];
  const arrivals: ClaudeArrival[] = [];
  const observe = (line: Buffer) => {
    if (line.length === 0 || line.length > MAX_TRANSCRIPT_RECORD_BYTES) return;
    try {
      const raw: unknown = JSON.parse(utf8.decode(line));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const arrival = engine === "claude" ? claudeArrival(raw as Record<string, unknown>) : null;
      if (arrival) arrivals.push(arrival);
      const user = transcriptUser(raw as Record<string, unknown>, engine, generationId);
      const at = Date.parse(user?.timestamp ?? "");
      if (!user || !Number.isFinite(at)) return;
      messages.push({ digest: textDigest(user.text), at, uuid: user.uuid });
    } catch { /* A malformed line carries no delivery evidence. */ }
  };
  /** Joins a split line, or gives it up once it is longer than any record this reads. */
  const joined = (left: Buffer, right: Buffer | null) => right !== null && left.length + right.length <= MAX_TRANSCRIPT_RECORD_BYTES
    ? Buffer.concat([left, right]) : null;

  let scan: Omit<TranscriptScan, "identity" | "signature" | "messages" | "arrivals">;
  const handle = await fs.promises.open(path, "r");
  try {
    if (fileIdentity(await handle.stat({ bigint: true })) !== identity) return null;
    let previous = cached?.identity === identity && (cached.signature === signature || size > cached.after) ? cached : null;
    if (previous && previous.signature !== signature) {
      const held = await readRange(handle, previous.after - previous.anchor.length, previous.after);
      if (!held?.equals(previous.anchor)) previous = null;
    }
    if (previous) {
      for (const message of previous.messages) messages.push(message);
      for (const arrival of previous.arrivals) arrivals.push(arrival);
      scan = { before: previous.before, suffix: previous.suffix, after: previous.after, tail: previous.tail, anchor: previous.anchor };
    } else {
      // Only a delimited record can prove delivery, so the first look splits
      // the file at its last newline: history before it, an open line after.
      const start = Math.max(0, size - MAX_TRANSCRIPT_RECORD_BYTES);
      const end = await readRange(handle, start, size);
      if (!end) return null;
      const newline = end.lastIndexOf(10);
      const split = newline >= 0 || start === 0;
      scan = {
        before: split ? start + newline + 1 : start, suffix: split ? Buffer.alloc(0) : null,
        after: size, tail: split ? Buffer.from(end.subarray(newline + 1)) : null,
        anchor: Buffer.from(end.subarray(-TRANSCRIPT_ANCHOR_BYTES)),
      };
    }
    for (let pages = 0; scan.after < size && pages < TRANSCRIPT_PAGES_PER_CHECK; pages += 1) {
      const end = Math.min(size, scan.after + TRANSCRIPT_PAGE_BYTES);
      const page = await readRange(handle, scan.after, end);
      if (!page) return null;
      let left = 0;
      for (let newline = page.indexOf(10); newline >= 0; newline = page.indexOf(10, left)) {
        const line = scan.tail && joined(scan.tail, page.subarray(left, newline));
        if (line) observe(line);
        scan.tail = Buffer.alloc(0);
        left = newline + 1;
      }
      scan.tail = scan.tail && joined(scan.tail, page.subarray(left));
      scan.anchor = Buffer.concat([scan.anchor, page.subarray(-TRANSCRIPT_ANCHOR_BYTES)]).subarray(-TRANSCRIPT_ANCHOR_BYTES);
      scan.after = end;
    }
    // A long unrelated record must not stall the earlier scan.
    for (let pages = 0; scan.before > 0 && pages < TRANSCRIPT_PAGES_PER_CHECK; pages += 1) {
      const start = Math.max(0, scan.before - TRANSCRIPT_PAGE_BYTES);
      const page = await readRange(handle, start, scan.before);
      if (!page) return null;
      let right = page.length;
      for (let newline = page.lastIndexOf(10); newline >= 0; newline = newline === 0 ? -1 : page.lastIndexOf(10, newline - 1)) {
        const line = joined(page.subarray(newline + 1, right), scan.suffix);
        if (line) observe(line);
        scan.suffix = Buffer.alloc(0);
        right = newline;
      }
      scan.suffix = joined(page.subarray(0, right), scan.suffix);
      if (start === 0 && scan.suffix) observe(scan.suffix);
      scan.before = start;
    }
  } finally { await handle.close(); }
  const now = await fs.promises.stat(path, { bigint: true });
  if (fileIdentity(now) !== identity || Number(now.size) < size || transcriptUsers.get(key) !== cached) return null;
  return keep({ ...scan, identity, signature, messages, arrivals });
}

/** The alarm's fields that need no registry read. */
function baseView(alarm: SeatHostRecoveryAlarm, project: string, projectName: string): SeatRecoveryAlarmView {
  const loss = alarm.reason !== "unverified-delivery";
  const role = isLegatusProject(project) ? "legatus" : "orchestrator";
  const recovered = !loss && !!alarm.recoveredAt;
  return {
    kind: KIND[alarm.reason], role, projectName: role === "legatus" ? "" : projectName,
    conversationId: alarm.conversationId, seatEpoch: alarm.seatEpoch,
    since: loss ? alarm.lostAt ?? alarm.since : alarm.since,
    lastUnresponsiveAt: recovered ? alarm.lastLostAt ?? alarm.lostAt ?? null : null,
    recovered, unconfirmed: null, waiting: null, nextAttemptAt: null,
  };
}

/**
 * The alarm as the operator reads it: the persisted evidence joined to the
 * counts the delivery registry holds right now. An unreadable count stays
 * unknown instead of turning into zero, and a block whose unconfirmed
 * deliveries have since settled reads as no alarm.
 */
export function seatRecoveryAlarmView(input: SeatRecoveryAlarmInput): SeatRecoveryAlarmView | null {
  const alarm = input.state.hostRecoveryAlarm;
  if (!alarm || !input.seat.conversationId || alarm.conversationId !== input.seat.conversationId || alarm.seatEpoch !== input.seat.seatEpoch) return null;
  const loss = alarm.reason !== "unverified-delivery";
  const conversationId = alarm.conversationId as ViewerConversationId;
  const view = baseView(alarm, input.project, input.projectName);
  if (!loss) {
    const unconfirmed = attempt(() => input.registry.incomingDeliveryHealth(conversationId)?.uncertain ?? 0);
    return unconfirmed === 0 ? null : { ...view, unconfirmed };
  }
  const queued = attempt(() => input.registry.openDeliveries(conversationId, ["held", "assigned"]).length);
  const retry = input.state.hostRecovery;
  const retryAt = alarm.reason === "host-claim" && retry?.conversationId === alarm.conversationId && retry.seatEpoch === alarm.seatEpoch
    && (retry.state === "unrevived" || retry.state === "unstable") && retry.retryAt && Date.parse(retry.retryAt) > input.now ? retry.retryAt : null;
  return { ...view, waiting: queued !== null && queued < OPEN_DELIVERY_PAGE ? queued : null, nextAttemptAt: retryAt };
}

/** The most rows the review list carries, and the characters of each message it quotes. */
export const UNCONFIRMED_ROWS = 50;
const UNCONFIRMED_EXCERPT = 280;

/**
 * The messages behind the alarm's «N messages have no delivery confirmation»,
 * for its review: each one as it was admitted (when, from whom, its opening
 * words), read from the delivery owners the count itself is kept from. Only a
 * standing alarm of the designated seat answers, so a stale or foreign
 * conversation id reads nothing. A read; nothing here sends, settles or retries.
 */
export function seatUnconfirmedMessages(input: SeatRecoveryAlarmInput & {
  registry: AlarmRegistry & Pick<AgentRegistry, "unconfirmedDeliveryOwners">;
}): SeatUnconfirmedMessagesView | null {
  const view = seatRecoveryAlarmView(input);
  if (!view) return null;
  const conversationId = view.conversationId as ViewerConversationId;
  const total = view.kind === "unconfirmed-messages" ? view.unconfirmed
    : attempt(() => input.registry.incomingDeliveryHealth(conversationId)?.uncertain ?? 0);
  return { ...unconfirmedMessagesForConversation(input.registry, conversationId, total), seatEpoch: view.seatEpoch };
}

export function unconfirmedMessagesForConversation(
  registry: Pick<AgentRegistry, "incomingDeliveryHealth" | "unconfirmedDeliveryOwners">,
  conversationId: ViewerConversationId,
  total = attempt(() => registry.incomingDeliveryHealth(conversationId)?.uncertain ?? 0),
): Omit<SeatUnconfirmedMessagesView, "seatEpoch"> {
  const owners = registry.unconfirmedDeliveryOwners(conversationId);
  const rows: SeatUnconfirmedMessage[] = owners.slice(-UNCONFIRMED_ROWS).map((owner) => {
    const origin = owner.command.origin;
    const text = redactMonitorText(owner.evidenceText ?? "").replace(/\s+/g, " ").trim();
    return {
      operationId: owner.command.operationId,
      admittedAt: owner.createdAt,
      sender: origin?.kind === "agent"
        ? { kind: "agent", role: origin.role ?? null, project: origin.project ?? null }
        : { kind: "operator" },
      text: text.length > UNCONFIRMED_EXCERPT ? `${text.slice(0, UNCONFIRMED_EXCERPT - 1)}…` : text,
      images: owner.evidenceImageCount ?? 0,
      settled: owner.terminalState !== null,
    };
  });
  // Two causes, worded apart: owners beyond the bound are still retained;
  // only a count above the retained owners names records that are gone.
  return { conversationId, total, rows,
    notListed: owners.length - rows.length, notKept: Math.max(0, (total ?? owners.length) - owners.length) };
}

/** The card the project board keeps for a standing alarm, in the operator's language and time zone. */
export function seatRecoveryAlarmBoardText(alarm: SeatHostRecoveryAlarm, project: string, projectName: string, now: number,
  locale: "uk" | "en" = operatorLocale() === "en" ? "en" : "uk"): string {
  return seatRecoveryAlarmCardText(baseView(alarm, project, projectName), (key, params) => translate(locale, key, params), locale, now, operatorTimeZone());
}

/** A project's name as a person reads it: the resolver's answer, else the one server rule's. Never a key. */
export function seatAlarmProjectName(project: string, resolved?: () => string | null): string {
  return projectTitle(project, attempt(() => resolved?.())) ?? projectLabelOf(project, operatorLocale() ?? "en");
}
