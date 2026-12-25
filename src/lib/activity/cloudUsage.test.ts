import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BoardTask } from "@/lib/tasks/types";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { recordCloudSessionUsage, type CloudStageSession } from "./cloudUsage";
import { ActivityStore, activityStorePath, conversationDigest } from "./store";
import { readTaskLimitSpend, refreshTaskLimitSpend, type SpendDependencies } from "./taskLimitSpend";
import { activityTokensResponse } from "./tokenReport";
import { countsFromRow, DAY, HOUR, maintainUsage, SUM_TOKENS, usageMeta } from "./tokenStore";
import { cloudModelUsage } from "./tokenUsage";
import { USAGE_NOW, usageCounts } from "./tokenUsage.fixture";

let root: string;
const stateDirectory = process.env.LLV_STATE_DIR;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-usage-")); process.env.LLV_STATE_DIR = root; });
afterEach(() => {
  resetTeamStoreForTests();
  if (stateDirectory === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = stateDirectory;
  fs.rmSync(root, { recursive: true, force: true });
});

const session: CloudStageSession = {
  pipeline: { id: "pipeline-cloud", project: "repo-fixture", srcConversationId: null, taskIds: ["task-cloud"] },
  stageId: "review", role: "reviewer", accountId: "account-a", sessionId: "cse_fixture0001",
};
const AT = USAGE_NOW - 3 * HOUR;
/** The Agent SDK's `ModelUsage` field names; the figures are invented. */
const modelUsage = (n: number) => ({ inputTokens: 10 * n, outputTokens: 20 * n, thinkingTokens: 5 * n, cacheReadInputTokens: 80 * n, cacheCreationInputTokens: 10 * n,
  cacheCreationEphemeral5mInputTokens: 6 * n, cacheCreationEphemeral1hInputTokens: 4 * n, webSearchRequests: 0, costUSD: 0.01 * n, contextWindow: 200_000, maxOutputTokens: 32_000 });
const reading = (n: number, at = AT) => ({ at, models: cloudModelUsage({ "claude-opus-5-5": modelUsage(n) }) });
const record = (n: number, at = AT, now = USAGE_NOW) => recordCloudSessionUsage(session, reading(n, at), now);
/** A session's model is one request however large its figure grows. */
const counted = (n: number) => ({ ...usageCounts(n), requests: 1 });

function read<T>(work: (store: ActivityStore) => T): T {
  const store = ActivityStore.open();
  try { return work(store); } finally { store.close(); }
}
const rows = (table: string) => read(store => store.db.query<Record<string, unknown>, []>(`SELECT * FROM ${table}`).all());
const stored = (table: "usage_hours" | "usage_days") => read(store => countsFromRow(store.db.query<Parameters<typeof countsFromRow>[0], []>(`SELECT ${SUM_TOKENS} FROM ${table}`).get()!));
const maintain = (now: number) => read(store => store.transaction(() => maintainUsage(store.db, now, "Europe/Kyiv")));

test("a cloud session is filed once under its project, lane, stage, role, account and model", async () => {
  await record(1);
  expect(rows("usage_hours")).toEqual([expect.objectContaining({ hour: Math.floor(AT / HOUR), conversation: conversationDigest("claude-cloud:cse_fixture0001"),
    model: "claude-opus-5-5", tier: "standard", account: "claude:account-a", engine: "claude", project: "repo-fixture", role: "reviewer", member: "operator",
    pipeline: "pipeline-cloud", stage: "review" })]);
  expect(stored("usage_hours")).toEqual(counted(1));
  expect(stored("usage_days")).toEqual(counted(1));
});

async function inNewProcess(usage: number | ReturnType<typeof reading>, at = AT) {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "cloudUsage.child.ts"), JSON.stringify(session), JSON.stringify(typeof usage === "number" ? reading(usage, at) : usage), String(USAGE_NOW)],
    { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const errors = await new Response(child.stderr).text();
  expect(await child.exited, errors).toBe(0);
  expect(errors).not.toContain("was not recorded");
}

test("after a restart a repeated reading adds nothing and a later larger total replaces the figure", async () => {
  await inNewProcess(1);
  const version = read(store => usageMeta(store.db)!.version);
  await inNewProcess(1);
  expect(read(store => usageMeta(store.db)!.version)).toBe(version);
  expect(stored("usage_days")).toEqual(counted(1));
  await inNewProcess(3, AT + HOUR);
  expect(stored("usage_hours")).toEqual(counted(3));
  expect(stored("usage_days")).toEqual(counted(3));
  await inNewProcess(2, AT + 2 * HOUR);
  expect(stored("usage_days")).toEqual(counted(3));
  /* The figure stays one record, filed where it was first counted. */
  expect(rows("usage_hours")).toEqual([expect.objectContaining({ hour: Math.floor(AT / HOUR) })]);
}, 60_000);

test("redistributed input and cache counts keep the largest actual session total across restart", async () => {
  const total = async (input: number, cacheRead: number, hour: number) => {
    const usage = { inputTokens: input, outputTokens: 0, cacheReadInputTokens: cacheRead, cacheCreationInputTokens: 0 };
    await inNewProcess({ at: AT + hour * HOUR, models: cloudModelUsage({ "claude-opus-5-5": usage }) });
    const spend = await taskSpend();
    return { hours: stored("usage_hours"), days: stored("usage_days"), spend: spend?.[0]?.tokens };
  };
  const figure = (input: number, cacheRead: number) => {
    const counts = { ...usageCounts(0), input, cacheRead, requests: 1 };
    return { hours: counts, days: counts, spend: input + cacheRead };
  };
  expect(await total(100, 100, 0)).toEqual(figure(100, 100));
  expect(await total(50, 140, 1)).toEqual(figure(100, 100));
  expect(await total(60, 160, 2)).toEqual(figure(60, 160));
  expect(await total(60, 160, 3)).toEqual(figure(60, 160));
}, 60_000);

test("a correction stays with the member the figure was filed under", async () => {
  await record(1);
  read(store => store.db.exec("UPDATE usage_hours SET member='m_first'; UPDATE usage_days SET member='m_first'"));
  await recordCloudSessionUsage(session, { at: AT, models: [{ model: "claude-opus-5-5", counts: { ...usageCounts(1), input: 1, cacheRead: 200, requests: 1 } }] }, USAGE_NOW);
  for (const table of ["usage_hours", "usage_days"]) expect(rows(table)).toEqual([expect.objectContaining({ member: "m_first", input: 1, cache_read: 200 })]);
});

test("missing, zero and malformed model usage counts nothing, and a broken entry leaves a sound one alone", () => {
  const sound = modelUsage(1);
  const zero = Object.fromEntries(Object.keys(sound).map(key => [key, 0]));
  for (const value of [undefined, null, "totals", 12, [], {}, { "claude-opus-5-5": null }, { "claude-opus-5-5": {} }, { "claude-opus-5-5": zero },
    { "claude-opus-5-5": { ...sound, inputTokens: -1 } }, { "claude-opus-5-5": { ...sound, outputTokens: 1.5 } },
    { "claude-opus-5-5": { ...sound, cacheReadInputTokens: "80" } }, { "claude-opus-5-5": { ...sound, cacheCreationInputTokens: undefined } },
    { "claude-opus-5-5": { ...sound, thinkingTokens: Number.MAX_VALUE } }]) {
    expect(cloudModelUsage(value)).toEqual([]);
  }
  expect(cloudModelUsage({ "claude-haiku-5-5": { ...sound, inputTokens: -1 }, "claude-opus-5-5": sound }).map(row => row.model)).toEqual(["claude-opus-5-5"]);
});

test("optional fields may be absent, subsets stay inside their totals and the context suffix names one model", () => {
  const bare = { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 };
  expect(cloudModelUsage({ "claude-opus-5-5": bare, "claude-opus-5-5[1m]": bare })).toEqual([
    { model: "claude-opus-5-5", counts: { input: 2, output: 4, cacheRead: 6, cacheWrite: 8, cacheWrite1h: 0, reasoning: 0, requests: 1 } }]);
  expect(cloudModelUsage({ "claude-opus-5-5": { ...bare, cacheCreationEphemeral1hInputTokens: 9, thinkingTokens: 9 } })[0]!.counts)
    .toMatchObject({ cacheWrite1h: 4, reasoning: 2 });
});

function spendWorld(): SpendDependencies {
  const task: BoardTask = { id: "task-cloud", project: "repo-fixture", placement: "unplaced", text: "Fixture", status: "assigned",
    createdAt: new Date(USAGE_NOW - 2 * DAY).toISOString(), updatedAt: new Date(USAGE_NOW).toISOString(), assignments: [] };
  return { now: () => USAGE_NOW, tasks: ids => ids.has(task.id) ? [task] : [],
    source: () => ({ revision: () => 1, get: id => id === task.id ? task : null, keyRange: after => `t:${task.id}` > after ? [task] : [],
      changesAfter: () => ({ revision: 1, changeFloor: 0, entries: [] }), parse: json => JSON.parse(json) }),
    pipelineTasks: id => id === "pipeline-cloud" ? [task.id] : [],
    pipelineSource: () => ({ revision: () => 1, parse: json => JSON.parse(json), changesAfter: () => ({ revision: 1, changeFloor: 0, entries: [] }) }),
    observations: () => new Map(), labels: () => new Map(), history: () => ({ series: {} }) };
}

async function taskSpend() {
  const store = ActivityStore.open();
  try {
    for (let pass = 0; pass < 4; pass++) await refreshTaskLimitSpend(store, spendWorld());
    return readTaskLimitSpend(store.db, ["task-cloud"], { canChoose: true }, spendWorld()).tasks["task-cloud"]?.providers;
  } finally { store.close(); }
}

test("the task's spend follows from the same records and grows once", async () => {
  /* With nothing counted the task names no provider, so no zero stands for the work. */
  expect(await taskSpend()).toEqual([]);
  await record(1);
  expect(await taskSpend()).toMatchObject([{ engine: "claude", tokens: 120 }]);
  await record(3, AT + HOUR);
  await record(3, AT + HOUR);
  expect(await taskSpend()).toMatchObject([{ engine: "claude", tokens: 360 }]);
});

test("a store that cannot be opened is reported and never fails the caller", async () => {
  fs.mkdirSync(activityStorePath(), { recursive: true });
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    await record(1);
    expect(logged.mock.calls.flat().join("\n")).toContain("Claude Cloud usage of pipeline pipeline-cloud stage review was not recorded");
  } finally { logged.mockRestore(); }
});

test("a reading waits out a busy store and lands once it is free", async () => {
  await record(1);
  const holder = ActivityStore.open();
  let settled = false, pending: Promise<void>;
  holder.db.exec("BEGIN IMMEDIATE");
  try {
    pending = record(2, AT + HOUR).then(() => { settled = true; });
    await Bun.sleep(100);
    expect(settled).toBe(false);
  } finally { holder.db.exec("COMMIT"); holder.close(); }
  await pending;
  expect(stored("usage_days")).toEqual(counted(2));
});

test("a reading past the dedupe horizon is left out, and a counted total is remembered as long as its days", async () => {
  await record(1, USAGE_NOW - 93 * DAY);
  expect(rows("usage_hours")).toEqual([]);
  await record(1);
  const later = USAGE_NOW + 100 * DAY;
  maintain(later);
  expect(rows("usage_hours")).toEqual([]);
  await record(1, later, later);
  expect(stored("usage_days")).toEqual(counted(1));
  await record(2, later, later);
  expect(stored("usage_days")).toEqual(counted(2));
  maintain(USAGE_NOW + 800 * DAY);
  expect(rows("usage_cloud_sessions")).toEqual([]);
});

test("the report names when Claude Cloud counting began, keeps that moment and lists a session by its model", async () => {
  const report = () => activityTokensResponse(new URLSearchParams("range=7d&list=model"), { mode: "solo", memberId: "operator", canChoose: true },
    { now: () => USAGE_NOW, file: activityStorePath, tz: () => "Europe/Kyiv", aliases: () => ({}), canonical: project => project,
      projectNames: async () => new Map(), roster: () => [], accounts: () => new Map() });
  expect((await report()).coverage.claudeCloudFrom).toBeNull();
  maintain(USAGE_NOW - 2 * DAY);
  await record(1);
  maintain(USAGE_NOW);
  const got = await report();
  expect(got.coverage.claudeCloudFrom).toBe(USAGE_NOW - 2 * DAY);
  expect(got.list).toMatchObject([{ key: "claude-opus-5-5", counts: counted(1) }]);
  /* A store an earlier release wrote has no such column until the next write opens it. */
  read(store => store.db.exec("ALTER TABLE usage_meta DROP COLUMN claude_cloud_from"));
  const old = ActivityStore.openReadOnly()!;
  try { expect(usageMeta(old.db)!.claude_cloud_from).toBeUndefined(); } finally { old.close(); }
});

test("on a team host a cloud stage belongs to whoever created the lane's task", async () => {
  teamStore().insertMember({ id: "m_ada", name: "Ada Quill", role: "owner", status: "active", color: "teal", telegram: null,
    createdAt: "2026-10-01T00:00:00Z", createdBy: "claim", revokedAt: null });
  await recordCloudSessionUsage({ ...session, sessionId: "cse_unknown" }, reading(1), USAGE_NOW);
  teamStore().insertEvent({ id: "1797000000000-00000000", at: "2026-10-01T00:00:00Z", actor: { kind: "member", memberId: "m_ada" }, action: "task.created",
    project: "repo-fixture", subject: { kind: "task", id: "task-cloud", title: null }, detail: null });
  await record(1);
  expect(rows("usage_hours").map(row => row.member).sort()).toEqual(["m_ada", "unattributed"]);
});
