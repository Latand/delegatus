import fs from "node:fs";

import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { canReconcileUnconfirmedDelivery, type AgentRegistry } from "@/lib/agent/registry";
import { fileSignature } from "@/lib/agentState/transcript";
import { isClaudePrompt } from "@/lib/claudeProtocolUser";
import { translate } from "@/lib/i18n/core";
import { projectTitle } from "@/lib/displayNames";
import { operatorLocale, operatorTimeZone } from "@/lib/operator/settings";
import { seatRecoveryAlarmCardText, type SeatRecoveryAlarmView, type SeatUnconfirmedMessage, type SeatUnconfirmedMessagesView } from "@/lib/orchestrator/seatRecoveryAlarm";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { decodeCodexStructuredUserText } from "@/lib/runtime/codexStructuredUserText";
import { readEvidenceWithin } from "@/lib/runtime/evidence";
import { readStableTailRecords } from "@/lib/scanner/activity";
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

const TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const TRANSCRIPT_CACHE_LIMIT = 16;
const transcriptUsers = new Map<string, { signature: string; messages: ReadonlyMap<string, number> }>();

async function transcriptUserMessages(path: string, engine: SessionReaderEngine, generationId: string) {
  const before = fileSignature(await fs.promises.stat(path, { bigint: true }));
  const key = JSON.stringify([engine, generationId, path]);
  const cached = transcriptUsers.get(key);
  if (cached?.signature === before) return cached;
  const tail = await readStableTailRecords(path, TRANSCRIPT_TAIL_BYTES);
  if (tail.integrity !== "complete" || fileSignature(await fs.promises.stat(path, { bigint: true })) !== before) return null;
  const messages = new Map<string, number>();
  for (const raw of tail.records) {
    if (engine === "claude" && (!isClaudePrompt(raw) || raw.isSidechain === true
      || raw.parent_tool_use_id != null || raw.agent_id != null
      || (raw.sessionId ?? raw.session_id ?? generationId) !== generationId)) continue;
    for (const { record } of normalizeSessionLine(engine, raw)) {
      if (record.kind !== "message" || record.role !== "user" || !record.text.trim()) continue;
      const at = Date.parse(record.ts ?? "");
      if (!Number.isFinite(at)) continue;
      const text = engine === "codex" ? decodeCodexStructuredUserText(record.text).text : record.text;
      messages.set(text, Math.max(at, messages.get(text) ?? -Infinity));
    }
  }
  const observed = { signature: before, messages };
  transcriptUsers.delete(key);
  if (transcriptUsers.size >= TRANSCRIPT_CACHE_LIMIT) transcriptUsers.delete(transcriptUsers.keys().next().value!);
  transcriptUsers.set(key, observed);
  return observed;
}

/** Recheck retained terminal sends before publishing the next alarm. Only
    complete user messages from the admitted generation can settle a row. */
export async function reconcileSeatUnconfirmedDeliveries(
  registry: Pick<AgentRegistry, "incomingDeliveryHealth" | "unconfirmedDeliveryOwners" | "conversation" | "reconcileUnconfirmedDeliveries">,
  conversationId: ViewerConversationId,
  current: () => boolean,
): Promise<void> {
  if (!(attempt(() => registry.incomingDeliveryHealth(conversationId)?.uncertain ?? 0) ?? 0)) return;
  const owners = registry.unconfirmedDeliveryOwners(conversationId).filter(owner =>
    canReconcileUnconfirmedDelivery(owner) && owner.targetGenerationId && owner.evidenceText?.trim() && !owner.evidenceImageCount);
  if (!owners.length) return;
  const conversation = registry.conversation(conversationId, { skipColdKeyInitialization: true });
  if (!conversation) return;
  const engine = conversation.engine;
  const deadline = performance.now() + 1_000;
  for (const generation of conversation.generations) {
    const pending = owners.filter(owner => owner.targetGenerationId === generation.id);
    if (!pending.length) continue;
    const remaining = deadline - performance.now();
    if (remaining <= 0 || !current()) return;
    const read = await readEvidenceWithin(() => transcriptUserMessages(generation.path, engine, generation.id), remaining,
      "seat delivery transcript is unavailable");
    if (!read.readable || !read.value) continue;
    const { signature, messages } = read.value;
    const proven = pending.filter(owner => (messages.get(owner.evidenceText!) ?? -Infinity) >= Date.parse(owner.createdAt));
    if (!proven.length || !current()) continue;
    await registry.reconcileUnconfirmedDeliveries(conversationId, proven, {
      generationId: generation.id, path: generation.path,
      waitDeadlineAt: Date.now() + Math.max(0, deadline - performance.now()),
      current: () => current() && attempt(() => fileSignature(fs.statSync(generation.path, { bigint: true }))) === signature,
    });
  }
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
