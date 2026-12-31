"use client";

import { useLayoutEffect, useSyncExternalStore } from "react";

/**
 * Messages whose delivery nobody could confirm and that no feed row speaks
 * for, carried from the composer to the feed (variant 1 of the
 * unconfirmed-delivery prototype, chosen by the operator on 2026-12-19, in
 * place of the amber list above the composer).
 *
 * The composer owns the receipts and the rules for what may be done about
 * each one (Retry or Re-check, Discard and when it is held); the feed owns the
 * place where a message is read. So the composer PUBLISHES one entry per such
 * message, with its actions already decided, and the feed paints each as the
 * operator's own message with the indicator in its bubble.
 *
 * A feed that paints them says so (`usePaintUnconfirmedDeliveries`), and only
 * then does the composer stop listing them itself: a composer mounted with no
 * feed behind it keeps its own list, because hiding an unconfirmed delivery
 * there would hide it completely (the same rule as `renderedRows.ts`).
 *
 * The same module carries the composer counter's request to open one
 * message's menu, for either kind of row, by the message's key.
 *
 * Module state keyed on the conversation's stable identity, like
 * `rowRecovery.ts`.
 */

export interface UnconfirmedDeliveryAction {
  disabled: boolean;
  run: () => void;
}

export interface UnconfirmedDelivery {
  operationId: string;
  /** Restores send time and identity. Arrival still needs an operator read. */
  recovered?: boolean;
  /** The message's original idempotency key. */
  key: string;
  text: string;
  /** When the message was admitted: the feed paints the oldest first. */
  at: string;
  /** «Delivery not confirmed», or «Checking delivery…» while a re-check runs. */
  status: string;
  /** Retry or Re-check, by the composer's rule; absent when neither applies. */
  retry: (UnconfirmedDeliveryAction & { label: string; kind: "retry" | "check" }) | null;
  /** A journal-proven loss can use the normal terminal retry. */
  retryLost?: () => void;
  /** Discard, and why it is held (a hand-over in progress) when it is. */
  discard: (UnconfirmedDeliveryAction & { reason: string | null }) | null;
  /** A Discard that did not take, in the sentence the menu shows. */
  failure: string | null;
}

/** A row the sender may need to find after newer replies. */
export interface DeliveryIssueRow {
  lost: boolean;
  key: string;
  /** When it was sent, in ms: the counter opens the oldest. */
  at: number;
}

interface Entry {
  items: readonly UnconfirmedDelivery[];
  signature: string;
  painters: number;
  open: { key: string; seq: number } | null;
  rows: Map<string, DeliveryIssueRow>;
  ordered: readonly DeliveryIssueRow[];
  /** Messages drawn as waiting for the running turn, by key, sent at (ms). */
  waiting: Map<string, number>;
  /** The oldest of them: the one the queue hands the next turn. */
  head: string | null;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const NONE: readonly UnconfirmedDelivery[] = [];
const NO_ROWS: readonly DeliveryIssueRow[] = [];
let seq = 0;

function announce(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function entry(cardId: string): Entry {
  let found = entries.get(cardId);
  if (!found) {
    found = { items: NONE, signature: "", painters: 0, open: null, rows: new Map(), ordered: NO_ROWS, waiting: new Map(), head: null };
    entries.set(cardId, found);
  }
  return found;
}

function forget(cardId: string): void {
  const found = entries.get(cardId);
  if (found && !found.items.length && !found.painters && !found.open && !found.rows.size && !found.waiting.size) entries.delete(cardId);
}

/** What decides a repaint: every field the row draws. The actions' functions
    are the publisher's forwarders and are not compared. */
function signatureOf(items: readonly UnconfirmedDelivery[]): string {
  return JSON.stringify(items.map((item) => [item.operationId, item.key, item.text, item.at, item.status, item.recovered, item.failure, !!item.retryLost,
    item.retry ? [item.retry.label, item.retry.kind, item.retry.disabled] : null,
    item.discard ? [item.discard.disabled, item.discard.reason] : null]));
}

/** Publish this conversation's unconfirmed messages; an empty list clears them. */
export function publishUnconfirmedDeliveries(cardId: string, items: readonly UnconfirmedDelivery[]): void {
  const signature = items.length ? signatureOf(items) : "";
  const current = entries.get(cardId);
  /* Same rows: the published list stands and nothing repaints. Its actions
     are forwarders that read the publisher's latest handlers. */
  if ((current?.signature ?? "") === signature) return;
  const target = entry(cardId);
  target.items = items.length ? items : NONE;
  target.signature = signature;
  forget(cardId);
  announce();
}

/** The unconfirmed messages published for this conversation, live. */
export function useUnconfirmedDeliveries(cardId: string | null): readonly UnconfirmedDelivery[] {
  return useSyncExternalStore(subscribe, () => (cardId ? entries.get(cardId)?.items ?? NONE : NONE), () => NONE);
}

/** Whether a feed is painting this conversation's unconfirmed messages. */
export function useUnconfirmedDeliveriesPainted(cardId: string | null): boolean {
  return useSyncExternalStore(subscribe, () => Boolean(cardId && (entries.get(cardId)?.painters ?? 0) > 0), () => false);
}

/**
 * Claim the painting of this conversation's unconfirmed messages and read
 * them. Registered in a layout effect, so the composer reads the claim and
 * drops its own list before either is painted.
 */
export function usePaintUnconfirmedDeliveries(cardId: string | null): readonly UnconfirmedDelivery[] {
  useLayoutEffect(() => {
    if (!cardId) return;
    entry(cardId).painters += 1;
    announce();
    return () => {
      const found = entries.get(cardId);
      if (!found) return;
      found.painters = Math.max(0, found.painters - 1);
      forget(cardId);
      announce();
    };
  }, [cardId]);
  return useUnconfirmedDeliveries(cardId);
}

/** Report proven failures separately so they never count as unconfirmed. */
export function useReportDeliveryIssue(cardId: string | undefined | null, key: string, at: number | null, lost: boolean): void {
  useLayoutEffect(() => {
    if (!cardId || at === null) return;
    const target = entry(cardId);
    target.rows.set(key, { key, at, lost });
    target.ordered = order(target.rows);
    announce();
    return () => {
      const found = entries.get(cardId);
      if (!found || !found.rows.delete(key)) return;
      found.ordered = order(found.rows);
      forget(cardId);
      announce();
    };
  }, [cardId, key, at, lost]);
}

function order(rows: Map<string, DeliveryIssueRow>): readonly DeliveryIssueRow[] {
  if (!rows.size) return NO_ROWS;
  return [...rows.values()].sort((left, right) => left.at - right.at || left.key.localeCompare(right.key));
}

/** The conversation's delivery issues, oldest first. */
export function useDeliveryIssues(cardId: string | null): readonly DeliveryIssueRow[] {
  return useSyncExternalStore(subscribe, () => (cardId ? entries.get(cardId)?.ordered ?? NO_ROWS : NO_ROWS), () => NO_ROWS);
}

/**
 * A row says it is drawn as waiting for the running turn (`at` set, when it
 * was sent) and answers whether it is the oldest such message of the
 * conversation. The queue keeps a conversation's messages in order and hands
 * the next turn to the oldest, so only that one may offer «interrupt and
 * send»: offered on a later message, the interrupt would release an earlier
 * one instead, and a second press would stop that message's own turn.
 */
export function useWaitingHead(conversation: string | undefined | null, key: string, at: number | null): boolean {
  useLayoutEffect(() => {
    if (!conversation || at === null) return;
    const target = entry(conversation);
    target.waiting.set(key, at);
    target.head = oldest(target.waiting);
    announce();
    return () => {
      const found = entries.get(conversation);
      if (!found || !found.waiting.delete(key)) return;
      found.head = oldest(found.waiting);
      forget(conversation);
      announce();
    };
  }, [conversation, key, at]);
  return useSyncExternalStore(subscribe, () => isWaitingHead(conversation, key), () => false);
}

/** Whether this message is, right now, the oldest one drawn as waiting. */
export function isWaitingHead(conversation: string | undefined | null, key: string): boolean {
  return Boolean(conversation && entries.get(conversation)?.head === key);
}

function oldest(waiting: Map<string, number>): string | null {
  let head: [string, number] | null = null;
  for (const candidate of waiting) {
    if (!head || candidate[1] < head[1] || (candidate[1] === head[1] && candidate[0].localeCompare(head[0]) < 0)) head = candidate;
  }
  return head?.[0] ?? null;
}

/** Ask the feed to bring one message into view and open its menu (the
    composer's counter does this for the oldest unconfirmed one). */
export function requestMessageMenu(cardId: string, key: string): void {
  seq += 1;
  entry(cardId).open = { key, seq };
  announce();
}

/** A pending request (its sequence number) to open this message's menu. */
export function useMessageMenuRequest(cardId: string | null, key: string): number | null {
  return useSyncExternalStore(subscribe, () => {
    const open = cardId ? entries.get(cardId)?.open : null;
    return open && open.key === key ? open.seq : null;
  }, () => null);
}

/** The row has answered a request; a later press makes a new one. */
export function settleMessageMenuRequest(cardId: string, requestSeq: number): void {
  const found = entries.get(cardId);
  if (!found?.open || found.open.seq !== requestSeq) return;
  found.open = null;
  forget(cardId);
  announce();
}

/** Test seam: forget every publication (module state outlives one render). */
export function resetUnconfirmedDeliveriesForTests(): void {
  entries.clear();
  announce();
}
