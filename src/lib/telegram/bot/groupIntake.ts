import { ExternalRelayError } from "@/lib/externalRelay/client";
import { ownerHistoryDestination, ownerHistoryProduction, ownerHistoryReason, readOwnerGroupMessages, readOwnerGroups, type OwnerHistoryQuery } from "@/lib/externalRelay/ownerHistory";
import type { OwnerHistoryPage } from "@/lib/externalRelay/protocol";
import { redactRequesterCodeText } from "@/lib/externalRelay/requesterEnrolmentContract";
import type { PairedRelay } from "@/lib/externalRelay/store";
import { isStagingMode } from "@/lib/staging";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";

import type { GroupHistoryMessage, GroupIntakePacing, GroupIntakeState, TelegramBotStore } from "./store";

/**
 * Group intake through a paired clone: a clone's updates go to
 * Celestia's webhook, which stays there, so the messages it sees in a group
 * reach Delegatus only through the pairing's owner history. For each group
 * the operator opted in, this reads that history and stores every message as
 * received (`direction = 'in'`) in `bot.sqlite`, beside what agents sent.
 *
 * Two reads per group, both oldest first:
 * - the tail, at most once a minute: everything after the stored cursor;
 * - the re-read, every ten minutes: the last 24 hours, page by page, which
 *   catches edits (`since_message_id` never returns an older edited message)
 *   and is also the first read after the switch goes on.
 *
 * Celestia admits 60 owner reads per pairing per fixed minute, shared with
 * every interactive owner read. Requests here start at least a second apart,
 * re-read pages take at most {@link SWEEP_BUDGET} a minute, and a 429 stops
 * every group for at least its Retry-After. The waits, the cursor and the
 * re-read's position live in `bot.sqlite`, so a restart keeps them.
 *
 * Message content goes to `bot.sqlite` only. Nothing here logs a text, a
 * name or a chat id; the owner-history client logs reason codes alone.
 */

export const TAIL_EVERY_MS = 60_000;
export const SWEEP_EVERY_MS = 10 * 60_000;
export const SWEEP_WINDOW_MS = 24 * 60 * 60_000;
export const REQUEST_SPACING_MS = 1_000;
export const SWEEP_BUDGET = 30;
const BUDGET_WINDOW_MS = 60_000;
const IDLE_MS = 60_000;
const PAGE_LIMIT = 100;
/** An owner-side refusal (left the group, history disabled) is asked again this late. */
const REFUSED_WAIT_MS = 10 * 60_000;
const FAILED_WAIT_MS = 60_000;
const MAX_RATE_WAIT_S = 600;
/** The relay's dates are in this zone; the bounds here are absolute instants. */
const ZONE = "UTC";
const OWNER_REFUSALS = new Set(["not_in_owner_chat", "not_found", "forbidden", "unauthorized", "unsupported_version", "invalid_arguments", "switch_off"]);

export interface GroupIntakePorts {
  /** The bot store, or null while none exists; nothing creates one here. */
  store(): TelegramBotStore | null;
  /** The pairing and target owner reads go through, or null while owner tools are off or nothing is paired. */
  destination(): { relay: PairedRelay; targetId: string } | null;
  read(relay: PairedRelay, targetId: string, chatId: string, query: OwnerHistoryQuery): Promise<OwnerHistoryPage>;
  now(): number;
}

export type GroupIntakeStep =
  | { kind: "idle" | "paced" | "backoff"; waitMs: number }
  | { kind: "tail" | "sweep"; chatId: string; waitMs: number; outcome: "stored" | "switched_off" | string };

/** Owner history in store units. Text goes through the same enrolment-code
    redaction as every other owner-history reader. */
export function historyMessages(page: OwnerHistoryPage): GroupHistoryMessage[] {
  return page.messages.map((message) => ({
    messageId: message.message_id,
    date: Math.floor(Date.parse(message.sent_at) / 1000),
    editedAt: message.edited_at ? Math.floor(Date.parse(message.edited_at) / 1000) : null,
    fromName: message.author.name ?? (message.author.username ? `@${message.author.username}` : null),
    fromUsername: message.author.username,
    kind: message.media ? message.media.kind : "text",
    text: message.text === "" && message.media ? null : redactRequesterCodeText(message.text),
    replyToMessageId: message.reply_to_message_id,
    topicId: message.thread_id,
    fileName: message.media?.file_name ?? null,
  }));
}

const maxId = (current: number | null, page: OwnerHistoryPage) =>
  page.messages.reduce<number | null>((max, message) => Math.max(max ?? message.message_id, message.message_id), current);

export class GroupIntake {
  constructor(private readonly ports: GroupIntakePorts) {}

  /** At most one owner-history request; answers how long to wait before the next step. */
  async step(): Promise<GroupIntakeStep> {
    const store = this.ports.store();
    if (!store) return { kind: "idle", waitMs: IDLE_MS };
    const groups = store.groupIntakes().filter((group) => group.state.enabled);
    if (!groups.length) return { kind: "idle", waitMs: IDLE_MS };
    const now = this.ports.now();
    const pacing = store.groupIntakePacing();
    if (pacing.notBefore > now) return { kind: "backoff", waitMs: pacing.notBefore - now };
    const spacing = pacing.lastRequestAt + REQUEST_SPACING_MS - now;
    if (spacing > 0) return { kind: "paced", waitMs: spacing };
    const destination = this.ports.destination();
    if (!destination) return { kind: "idle", waitMs: IDLE_MS };
    let next = IDLE_MS;
    const blocked = (state: GroupIntakeState) => state.notBefore !== null && state.notBefore > now;
    for (const { chatId, state } of groups) {
      if (blocked(state)) { next = Math.min(next, state.notBefore! - now); continue; }
      /* The tail starts once the first re-read has finished. */
      if (state.sweptAt === null) continue;
      const due = (state.polledAt ?? 0) + TAIL_EVERY_MS;
      if (due <= now) return this.tail(store, destination, chatId, state, pacing, now);
      next = Math.min(next, due - now);
    }
    const recent = pacing.sweepRequests.filter((at) => now - at < BUDGET_WINDOW_MS && at <= now);
    for (const { chatId, state } of groups) {
      if (blocked(state)) continue;
      const due = state.sweep || state.sweptAt === null ? now : state.sweptAt + SWEEP_EVERY_MS;
      if (due > now) { next = Math.min(next, due - now); continue; }
      if (recent.length >= SWEEP_BUDGET) { next = Math.min(next, Math.min(...recent) + BUDGET_WINDOW_MS - now); break; }
      return this.sweep(store, destination, chatId, state, { ...pacing, sweepRequests: recent }, now);
    }
    return { kind: "idle", waitMs: Math.max(REQUEST_SPACING_MS, next) };
  }

  private async tail(store: TelegramBotStore, destination: { relay: PairedRelay; targetId: string }, chatId: string,
    state: GroupIntakeState, pacing: GroupIntakePacing, now: number): Promise<GroupIntakeStep> {
    store.setGroupIntakePacing({ ...pacing, lastRequestAt: now });
    /* Without a cursor the group had nothing in the last re-read: read from just before it. */
    const lower = state.cursor !== null ? { sinceMessageId: state.cursor }
      : { since: new Date((state.polledAt ?? state.sweptAt!) - 5 * 60_000).toISOString() };
    try {
      const page = await this.ports.read(destination.relay, destination.targetId, chatId, { tz: ZONE, order: "oldest-first", limit: PAGE_LIMIT, ...lower });
      const applied = store.applyGroupHistory(chatId, historyMessages(page),
        { cursor: maxId(state.cursor, page), polledAt: now, notBefore: null, reason: null }, new Date(now));
      this.settled(store);
      return { kind: "tail", chatId, waitMs: REQUEST_SPACING_MS, outcome: applied ? "stored" : "switched_off" };
    } catch (error) {
      return { kind: "tail", chatId, ...this.refused(store, chatId, error, now, { polledAt: now }) };
    }
  }

  private async sweep(store: TelegramBotStore, destination: { relay: PairedRelay; targetId: string }, chatId: string,
    state: GroupIntakeState, pacing: GroupIntakePacing, now: number): Promise<GroupIntakeStep> {
    store.setGroupIntakePacing({ ...pacing, lastRequestAt: now, sweepRequests: [...pacing.sweepRequests, now] });
    const sweep = state.sweep ?? { since: new Date(now - SWEEP_WINDOW_MS).toISOString(), startedAt: now, page: null };
    try {
      const page = await this.ports.read(destination.relay, destination.targetId, chatId,
        { tz: ZONE, order: "oldest-first", limit: PAGE_LIMIT, since: sweep.since, ...(sweep.page ? { cursor: sweep.page } : {}) });
      const done = page.next_cursor === null;
      const applied = store.applyGroupHistory(chatId, historyMessages(page), {
        cursor: maxId(state.cursor, page), notBefore: null, reason: null,
        ...(done ? { sweep: null, sweptAt: now } : { sweep: { ...sweep, page: page.next_cursor } }),
      }, new Date(now));
      this.settled(store);
      return { kind: "sweep", chatId, waitMs: REQUEST_SPACING_MS, outcome: applied ? "stored" : "switched_off" };
    } catch (error) {
      /* A refused continuation restarts the re-read rather than repeating it. */
      const restart = error instanceof ExternalRelayError && [400, 422].includes(error.status);
      return { kind: "sweep", chatId, ...this.refused(store, chatId, error, now, restart ? { sweep: null } : {}) };
    }
  }

  /** A request that came back clears the rate-limit strikes. */
  private settled(store: TelegramBotStore): void {
    const pacing = store.groupIntakePacing();
    if (pacing.strikes) store.setGroupIntakePacing({ ...pacing, strikes: 0 });
  }

  private refused(store: TelegramBotStore, chatId: string, error: unknown, now: number, patch: Partial<GroupIntakeState>): { waitMs: number; outcome: string } {
    const reason = ownerHistoryReason(error, "messages");
    if (reason === "rate_limited") {
      /* The pairing's window is shared: every group waits, at least Retry-After, longer on repeats. */
      const pacing = store.groupIntakePacing();
      const strikes = pacing.strikes + 1;
      const retryAfter = error instanceof ExternalRelayError && error.retryAfterSeconds ? error.retryAfterSeconds : 60;
      const seconds = Math.min(MAX_RATE_WAIT_S, Math.max(retryAfter, 60 * 2 ** (strikes - 1)));
      store.setGroupIntakePacing({ ...pacing, strikes, notBefore: now + seconds * 1000 });
      store.updateGroupIntake(chatId, { ...patch, reason });
      return { waitMs: seconds * 1000, outcome: reason };
    }
    const wait = OWNER_REFUSALS.has(reason) ? REFUSED_WAIT_MS : FAILED_WAIT_MS;
    store.updateGroupIntake(chatId, { ...patch, reason, notBefore: now + wait });
    return { waitMs: REQUEST_SPACING_MS, outcome: reason };
  }
}

/* ---- production wiring --------------------------------------------------- */

export function productionGroupIntakePorts(store: () => TelegramBotStore | null): GroupIntakePorts {
  return {
    store,
    destination: () => {
      if (!ownerHistoryProduction.switches().owner_tools) return null;
      const destination = ownerHistoryDestination(ownerHistoryProduction);
      return destination.reason ? null : { relay: destination.relay, targetId: destination.targetId };
    },
    read: (relay, targetId, chatId, query) => readOwnerGroupMessages(relay, targetId, chatId, query),
    now: Date.now,
  };
}

/**
 * Whether the pairing's owner is a member of the group, by the owner groups
 * Celestia lists for the pairing: the only groups whose history it serves.
 * Business chats and other people's private chats are never on that list.
 */
export async function ownerGroupMembership(chatId: string): Promise<"member" | "not_member" | "unavailable"> {
  if (!/^-[1-9][0-9]{0,18}$/.test(chatId)) return "not_member";
  if (!ownerHistoryProduction.switches().owner_tools) return "unavailable";
  const destination = ownerHistoryDestination(ownerHistoryProduction);
  if (destination.reason) return "unavailable";
  try {
    const listed = await readOwnerGroups(destination.relay, destination.targetId);
    return listed.groups.some((group) => String(group.chat_id) === chatId) ? "member" : "not_member";
  } catch {
    return "unavailable";
  }
}

type Controller = { abort: AbortController; wake: (() => void) | null; done: Promise<void> };
const controllerKey = Symbol.for("delegatus.telegram.groupIntake");
const shared = globalThis as typeof globalThis & { [controllerKey]?: Controller };

/** One loop per process, in the release that owns traffic. */
export function ensureGroupIntake(ports: GroupIntakePorts): void {
  if (shared[controllerKey] || isStagingMode()) return;
  const intake = new GroupIntake(ports);
  const controller: Controller = { abort: new AbortController(), wake: null, done: Promise.resolve() };
  const { signal } = controller.abort;
  controller.done = (async () => {
    while (!signal.aborted) {
      let wait = IDLE_MS;
      try { wait = (await withViewerOperation("telegram.group-intake", () => intake.step())).waitMs; }
      catch (error) { console.warn("[telegram group-intake] pass deferred", error instanceof Error ? error.name : "unknown"); }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, Math.max(REQUEST_SPACING_MS, Math.min(IDLE_MS, wait)));
        timer.unref?.();
        function done() { clearTimeout(timer); signal.removeEventListener("abort", done); controller.wake = null; resolve(); }
        controller.wake = done;
        signal.addEventListener("abort", done, { once: true });
      });
    }
  })();
  shared[controllerKey] = controller;
}

/** After the operator switches a group: read without waiting out the idle minute. */
export function wakeGroupIntake(): void {
  shared[controllerKey]?.wake?.();
}

export async function stopGroupIntake(): Promise<void> {
  const controller = shared[controllerKey];
  if (!controller) return;
  delete shared[controllerKey];
  controller.abort.abort();
  await controller.done;
}
