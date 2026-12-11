import fs from "node:fs";

import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import type { AgentRegistry } from "@/lib/agent/registry";
import { fileSignature } from "@/lib/agentState/transcript";
import { translate } from "@/lib/i18n/core";
import { projectTitle } from "@/lib/displayNames";
import { operatorLocale, operatorTimeZone } from "@/lib/operator/settings";
import { seatRecoveryAlarmCardText, type SeatRecoveryAlarmView, type SeatUnconfirmedMessage, type SeatUnconfirmedMessagesView } from "@/lib/orchestrator/seatRecoveryAlarm";
import { isLegatusProject } from "@/lib/projects/serviceProject";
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
const TRANSCRIPT_CACHE_LIMIT = 16;

type TranscriptScan = {
  signature: string;
  before: number;
  /** Right-hand part of a line split by the page. Null means skip this line. */
  suffix: Buffer | null;
  texts: ReadonlySet<string>;
  messages: ReadonlyMap<string, number>;
};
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
    return { text: decodeCodexStructuredUserText(user.text).text, timestamp: user.timestamp };
  }
  // These engines store the user body as a single string.
  const user = normalizeSessionLine(engine, raw).find(({ record }) => record.kind === "message" && record.role === "user")?.record;
  return user ? { text: user.text, timestamp: user.ts } : null;
}

export async function transcriptUserMessages(path: string, engine: SessionReaderEngine, generationId: string, texts: ReadonlySet<string>) {
  const stat = await fs.promises.stat(path, { bigint: true });
  const signature = fileSignature(stat);
  const size = Number(stat.size);
  if (!stat.isFile() || !Number.isSafeInteger(size)) return null;
  const key = JSON.stringify([engine, generationId, path]);
  const cached = transcriptUsers.get(key);
  const previous = cached?.signature === signature && cached.texts.size === texts.size
    && [...texts].every(text => cached.texts.has(text)) ? cached : null;
  if (previous?.before === 0) return previous;

  const end = previous?.before ?? size;
  const start = Math.max(0, end - TRANSCRIPT_PAGE_BYTES);
  const page = Buffer.alloc(end - start);
  const handle = await fs.promises.open(path, "r");
  try {
    if (fileSignature(await handle.stat({ bigint: true })) !== signature) return null;
    let offset = 0;
    while (offset < page.length) {
      const { bytesRead } = await handle.read(page, offset, page.length - offset, start + offset);
      if (bytesRead === 0) return null;
      offset += bytesRead;
    }
  } finally { await handle.close(); }
  if (fileSignature(await fs.promises.stat(path, { bigint: true })) !== signature || transcriptUsers.get(key) !== cached) return null;

  // Anchor at EOF and backfill one page per check. Only delimited records can
  // prove delivery. A long unrelated record must not stall the earlier scan.
  const empty = page.subarray(0, 0);
  let suffix = previous ? previous.suffix : null;
  let right = page.length;
  const messages = new Map(previous?.messages);
  const observe = (part: Buffer) => {
    if (suffix === null || part.length + suffix.length === 0 || part.length + suffix.length > MAX_TRANSCRIPT_RECORD_BYTES) return;
    try {
      const raw: unknown = JSON.parse(utf8.decode(suffix.length ? Buffer.concat([part, suffix]) : part));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const user = transcriptUser(raw as Record<string, unknown>, engine, generationId);
      if (!user || !texts.has(user.text)) return;
      const at = Date.parse(user.timestamp ?? "");
      if (Number.isFinite(at)) messages.set(user.text, Math.max(at, messages.get(user.text) ?? -Infinity));
    } catch { /* A malformed line carries no delivery evidence. */ }
  };
  for (let newline = page.lastIndexOf(10); newline >= 0; newline = newline === 0 ? -1 : page.lastIndexOf(10, newline - 1)) {
    observe(page.subarray(newline + 1, right));
    suffix = empty;
    right = newline;
  }
  const prefix = page.subarray(0, right);
  if (start === 0) observe(prefix);
  const carry = start > 0 && suffix !== null && prefix.length + suffix.length <= MAX_TRANSCRIPT_RECORD_BYTES
    ? Buffer.concat([prefix, suffix]) : null;
  const observed = { signature, before: start, suffix: carry, texts, messages };
  transcriptUsers.delete(key);
  if (transcriptUsers.size >= TRANSCRIPT_CACHE_LIMIT) transcriptUsers.delete(transcriptUsers.keys().next().value!);
  transcriptUsers.set(key, observed);
  return observed;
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

/** A project's name as a person reads it: the resolver's answer, else the readable form of its key. */
export function seatAlarmProjectName(project: string, resolved?: () => string | null): string {
  return attempt(() => resolved?.()) ?? projectTitle(project) ?? project;
}
