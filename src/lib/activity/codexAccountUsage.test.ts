import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CODEX_USAGE_RETRY_MS, CODEX_USAGE_TTL_MS, createCodexAccountUsage, type CodexUsageDependencies } from "./codexAccountUsage";
import { codexLogin } from "./codexLogin";
import { codexOutsideAccounts } from "./codexOutside";

/* The page's read of each account's daily total, over fake app-server clients:
   invented accounts, a clock the test moves and no process. */

const account = (id: string, over: Partial<ReturnType<CodexUsageDependencies["accounts"]>[number]> = {}) =>
  ({ id, label: `Label ${id}`, home: `/fixture/homes/${id}`, createdAt: 1, authPresent: true, ...over });
const days = (tokens: number) => new Map([["2026-12-20", tokens]]);
const memory = () => { let held = {}; return { read: () => structuredClone(held), write: (next: object) => { held = structuredClone(next); } }; };
type Answer = Map<string, number> | null | Error;

function world(accounts: ReturnType<typeof account>[] = [account("alpha"), account("beta")]) {
  const state = { now: 1_000_000, accounts, answers: new Map<string, Answer>(), starts: [] as string[], closed: 0, hold: null as Promise<void> | null };
  const usage = createCodexAccountUsage({
    accounts: () => state.accounts,
    now: () => state.now,
    login: home => ({ login: home, generation: home }),
    history: memory(),
    start: async home => {
      state.starts.push(home);
      await state.hold;
      return {
        readDailyUsage: async () => {
          const answer = state.answers.has(home) ? state.answers.get(home)! : days(1);
          if (answer instanceof Error) throw answer;
          return answer;
        },
        close: () => { state.closed++; },
      };
    },
  });
  const read = () => usage.readings().filter(reading => !reading.removed).map(reading => [reading.key, reading.days && [...reading.days.values()]]);
  return { state, usage, read };
}

test("the answer never waits: the first one has no figures, and one read per account fills the next", async () => {
  const { state, usage, read } = world();
  const gate = Promise.withResolvers<void>();
  state.hold = gate.promise;
  expect(read()).toEqual([["codex:alpha", null], ["codex:beta", null]]);
  read();
  expect(state.starts).toEqual(["/fixture/homes/alpha", "/fixture/homes/beta"]);
  gate.resolve();
  await usage.settled();
  expect(read()).toEqual([["codex:alpha", [1]], ["codex:beta", [1]]]);
  expect(usage.readings().map(reading => reading.name)).toEqual(["Codex · Label alpha", "Codex · Label beta"]);
  expect(state.closed).toBe(2);
});

test("a reading is reused until it ages, and the held one is served while it is read again", async () => {
  const { state, usage, read } = world([account("alpha")]);
  read(); await usage.settled();
  const stamp = usage.readings()[0]!.stamp;
  state.now += CODEX_USAGE_TTL_MS - 1;
  read(); await usage.settled();
  expect(state.starts).toHaveLength(1);
  state.now += 1;
  state.answers.set("/fixture/homes/alpha", days(2));
  expect(read()).toEqual([["codex:alpha", [1]]]);
  await usage.settled();
  expect(state.starts).toHaveLength(2);
  expect(read()).toEqual([["codex:alpha", [2]]]);
  expect(usage.readings()[0]!.stamp).toBeGreaterThan(stamp);
});

test("one account's failure leaves the other's figure, names nobody in the log and is retried later, not every time", async () => {
  const logged = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { state, usage, read } = world();
    state.answers.set("/fixture/homes/alpha", new Error("no such login for /fixture/homes/alpha person@example.invalid"));
    read(); await usage.settled();
    expect(read()).toEqual([["codex:alpha", null], ["codex:beta", [1]]]);
    expect(state.closed).toBe(2);
    state.now += CODEX_USAGE_RETRY_MS - 1;
    read(); await usage.settled();
    expect(state.starts).toHaveLength(2);
    state.now += 1;
    read(); await usage.settled();
    expect(state.starts.filter(home => home.endsWith("alpha"))).toHaveLength(2);
    const lines = logged.mock.calls.flat().join("\n");
    expect(logged.mock.calls).toHaveLength(1);
    for (const secret of ["alpha", "Label", "example.invalid", "fixture"]) expect(lines).not.toContain(secret);
  } finally { logged.mockRestore(); }
});

test("a later failure drops the figure the account had, and so does an answer with no daily figures", async () => {
  const logged = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { state, usage, read } = world([account("alpha")]);
    read(); await usage.settled();
    state.answers.set("/fixture/homes/alpha", null);
    state.now += CODEX_USAGE_TTL_MS;
    read(); await usage.settled();
    expect(read()).toEqual([["codex:alpha", null]]);
  } finally { logged.mockRestore(); }
});

test("a signed-out account is listed as unread and starts nothing", async () => {
  const { state, usage, read } = world([account("alpha", { authPresent: false })]);
  expect(read()).toEqual([["codex:alpha", null]]);
  await usage.settled();
  expect(state.starts).toEqual([]);
});

test("a removed or replaced account takes its reading with it", async () => {
  const { state, usage, read } = world();
  read(); await usage.settled();
  state.accounts = [account("beta", { createdAt: 2 })];
  expect(read()).toEqual([["codex:beta", null]]);
  await usage.settled();
  state.accounts = [account("alpha"), account("beta", { createdAt: 2 })];
  expect(read()).toEqual([["codex:alpha", null], ["codex:beta", [1]]]);
});

/** An `auth.json` as Codex writes it, for an invented user of an invented account. */
const signIn = (home: string, user: string, renewed = 0) => fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ tokens: {
  id_token: ["{}", JSON.stringify({ sub: user, iat: renewed, "https://api.openai.com/auth": { chatgpt_user_id: user } }), "s"].map(part => Buffer.from(part).toString("base64url")).join("."),
  access_token: `token ${user} ${renewed}`, account_id: "workspace" } }));

test("same home re-login drops cached and in-flight totals before TTL", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-relogin-")), before = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(home, "state");
  try {
    const answers: Array<PromiseWithResolvers<Map<string, number>>> = [];
    let now = Date.parse("2026-12-20T10:00:00Z");
    const make = () => createCodexAccountUsage({ accounts: () => [account("alpha", { home })], now: () => now,
      start: async () => { const answer = Promise.withResolvers<Map<string, number>>(); answers.push(answer); return { readDailyUsage: () => answer.promise, close: () => {} }; } });
    const usage = make();
    const held = () => { const { days: read, since } = usage.readings()[0]!; return { tokens: read && [...read.values()], since }; };
    const answered = async (index: number, tokens: number) => { await Bun.sleep(0); answers[index]!.resolve(days(tokens)); await usage.settled(); };

    signIn(home, "first");
    held(); await answered(0, 11);
    expect(held()).toEqual({ tokens: [11], since: null });
    // Renewed tokens of the same login keep its reading.
    signIn(home, "first", 1);
    expect(held()).toEqual({ tokens: [11], since: null });
    expect(answers).toHaveLength(1);

    // Another login in the same home: the cached totals go at once, well inside the TTL.
    const stamp = usage.readings()[0]!.stamp;
    now += 1_000; signIn(home, "second");
    expect(held()).toEqual({ tokens: null, since: now });
    expect(usage.readings()[0]!.stamp).not.toBe(stamp);

    // A third one while that read is under way: neither its entry nor the next one takes the late answer.
    const second = usage.settled();
    now += 1_000; signIn(home, "third");
    await Bun.sleep(0);
    answers[1]!.resolve(days(22)); await second;
    expect(held()).toEqual({ tokens: null, since: now });
    await answered(2, 33);
    expect(held()).toEqual({ tokens: [33], since: now });

    // The change is still known to the next process, and holds nothing readable about a person.
    const changed = now; now += 60_000;
    const restarted = make();
    expect(restarted.readings()[0]!.since).toBe(changed);
    const saved = fs.readFileSync(path.join(home, "state", "activity", "codex-logins.json"), "utf8");
    // Each login it had stays the owner of what it spent, also when the account is gone.
    const [one, two, three] = ["first", "second", "third"].map(user => { signIn(home, user); return codexLogin(home).login; });
    const past = [{ login: one, until: changed - 1_000 }, { login: two, until: changed }];
    expect(restarted.readings()[0]).toMatchObject({ login: three, past });
    const gone = createCodexAccountUsage({ accounts: () => [account("other", { authPresent: false })], now: () => now }).readings();
    expect(gone.map(({ key, login, removed }) => [key, login, removed])).toEqual([["codex:other", null, undefined], ["codex:alpha", three, true]]);
    expect(gone[1]!.past).toEqual(past);
    for (const secret of ["first", "second", "third", "workspace"]) expect(saved).not.toContain(secret);
  } finally {
    if (before === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = before;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a login that changes between a read's start and the next request gives its totals to nobody", async () => {
  let login = "one";
  const answer = Promise.withResolvers<Map<string, number>>();
  const usage = createCodexAccountUsage({ accounts: () => [account("alpha")], now: () => 5, login: () => ({ login, generation: login }), history: memory(),
    start: async () => ({ readDailyUsage: () => answer.promise, close: () => {} }) });
  usage.readings();
  const settled = usage.settled();
  login = "two";
  answer.resolve(days(1)); await settled;
  // Back on the first login, the discarded answer is not served either.
  login = "one";
  expect(usage.readings()[0]!.days).toBeNull();
});

test("renewed tokens of a login that cannot be named stay one earlier span, and old spans are dropped", () => {
  let generation = "g0", login: string | null = null, now = Date.parse("2026-12-01T00:00:00Z");
  const usage = createCodexAccountUsage({ accounts: () => [account("alpha")], now: () => now, login: () => ({ login, generation }), history: memory(),
    start: async () => ({ readDailyUsage: async () => null, close: () => {} }) });
  usage.readings();
  for (let turn = 1; turn <= 5; turn++) { now += 1_000; generation = `g${turn}`; usage.readings(); }
  expect(usage.readings()[0]!.past).toEqual([{ login: null, until: now }]);
  now += 100 * 86_400_000; login = generation = "named";
  expect(usage.readings()[0]!.past).toEqual([{ login: null, until: now }]);
  now += 100 * 86_400_000; login = generation = "next";
  expect(usage.readings()[0]!.past).toEqual([{ login: "named", until: now }]);
});

test("a home is named by its user and account together, and by nothing it cannot prove", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-login-"));
  const home = (name: string) => { const at = path.join(root, name); fs.mkdirSync(at, { recursive: true }); return at; };
  try {
    signIn(home("a"), "one"); signIn(home("b"), "one", 9); signIn(home("c"), "two");
    const [a, b, c] = ["a", "b", "c"].map(name => codexLogin(home(name)));
    expect(a!.login).not.toBeNull();
    expect(b).toEqual(a!);
    expect(c!.login).not.toBe(a!.login);
    fs.writeFileSync(path.join(home("d"), "auth.json"), JSON.stringify({ tokens: { account_id: "workspace" } }));
    fs.writeFileSync(path.join(home("e"), "auth.json"), "broken");
    for (const name of ["d", "e", "missing"]) expect(codexLogin(home(name)).login).toBeNull();
    expect(codexLogin(home("d")).generation).not.toBe(codexLogin(home("e")).generation);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("pre-midnight reading stays provisional after UTC rollover until reread", async () => {
  const { state, usage } = world([account("alpha")]);
  const final = () => codexOutsideAccounts(usage.readings(), new Map(), { from: "2026-12-22", to: "2026-12-23" })[0]!.days;
  state.answers.set("/fixture/homes/alpha", new Map([["2026-12-22", 1_000_000]]));
  state.now = Date.parse("2026-12-22T23:59:00Z");
  final(); await usage.settled();
  expect(final()).toEqual([{ date: "2026-12-22", tokens: 1_000_000, final: false }]);
  state.now = Date.parse("2026-12-23T00:01:00Z");
  expect(final()).toEqual([{ date: "2026-12-22", tokens: 1_000_000, final: false }]);
  expect(state.starts).toHaveLength(1);
  state.now = Date.parse("2026-12-22T23:59:00Z") + CODEX_USAGE_TTL_MS;
  state.answers.set("/fixture/homes/alpha", new Map([["2026-12-22", 1_200_000]]));
  final(); await usage.settled();
  expect(final()).toEqual([{ date: "2026-12-22", tokens: 1_200_000, final: true }]);
});

test("a read that never answers ends at its deadline, and the client it later gets is closed", async () => {
  const logged = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const gate = Promise.withResolvers<void>();
    let closed = 0, asked = 0;
    const usage = createCodexAccountUsage({ accounts: () => [account("alpha")], now: () => 0, deadlineMs: 5,
      login: () => ({ login: "one", generation: "one" }), history: memory(),
      start: async () => { await gate.promise; return { readDailyUsage: async () => { asked++; return days(1); }, close: () => { closed++; } }; } });
    usage.readings();
    await usage.settled();
    expect(usage.readings()[0]!.days).toBeNull();
    gate.resolve();
    await Bun.sleep(1);
    expect([closed, asked]).toEqual([1, 0]);
  } finally { logged.mockRestore(); }
});

test("an account list that cannot be read offers nothing and fails no page", () => {
  const usage = createCodexAccountUsage({ accounts: () => { throw new Error("store unreadable"); } });
  expect(usage.readings()).toEqual([]);
});

test("with provider probes switched off, no account is listed and nothing is started", () => {
  const before = process.env.LLV_ACCOUNT_QUOTA_DISABLED;
  process.env.LLV_ACCOUNT_QUOTA_DISABLED = "1";
  try {
    let started = 0;
    const usage = createCodexAccountUsage({ start: async () => { started++; throw new Error("unexpected"); } });
    expect(usage.readings()).toEqual([]);
    expect(started).toBe(0);
  } finally {
    if (before === undefined) delete process.env.LLV_ACCOUNT_QUOTA_DISABLED;
    else process.env.LLV_ACCOUNT_QUOTA_DISABLED = before;
  }
});
