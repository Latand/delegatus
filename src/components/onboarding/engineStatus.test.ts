import { expect, jest, test } from "bun:test";

import { accountProjection } from "@/lib/accounts/accountProjection";
import type { DurableQuotaObservation } from "@/lib/accounts/migration/contracts";
import { createEngineAccountsStore, type AccountOption, type EngineAccountsState, type EngineAccountsStore } from "@/hooks/useEngineAccounts";
import { ENGINE_MODELS } from "@/lib/agent/models";
import { mergeRoleDefinitions } from "@/lib/roles/store";
import type { RoleConfig } from "@/lib/roles/types";

import { accountsMove, engineAbsent, ruledRuntime, type MappingCatalogItem } from "./AgentMappingTable";
import { antigravityEngineStatus, engineStatus } from "./EnginesStep";

/*
 * What the agent mapping knows of an engine, read through the real accounts store from `GET /api/accounts` answers:
 * connected, not connected only after a read that answered, and not known yet while the read is out, after it failed,
 * or when it never answered. The operator's case (2026-12-02): four Codex accounts signed in, the answer slow, limits
 * stale and used up, and the window said «Codex is not connected».
 */

const NOW = Date.parse("2026-12-02T07:50:00.000Z");

/** One Codex account row as the route projects it: the durable record's sign-in and a stale reading of used-up windows. */
function operatorAccount(id: string, loginState: "idle" | "authenticated", used: number) {
  const observation: DurableQuotaObservation = {
    engine: "codex",
    accountId: id,
    authenticated: true,
    authCheckedAt: "2026-12-01T21:10:00.000Z",
    observedAt: "2026-12-01T21:10:00.000Z",
    bootId: "boot-a",
    limits: {
      session: { usedPercent: used, resetsAt: Math.floor(NOW / 1000) + 3600, windowMinutes: 300 },
      weekly: { usedPercent: 99, resetsAt: Math.floor(NOW / 1000) + 86_400, windowMinutes: 10_080 },
      plan: "pro",
    } as DurableQuotaObservation["limits"],
    provenance: { source: "live", reason: null, staleSince: "2026-12-01T21:15:00.000Z" },
  };
  return {
    id, label: id, kind: "managed", authPresent: true, loginPending: false, loginState, attemptState: null, deviceAuth: null,
    ...accountProjection(observation, true, NOW),
  };
}

const answer = (codex: unknown, claude: unknown = { active: "", cli: "found", accounts: [] }) => Response.json({ codex, claude });

function storeOver(fetcher: (url: string, init?: RequestInit) => Promise<Response>, timeoutMs = 10_000): EngineAccountsStore {
  return createEngineAccountsStore("codex", { fetcher: ((input: string, init?: RequestInit) => fetcher(String(input), init)) as never, timeoutMs });
}

test("the operator's case: signed-in accounts with stale, used-up limits and an idle login are connected, by `authPresent`", async () => {
  const accounts = [operatorAccount("main", "authenticated", 100), operatorAccount("backup", "idle", 100), operatorAccount("third", "idle", 99), operatorAccount("fourth", "idle", 100)];
  /* The projection the route sends says what the store will read: limits stale, auth not freshly observed. */
  expect(accounts.every((account) => account.limits.state === "stale")).toBe(true);
  expect(accounts.some((account) => account.auth.state === "unknown")).toBe(true);
  const store = storeOver(async () => answer({ active: "main", cli: "found", accounts }));
  await store.refresh();
  const status = engineStatus(store.getSnapshot(), store.getSnapshot().cli ?? null);
  expect(status).toMatchObject({ connected: true });
  expect(status.unknown).toBeUndefined();
  expect(status.account?.id).toBe("main");
  expect(status.account?.limits?.freshness).toBe("stale");
  expect(engineAbsent(status)).toBe(false);
});

test("a delayed answer is not known until it lands, and then says what it found", async () => {
  let land!: (response: Response) => void;
  const store = storeOver(() => new Promise<Response>((resolve) => { land = resolve; }));
  const reading = store.refresh();
  expect(engineStatus(store.getSnapshot(), null)).toEqual({ connected: false, unknown: "loading", account: null });
  expect(engineAbsent(engineStatus(store.getSnapshot(), null))).toBe(false);
  land(answer({ active: "", cli: "found", accounts: [{ id: "main", label: "Main", authPresent: false, loginPending: false, loginState: "idle", deviceAuth: null }] }));
  await reading;
  /* A completed read with no signed-in account is the one way to not connected. */
  const status = engineStatus(store.getSnapshot(), store.getSnapshot().cli ?? null);
  expect(status).toEqual({ connected: false, account: null });
  expect(engineAbsent(status)).toBe(true);
});

test("a failed read and a read that never answers leave the engine not known, never not connected", async () => {
  const refused = storeOver(async () => new Response("{}", { status: 500 }));
  await refused.refresh();
  expect(engineStatus(refused.getSnapshot(), null)).toEqual({ connected: false, unknown: "failed", account: null });
  /* No answer at all: the store's own deadline aborts the request, as a browser's fetch rejects on abort. */
  const silent = storeOver((_url, init) => new Promise<Response>((_resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))); }), 20);
  jest.useFakeTimers();
  try {
    const unanswered = silent.refresh();
    jest.advanceTimersByTime(20);
    expect(await unanswered).toBe(false);
  } finally {
    jest.useRealTimers();
  }
  expect(engineStatus(silent.getSnapshot(), null)).toEqual({ connected: false, unknown: "failed", account: null });
  /* An answer whose section is malformed is no answer either. */
  const garbled = storeOver(async () => Response.json({ codex: { accounts: "none" } }));
  await garbled.refresh();
  expect(engineStatus(garbled.getSnapshot(), null).unknown).toBe("failed");
});

test("a state already known stays while a later read is out, and the answers that follow move it", async () => {
  const reads: Array<(response: Response) => void> = [];
  const store = storeOver(() => new Promise<Response>((resolve) => { reads.push(resolve); }));
  const first = store.refresh();
  reads[0]!(answer({ active: "main", cli: "found", accounts: [operatorAccount("main", "idle", 100)] }));
  await first;
  expect(engineStatus(store.getSnapshot(), "found").connected).toBe(true);
  /* A refresh is out: what was known stays known. */
  const second = store.refresh();
  expect(engineStatus(store.getSnapshot(), "found").connected).toBe(true);
  /* It answers: the account was signed out in the meantime. */
  reads[1]!(answer({ active: "main", cli: "found", accounts: [{ id: "main", label: "main", authPresent: false, loginPending: false, loginState: "idle", deviceAuth: null }] }));
  await second;
  expect(engineAbsent(engineStatus(store.getSnapshot(), "found"))).toBe(true);
  /* The next read fails: not known again, so nothing is blamed on an answer that never came. */
  const third = store.refresh();
  reads[2]!(new Response("{}", { status: 502 }));
  await third;
  expect(engineStatus(store.getSnapshot(), "found")).toEqual({ connected: false, unknown: "failed", account: null });
});

test("a missing command is not connected whatever the accounts say, and the store keeps the read's command presence", async () => {
  const store = storeOver(async () => answer({ active: "main", cli: "missing", accounts: [operatorAccount("main", "idle", 10)] }));
  await store.refresh();
  expect(store.getSnapshot().cli).toBe("missing");
  expect(engineStatus(store.getSnapshot(), store.getSnapshot().cli ?? null)).toEqual({ connected: false, missing: true, account: null });
  /* Even before the accounts answer, a check that found the command missing is a completed read. */
  expect(engineAbsent(engineStatus({ accounts: [], active: "", status: "loading" }, "missing"))).toBe(true);
});

test("Antigravity: signed in when recorded on an installed agy, absent when missing or recorded signed out, unknown with no recorded sign-in or before its read answers", () => {
  expect(antigravityEngineStatus({ auth: "signed_in", loaded: true }, "found")).toEqual({ connected: true, account: null });
  expect(antigravityEngineStatus({ auth: "unknown", loaded: true }, "missing")).toEqual({ connected: false, missing: true, account: null });
  expect(engineAbsent(antigravityEngineStatus({ auth: "signed_out", loaded: true }, "found"))).toBe(true);
  /* No check ever recorded a sign-in, and a launch counts that as signed in: nothing is confirmed absent. */
  expect(antigravityEngineStatus({ auth: "unknown", loaded: true, cli: "found" }, "found")).toEqual({ connected: false, unknown: "unrecorded", account: null });
  expect(antigravityEngineStatus({ auth: "unknown", loaded: true, probing: true, cli: "found" }, "found")).toEqual({ connected: false, unknown: "loading", account: null });
  /* The command was found by the guide's own check while the sign-in read itself failed. */
  expect(antigravityEngineStatus({ auth: "unknown", loaded: true, cli: null }, "found")).toEqual({ connected: false, unknown: "failed", account: null });
  expect(antigravityEngineStatus({ auth: "unknown", loaded: false }, null)).toEqual({ connected: false, unknown: "loading", account: null });
  expect(antigravityEngineStatus({ auth: "unknown", loaded: false }, "found")).toEqual({ connected: false, unknown: "loading", account: null });
  /* The read ended with no answer: nothing says whether agy is there. */
  expect(antigravityEngineStatus({ auth: "unknown", loaded: true }, null)).toEqual({ connected: false, unknown: "failed", account: null });
});

/* The operator measured five seconds for this read. A read slower than that, inside the store's ten-second deadline, stays
   not known for its whole wait (no «not connected», nothing absent) and then lands as what it found. The clock is the
   test's own: the wait passes under the store's deadline timer without real time. */
test("a read that takes more than five seconds stays not known for the whole wait, then lands connected", async () => {
  jest.useFakeTimers();
  try {
    let land!: (response: Response) => void;
    let aborted = false;
    const store = storeOver((_url, init) => new Promise<Response>((resolve, reject) => {
      land = resolve;
      init?.signal?.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); });
    }));
    const reading = store.refresh();
    jest.advanceTimersByTime(5_500);
    expect(aborted).toBe(false);
    const waiting = engineStatus(store.getSnapshot(), null);
    expect(waiting).toEqual({ connected: false, unknown: "loading", account: null });
    expect(engineAbsent(waiting)).toBe(false);
    land(answer({ active: "main", cli: "found", accounts: [operatorAccount("main", "idle", 100), operatorAccount("backup", "idle", 99)] }));
    expect(await reading).toBe(true);
    expect(engineStatus(store.getSnapshot(), store.getSnapshot().cli ?? null).connected).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});

/* A move waits until its landing is known: the shipped engine first, then Claude, then Codex. */
test("a row on a confirmed-absent engine holds while an engine the rule would try first is not known, and moves once it is", () => {
  const on = { connected: true };
  const off = { connected: false };
  const out = { connected: false, unknown: "loading" as const };
  const shipped: RoleConfig = { engine: "codex", model: ENGINE_MODELS.codex[0]!.id, effort: "high" };
  const config: RoleConfig = { engine: "antigravity", model: ENGINE_MODELS.antigravity[0]!.id, effort: "high" };
  const row = { roleId: "builder" as const };
  const rule = (statuses: Parameters<typeof ruledRuntime>[3]) => ruledRuntime(row, config, shipped, statuses);
  /* The shipped engine is out: Claude is signed in and the row still waits for Codex. */
  expect(rule({ claude: on, codex: out, antigravity: off })).toEqual({ config, waiting: false });
  expect(rule({ claude: on, codex: on, antigravity: off })).toEqual({ config: shipped, waiting: false });
  expect(rule({ claude: on, codex: off, antigravity: off }).config.engine).toBe("claude");
  /* Claude is ahead in the order: a row on Codex waits for it. */
  const onCodex = (statuses: Parameters<typeof ruledRuntime>[3]) => ruledRuntime(row, shipped, shipped, statuses);
  expect(onCodex({ claude: out, codex: off, antigravity: on })).toEqual({ config: shipped, waiting: false });
  /* Antigravity is never a landing: with it alone signed in the row stays and waits for Claude or Codex. */
  expect(onCodex({ claude: off, codex: off, antigravity: on })).toEqual({ config: shipped, waiting: true });
  /* An engine behind the chosen one cannot change the landing, so it holds nothing back. */
  expect(onCodex({ claude: on, codex: off, antigravity: out }).config.engine).toBe("claude");
  /* Nothing signed in and Claude not known: the row waits for the answer, and is not called stuck. */
  expect(onCodex({ claude: out, codex: off, antigravity: off }).waiting).toBe(false);
  /* Antigravity not known changes nothing: it is no landing, so the row is already stuck. */
  expect(onCodex({ claude: off, codex: off, antigravity: out }).waiting).toBe(true);
  expect(onCodex({ claude: off, codex: off, antigravity: off }).waiting).toBe(true);
  const roles = mergeRoleDefinitions({}).map((role) => ({ ...role, promptPreview: role.promptScaffold, shipped: { config: role.config } }))
    .map((role) => (role.id === "builder" ? { ...role, config } : role)) as MappingCatalogItem[];
  expect(accountsMove(roles.filter((role) => role.id === "builder"), { claude: on, codex: out, antigravity: off }).rows.filter((entry) => !entry.variant)).toEqual([]);
});

/* A quota reading the server marked stale is carried on the status, so the banner can withhold its move; it changes
   nothing about whether the engine is connected. */
const accountRead = (limits: AccountOption["limits"], extra: Partial<AccountOption> = {}): Pick<EngineAccountsState, "accounts" | "active" | "status"> => ({
  accounts: [{ id: "main", label: "Main", authPresent: true, loginPending: false, loginState: "idle", deviceAuth: null, limits, ...extra }],
  active: "main",
  status: "ready",
});
const reading = (freshness: "fresh" | "stale"): AccountOption["limits"] => ({ freshness, session: null, weekly: null });

test("a stale limits reading on a signed-in account is carried as stale and leaves the engine connected; a fresh or missing one carries nothing", () => {
  expect(engineStatus(accountRead(reading("stale")), "found")).toMatchObject({ connected: true, stale: true });
  expect(engineStatus(accountRead(reading("fresh")), "found")).not.toHaveProperty("stale");
  expect(engineStatus(accountRead(null), "found")).not.toHaveProperty("stale");
  expect(engineAbsent(engineStatus(accountRead(reading("stale")), "found"))).toBe(false);
});

test("an engine with no signed-in account is stale only while its readings do not confirm the sign-out", () => {
  const notSignedIn = { authPresent: false };
  const unconfirmed = engineStatus(accountRead(reading("stale"), { ...notSignedIn, authHealth: "unknown" }), "found");
  expect(unconfirmed).toMatchObject({ connected: false, stale: true });
  /* Still absent as the table's warnings read it; the banner is what the stale flag holds back. */
  expect(engineAbsent(unconfirmed)).toBe(true);
  expect(engineStatus(accountRead(reading("stale"), { ...notSignedIn, authHealth: "signed_out" }), "found")).not.toHaveProperty("stale");
  expect(engineStatus(accountRead(reading("fresh"), { ...notSignedIn, authHealth: "unknown" }), "found")).not.toHaveProperty("stale");
});
