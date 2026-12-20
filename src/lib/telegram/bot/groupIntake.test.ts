import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ExternalRelayError } from "@/lib/externalRelay/client";
import { readOwnerGroupMessages, type OwnerHistoryQuery } from "@/lib/externalRelay/ownerHistory";
import { destinationRelay } from "@/lib/externalRelay/ownerDestination.fixture";
import type { OwnerHistoryPage } from "@/lib/externalRelay/protocol";
import { startTestRelay } from "@/lib/externalRelay/testRelay";

import { GroupIntake, REQUEST_SPACING_MS, SWEEP_BUDGET, SWEEP_EVERY_MS, TAIL_EVERY_MS, type GroupIntakePorts, type GroupIntakeStep } from "./groupIntake";
import { GROUP_INTAKE_RETIRED, TelegramBotStore } from "./store";

const CHAT = "-1001234567890";
const START = Date.parse("2026-12-16T07:00:00Z");
type Wire = OwnerHistoryPage["messages"][number];

let dir: string;
let file: string;
let store: TelegramBotStore;
let now: number;
let reads: OwnerHistoryQuery[];
let answer: (query: OwnerHistoryQuery) => Promise<OwnerHistoryPage> | OwnerHistoryPage;

const wire = (id: number, at: string, text: string, extra: Partial<Wire> = {}): Wire => ({
  message_id: id, sent_at: at, edited_at: null, author: { user_id: 500 + id, name: `Member ${id}`, username: null },
  from_assistant: false, thread_id: null, reply_to_message_id: null, text, media: null, truncated: false, ...extra,
});
const page = (messages: Wire[], next: string | null = null): OwnerHistoryPage => ({
  chat_id: Number(CHAT), title: "Example group", timezone: "UTC", start: "2026-12-15T07:00:00Z", end: "2026-12-16T07:00:00Z",
  oldest_stored_at: null, messages, next_cursor: next,
});
const relay = destinationRelay();
const ports = (): GroupIntakePorts => ({
  store: () => store,
  destination: () => ({ relay, targetId: "first" }),
  read: async (_relay, _target, chatId, query) => { expect(chatId).toBe(CHAT); reads.push(query); return answer(query); },
  now: () => now,
});
const rows = () => store.messagesPage(CHAT, { limit: 100, maxChars: 4096 }).messages
  .map(({ messageId, direction, text, editedAt, replyToMessageId }) => ({ messageId, direction, text, editedAt, replyToMessageId }))
  .sort((a, b) => a.messageId - b.messageId);
/** Runs steps, moving the frozen clock by each step's own wait. */
async function run(intake: GroupIntake, steps: number): Promise<GroupIntakeStep[]> {
  const taken: GroupIntakeStep[] = [];
  for (let i = 0; i < steps; i++) {
    const step = await intake.step();
    taken.push(step);
    now += step.waitMs;
  }
  return taken;
}
function reopen() {
  store.close();
  store = new TelegramBotStore(file);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "group-intake-"));
  file = path.join(dir, "bot.sqlite");
  store = new TelegramBotStore(file);
  store.recordLookedUpChat({ id: Number(CHAT), type: "supergroup", title: "Example group" }, null, new Date(START));
  now = START;
  reads = [];
  answer = () => page([]);
});
afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a group whose switch is off, or was never switched on, is never read", async () => {
  const intake = new GroupIntake(ports());
  expect((await intake.step()).kind).toBe("idle");
  store.setGroupIntakeEnabled(CHAT, true);
  store.setGroupIntakeEnabled(CHAT, false);
  const steps = await run(intake, 5);
  expect(steps.every((step) => step.kind === "idle")).toBe(true);
  expect(reads).toEqual([]);
  expect(rows()).toEqual([]);
});

test("a store from before the switch was retired opens with every group switched off, once, keeping what was stored", async () => {
  const OTHER = "-1009876543210";
  store.recordLookedUpChat({ id: Number(OTHER), type: "supergroup", title: "Second group" }, null, new Date(START));
  store.setGroupIntakeEnabled(CHAT, true);
  answer = () => page([wire(40, "2026-12-16T06:00:00Z", "Synthetic text forty")]);
  await run(new GroupIntake(ports()), 1);
  expect(store.groupIntake(CHAT)).toMatchObject({ enabled: true, cursor: 40 });
  store.setGroupIntakeEnabled(OTHER, false);
  store.setGroupIntakePacing({ notBefore: 0, strikes: 0, sweepRequests: [], lastRequestAt: START });
  /* What an older release left: no marker, a group still on. */
  store.close();
  const raw = new Database(file);
  raw.query("DELETE FROM settings WHERE key = ?1").run(GROUP_INTAKE_RETIRED);
  const pacingBefore = raw.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?1").get("group_intake_pacing")!.value;
  raw.close();
  store = new TelegramBotStore(file);
  expect(store.groupIntake(CHAT)).toMatchObject({ enabled: false, cursor: 40, sweep: null });
  expect(store.groupIntake(OTHER)).toMatchObject({ enabled: false });
  expect(rows()).toEqual([{ messageId: 40, direction: "in", text: "Synthetic text forty", editedAt: null, replyToMessageId: null }]);
  const check = new Database(file, { readonly: true });
  expect(check.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?1").get("group_intake_pacing")!.value).toBe(pacingBefore);
  check.close();
  reads = [];
  const steps = await run(new GroupIntake(ports()), 3);
  expect(steps.every((step) => step.kind === "idle")).toBe(true);
  expect(reads).toEqual([]);
  /* Once: a later open leaves the switch where the store has it. */
  store.setGroupIntakeEnabled(CHAT, true);
  reopen();
  expect(store.groupIntake(CHAT)?.enabled).toBe(true);
});

test("a page that comes back after the switch went off stores nothing", async () => {
  store.setGroupIntakeEnabled(CHAT, true);
  answer = () => { store.setGroupIntakeEnabled(CHAT, false); return page([wire(10, "2026-12-16T06:00:00Z", "Synthetic text ten")]); };
  const step = await new GroupIntake(ports()).step();
  expect(step).toMatchObject({ kind: "sweep", outcome: "switched_off" });
  expect(rows()).toEqual([]);
  expect(store.groupIntake(CHAT)).toMatchObject({ enabled: false, cursor: null });
});

test("the first read covers the last 24 hours page by page, then the tail reads after the cursor once a minute", async () => {
  store.setGroupIntakeEnabled(CHAT, true);
  answer = (query) => query.cursor === undefined
    ? page([wire(10, "2026-12-16T05:00:00Z", "Synthetic text ten"), wire(11, "2026-12-16T05:01:00Z", "Synthetic text eleven", { reply_to_message_id: 10 })], "h1.second")
    : page([wire(12, "2026-12-16T06:30:00Z", "Synthetic text twelve")]);
  const intake = new GroupIntake(ports());
  await run(intake, 2);
  expect(reads).toEqual([
    { tz: "UTC", order: "oldest-first", limit: 100, since: "2026-12-15T07:00:00.000Z" },
    { tz: "UTC", order: "oldest-first", limit: 100, since: "2026-12-15T07:00:00.000Z", cursor: "h1.second" },
  ]);
  expect(rows()).toEqual([
    { messageId: 10, direction: "in", text: "Synthetic text ten", editedAt: null, replyToMessageId: null },
    { messageId: 11, direction: "in", text: "Synthetic text eleven", editedAt: null, replyToMessageId: 10 },
    { messageId: 12, direction: "in", text: "Synthetic text twelve", editedAt: null, replyToMessageId: null },
  ]);
  expect(store.groupIntake(CHAT)).toMatchObject({ cursor: 12, sweep: null, sweptAt: START + REQUEST_SPACING_MS });
  answer = () => page([wire(13, "2026-12-16T07:00:30Z", "Synthetic reply", { reply_to_message_id: 12 })]);
  reads = [];
  const tail = await run(intake, 1);
  expect(tail[0]).toMatchObject({ kind: "tail", outcome: "stored" });
  expect(reads).toEqual([{ tz: "UTC", order: "oldest-first", limit: 100, sinceMessageId: 12 }]);
  expect(rows().at(-1)).toEqual({ messageId: 13, direction: "in", text: "Synthetic reply", editedAt: null, replyToMessageId: 12 });
  const next = await intake.step();
  expect(next.kind).toBe("idle");
  expect(next.waitMs).toBeGreaterThanOrEqual(TAIL_EVERY_MS - 2 * REQUEST_SPACING_MS);
  expect(reads).toHaveLength(1);
});

test("the cursor and the tail's minute survive a restart of the store and the reader", async () => {
  store.setGroupIntakeEnabled(CHAT, true);
  answer = () => page([wire(40, "2026-12-16T06:00:00Z", "Synthetic text forty")]);
  await run(new GroupIntake(ports()), 1);
  expect(store.groupIntake(CHAT)?.cursor).toBe(40);
  now = START + TAIL_EVERY_MS + 5_000;
  answer = () => page([wire(41, "2026-12-16T07:01:00Z", "Synthetic text forty-one")]);
  await run(new GroupIntake(ports()), 1);
  reopen();
  reads = [];
  const restarted = new GroupIntake(ports());
  /* Inside the minute after the last tail, a fresh reader still waits. */
  now += 10_000;
  expect((await restarted.step()).kind).toBe("idle");
  expect(reads).toEqual([]);
  now += TAIL_EVERY_MS;
  answer = () => page([wire(42, "2026-12-16T07:02:00Z", "Synthetic text forty-two")]);
  await restarted.step();
  expect(reads).toEqual([{ tz: "UTC", order: "oldest-first", limit: 100, sinceMessageId: 41 }]);
  expect(rows().map((row) => row.messageId)).toEqual([40, 41, 42]);
  expect(store.groupIntake(CHAT)?.cursor).toBe(42);
});

test("an edit inside the 24 hour window updates the stored text and edit time", async () => {
  store.setGroupIntakeEnabled(CHAT, true);
  answer = () => page([wire(20, "2026-12-16T06:00:00Z", "Synthetic original"), wire(21, "2026-12-16T06:05:00Z", "Synthetic unchanged")]);
  const intake = new GroupIntake(ports());
  await run(intake, 1);
  now = START + SWEEP_EVERY_MS + 1_000;
  answer = (query) => query.since !== undefined
    ? page([wire(20, "2026-12-16T06:00:00Z", "Synthetic corrected", { edited_at: "2026-12-16T07:09:00Z" }), wire(21, "2026-12-16T06:05:00Z", "Synthetic unchanged")])
    : page([]);
  reads = [];
  const steps = await run(intake, 3);
  expect(steps.map((step) => step.kind)).toContain("sweep");
  const sweepAt = START + SWEEP_EVERY_MS + 1_000 + REQUEST_SPACING_MS;
  expect(reads.filter((query) => query.since !== undefined)).toEqual([{ tz: "UTC", order: "oldest-first", limit: 100, since: new Date(sweepAt - 24 * 3_600_000).toISOString() }]);
  expect(rows()).toEqual([
    { messageId: 20, direction: "in", text: "Synthetic corrected", editedAt: "2026-12-16T07:09:00.000Z", replyToMessageId: null },
    { messageId: 21, direction: "in", text: "Synthetic unchanged", editedAt: null, replyToMessageId: null },
  ]);
});

test("a message this installation already stored as sent is not duplicated or rewritten", async () => {
  store.completeSend({ callerKey: "conversation-a", clientRequestId: "send-1", chatId: CHAT, conversationId: "conversation-a",
    sent: [{ messageId: 30, date: Math.floor(Date.parse("2026-12-16T06:00:00Z") / 1000), text: "Synthetic agent post", replyToMessageId: null, topicId: null }],
    now: new Date(START) });
  store.setGroupIntakeEnabled(CHAT, true);
  answer = () => page([
    wire(30, "2026-12-16T06:00:00Z", "Synthetic agent post as Celestia saw it", { from_assistant: true, edited_at: "2026-12-16T06:10:00Z" }),
    wire(31, "2026-12-16T06:01:00Z", "Synthetic customer reply", { reply_to_message_id: 30 }),
  ]);
  await run(new GroupIntake(ports()), 1);
  expect(rows()).toEqual([
    { messageId: 30, direction: "out", text: "Synthetic agent post", editedAt: null, replyToMessageId: null },
    { messageId: 31, direction: "in", text: "Synthetic customer reply", editedAt: null, replyToMessageId: 30 },
  ]);
  expect(store.messagesPage(CHAT, { limit: 100, maxChars: 4096 }).messages).toHaveLength(2);
});

test("a 429 stops every read for at least its Retry-After, longer on a repeat, and the wait survives a restart", async () => {
  store.setGroupIntakeEnabled(CHAT, true);
  answer = () => { throw new ExternalRelayError("rate_limited", 429, 45); };
  const first = await new GroupIntake(ports()).step();
  expect(first).toMatchObject({ kind: "sweep", outcome: "rate_limited", waitMs: 60_000 });
  reopen();
  const restarted = new GroupIntake(ports());
  now += 59_000;
  expect((await restarted.step())).toEqual({ kind: "backoff", waitMs: 1_000 });
  expect(reads).toHaveLength(1);
  now += 1_000;
  const second = await restarted.step();
  expect(second).toMatchObject({ kind: "sweep", outcome: "rate_limited", waitMs: 120_000 });
  expect(reads).toHaveLength(2);
  answer = () => { throw new ExternalRelayError("rate_limited", 429, 300); };
  now += 120_000;
  expect(await restarted.step()).toMatchObject({ outcome: "rate_limited", waitMs: 300_000 });
  now += 300_000;
  answer = () => page([wire(50, "2026-12-16T07:00:00Z", "Synthetic after the wait")]);
  expect(await restarted.step()).toMatchObject({ kind: "sweep", outcome: "stored" });
  expect(store.groupIntakePacing().strikes).toBe(0);
});

test("re-read pages start a second apart and stay within the per-minute budget", async () => {
  store.setGroupIntakeEnabled(CHAT, true);
  let n = 0;
  answer = () => page([wire(++n, "2026-12-16T06:00:00Z", `Synthetic page ${n}`)], `h1.p${n}`);
  const starts: number[] = [];
  const intake = new GroupIntake({ ...ports(), read: async (...args) => { starts.push(now); return ports().read(...args); } });
  while (now - START < 3 * 60_000) now += (await intake.step()).waitMs;
  /* The first re-read never finishes here, so every request is one of its pages. */
  expect(reads.every((query) => query.since !== undefined)).toBe(true);
  for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(REQUEST_SPACING_MS);
  for (const at of starts) expect(starts.filter((other) => other >= at && other < at + 60_000).length).toBeLessThanOrEqual(SWEEP_BUDGET);
  expect(starts.length).toBeGreaterThanOrEqual(2 * SWEEP_BUDGET);
});

test("an owner-side refusal is retried ten minutes later and logs no content or chat id", async () => {
  store.setGroupIntakeEnabled(CHAT, true);
  const logged: string[] = [];
  const originals = { warn: console.warn, log: console.log, error: console.error, info: console.info };
  for (const name of ["warn", "log", "error", "info"] as const) console[name] = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  const double = await startTestRelay(() => ({ status: 404, body: { error: { code: "not_in_owner_chat", message: "not in owner chat" } } }));
  try {
    const live = { ...relay, api_base: `${double.origin}/v1` };
    const intake = new GroupIntake({ ...ports(), destination: () => ({ relay: live, targetId: "first" }),
      read: (r, t, c, q) => readOwnerGroupMessages(r, t, c, q) });
    expect(await intake.step()).toMatchObject({ kind: "sweep", outcome: "not_in_owner_chat" });
    expect(store.groupIntake(CHAT)).toMatchObject({ enabled: true, reason: "not_in_owner_chat", notBefore: now + 10 * 60_000 });
    now += 9 * 60_000;
    expect((await intake.step()).kind).toBe("idle");
  } finally {
    Object.assign(console, originals);
    await double.close();
  }
  expect(logged.join("\n")).not.toContain(CHAT);
  expect(logged.join("\n")).not.toContain("Synthetic");
});

test("the real client sends the tail and re-read filters and honours the relay's Retry-After", async () => {
  const seen: string[][][] = [];
  let limited = false;
  const double = await startTestRelay((req) => {
    const url = new URL(req.url!, "http://double.example");
    seen.push([...url.searchParams]);
    if (limited) return { status: 429, headers: { "Retry-After": "37" }, body: { error: { code: "rate_limited", message: "rate limited", retry_after_s: 37 } } };
    const cursor = url.searchParams.get("cursor");
    return { status: 200, body: page(cursor ? [wire(61, "2026-12-16T06:01:00Z", "Synthetic sixty-one", { edited_at: "2026-12-16T06:30:00Z" })]
      : [wire(60, "2026-12-16T06:00:00Z", "Synthetic sixty")], cursor ? null : "h1.next") };
  });
  try {
    store.setGroupIntakeEnabled(CHAT, true);
    const live = { ...relay, api_base: `${double.origin}/v1` };
    const intake = new GroupIntake({ ...ports(), destination: () => ({ relay: live, targetId: "first" }), read: (r, t, c, q) => readOwnerGroupMessages(r, t, c, q) });
    await run(intake, 2);
    now += TAIL_EVERY_MS;
    limited = true;
    const refused = await intake.step();
    expect(seen).toEqual([
      [["tz", "UTC"], ["limit", "100"], ["since", "2026-12-15T07:00:00.000Z"], ["order", "oldest-first"]],
      [["tz", "UTC"], ["cursor", "h1.next"], ["limit", "100"], ["since", "2026-12-15T07:00:00.000Z"], ["order", "oldest-first"]],
      [["tz", "UTC"], ["limit", "100"], ["since_message_id", "61"], ["order", "oldest-first"]],
    ]);
    expect(refused).toMatchObject({ kind: "tail", outcome: "rate_limited", waitMs: 60_000 });
    expect(rows()).toEqual([
      { messageId: 60, direction: "in", text: "Synthetic sixty", editedAt: null, replyToMessageId: null },
      { messageId: 61, direction: "in", text: "Synthetic sixty-one", editedAt: "2026-12-16T06:30:00.000Z", replyToMessageId: null },
    ]);
  } finally {
    await double.close();
  }
});
