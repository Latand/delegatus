import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AccountContext } from "@/lib/accounts/contracts";
import { HostedCloudError, HostedRateLimit, HostedSessionGone } from "./cloudHostedErrors";
import type { CloudStageClient, CloudTranscriptInput } from "./cloudStage";
import { createCloudTranscriptAccess } from "./cloudTranscript";
import { cloudTranscriptCollectionSettled, freshCollectorState, scheduleCloudTranscriptCollection } from "./cloudTranscriptCollector";
import { createCloudTranscriptStore } from "./cloudTranscriptStore";
import type { Pipeline } from "./types";

/* The collector over a scripted session, on a clock the case holds: what it reads,
 * when, how often, and when it stops. That it survives a killed process is shown
 * in cloudTranscriptRestart.test.ts. */

const MINUTE = 60_000, HOUR = 60 * MINUTE, NOW = Date.UTC(2026, 10, 10);
const account: AccountContext = { engine: "claude", accountId: "account-a", kind: "managed", home: "home-a", transcriptRoot: "home-a", env: { NODE_ENV: "test" } };
const at = (ago: number) => new Date(NOW - ago).toISOString();
function lane(id: string, cloud: Record<string, unknown> = {}, attempt: Record<string, unknown> = {}, over: Record<string, unknown> = {}): Pipeline {
  return { id, project: "p", stages: [{ id: "build", kind: "run", runtime: "claude-cloud", effectiveRole: { model: "m" } }], closedAt: null, ...over, runs: [{ stageId: "build", attempts: [{ n: 1, state: "passed", startedAt: at(HOUR), completedAt: at(10 * MINUTE),
    effectiveRole: { model: "m" }, definition: { runtime: "claude-cloud" }, ...attempt, cloud: { phase: "completed", environmentId: "e", branch: "b", headSha: "a".repeat(40), taskId: `cse_${id}`, taskUrl: "https://example.com/t", thread: { threadId: `cse_${id}`, turnId: "turn" },
      accountId: "account-a", environmentPrincipal: "f".repeat(64), claudeSubmission: { nonce: "n", login: "l" }, polls: 3, nextPollAt: at(0), model: null, ...cloud } }] }] } as unknown as Pipeline;
}
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-collect-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function collector(first: Pipeline[], options: { attemptBytes?: number } = {}) {
  const f = { rows: first as readonly Pipeline[], clock: NOW, last: 1_200, words: "", down: null as (() => Error) | null, owns: true, reads: [] as { task: string; before: string | null; limit: number; at: number }[], slept: [] as number[], during: null as (() => void) | null };
  const now = () => f.clock, limits = { attemptBytes: options.attemptBytes ?? 32 * 1024 * 1024, trimTo: 0.8, totalBytes: 1e9, maxAgeMs: 1e12, memoryBytes: 1e8 };
  const store = createCloudTranscriptStore({ directory: () => path.join(root, "cloud-conversations"), owns: () => f.owns, now, limits });
  const access = createCloudTranscriptAccess({ pipeline: id => f.rows.find(row => row.id === id) ?? null, account: () => account, now, store, client: () => ({ readTranscript: async (input: CloudTranscriptInput) => {
    f.reads.push({ task: input.taskId, before: input.before, limit: input.limit, at: f.clock });
    f.during?.();
    if (f.down) throw f.down();
    const end = input.before === null ? f.last : Number(input.before.slice(1)), begin = Math.max(1, end - input.limit + 1);
    return { entries: Array.from({ length: Math.max(0, end - begin + 1) }, (_, index) => ({ id: String(end - index), at: null, payload: { type: "assistant", message: { content: [{ type: "text", text: `step ${end - index}${f.words}` }] } } })), before: begin > 1 ? `c${begin - 1}` : null, scrub: (value: string) => value, who: "a".repeat(64) };
  } }) as unknown as CloudStageClient });
  const state = freshCollectorState();
  let looked = 0;
  return Object.assign(f, { access, store,
    looked: () => looked,
    /** One controller cycle, waited out. */
    cycle: async (over: Record<string, unknown> = {}) => {
      scheduleCloudTranscriptCollection({ loadPipelines: () => { looked++; return f.rows; }, access, owns: () => f.owns, now, sleep: async (ms: number) => { if (ms > 0) f.slept.push(ms); f.clock += ms; }, ...over }, state);
      await cloudTranscriptCollectionSettled(state);
    },
    /** A cycle that comes while a walk is under way: the lanes are looked through and nothing is started. */
    glance: () => scheduleCloudTranscriptCollection({ loadPipelines: () => f.rows, access, owns: () => f.owns, now, sleep: async () => {} }, state),
    whole: async (id: string) => {
      const row = f.rows.find(item => item.id === id)!, kept = await store.load({ pipeline: id, stage: "build", attempt: 1, task: row.runs[0]!.attempts[0]!.cloud!.taskId!, thread: `cse_${id}`, turn: "turn" });
      return kept && { steps: kept.steps.length, unread: kept.steps.filter(step => step.edge === "unread").length, collected: kept.collected };
    } });
}

test("a finished attempt is read once from its newest step to its start, 500 steps at a time and five seconds apart", async () => {
  const c = collector([lane("one")]);
  const record = JSON.stringify(c.rows);
  await c.cycle();
  expect(c.reads.map(({ before, limit }) => ({ before, limit }))).toEqual([{ before: null, limit: 500 }, { before: "c700", limit: 500 }, { before: "c200", limit: 500 }]);
  expect(c.reads.slice(1).map((read, index) => read.at - c.reads[index]!.at)).toEqual([5_000, 5_000]);
  expect(await c.whole("one")).toEqual({ steps: 1_200, unread: 0, collected: { at: c.clock, polls: 3, end: "known", steps: 1_200 } });
  // Nothing of it is written to the lane, and the next cycles ask for nothing.
  expect(JSON.stringify(c.rows)).toBe(record);
  for (let times = 0; times < 5; times++) { c.clock += HOUR; await c.cycle(); }
  c.rows = [structuredClone(c.rows[0]!)];
  await c.cycle();
  expect(c.reads).toHaveLength(3);
});

test.each([
  ["a turn that still runs", lane("x", { phase: "polling" }, { state: "running", completedAt: null }), 0, 0],
  ["one that ended a moment ago, a minute later", lane("x", {}, { completedAt: at(1_000) }), 0, 3],
  ["one that ended more than a week ago", lane("x", {}, { completedAt: at(8 * 24 * HOUR) }), 0, 0],
  ["a closed lane whose turn was still watched", lane("x", { phase: "polling" }, { completedAt: null }, { closedAt: at(HOUR) }), 3, 3],
  ["a failed turn", lane("x", { phase: "failed", failureConfirmed: true }, { state: "failed" }), 3, 3],
  ["a stage that moved to this machine", lane("x", { fallback: { at: at(0), reason: "r" } }), 0, 0],
  ["an attempt without a session", lane("x", { thread: undefined }), 0, 0],
] as const)("what is due: %s", async (_name, row, now, later) => {
  const c = collector([row]);
  await c.cycle();
  expect(c.reads).toHaveLength(now);
  c.clock = NOW + 61_000;
  await c.cycle();
  expect(c.reads).toHaveLength(later);
});

test("a resumed turn is collected again once it ends, and an end that was unknown is asked about when it becomes known", async () => {
  const c = collector([lane("one", { phase: "failed" }, { state: "failed" })]);
  await c.cycle();
  expect((await c.whole("one"))!.collected).toMatchObject({ polls: 3, end: "open" });
  c.rows = [lane("one", { phase: "failed" }, { state: "failed" })]; await c.cycle();
  expect(c.reads).toHaveLength(3);
  c.rows = [lane("one", { phase: "polling", polls: 4 }, { state: "running", completedAt: null })]; await c.cycle();
  expect(c.reads).toHaveLength(3);
  c.last = 1_210;
  c.rows = [lane("one", { phase: "completed", polls: 5 })]; c.clock += 2 * MINUTE; await c.cycle();
  expect(await c.whole("one")).toMatchObject({ steps: 1_210, unread: 0, collected: { polls: 5, end: "known" } });
  expect(c.reads).toHaveLength(6);
});

test("a turn resumed in the middle of a walk ends the walk without a mark", async () => {
  const c = collector([lane("one")]);
  c.during = () => { if (c.reads.length === 2) c.rows = [lane("one", { phase: "polling" }, { state: "running", completedAt: null })]; };
  await c.cycle();
  expect(c.reads).toHaveLength(2);
  expect((await c.whole("one"))!.collected).toBeNull();
});

test("failures wait 1, 5, 15 and 60 minutes and then hourly for a day, and are counted here only", async () => {
  const c = collector([lane("one")]);
  c.down = () => new HostedCloudError("x", "unavailable");
  for (let minute = 0; minute < 30 * 60; minute++) { await c.cycle(); c.clock += MINUTE; }
  const waits = c.reads.slice(1).map((read, index) => Math.round((read.at - c.reads[index]!.at) / MINUTE));
  expect(waits.slice(0, 6)).toEqual([1, 5, 15, 60, 60, 60]);
  expect(c.reads.at(-1)!.at - c.reads[0]!.at).toBeLessThanOrEqual(25 * HOUR);
  expect(c.reads.length).toBeLessThan(30);
});

test("a slow-down is waited out whole, for the account's other attempts too, and a session that is gone is left alone", async () => {
  const c = collector([lane("one"), lane("two")]);
  c.down = () => new HostedRateLimit("x", "unavailable", 2 * HOUR);
  await c.cycle();
  expect(c.reads).toHaveLength(1);
  for (let half = 0; half < 3; half++) { c.clock += 30 * MINUTE; await c.cycle(); }
  expect(c.reads).toHaveLength(1);
  c.down = () => new HostedSessionGone("x", "invalid");
  c.clock += 31 * MINUTE; await c.cycle();
  expect(c.reads.map(read => read.task)).toEqual(["cse_one", "cse_one", "cse_two"]);
  c.clock += 24 * HOUR; await c.cycle();
  expect(c.reads).toHaveLength(3);
});

test("no walk is longer than forty reads and no attempt gets more than sixty in one process", async () => {
  const c = collector([lane("one")]);
  c.last = 25_000;
  await c.cycle();
  expect([c.reads.length, (await c.whole("one"))!.collected]).toEqual([40, expect.objectContaining({ cut: true, steps: 20_000 })]);
  c.rows = [lane("one", { polls: 9 })]; c.clock += HOUR; await c.cycle();
  expect(c.reads).toHaveLength(60);
  c.rows = [lane("one", { polls: 10 })]; c.clock += HOUR; await c.cycle();
  expect(c.reads).toHaveLength(60);
});

test("an attempt past its limit keeps its newest steps and says that the earliest are not there", async () => {
  const c = collector([lane("one")], { attemptBytes: 400_000 });
  c.words = " and more words".repeat(30);
  await c.cycle();
  const kept = (await c.whole("one"))!;
  expect(kept.collected).toMatchObject({ cut: true });
  expect([kept.steps, kept.unread, c.reads.length]).toEqual([500, 1, 2]);
});

test("while a window reads the collector waits, and a Viewer that no longer owns traffic reads nothing", async () => {
  const c = collector([lane("one")]);
  let reading = 3;
  await c.cycle({ access: { ...c.access, windowsReading: () => reading-- > 0 } });
  expect(c.slept.slice(0, 3)).toEqual([1_000, 1_000, 1_000]);
  expect(c.reads).toHaveLength(3);
  const busy = collector([lane("two")]);
  await busy.cycle({ access: { ...busy.access, windowsReading: () => true } });
  expect(busy.reads).toHaveLength(0);
  const other = collector([lane("three")]);
  other.owns = false; await other.cycle();
  expect([other.reads.length, other.looked()]).toEqual([0, 0]);
  // It is taken over between two pages: the walk stops there.
  other.owns = true; other.during = () => { other.owns = false; };
  await other.cycle();
  expect(other.reads).toHaveLength(1);
});

test("a turn that failed before its first step keeps the input of the turns before it", async () => {
  const c = collector([lane("one", { phase: "failed", failureConfirmed: true }, { state: "failed" })]);
  const { access } = c, pages = [{ steps: [] as string[], before: "c2" as string | null }, { steps: ["1", "2"], before: null }];
  const read = createCloudTranscriptAccess({ pipeline: id => c.rows.find(row => row.id === id) ?? null, account: () => account, now: () => c.clock, store: c.store, client: () => ({ readTranscript: async (input: CloudTranscriptInput) => {
    const page = pages[input.before === null ? 0 : 1]!;
    return { entries: [...page.steps].reverse().map(id => ({ id, at: null, payload: { type: "assistant", message: { content: [{ type: "text", text: id }] } } })), before: page.before, scrub: (value: string) => value, who: "a".repeat(64) };
  } }) as unknown as CloudStageClient });
  await c.cycle({ access: { ...access, page: read.page } });
  expect(await c.whole("one")).toMatchObject({ steps: 2, unread: 0, collected: { end: "known" } });
});

/** The same attempt in a lane whose next stage was polled: another object, another record of the lane, the same cloud record. */
const polled = (row: Pipeline, tick: number): Pipeline => ({ ...structuredClone(row), stages: [...row.stages, { id: `next-${tick}` }] }) as unknown as Pipeline;

test.each([["a provider that is down for 90 minutes", () => new HostedCloudError("x", "unavailable")], ["a session that is gone", () => new HostedSessionGone("x", "invalid")]] as const)(
  "a lane that goes on asks no more often than a quiet one: %s", async (_name, error) => {
  const run = async (active: boolean) => {
    fs.rmSync(path.join(root, "cloud-conversations"), { recursive: true, force: true });
    const c = collector([lane("one"), lane("two", {}, { completedAt: at(20 * MINUTE) })]);
    c.down = error;
    // The lane changes between the cycles and while a read is under way.
    let tick = 0;
    const change = () => { if (active) c.rows = c.rows.map(row => polled(row, ++tick)); };
    c.during = () => { change(); c.glance(); };
    for (let half = 0; half < 180; half++) { change(); await c.cycle(); c.clock += MINUTE / 2; }
    const failing = c.reads.filter(read => read.task === "cse_one").length;
    c.down = null;
    for (let half = 0; half < 240; half++) { change(); await c.cycle(); c.clock += MINUTE / 2; }
    return { failing, all: c.reads.length, collected: (await c.whole("one"))?.collected?.end ?? null };
  };
  const quiet = await run(false);
  expect(await run(true)).toEqual(quiet);
  expect(quiet).toMatchObject(_name === "a session that is gone" ? { failing: 1, collected: null } : { failing: 5, collected: "known" });
}, 30_000);

test("an attempt left alone is asked about again once its own record changes", async () => {
  const c = collector([lane("one")]);
  c.down = () => new HostedSessionGone("x", "invalid");
  await c.cycle();
  c.down = null; c.clock += HOUR;
  c.rows = [polled(c.rows[0]!, 1)]; await c.cycle();
  expect(c.reads).toHaveLength(1);
  c.rows = [lane("one", { polls: 4 })]; await c.cycle();
  expect((await c.whole("one"))!.collected).toMatchObject({ polls: 4, end: "known" });
});

test("a collection cut short vouches only for what it read again: older kept steps of a Codex turn are asked for once more", async () => {
  const codex: AccountContext = { ...account, engine: "codex" }, runtime = "codex-cloud";
  const f = { rows: [lane("one", { phase: "polling" }, { state: "running", completedAt: null, definition: { runtime } })], omitted: [15], down: false };
  /** A Viewer of its own over the same files: nothing in memory is handed on. */
  const viewer = () => {
    const store = createCloudTranscriptStore({ directory: () => path.join(root, "cloud-conversations"), owns: () => true, now: () => NOW, limits: { attemptBytes: 60_000, trimTo: 0.8, totalBytes: 1e9, maxAgeMs: 1e12, memoryBytes: 1e8 } });
    const access = createCloudTranscriptAccess({ pipeline: () => f.rows[0]!, account: () => codex, now: () => NOW, store, client: () => ({ signedIn: async () => ({ state: "somebody", who: "a".repeat(64) }), readTranscript: async (input: CloudTranscriptInput) => {
      if (f.down) throw new HostedCloudError("x", "unavailable");
      const listed = Array.from({ length: 60 }, (_, index) => index + 1).filter(n => !f.omitted.includes(n)), end = input.before === null ? listed.length : Number(input.before), page = listed.slice(Math.max(0, end - 20), end);
      // Listed only at the end, and too large for what is left of the attempt's limit.
      return { entries: page.reverse().map(n => ({ id: String(n), at: null, payload: { type: "agentMessage", id: String(n), text: n === 15 ? "late ".repeat(12_000) : `step ${n}` } })), before: end > 20 ? String(end - 20) : null, scrub: (value: string) => value, who: "a".repeat(64) };
    } }) as unknown as CloudStageClient });
    const page = (before: string | null) => access.read({ pipelineId: "one", stageId: "build", attempt: 1, before, limit: 100, signal: new AbortController().signal, ...(before === null ? { first: true } : {}) });
    return { access, store, page };
  };
  const ids = (steps: { id: string }[]) => steps.map(({ id }) => Number(id)), upTo = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
  const first = viewer();
  for (let before: string | null = null; ;) { const page = await first.page(before); before = page.before; if (before === null) break; }
  f.rows = [lane("one", {}, { definition: { runtime } })]; f.omitted = [];
  const state = freshCollectorState();
  scheduleCloudTranscriptCollection({ loadPipelines: () => f.rows, access: first.access, owns: () => true, now: () => NOW, sleep: async () => {} }, state);
  await cloudTranscriptCollectionSettled(state);
  for (const down of [true, false]) {
    f.down = down;
    const second = viewer(), opened = await second.page(null);
    expect([ids(opened.steps), opened.stored]).toEqual([upTo(16, 60).filter(n => n >= ids(opened.steps)[0]!), { at: NOW, whole: true }]);
    expect(ids(opened.steps)[0]).toBeGreaterThan(15);
    const back = await second.page(opened.before!);
    // The provider gives the step that was missing; without it the page does not pass for whole.
    if (down) expect([ids(back.steps).includes(15), ids(back.steps)[0], back.stored]).toEqual([false, 1, { at: NOW }]);
    else expect([ids(back.steps).includes(15), back.stored]).toEqual([true, undefined]);
  }
});
