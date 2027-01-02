"use client";

import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";

import { parseOperatorState, type OperatorMessage, type OperatorMessageState } from "@/lib/runtime/operatorMessageState";
import type { MessageSender } from "@/lib/team/contract";
import type { DeliveryProgressRecord } from "@/lib/runtime/deliveryProgress";

/** How often unsettled messages re-read what they are waiting on. Under the
    ten seconds in which a stalled send must show why. */
export const DELIVERY_PROGRESS_POLL_MS = 3_000;

/*
 * One poller for the whole tab: every message row and receipt stack that shows
 * an unsettled operation subscribes its id, and one request every few seconds
 * reads them all. The records are written by the delivery queue whether or not
 * anybody reads them; this only shows them. A read that fails keeps the last
 * answer, and a hidden tab reads nothing until it is shown again.
 */

const subscribers = new Map<string, Set<() => void>>();
const observations = new Map<string, { record?: DeliveryProgressRecord; removable: boolean; at: number }>();
const retired = new Set<string>();
export interface DeliveryProgressReading {
  removable: ReadonlySet<string>;
  records: ReadonlyMap<string, DeliveryProgressRecord>;
  /** When the records were read, so "next check in" is measured from a clock
      that moves with each read. Zero before the first read. */
  readAt: number;
}

let timer: ReturnType<typeof setInterval> | null = null;
let inFlight: AbortController | null = null;

function emit(ids: Iterable<string>): void {
  const affected = new Set<() => void>();
  for (const id of ids) for (const listener of subscribers.get(id) ?? []) affected.add(listener);
  for (const listener of affected) listener();
}

async function poll(): Promise<void> {
  if (subscribers.size === 0 || typeof fetch !== "function") return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  inFlight?.abort();
  const controller = new AbortController();
  inFlight = controller;
  const ids = [...subscribers.keys()];
  try {
    const batches = Array.from({ length: Math.ceil(ids.length / 64) }, (_, n) => ids.slice(n * 64, (n + 1) * 64));
    await Promise.allSettled(batches.map(async (batch) => {
      const query = batch.map((id) => `operationId=${encodeURIComponent(id)}`).join("&");
      const response = await fetch(`/api/runtime/delivery-progress?${query}&progressOnly=1`, { signal: controller.signal, cache: "no-store" });
      if (!response.ok) return;
      const body = await response.json() as { records?: DeliveryProgressRecord[]; removable?: string[] };
      if (inFlight !== controller || controller.signal.aborted || !Array.isArray(body.records)) return;
      // Publish each answer immediately, even while another batch is pending.
      // Keep a parked reader's last successful observation until another poll can replace it.
      for (const id of retired) observations.delete(id);
      retired.clear();
      const returned = new Map(body.records.map(record => [record.operationId, record]));
      const removable = new Set(body.removable);
      const at = Date.now();
      for (const id of batch) {
        if (subscribers.has(id)) observations.set(id, { record: returned.get(id), removable: removable.has(id), at });
      }
      emit(batch);
    }));
  } catch {
    /* Unreachable or aborted: the last answer stands. */
  } finally {
    if (inFlight === controller) inFlight = null;
  }
}

function onVisible(): void {
  if (document.visibilityState === "visible") void poll();
}

function subscribeOperations(operationIds: readonly string[], listener: () => void): () => void {
  if (!operationIds.length || typeof document === "undefined") return () => {};
  const fresh = operationIds.filter((id) => !subscribers.has(id));
  for (const id of operationIds) {
    retired.delete(id);
    const listeners = subscribers.get(id) ?? new Set<() => void>();
    listeners.add(listener);
    subscribers.set(id, listeners);
  }
  if (!timer) {
    timer = setInterval(() => void poll(), DELIVERY_PROGRESS_POLL_MS);
    document.addEventListener?.("visibilitychange", onVisible);
  }
  if (fresh.length > 0) void poll();
  return () => {
    for (const id of operationIds) {
      const listeners = subscribers.get(id);
      listeners?.delete(listener);
      if (!listeners?.size) {
        subscribers.delete(id);
        if (observations.has(id)) retired.add(id);
      }
    }
    if (subscribers.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
      inFlight?.abort();
      document.removeEventListener?.("visibilitychange", onVisible);
    }
  };
}

const EMPTY: DeliveryProgressReading = { records: new Map(), removable: new Set(), readAt: 0 };

/** A batch that answered another operation leaves this snapshot and its read clock intact. */
function selection(ids: string[]) {
  let previous = EMPTY;
  return {
    subscribe: (listener: () => void) => subscribeOperations(ids, listener),
    read() {
      let readAt = 0, count = 0, changed = false;
      for (const id of ids) {
        const current = observations.get(id);
        if (!current) continue;
        readAt = Math.max(readAt, current.at);
        if (previous.removable.has(id) !== current.removable) changed = true;
        if (current.record) {
          count++;
          if (previous.records.get(id) !== current.record) changed = true;
        }
      }
      if (!changed && readAt === previous.readAt && count === previous.records.size) return previous;
      const records = new Map<string, DeliveryProgressRecord>();
      for (const id of ids) {
        const record = observations.get(id)?.record;
        if (record) records.set(id, record);
      }
      previous = { records, readAt, removable: new Set(ids.filter(id => observations.get(id)?.removable)) };
      return previous;
    },
  };
}

/** An operator row supplies the only delivery status and owns polling for
 * that row. Keeping the provider mounted preserves the open message body. */
export const MessageDeliveryPresentation = createContext<{
  state: OperatorMessageState["state"];
  redirect?: string;
  controls: (text: string, at: number | null) => ReactNode;
  local: boolean;
  sender: MessageSender | null;
} | null>(null);

/** What the delivery queue recorded about these unsettled operations, read
 * while `active` and the page is visible. */
export function useDeliveryProgress(operationIds: readonly string[], active: boolean): DeliveryProgressReading {
  const presentation = useContext(MessageDeliveryPresentation);
  const key = active && !presentation ? [...new Set(operationIds)].filter(Boolean).sort().join("\n") : "";
  const scoped = useMemo(() => selection(key ? key.split("\n") : []), [key]);
  return useSyncExternalStore(scoped.subscribe, scoped.read, () => EMPTY);
}

/** Tests only. */
export function resetDeliveryProgressPollerForTests(next: ReadonlyMap<string, DeliveryProgressRecord> = new Map(), readAt = 0): void {
  observations.clear();
  retired.clear();
  answered.clear();
  for (const id of new Set([...subscribers.keys(), ...next.keys()])) {
    observations.set(id, { record: next.get(id), removable: false, at: readAt });
    if (!subscribers.has(id)) retired.add(id);
  }
  emit(subscribers.keys());
}

const unconfirmed = { state: "unknown" } as const;
interface MessageWatch {
  conversation: string;
  key: string;
  operationId?: string;
  value: OperatorMessageState;
  pending?: symbol;
  retries?: number;
  recheckAt?: number;
  listeners: Set<() => void>;
}

// Only mounted submissions own a reading. Coalesce mount/adoption in one frame
// and retire a response if the row changed or a newer check took its place.
const watched = new Map<string, MessageWatch>();
// The last state the server reported for a submission in one conversation. A
// revision change (adoption, a receipt, an operation id) re-reads the message;
// until that answer arrives the row keeps what the server said last, never an
// unknown the server did not report. Bounded, oldest answer evicted first.
const answered = new Map<string, Pick<MessageWatch, "operationId" | "value">>();
const ANSWERED_LIMIT = 512;
const answerKey = (conversation: string, key: string) => JSON.stringify([conversation, key]);
function lastAnswer(conversation: string, key: string, operationId?: string) {
  const prior = answered.get(answerKey(conversation, key));
  // Adoption can leave just the submission key. An explicit operation must match.
  return prior && (!operationId || prior.operationId === operationId) ? prior.value : unconfirmed;
}
function remember(row: MessageWatch) {
  const id = answerKey(row.conversation, row.key);
  answered.delete(id);
  answered.set(id, { operationId: row.operationId, value: row.value });
  if (answered.size > ANSWERED_LIMIT) answered.delete(answered.keys().next().value!);
}
const queued = new Set<MessageWatch>();
let messageTimer: ReturnType<typeof setInterval> | undefined;
function queryMessages(rows: MessageWatch[], poll = false) {
  const conversations = new Map<string, MessageWatch[]>();
  for (const row of rows) {
    // A slow response can span two ticks. Only an explicit refresh may
    // supersede it, otherwise every tick could discard the previous answer.
    const recheck = row.value.state === "unknown" && row.operationId && Date.now() >= (row.recheckAt ?? Infinity);
    if (!row.listeners.size || poll && (row.pending || (row.value.state !== "accepted" && !recheck))) continue;
    const group = JSON.stringify([row.conversation, !!row.operationId]);
    const batch = conversations.get(group) ?? [];
    batch.push(row);
    conversations.set(group, batch);
  }
  for (const batch of conversations.values()) {
    const conversation = batch[0]!.conversation;
    for (let offset = 0; offset < batch.length; offset += 64) {
      const current = batch.slice(offset, offset + 64);
      const request = Symbol();
      const params = new URLSearchParams({ conversationId: conversation });
      if (poll) params.set("poll", "1");
      for (const row of current) {
        row.pending = request;
        params.append("submissionId", row.key);
        if (row.operationId) params.append("operationId", row.operationId);
      }
      void (async () => {
        let messages: OperatorMessage[] = [];
        try {
          const response = await fetch(`/api/runtime/delivery-progress?${params}`, { cache: "no-store", signal: AbortSignal.timeout(6000) });
          if (response.ok) {
            const body = await response.json() as { operatorMessages?: OperatorMessage[] };
            if (Array.isArray(body.operatorMessages)) messages = body.operatorMessages;
          }
        } catch { /* Missing evidence leaves the outcome unknown. */ }
        const closed: MessageWatch[] = [];
        for (const row of current) {
          if (!row.listeners.size || row.pending !== request) continue;
          row.pending = undefined;
          const matches = messages.filter(m => m?.conversationId === conversation && m.submissionId === row.key && m.operationId === row.operationId);
          // A missed read cannot revoke an arrival. Retry a missing batch
          // twice, bounded even when the transport remains unavailable.
          if (!matches.length && messages.length === 0 && (row.retries ?? 0) < 2) {
            row.retries = (row.retries ?? 0) + 1;
            const previous = row.retries;
            setTimeout(() => {
              if (row.listeners.size && !row.pending && row.retries === previous) queryMessages([row]);
            }, previous * DELIVERY_PROGRESS_POLL_MS);
            continue;
          }
          if (matches.length) row.retries = 0;
          if (!matches.length && row.value.state === "confirmed") continue;
          const wasAccepted = row.value.state === "accepted";
          row.recheckAt = Date.now() + 30_000;
          row.value = matches.length === 1 ? parseOperatorState(matches[0]) : unconfirmed;
          remember(row);
          if (poll && wasAccepted && matches.length === 1 && row.value.state === "unknown") closed.push(row);
          for (const listener of row.listeners) listener();
        }
        if (closed.length) queryMessages(closed);
      })();
    }
  }
}

function refreshVisible() {
  if (document.visibilityState === "visible") queryMessages([...watched.values()]);
}

export function useOperatorMessage(conversation: string | undefined, key: string | undefined, revision: string, operationId?: string) {
  const selection = useMemo(() => {
    const identity = JSON.stringify([conversation, key, operationId, revision]);
    return {
      subscribe(listener: () => void) {
        if (!conversation || !key || typeof document === "undefined") return () => {};
        const row = watched.get(identity)
          ?? { conversation, key, operationId, listeners: new Set<() => void>(), value: lastAnswer(conversation, key, operationId) };
        row.listeners.add(listener);
        watched.set(identity, row);
        if (!messageTimer) {
          messageTimer = setInterval(() => {
            if (document.visibilityState !== "hidden") queryMessages([...watched.values()], true);
          }, DELIVERY_PROGRESS_POLL_MS);
          document.addEventListener("visibilitychange", refreshVisible);
        }
        if (!queued.size) queueMicrotask(() => {
          const rows = [...queued];
          queued.clear();
          if (document.visibilityState !== "hidden") queryMessages(rows);
        });
        queued.add(row);
        return () => {
          row.listeners.delete(listener);
          if (!row.listeners.size) watched.delete(identity);
          if (!watched.size) {
            clearInterval(messageTimer);
            messageTimer = undefined;
            document.removeEventListener("visibilitychange", refreshVisible);
          }
        };
      },
      async stillWaiting() {
        const row = watched.get(identity);
        if (!row || !conversation || !key) return false;
        const params = new URLSearchParams({ conversationId: conversation, submissionId: key, poll: "1" });
        if (operationId) params.set("operationId", operationId);
        try {
          const response = await fetch(`/api/runtime/delivery-progress?${params}`, { cache: "no-store", signal: AbortSignal.timeout(6000) });
          if (!response.ok || watched.get(identity) !== row) return false;
          const body = await response.json() as { operatorMessages?: OperatorMessage[] };
          const result = body.operatorMessages?.[0];
          return watched.get(identity) === row && row.value.state === "accepted" && row.value.wait === "awaiting-turn"
            && body.operatorMessages?.length === 1 && result?.conversationId === conversation && result.submissionId === key
            && result.operationId === operationId && result.state === "accepted" && result.wait === "awaiting-turn";
        } catch { return false; }
      },
      check() {
        const row = watched.get(identity);
        if (row) queryMessages([row]);
      },
      read: () => watched.get(identity)?.value
        ?? (conversation && key ? lastAnswer(conversation, key, operationId) : undefined) ?? unconfirmed,
    };
  }, [conversation, key, revision, operationId]);
  return { delivery: useSyncExternalStore(selection.subscribe, selection.read, () => unconfirmed), check: selection.check, stillWaiting: selection.stillWaiting };
}
