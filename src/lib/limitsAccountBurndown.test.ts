import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* The chart for any listed account: a named account answers from its stored
   history and the registry's latest observation, and makes no provider read. */

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-account-burndown-test-"));
const OLD_ENV = {
  LLV_STATE_DIR: process.env.LLV_STATE_DIR,
  LLV_CODEX_HOME: process.env.LLV_CODEX_HOME,
  LLV_CLAUDE_HOME: process.env.LLV_CLAUDE_HOME,
};
process.env.LLV_STATE_DIR = path.join(SANDBOX, "state");
process.env.LLV_CODEX_HOME = path.join(SANDBOX, "legacy-codex");
process.env.LLV_CLAUDE_HOME = path.join(SANDBOX, "legacy-claude");
fs.mkdirSync(process.env.LLV_CLAUDE_HOME, { recursive: true });

const { createManagedClaudeAccount } = await import("@/lib/accounts/claude");
const { createManagedCodexAccount } = await import("@/lib/accounts/codex");
const { agentRegistry } = await import("@/lib/agent/registry");
const { recordLimitSample } = await import("./limitsHistoryStore");
const { buildEngineBurndown, readAccountBurndown, resetCodexSeriesCacheForTests } = await import("./limits");
const historyRoute = await import("@/app/api/limits/history/route");
const { attributeQuotaFixture } = await import("./limitsQuota.fixture");

const NOW = Math.round(Date.now() / 1000);
const WEEK = 7 * 86_400;

let claudeId = "";
let codexId = "";
let codexSessions = "";
const fetchCalls: string[] = [];
const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
  fetchCalls.push(String(input));
  throw new Error("no provider read is allowed here");
}) as unknown as typeof fetch);

function observe(engine: "claude" | "codex", accountId: string, usedPercent: number, observedSecondsAgo: number): void {
  const observedAt = NOW - observedSecondsAgo;
  agentRegistry().recordQuotaObservation({
    engine,
    accountId,
    authenticated: true,
    authCheckedAt: new Date(observedAt * 1000).toISOString(),
    limits: { session: null, weekly: { usedPercent, resetsAt: NOW + 4 * 86_400, windowMinutes: 10_080 }, plan: "pro", capturedAt: observedAt },
    provenance: { source: "live", reason: null, staleSince: null },
    observedAt: new Date(observedAt * 1000).toISOString(),
    bootId: "test-boot",
  });
}

beforeAll(() => {
  claudeId = createManagedClaudeAccount("Claude Two").id;
  const codex = createManagedCodexAccount("Codex Two");
  codexId = codex.id;
  codexSessions = codex.sessionsDir;
});

beforeEach(() => resetCodexSeriesCacheForTests());

afterEach(() => {
  fetchCalls.length = 0;
});

afterAll(() => {
  fetchSpy.mockRestore();
  for (const [key, value] of Object.entries(OLD_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

test("an inactive Claude account charts its stored history plus the registry observation, with no provider read", async () => {
  recordLimitSample("claude", claudeId, { session: null, weekly: { usedPercent: 20, resetsAt: NOW + 4 * 86_400, windowMinutes: 10_080 }, plan: "pro", capturedAt: NOW - 7_200 }, "live", (NOW - 7_200) * 1000);
  observe("claude", claudeId, 35, 300);
  const payload = await readAccountBurndown("claude", claudeId);
  expect(payload).not.toBeNull();
  expect(payload!.claudeAccountId).toBe(claudeId);
  expect(payload!.codexAccountId).toBeNull();
  expect(payload!.codex).toBeNull();
  const weekly = payload!.claude!.weekly;
  expect(weekly.samples.map((sample) => sample.remaining)).toEqual([80, 65]);
  // The observation stands at the time it was taken, five minutes ago, not at now.
  expect(weekly.samples[1]!.t).toBe(NOW - 300);
  expect(weekly.lastReading).toEqual(weekly.samples[1]!);
  expect(fetchCalls).toEqual([]);
});

test("an inactive Claude account the registry never observed answers an empty series, not an error", async () => {
  const other = createManagedClaudeAccount("Claude Unobserved").id;
  const payload = await readAccountBurndown("claude", other);
  expect(payload!.claudeAccountId).toBe(other);
  expect(payload!.claude!.weekly.samples).toEqual([]);
  expect(payload!.claude!.weekly.lastReading).toBeNull();
  expect(fetchCalls).toEqual([]);
});

test("an inactive Codex account adds its transcript backfill to the stored history", async () => {
  observe("codex", codexId, 30, 120);
  const day = new Date((NOW - 3_600) * 1000).toISOString();
  const dir = path.join(codexSessions, day.slice(0, 4), day.slice(5, 7), day.slice(8, 10));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "rollout.jsonl");
  fs.writeFileSync(file, JSON.stringify({ timestamp: day, payload: { rate_limits: { secondary: { used_percent: 25, window_minutes: 10_080, resets_at: NOW + 4 * 86_400 }, plan_type: "pro" } } }) + "\n");
  attributeQuotaFixture(file, codexId);
  const payload = await readAccountBurndown("codex", codexId);
  expect(payload!.codexAccountId).toBe(codexId);
  expect(payload!.claude).toBeNull();
  expect(payload!.codex!.weekly.samples.map((sample) => sample.remaining)).toEqual([75, 70]);
  expect(fetchCalls).toEqual([]);
});

test("a full read of an inactive account carries the 5-hour windows its stored history names; a stored-only read carries none", async () => {
  const id = createManagedClaudeAccount("Claude Windows").id;
  const reset5h = NOW + 3 * 3_600;
  const reading = (session: number, weekly: number) => ({
    session: { usedPercent: session, resetsAt: reset5h, windowMinutes: 300 },
    weekly: { usedPercent: weekly, resetsAt: NOW + 4 * 86_400, windowMinutes: 10_080 },
    plan: "max", capturedAt: null,
  });
  recordLimitSample("claude", id, reading(5, 30), "live", (NOW - 7_200) * 1000);
  recordLimitSample("claude", id, reading(15, 31), "live", (NOW - 6_600) * 1000);
  observe("claude", id, 33, 300);
  const full = await readAccountBurndown("claude", id);
  const weekly = full!.claude!.weekly;
  expect(weekly.fiveHour!.windows.map((window) => [window.end, window.readings, window.usedPercent])).toEqual([[reset5h, 2, 15]]);
  // Nobody read the account between its two sessions of readings and the registry observation.
  expect(weekly.fiveHour!.noData.map((span) => span.reason)).toEqual(["no-readings", "no-readings"]);
  expect(weekly.hits).toEqual([]);
  // The curve payload stays {t, remaining}: reset moments never reach it.
  expect(weekly.samples.every((sample) => Object.keys(sample).sort().join() === "remaining,t")).toBe(true);
  const stored = await readAccountBurndown("claude", id, { transcriptBackfill: false });
  expect("fiveHour" in stored!.claude!.weekly).toBe(false);
  expect("hits" in stored!.claude!.weekly).toBe(false);
  expect(fetchCalls).toEqual([]);
});

test("a refusal projected onto the reading is no 100% reading on the grid: the refusal alone names the hit, and the curve keeps the projection", () => {
  const t0 = NOW - 3_600, refused = NOW - 600, reset5h = NOW + 3_600, resetWeek = NOW + 4 * 86_400;
  // The owned transcript: 40% of the 5-hour window and 20% of the week, then a refusal before the reset.
  const backfill = {
    session: [{ t: t0, remaining: 60, resetsAt: reset5h }],
    weekly: [{ t: t0, remaining: 80, resetsAt: resetWeek }],
    limitEvents: [refused],
    sessionWindowSeconds: 5 * 3_600, weeklyWindowSeconds: WEEK, sessionResetsAt: reset5h, weeklyResetsAt: resetWeek,
  };
  const read = (session: number, weekly: number, source: "transcript" | "live" = "transcript") => ({
    session: { usedPercent: session, resetsAt: reset5h, windowMinutes: 300, observedAt: t0, source },
    weekly: { usedPercent: weekly, resetsAt: resetWeek, windowMinutes: 10_080, observedAt: t0, source },
    plan: "pro", capturedAt: t0,
  });
  // The failed probe's fallback serves the projection: the governing 5-hour window at 100% at the refusal.
  const projected = { ...read(40, 20), session: { ...read(40, 20).session, usedPercent: 100, observedAt: refused } };
  // Served alone, or beside the read the cache kept from before the projection.
  for (const gridEvidence of [undefined, read(40, 20, "live")]) {
    const burndown = buildEngineBurndown("codex", "codex-projected", projected, NOW, backfill, { fiveHourGrid: true, ...(gridEvidence ? { gridEvidence } : {}) });
    const [window] = burndown.weekly.fiveHour!.windows;
    expect(window!.usedPercent).toBe(40);
    expect(window!.hit).toEqual({ at: refused, sources: ["provider-event"] });
    expect(burndown.weekly.hits).toEqual([]);
    // The curve still draws what the footer shows.
    expect(burndown.session.samples.at(-1)).toEqual({ t: refused, remaining: 0 });
  }
  // A projection onto the week: the refusal is the week's hit, with no reading at 0% behind it.
  const weeklyProjected = { ...read(10, 60), weekly: { ...read(10, 60).weekly, usedPercent: 100, observedAt: refused } };
  const weekBackfill = { ...backfill, session: [{ t: t0, remaining: 90, resetsAt: reset5h }], weekly: [{ t: t0, remaining: 40, resetsAt: resetWeek }] };
  const week = buildEngineBurndown("codex", "codex-projected", weeklyProjected, NOW, weekBackfill, { fiveHourGrid: true });
  expect(week.weekly.hits).toEqual([{ at: refused, sources: ["provider-event"] }]);
  expect(week.weekly.fiveHour!.windows[0]!.hit).toBeNull();
  expect(week.weekly.samples.at(-1)).toEqual({ t: refused, remaining: 0 });
});

test("opening the full Codex history twice reuses its transcript scan", async () => {
  const account = createManagedCodexAccount("Codex Cached Panel");
  const sessions = account.sessionsDir;
  const original = fs.readdirSync;
  let transcriptDirectoryReads = 0;
  const scan = spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
    if (String(args[0]).startsWith(sessions)) transcriptDirectoryReads++;
    return original(...args);
  }) as typeof fs.readdirSync);
  try {
    const first = await get(`?engine=codex&account=${encodeURIComponent(account.id)}`);
    expect(first.status).toBe(200);
    const readsAfterFirstOpen = transcriptDirectoryReads;
    expect(readsAfterFirstOpen).toBeGreaterThan(0);

    const second = await get(`?engine=codex&account=${encodeURIComponent(account.id)}`);
    expect(second.status).toBe(200);
    expect(transcriptDirectoryReads).toBe(readsAfterFirstOpen);
  } finally {
    scan.mockRestore();
  }
});

test("reopening a stored-only Codex row history never scans transcripts", async () => {
  const account = createManagedCodexAccount("Codex Stored Row");
  const defaultSessions = path.join(process.env.LLV_CODEX_HOME!, "sessions");
  const original = fs.readdirSync;
  let accountReads = 0;
  let defaultReads = 0;
  const scan = spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
    const directory = String(args[0]);
    if (directory.startsWith(account.sessionsDir)) accountReads++;
    if (directory.startsWith(defaultSessions)) defaultReads++;
    return original(...args);
  }) as typeof fs.readdirSync);
  try {
    const inactiveQuery = `?engine=codex&account=${encodeURIComponent(account.id)}&backfill=stored`;
    expect((await get(inactiveQuery)).status).toBe(200);
    expect((await get(inactiveQuery)).status).toBe(200);
    expect(accountReads).toBe(0);

    const activeQuery = "?engine=codex&account=default&backfill=stored";
    expect((await get(activeQuery)).status).toBe(200);
    expect((await get(activeQuery)).status).toBe(200);
    expect(defaultReads).toBe(0);
  } finally {
    scan.mockRestore();
  }
});

test("the full-history cache expires at its deterministic TTL and stays separate by account", async () => {
  const first = createManagedCodexAccount("Codex Cache First");
  const second = createManagedCodexAccount("Codex Cache Second");
  const original = fs.readdirSync;
  const reads = new Map<string, number>();
  const scan = spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
    const directory = String(args[0]);
    for (const account of [first, second]) if (directory.startsWith(account.sessionsDir)) reads.set(account.id, (reads.get(account.id) ?? 0) + 1);
    return original(...args);
  }) as typeof fs.readdirSync);
  const now = spyOn(Date, "now").mockReturnValue(1_000_000);
  try {
    await readAccountBurndown("codex", first.id);
    await readAccountBurndown("codex", second.id);
    await readAccountBurndown("codex", first.id);
    expect(reads.get(first.id)).toBe(1);
    expect(reads.get(second.id)).toBe(1);

    now.mockReturnValue(1_060_001);
    await readAccountBurndown("codex", first.id);
    expect(reads.get(first.id)).toBe(2);
  } finally {
    now.mockRestore();
    scan.mockRestore();
  }
});

test("the full-history cache evicts the least recently used account at its bound", async () => {
  const accounts = Array.from({ length: 33 }, (_, index) => createManagedCodexAccount(`Codex Cache Eviction ${index}`));
  const original = fs.readdirSync;
  let firstAccountReads = 0;
  let secondAccountReads = 0;
  const scan = spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
    const directory = String(args[0]);
    if (directory.startsWith(accounts[0]!.sessionsDir)) firstAccountReads++;
    if (directory.startsWith(accounts[1]!.sessionsDir)) secondAccountReads++;
    return original(...args);
  }) as typeof fs.readdirSync);
  try {
    for (const account of accounts.slice(0, 32)) await readAccountBurndown("codex", account.id);
    await readAccountBurndown("codex", accounts[0]!.id);
    await readAccountBurndown("codex", accounts[32]!.id);
    await readAccountBurndown("codex", accounts[0]!.id);
    await readAccountBurndown("codex", accounts[1]!.id);
    expect(firstAccountReads).toBe(1);
    expect(secondAccountReads).toBe(2);
  } finally {
    scan.mockRestore();
  }
});

test("an unknown or hostile id is not an account", async () => {
  for (const id of ["nope", "../x", "%00", "claude-two/../../etc", ""]) {
    expect(await readAccountBurndown("claude", id)).toBeNull();
    expect(await readAccountBurndown("codex", id)).toBeNull();
  }
  // An id that exists for one engine is not an account of the other.
  expect(await readAccountBurndown("codex", claudeId)).toBeNull();
  expect(await readAccountBurndown("claude", codexId)).toBeNull();
});

test("the engine's active account answers through the live path, stamped with its id", async () => {
  const payload = await readAccountBurndown("claude", "default");
  expect(payload?.claudeAccountId).toBe("default");
  expect(payload?.claude).not.toBeNull();
});

const get = (query: string) => historyRoute.GET(new Request(`http://127.0.0.1/api/limits/history${query}`));

test("the history route answers 400 for a lone or malformed parameter", async () => {
  expect((await get("?engine=claude")).status).toBe(400);
  expect((await get("?account=x")).status).toBe(400);
  expect((await get("?engine=copilot&account=x")).status).toBe(400);
  expect((await get("?engine=claude&account=")).status).toBe(400);
  expect((await get(`?engine=claude&account=${"a".repeat(201)}`)).status).toBe(400);
});

test("the history route answers 404 for an unknown or hostile account and 200 with the stamped id for a listed one", async () => {
  expect((await get("?engine=codex&account=nope")).status).toBe(404);
  expect((await get(`?engine=claude&account=${encodeURIComponent("../../x")}`)).status).toBe(404);
  expect((await get(`?engine=claude&account=${encodeURIComponent("\0")}`)).status).toBe(404);
  const ok = await get(`?engine=claude&account=${encodeURIComponent(claudeId)}`);
  expect(ok.status).toBe(200);
  const body = await ok.json();
  expect(body.claudeAccountId).toBe(claudeId);
  expect(body.codexAccountId).toBeNull();
  expect(fetchCalls).toEqual([]);
});

test("month reads only the listed engine and account's recorded weeks, including compacted days", async () => {
  const now = 21_000 * 86_400;
  const clock = spyOn(Date, "now").mockReturnValue(now * 1000);
  try {
    expect((await get("?view=month")).status).toBe(400);
    for (const engine of ["claude", "codex"] as const) {
      const account = engine === "claude" ? createManagedClaudeAccount("Chart", undefined, { id: "chart-a" }).id : createManagedCodexAccount("Chart", { id: "chart-b" }).id;
      for (const invalid of ["../x", "x".repeat(201), "", engine === "claude" ? codexId : claudeId]) {
        expect((await get(`?view=month&engine=${engine}&account=${encodeURIComponent(invalid)}`)).status).toBe(invalid.length > 200 || !invalid ? 400 : 404);
      }
      for (const age of [95, 25, 2]) {
        const t = now - age * 86_400;
        recordLimitSample(engine, account, { session: null, weekly: { usedPercent: age, resetsAt: t + WEEK }, plan: null, capturedAt: t }, "live", t * 1000);
      }
      const response = await get(`?engine=${engine}&account=${account}&view=month`);
      expect(response.status).toBe(200);
      const body = await response.json() as import("./burndownMonth").MonthPayload;
      expect([body.engine, body.accountId]).toEqual([engine, account]);
      expect(body.windows.map((w) => w.remaining)).toEqual([75, 98]);
      expect(fetchCalls).toEqual([]);
    }
  } finally { clock.mockRestore(); }
});
