import { afterAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { claudeSignIn } from "./claudeSignIn.fixture";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * #1279 at the seam every AUTOMATIC selection goes through.
 *
 * `projectSelection.test.ts` covers the rule as a pure function, with the
 * bindings handed to it. That is exactly what it cannot prove: every automatic
 * caller reaches the rule through the account manager, which READS the record
 * itself — so the two properties that matter most on this side live here and
 * only here. The pool is what the pick is drawn from, and a record this process
 * cannot read stops the pick instead of answering "nobody bound anything".
 *
 * Account and project names are invented.
 */

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-manager-project-binding-"));
const STATE = path.join(SANDBOX, "state");
const PREVIOUS = {
  state: process.env.LLV_STATE_DIR,
  codexHome: process.env.LLV_CODEX_HOME,
  claudeHome: process.env.LLV_CLAUDE_HOME,
};
process.env.LLV_STATE_DIR = STATE;
process.env.LLV_CODEX_HOME = path.join(SANDBOX, "legacy-codex");
process.env.LLV_CLAUDE_HOME = path.join(SANDBOX, "legacy-claude");

const { createManagedCodexAccount, listCodexAccounts } = await import("./codex");
const { setCodexAccountSpendCredits } = await import("./codex");
const { createManagedClaudeAccount, listClaudeAccounts, setClaudeAccountInactive } = await import("./claude");
const { catalogAccountRows, catalogAccountRowsAsync } = await import("./selectionCatalog");
const { accountManager, ProjectAccountRefusedError, resolveContinuityAccount, resolveHealthySpawnAccount, resolveProjectSpawnAfterLiveRead, resolveResumeAccountId } = await import("./manager");
const { resetAdmissionReadsForTests } = await import("./liveLimits");
const { codexObservationFromProbe } = await import("./migration/quotaController");
const { AccountProjectBindingsUnreadableError } = await import("./projectBindings");
const { AgentRegistry, agentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
const { resetProjectAliasesForTests } = await import("@/lib/projects/aliases");
const { BINDINGS_SOURCE, resetAccountCollectionsForTests } = await import("./accountsStore");
const { clearAccountFixture, seedAccountSource } = await import("./accountsStoreFixture");

const ATLAS = "project-atlas";
const NOW = Date.now();

test("paid guard fences pins, continuity and resume specs while another allowed account remains usable", async () => {
  const paid = { ...observation(reserved, 99), limits: { ...observation(reserved, 99).limits,
    credits: { hasCredits: true, balance: "10", unlimited: false } } };
  registryWith(reserved, [paid, observation(spare, 20)]);
  expect(accountManager.resolveProjectSpawn("codex", { project: null, requestedId: reserved }).kind).toBe("exhausted");
  expect(() => resolveContinuityAccount("codex", reserved, null)).toThrow("paid-credit guard");
  expect(() => resolveResumeAccountId("codex", reserved, null)).toThrow("paid-credit guard");
  await expect(resolveHealthySpawnAccount("codex", reserved, null)).rejects.toThrow();
  expect(accountManager.resolveProjectSpawn("codex", { project: null })).toMatchObject({ kind: "available", account: { accountId: spare } });
});

test("Turbo paid approval needs the account opt-in, which applies across project seams", async () => {
  const { applySeatTickSettingsChange, defaultSeatTickSettings, writeSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
  const paid = { ...observation(reserved, 100), limits: { ...observation(reserved, 100).limits,
    credits: { hasCredits: true, balance: "10", unlimited: false } } };
  registryWith(reserved, [paid]);
  bind(reserved);
  const applied = applySeatTickSettingsChange(defaultSeatTickSettings(ATLAS), { turbo: { enabled: true, hours: 1, credits: true, creditAccounts: [reserved] } }, {
    at: new Date(NOW).toISOString(), actor: { kind: "gateway", conversationId: null, project: null, seatEpoch: null },
    turbo: { allowedAccounts: [reserved], plan: [{ accountId: reserved, label: "Reserved carrier", plan: "pro", tiers: { "gpt-6.1-sol": "priority" }, hadCredits: true }] },
  });
  if (!applied.ok) throw new Error(applied.error);
  writeSeatTickSettings(ATLAS, applied.settings);
  expect(() => resolveResumeAccountId("codex", reserved, ATLAS)).toThrow("paid-credit guard");
  expect(accountManager.resolveProjectSpawn("codex", { project: ATLAS, requestedId: reserved, requireCapacity: true }).kind).toBe("exhausted");
  setCodexAccountSpendCredits(reserved, true);
  expect(resolveResumeAccountId("codex", reserved, ATLAS)).toBe(reserved);
  expect(resolveContinuityAccount("codex", reserved, ATLAS).accountId).toBe(reserved);
  expect(accountManager.resolveProjectSpawn("codex", { project: ATLAS, requestedId: reserved, requireCapacity: true }).kind).toBe("available");
  expect(resolveResumeAccountId("codex", reserved, "another-project")).toBe(reserved);
  expect(resolveContinuityAccount("codex", reserved, "another-project").accountId).toBe(reserved);
  setCodexAccountSpendCredits(reserved, false);
  expect(() => resolveResumeAccountId("codex", reserved, ATLAS)).toThrow("paid-credit guard");
  expect(accountManager.resolveProjectSpawn("codex", { project: ATLAS, requestedId: reserved, requireCapacity: true }).kind).toBe("exhausted");
  setCodexAccountSpendCredits(reserved, true);
  const off = applySeatTickSettingsChange(applied.settings, { turbo: { enabled: false } }, {
    at: new Date(NOW + 1).toISOString(), actor: { kind: "gateway", conversationId: null, project: null, seatEpoch: null },
  });
  if (!off.ok) throw new Error(off.error);
  writeSeatTickSettings(ATLAS, off.settings);
  expect(resolveResumeAccountId("codex", reserved, ATLAS)).toBe(reserved);
  expect(resolveContinuityAccount("codex", reserved, ATLAS).accountId).toBe(reserved);
  expect(accountManager.resolveProjectSpawn("codex", { project: ATLAS, requestedId: reserved, requireCapacity: true }).kind).toBe("available");
});

let reserved = "";
let spare = "";
let claudeReserved = "";
let claudeSpare = "";

/** Writes one invented Claude sign-in; `over` is what this case is about. */
function signIn(accountId: string, over?: Record<string, unknown>): void {
  const { home } = listClaudeAccounts().find((account) => account.id === accountId)!;
  fs.writeFileSync(path.join(home, ".credentials.json"), claudeSignIn(over), { mode: 0o600 });
}

function seedAccounts(): void {
  const created = new Map<string, string>();
  for (const label of ["Reserved carrier", "Spare carrier"]) {
    const account = createManagedCodexAccount(label);
    fs.writeFileSync(path.join(account.home, "auth.json"), "{}", { mode: 0o600 });
    created.set(label, account.id);
  }
  reserved = created.get("Reserved carrier")!;
  spare = created.get("Spare carrier")!;
  /* A signed-in plan with no OAuth expiry in it: the account is present enough to
     be a candidate, and the Claude health pass then reads its metadata, finds
     nothing current or refreshable, and refuses by NAMING every account it
     considered — which is how the tests below read the candidate set without a
     network probe or a fake dependency between them and the rule. */
  for (const label of ["Reserved reviewer", "Spare reviewer"]) {
    const account = createManagedClaudeAccount(label);
    signIn(account.id);
    created.set(label, account.id);
  }
  claudeReserved = created.get("Reserved reviewer")!;
  claudeSpare = created.get("Spare reviewer")!;
}

/** A live sample with `usedPercent` burned, fresh enough to be believed. */
function observation(accountId: string, usedPercent: number) {
  return {
    engine: "codex" as const,
    accountId,
    authenticated: true,
    authCheckedAt: new Date(NOW - 1_000).toISOString(),
    limits: {
      session: { usedPercent, resetsAt: Math.floor(NOW / 1_000) + 3_600 },
      weekly: null,
      plan: "max",
      capturedAt: Math.floor((NOW - 1_000) / 1_000),
    },
    provenance: { source: "live" as const, reason: null, staleSince: null },
    observedAt: new Date(NOW - 1_000).toISOString(),
    bootId: "boot-manager-project-binding",
  };
}

function registryWith(
  routedTo: string,
  observations: (ReturnType<typeof observation> | ReturnType<typeof transcriptExhaustion>)[],
  claudeRoutedTo?: string,
): void {
  const registry = new AgentRegistry(path.join(STATE, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  registry.setEngineRouting("codex", routedTo);
  if (claudeRoutedTo) registry.setEngineRouting("claude", claudeRoutedTo);
  if (observations.length) {
    registry.recordQuotaEvaluation({
      engine: "codex",
      observations,
      signature: null,
      bootId: "boot-manager-project-binding",
      now: new Date(NOW).toISOString(),
      minimumGapMs: 60_000,
    });
  }
  setAgentRegistryForTests(registry);
}

function bind(account: string | string[], project = ATLAS, engine: "codex" | "claude" = "codex"): void {
  seedAccountSource(BINDINGS_SOURCE, {
    schemaVersion: 1,
    bindings: [account].flat().map(accountId => ({ engine, accountId, project, createdAt: new Date(NOW - 60_000).toISOString() })),
  });
}

beforeEach(() => {
  fs.rmSync(STATE, { recursive: true, force: true });
  fs.rmSync(path.join(SANDBOX, "accounts"), { recursive: true, force: true });
  setAgentRegistryForTests(null);
  resetProjectAliasesForTests();
  resetAccountCollectionsForTests();
  resetAdmissionReadsForTests();
  seedAccounts();
});

afterAll(() => {
  setAgentRegistryForTests(null);
  for (const [key, value] of [
    ["LLV_STATE_DIR", PREVIOUS.state],
    ["LLV_CODEX_HOME", PREVIOUS.codexHome],
    ["LLV_CLAUDE_HOME", PREVIOUS.claudeHome],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

/* The panel's "Next launch" and both launch seams answer from one rule: a
   default account whose sign-in lacks its token or its plan is passed over. */
test.each([
  ["no plan", { subscriptionType: null }],
  ["an empty token", { ["access" + "Token"]: "" }],
] as const)("a default Claude account with %s is never forecast and never launched on by itself", async (_gap, lacking) => {
  const { GET } = await import("@/app/api/account-project-bindings/route");
  const { NextRequest } = await import("next/server");
  const registry = new AgentRegistry(path.join(STATE, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const reset = Math.floor(NOW / 1_000) + 3_600;
  const expiresAt = NOW + 3_600_000;
  registry.setEngineRouting("claude", claudeReserved);
  setAgentRegistryForTests(registry);
  signIn(claudeSpare, { expiresAt });
  signIn(claudeReserved, { expiresAt, ...lacking });
  setSystemTime(new Date(NOW));
  // The health probe reads live usage when it may; never from the network here.
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 503 })) as unknown as typeof globalThis.fetch;
  const forecast = async () => (await (await GET(new NextRequest(`http://127.0.0.1/api/account-project-bindings?project=${ATLAS}`))).json() as
    { engines: { claude: { nextChosenAccountId: string | null; launchable: boolean } } }).engines.claude;
  const stage = () => {
    const picked = accountManager.resolveProjectSpawn("claude", { project: ATLAS });
    return picked.kind === "available" ? picked.account.accountId : null;
  };
  const headless = () => {
    const picked = accountManager.resolveHeadlessSpawn("claude", null, [], ATLAS);
    return picked.kind === "available" ? picked.account.accountId : null;
  };
  const direct = () => resolveHealthySpawnAccount("claude", undefined, ATLAS).then((picked) => picked.accountId, () => null);
  const everySeam = async () => ({ next: await forecast(), stage: stage(), headless: headless(), direct: await direct() });
  /* `account_limits` with its own production source; the call names no project. */
  const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
  const limits = async () => (await viewerMcpBindings().account_limits({ clientRequestId: crypto.randomUUID(), engine: "claude" }) as
    { accounts: { accountId: string; nextChosen?: boolean }[] }).accounts.find((account) => account.nextChosen)?.accountId ?? null;
  const observe = (usedPercent: number) => registry.recordQuotaObservations([{ ...observation(claudeSpare, usedPercent), engine: "claude" as const,
    limits: { session: { usedPercent, resetsAt: reset }, weekly: { usedPercent, resetsAt: reset }, plan: "max", capturedAt: Math.floor(NOW / 1_000) - 1 } }]);
  const takes = { next: { nextChosenAccountId: claudeSpare, launchable: true }, stage: claudeSpare, headless: claudeSpare, direct: claudeSpare };
  const refuses = { next: { nextChosenAccountId: null, launchable: false }, stage: null, headless: null, direct: null };
  try {
    /* The other account is unread, then has room, then is full. */
    expect(await everySeam()).toMatchObject(takes);
    expect(await limits()).toBe(claudeSpare);
    observe(40);
    expect(await everySeam()).toMatchObject(takes);
    observe(100);
    expect(await everySeam()).toMatchObject(refuses);
    expect(await limits()).toBeNull();
    /* The lacking account is all the project may use: the refusal says which one to sign in. */
    bind(claudeReserved, ATLAS, "claude");
    expect(await everySeam()).toMatchObject(refuses);
    await expect(resolveHealthySpawnAccount("claude", undefined, ATLAS)).rejects.toThrow("Re-login Reserved reviewer");
    expect(accountManager.resolveProjectSpawn("claude", { project: ATLAS }))
      .toEqual({ kind: "unavailable", allowedAccountIds: [claudeReserved], signInAgain: [claudeReserved] });
    expect(() => resolveContinuityAccount("claude", null, ATLAS)).toThrow(`sign in again: ${claudeReserved}`);
    expect(() => resolveResumeAccountId("claude", null, ATLAS)).toThrow(`sign in again: ${claudeReserved}`);
    /* Naming it by hand stays a deliberate choice, which the selector does not veto. */
    const named = accountManager.resolveProjectSpawn("claude", { project: ATLAS, requestedId: claudeReserved });
    expect(named.kind === "available" && named.account.accountId).toBe(claudeReserved);
    const chosen = await resolveHealthySpawnAccount("claude", claudeReserved, ATLAS).then((picked) => picked.accountId, (error: Error) => error.name);
    expect(chosen).toBe("subscriptionType" in lacking ? claudeReserved : "NoHealthyClaudeAccountError");
  } finally {
    globalThis.fetch = fetchBefore;
    setSystemTime();
  }
});

test("an unread Claude sign-in is never reported as one that lacks its token or its plan", async () => {
  registryWith(spare, [], claudeSpare);
  bind([claudeReserved, claudeSpare], ATLAS, "claude");
  signIn(claudeReserved, { subscriptionType: null });
  fs.writeFileSync(path.join(listClaudeAccounts().find((account) => account.id === claudeSpare)!.home, ".credentials.json"), "{", { mode: 0o600 });
  expect(accountManager.resolveProjectSpawn("claude", { project: ATLAS })).toMatchObject({ kind: "unavailable", signInAgain: [claudeReserved] });
  await expect(resolveHealthySpawnAccount("claude", undefined, ATLAS)).rejects.toThrow("credential store is unavailable");
  expect(catalogAccountRows("claude", [claudeReserved, claudeSpare, "gone"])).toEqual([
    { id: claudeReserved, authPresent: true, credentialGap: "no_subscription", credentialState: "present" },
    { id: claudeSpare, authPresent: true, credentialGap: undefined, credentialState: "unknown" }]);
  expect(await catalogAccountRowsAsync("claude", [claudeSpare])).toEqual(catalogAccountRows("claude", [claudeSpare]));
});

/** A Claude account's credentials file. */
const credentialsOf = (accountId: string) => path.join(listClaudeAccounts().find((account) => account.id === accountId)!.home, ".credentials.json");

test("a Claude account whose credentials are gone is named as one to sign in again", async () => {
  registryWith(spare, [], claudeReserved);
  bind(claudeReserved, ATLAS, "claude");
  const stage = () => accountManager.resolveProjectSpawn("claude", { project: ATLAS });
  const direct = () => resolveHealthySpawnAccount("claude", undefined, ATLAS).then(() => "", (error: Error) => error.message);
  fs.rmSync(credentialsOf(claudeReserved));
  expect(stage()).toEqual({ kind: "unavailable", allowedAccountIds: [claudeReserved], signInAgain: [claudeReserved] });
  expect(await direct()).toContain("Re-login Reserved reviewer in");
  expect(() => resolveContinuityAccount("claude", null, ATLAS)).toThrow(`sign in again: ${claudeReserved}`);
  expect(() => resolveResumeAccountId("claude", null, ATLAS)).toThrow(`sign in again: ${claudeReserved}`);

  /* One that cannot be read, or whose file others can read, is not known to be gone. */
  fs.writeFileSync(credentialsOf(claudeReserved), "{", { mode: 0o600 });
  expect(stage()).toEqual({ kind: "unavailable", allowedAccountIds: [claudeReserved] });
  expect(await direct()).toContain("credential store is unavailable");
  signIn(claudeReserved);
  fs.chmodSync(credentialsOf(claudeReserved), 0o644);
  expect(stage()).toEqual({ kind: "unavailable", allowedAccountIds: [claudeReserved] });
  expect(await direct()).not.toContain("Re-login");

  /* Beside another: only the one known to be gone is named, and a hidden one is
     neither named nor taken for the store being unavailable. */
  bind([claudeReserved, claudeSpare], ATLAS, "claude");
  fs.rmSync(credentialsOf(claudeSpare));
  expect(stage()).toMatchObject({ kind: "unavailable", signInAgain: [claudeSpare] });
  expect(await direct()).toContain("Re-login Spare reviewer in");
  fs.writeFileSync(credentialsOf(claudeReserved), "{", { mode: 0o600 });
  fs.chmodSync(credentialsOf(claudeReserved), 0o600);
  setClaudeAccountInactive(claudeReserved, true);
  expect(await direct()).toContain("Re-login Spare reviewer in");
  setClaudeAccountInactive(claudeReserved, false);
  fs.rmSync(credentialsOf(claudeReserved));
  setClaudeAccountInactive(claudeSpare, true);
  expect(stage()).toEqual({ kind: "unavailable", allowedAccountIds: [claudeReserved], signInAgain: [claudeReserved] });
  expect(await direct()).toContain("Re-login Reserved reviewer in");

  /* A project with no list of its own hears the same. */
  setClaudeAccountInactive(claudeSpare, false);
  clearAccountFixture(BINDINGS_SOURCE);
  expect(await direct()).toContain("Re-login Main, Reserved reviewer or Spare reviewer in");
});

/* The other allowed account is at its limit: one sign-in would let the work
   start before that limit resets, so every refusal says which. */
test.each([
  ["without its plan", true], ["without its token", true], ["without its credentials", true],
  ["unread", false], ["hidden", false], ["at its limit too", false],
] as const)("beside a full account, a refusal over a Claude account %s names it: %p, and keeps the reset", async (state, named) => {
  registryWith(spare, [], claudeReserved);
  bind([claudeReserved, claudeSpare], ATLAS, "claude");
  const full = { ...observation(claudeSpare, 100), engine: "claude" as const };
  const later = { ...observation(claudeReserved, 100), engine: "claude" as const };
  later.limits.session.resetsAt += 3_600;
  agentRegistry().recordQuotaObservations(state === "at its limit too" ? [full, later] : [full]);
  signIn(claudeSpare, { expiresAt: NOW + 7_200_000 });
  signIn(claudeReserved, { expiresAt: NOW + 7_200_000, ...(state === "without its token" ? { ["access" + "Token"]: "" }
    : state === "without its plan" || state === "hidden" ? { subscriptionType: null } : {}) });
  if (state === "without its credentials") fs.rmSync(credentialsOf(claudeReserved));
  if (state === "unread") fs.writeFileSync(credentialsOf(claudeReserved), "{", { mode: 0o600 });
  if (state === "hidden") setClaudeAccountInactive(claudeReserved, true);
  const allowedAccountIds = state === "hidden" ? [claudeSpare] : [claudeReserved, claudeSpare];
  const resetsAt = full.limits.session.resetsAt;
  const message = `no allowed claude account has capacity for project ${ATLAS} (allowed claude accounts: ${allowedAccountIds.join(", ")}); `
    + `resetsAt=${new Date(resetsAt * 1_000).toISOString()}${named ? `; sign in again: ${claudeReserved}` : ""}`;
  const said = async (launch: () => unknown) => { try { await launch(); return "launched"; } catch (error) { return (error as Error).message; } };
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 503 })) as unknown as typeof globalThis.fetch;
  setSystemTime(new Date(NOW));
  try {
    for (const ranking of [undefined, "seat-recovery"] as const) {
      const stage = accountManager.resolveProjectSpawn("claude", { project: ATLAS, ranking });
      expect(stage).toEqual({ kind: "exhausted", resetsAt, allowedAccountIds, ...(named ? { signInAgain: [claudeReserved] } : {}) });
      if (stage.kind === "available") throw new Error("the pool has no account left");
      expect(new ProjectAccountRefusedError(stage, "claude", ATLAS).message).toBe(message);
      /* A member who may not see the accounts learns neither the name nor the reset. */
      expect(new ProjectAccountRefusedError(stage, "claude", ATLAS, undefined, true).message).toBe(`no claude account can take work for project ${ATLAS} right now`);
      expect(await said(() => resolveHealthySpawnAccount("claude", undefined, ATLAS, null, undefined, ranking))).toBe(message);
    }
    expect(await said(() => resolveContinuityAccount("claude", null, ATLAS))).toBe(message);
    expect(await said(() => resolveResumeAccountId("claude", null, ATLAS))).toBe(message);
  } finally {
    globalThis.fetch = fetchBefore;
    setSystemTime();
  }
});

/* A seat replacement keeps to accounts with room when one is known. Room read
   on an account no launch may take says nothing about the others. */
test.each(["hidden", "without its plan", "without its token", "without its credentials", "signed in"] as const)("a seat replacement beside a default account with room that is %s", async (state) => {
  registryWith(spare, [], claudeReserved);
  agentRegistry().recordQuotaObservations([{ ...observation(claudeReserved, 40), engine: "claude" as const }]);
  bind([claudeReserved, claudeSpare], ATLAS, "claude");
  const expiresAt = NOW + 3_600_000;
  signIn(claudeSpare, { expiresAt });
  signIn(claudeReserved, { expiresAt, ...(state === "without its plan" ? { subscriptionType: null } : state === "without its token" ? { ["access" + "Token"]: "" } : {}) });
  if (state === "without its credentials") fs.rmSync(credentialsOf(claudeReserved));
  if (state === "hidden") setClaudeAccountInactive(claudeReserved, true);
  const taken = state === "signed in" ? claudeReserved : claudeSpare;
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 503 })) as unknown as typeof globalThis.fetch;
  setSystemTime(new Date(NOW));
  try {
    for (const ranking of ["seat-recovery", undefined] as const) {
      const stage = accountManager.resolveProjectSpawn("claude", { project: ATLAS, ranking });
      expect(stage.kind === "available" && stage.account.accountId).toBe(taken);
      expect((await resolveHealthySpawnAccount("claude", undefined, ATLAS, null, undefined, ranking)).accountId).toBe(taken);
    }
  } finally {
    globalThis.fetch = fetchBefore;
    setSystemTime();
  }
});

test("the health pass never settles on a sign-in without its plan, and its refusal names both to repair", async () => {
  registryWith(spare, [], claudeReserved);
  bind([claudeReserved, claudeSpare], ATLAS, "claude");
  signIn(claudeReserved, { expiresAt: Date.now() + 3_600_000, subscriptionType: null });
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 503 })) as unknown as typeof globalThis.fetch;
  try {
    /* The other sign-in names no expiry, so the health pass refuses it. */
    for (const ranking of ["seat-recovery", undefined] as const) {
      await expect(resolveHealthySpawnAccount("claude", undefined, ATLAS, null, undefined, ranking)).rejects.toThrow("Re-login Reserved reviewer or Spare reviewer in");
    }
  } finally { globalThis.fetch = fetchBefore; }
});

test("a hidden Claude account is neither launched on by itself nor named among the sign-ins to repair", async () => {
  registryWith(spare, [], claudeReserved);
  const refusal = () => resolveHealthySpawnAccount("claude", undefined, ATLAS).then(() => "", (error: Error) => error.message);
  /* Both sign-ins fail the health pass, so its refusal lists what it considered. */
  expect(await refusal()).toContain("Spare reviewer");
  setClaudeAccountInactive(claudeSpare, true);
  expect(await refusal()).toContain("Re-login Main or Reserved reviewer in");
  signIn(claudeReserved, { subscriptionType: null });
  expect(await refusal()).toContain("Re-login Main or Reserved reviewer in");
});

test("a decision form offers only accounts whose sign-in can take the work", async () => {
  const { signedInClaudeAccounts } = await import("./claudeAccountDecisionForms");
  bind([claudeReserved, claudeSpare], ATLAS, "claude");
  expect(signedInClaudeAccounts(ATLAS).map((account) => account.id)).toEqual([claudeReserved, claudeSpare]);
  signIn(claudeSpare, { subscriptionType: null });
  expect(signedInClaudeAccounts(ATLAS).map((account) => account.id)).toEqual([claudeReserved]);
});

test("an automatic pick on a bound project is drawn from the pool, not the engine's routing", () => {
  /* The engine is routed at the spare account and the project is bound to the
     reserved one. Nothing names an account, so this is the Viewer choosing —
     and what it may choose from is the pool, not what it happens to be
     pointing at. */
  registryWith(spare, []);
  bind(reserved);

  const project = accountManager.resolveProjectSpawn("codex", { project: ATLAS });
  expect(project.kind).toBe("available");
  expect(project.kind === "available" && project.account.accountId).toBe(reserved);

  const headless = accountManager.resolveHeadlessSpawn("codex", null, [], ATLAS);
  expect(headless.kind).toBe("available");
  expect(headless.kind === "available" && headless.account.accountId).toBe(reserved);
});

test("every allowed account out of capacity is reported, never widened to the idle one next door", () => {
  /* The reserved account has a fresh zero-capacity sample and the spare has
     plenty. Widening here is the whole failure the pool exists to prevent, so
     both automatic seams report a shortage and let the work wait. */
  registryWith(spare, [observation(reserved, 100), observation(spare, 5)]);
  bind(reserved);

  const project = accountManager.resolveProjectSpawn("codex", { project: ATLAS });
  expect(project.kind).toBe("exhausted");
  expect(project.kind === "exhausted" && project.allowedAccountIds).toEqual([reserved]);

  expect(accountManager.resolveHeadlessSpawn("codex", null, [], ATLAS).kind).toBe("exhausted");
});

test("headless admission skips a preferred 100% account for another account in the same project pool", () => {
  registryWith(reserved, [observation(reserved, 100), observation(spare, 25)]);
  bind([reserved, spare]);

  const selected = accountManager.resolveHeadlessSpawn("codex", reserved, [], ATLAS);
  expect(selected.kind === "available" && selected.account.accountId).toBe(spare);
});

test("the owner quota switch reads the current grant and quota and its send requires a committed successor", async () => {
  const { emptyLaunchProfile } = await import("./migration/contracts");
  const { deliveryDedupToken } = await import("@/lib/runtime/deliveryDedup");
  const { procBackend } = await import("@/lib/proc");
  const { OWNER_QUOTA_SWITCH_PREFIX, readOwnerQuotaFailure, selectOwnerQuotaAccount } = await import("@/lib/externalRelay/ownerQuota");
  const { ownerQuotaSwitchFence, ownerRelayOperationAuthorized } = await import("@/lib/externalRelay/ownerAuthority");
  const { reserveRun, updateRelayStore, newTargetSettings, dropRun } = await import("@/lib/externalRelay/store");
  const { legacyRequesterId } = await import("@/lib/externalRelay/trustedRequesters");
  setSystemTime(NOW);
  try {
    registryWith(reserved, [observation(reserved, 100), observation(spare, 25)]);
    bind(reserved);
    const registry = agentRegistry();
    const requestId = "quota-fence-fixture";
    const original = `relay-owner-${requestId}`;
    const switchId = `${OWNER_QUOTA_SWITCH_PREFIX}${requestId}`;
    const at = new Date(NOW).toISOString();
    const artifact = path.join(STATE, "quota-fence.jsonl");
    const text = "Continue the current request";
    const message = `<!-- llv:structured-user dedup=${deliveryDedupToken(original)} -->\n${text}`;
    const rows = [
      { type: "task_started", turn_id: "fixture-turn" },
      { type: "item_completed", turn_id: "fixture-turn", item: { type: "UserMessage", content: [{ type: "text", text: message }] } },
      { type: "task_complete", turn_id: "fixture-turn", last_agent_message: null, error: { codex_error_info: "usage_limit_exceeded" } },
    ];
    fs.writeFileSync(artifact, rows.map(payload => JSON.stringify({ type: "event_msg", timestamp: at, payload })).join("\n") + "\n");
    registry.reconcileConversations([{ engine: "codex", path: artifact, accountId: reserved,
      launchProfile: emptyLaunchProfile({ cwd: STATE, project: ATLAS, model: "fixture-model", effort: "low" }),
      turn: { state: "terminal", source: "lifecycle", terminalAt: at }, observedAt: at }]);
    const conversation = registry.conversationForPath(artifact)!;
    const held = registry.holdDelivery(conversation.id, text, original, "text", [], null, { operationId: original });
    registry.recordDeliveryOutcome(held.id, "delivered");
    const cut = (await readOwnerQuotaFailure(registry, conversation.id, original, at))?.cut;
    expect(cut).toBeDefined();
    const target = { ...newTargetSettings({ target_id: "target_1", name: "Fixture", answered_by: "install", fallback: "none" }),
      project: ATLAS, engine: "codex" as const, ownerTier: true };
    expect(selectOwnerQuotaAccount(registry, conversation.id, target, cut!)).toBeNull();
    bind([reserved, spare]);
    expect(selectOwnerQuotaAccount(registry, conversation.id, target, cut!)).toBe(spare);
    const relay = { id: "relay_quota_fence", origin: "http://127.0.0.1:1", api_base: "http://127.0.0.1:1/v1", credential: "fixture",
      name: "Fixture", description: "", paused: false, pairedAt: at, targets: [target],
      owner: { namespace: "telegram", id: "101", display_name: "Owner", handle: null },
      limits: { max_response_bytes: 4096, max_wait_s: 25, max_answer_chars: 100 } };
    updateRelayStore(store => ({ ...store, relays: [relay] }));
    const retryId = `${original}-quota`;
    reserveRun({ requestId, leaseId: "fixture-lease", relayId: relay.id, targetId: target.id, conversationId: conversation.id,
      ownerTurn: { clientAttemptId: original, restartRetries: 1, admissionComplete: true, rawRequest: { chat: { type: "private" } },
        entry: { id: legacyRequesterId(target.id), kind: "paired-owner", label: "Owner", project: ATLAS, tier: "owner" },
        continuation: { operationId: retryId, deadlineAt: new Date(NOW + 60_000).toISOString(),
          quota: { ...cut!, switchId, project: ATLAS, targetAccountId: spare } } },
      ownerPid: process.pid, ownerIdentity: procBackend.processIdentity(process.pid), childPid: null, childIdentity: null, runDir: STATE, startedAt: at }, 1);
    try {
      const fence = ownerQuotaSwitchFence(switchId, conversation.id);
      expect(() => fence.authorize(spare)).not.toThrow();
      expect(() => fence.authorize(reserved)).toThrow("authority changed");
      expect(() => ownerQuotaSwitchFence(switchId, "conversation_wrong").authorize(spare)).toThrow("authority changed");
      expect(ownerRelayOperationAuthorized(retryId, conversation.id)).toBe(false);
      bind(reserved);
      expect(() => fence.authorize(spare)).toThrow("authority changed");
      bind([reserved, spare]);
      setSystemTime(NOW + 60_000);
      expect(() => fence.authorize(spare)).toThrow("authority changed");
    } finally { dropRun(requestId); }
  } finally { setSystemTime(); }
});

test("a preference for an account outside the pool orders nothing and widens nothing", () => {
  /* `resolveHeadlessSpawn` passes its requested id as a PREFERENCE. A
     preference the project forbids must not become a selection. */
  registryWith(spare, [observation(reserved, 5), observation(spare, 1)]);
  bind(reserved);

  const headless = accountManager.resolveHeadlessSpawn("codex", spare, [], ATLAS);
  expect(headless.kind === "available" && headless.account.accountId).toBe(reserved);
});

test("a binding record that cannot be read refuses both automatic seams", () => {
  /* Damaged, not absent. Answered as "unbound" this reads as "every account is
     allowed", which is the fence disappearing in the one condition where it
     matters most — so the pick is refused and the operator is named the record
     to repair. */
  registryWith(spare, []);
  fs.mkdirSync(STATE, { recursive: true });
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [{ engine: "codex" }] });

  expect(() => accountManager.resolveProjectSpawn("codex", { project: ATLAS }))
    .toThrow(AccountProjectBindingsUnreadableError);
  expect(() => accountManager.resolveHeadlessSpawn("codex", null, [], ATLAS))
    .toThrow(AccountProjectBindingsUnreadableError);
});

test("a project with no binding uses capacity on both launch paths", () => {
  registryWith(spare, [observation(spare, 5)]);

  const project = accountManager.resolveProjectSpawn("codex", { project: ATLAS });
  expect(project.kind === "available" && project.account.accountId).toBe(spare);
  expect(listCodexAccounts().some((account) => account.id === reserved)).toBe(true);

  const headless = accountManager.resolveHeadlessSpawn("codex", null, [], ATLAS);
  expect(headless.kind === "available" && headless.account.accountId).toBe(spare);
});

test("Claude selector inputs survive launch receipt reopen and replay after newer quota observations", () => {
  // Keep the resolver's live freshness clock aligned with these NOW-based samples.
  setSystemTime(new Date(NOW));
  try {
    const file = path.join(STATE, "registry.json");
    const registry = new AgentRegistry(file, undefined, undefined, { sqliteMode: "off" });
    registry.setEngineRouting("claude", claudeReserved);
    const sample = (accountId: string, usedPercent: number) => ({ ...observation(accountId, usedPercent),
      engine: "claude" as const,
      limits: { session: { usedPercent, resetsAt: Math.floor(NOW / 1_000) + 86_400 },
        weekly: { usedPercent, resetsAt: Math.floor(NOW / 1_000) + 5 * 86_400 }, plan: "pro",
        capturedAt: Math.floor((NOW - 1_000) / 1_000) },
    });
    registry.recordQuotaObservations([sample(claudeReserved, 40), sample(claudeSpare, 90)]);
    setAgentRegistryForTests(registry);
    const selected = accountManager.resolveProjectSpawn("claude", { project: ATLAS, model: "fable" });
    expect(selected.kind).toBe("available");
    if (selected.kind !== "available") throw new Error("expected a selected Claude account");
    const snapshot = selected.accountSelection!;
    expect(Number.isFinite(Date.parse(snapshot.selectedAt))).toBe(true);
    expect(snapshot).toMatchObject({ model: "fable", selectedAccountId: claudeReserved,
      reason: "headroom", thresholdPercent: 100, observationFresh: true, authFresh: true,
      windows: [{ name: "session", usedPercent: 40 }, { name: "weekly", usedPercent: 40 }] });
    const launched = registry.beginSpawn("claude", "/fixture/repo", { model: "fable", title: "Fixture stage", accountSelection: snapshot });
    const original = launched.launchProfile.accountSelection;
    registry.recordQuotaObservation(sample(claudeReserved, 100));
    const reopened = new AgentRegistry(file, undefined, undefined, { sqliteMode: "off" });
    expect(reopened.spawnReceipt(launched.launchId)?.launchProfile.accountSelection).toEqual(original);
    expect(reopened.spawnReceipt(launched.launchId)?.launchProfile.accountSelection?.windows[0]?.usedPercent).toBe(40);
  } finally {
    setSystemTime();
  }
});

/**
 * The third automatic seam, and the one no test reached: `/api/spawn` does not
 * resolve through `resolveProjectSpawn`. A raw launch that names no account
 * goes to `resolveHealthySpawnAccount`, and every spawn surface the Viewer has
 * rides on it — the board's own button, the orchestrator seat and the scheduled
 * report launcher among them. Each test below states what the seam answers on
 * an UNBOUND project as well, so the pool is visibly what decided, rather than
 * the routing agreeing by accident.
 */
test("the direct launch seam draws its automatic pick from the pool, not the engine's routing (#1279)", async () => {
  registryWith(spare, []);

  /* Routed at the spare account and the project bound to the reserved one. */
  bind(reserved);
  expect((await resolveHealthySpawnAccount("codex", undefined, ATLAS)).accountId).toBe(reserved);
  /* Unbound, the same call answers with the routing, exactly as it always did
     — so the line above is the pool overriding it, not a coincidence. */
  clearAccountFixture(BINDINGS_SOURCE);
  expect((await resolveHealthySpawnAccount("codex", undefined, ATLAS)).accountId).toBe(spare);
});

test("the direct launch seam refuses an allowed account that is out of capacity, rather than launching on it (#1279)", async () => {
  /* Being IN the pool is not the same as having room in it. The reserved
     account is the project's only allowed account and carries a fresh,
     confirmed, zero-capacity sample; the spare is idle and outside the pool.
     The seam used to take the first allowed id and resolve it on the spot,
     consulting the pool and never the quota — so this launch went onto an
     account that could not serve it, and the idle account next door was never
     the answer either. */
  registryWith(spare, [observation(reserved, 100), observation(spare, 5)]);
  bind(reserved);

  const refused = await resolveHealthySpawnAccount("codex", undefined, ATLAS)
    .then(() => null, (error: unknown) => error);
  expect((refused as Error).name).toBe("ProjectAccountRefusedError");
  expect((refused as Error).message).toContain("no allowed codex account has capacity");
  expect((refused as Error).message).toContain(reserved);
  /* And the idle account outside the pool is not offered as a way around it. */
  expect((refused as Error).message).not.toContain(spare);

  /* The same shortage on an UNBOUND project changes nothing: no boundary was
     drawn, so the routing account is resolved exactly as it always was. */
  clearAccountFixture(BINDINGS_SOURCE);
  expect((await resolveHealthySpawnAccount("codex", undefined, ATLAS)).accountId).toBe(spare);
});

test("the direct launch's health pass considers the pool's accounts and no others (#1279)", async () => {
  registryWith(spare, [], claudeSpare);
  /* None of these homes carries an OAuth credential, so the pass admits none
     and refuses. Bound, that refusal is reported against the pool it drew
     from, with the pass's own reason kept after it so the operator learns
     which account to repair. */
  bind(claudeReserved, ATLAS, "claude");
  const fenced = await resolveHealthySpawnAccount("claude", undefined, ATLAS)
    .then(() => null, (error: unknown) => error);
  expect((fenced as Error).name).toBe("ProjectAccountRefusedError");
  expect((fenced as Error).message).toContain(`allowed claude accounts: ${claudeReserved}`);
  expect((fenced as Error).message).toContain("Re-login");
  /* The candidate set the pass actually looked at, read out of its own
     message rather than asserted about the seam's inputs. */
  expect((fenced as Error).message).not.toContain(claudeSpare);

  clearAccountFixture(BINDINGS_SOURCE);
  const unbound = await resolveHealthySpawnAccount("claude", undefined, ATLAS)
    .then(() => null, (error: unknown) => error);
  /* Unbound, every Claude account in the catalogue is a candidate, and the
     failure is the seam's own — unwrapped and unqualified by any pool, which
     is both the historical behaviour and the width the pool removed above. */
  expect((unbound as { accountIds?: string[] }).accountIds)
    .toEqual(listClaudeAccounts().map((account) => account.id).sort());
  expect((unbound as { accountIds?: string[] }).accountIds).toContain(claudeSpare);
});

/**
 * THE RULE #1279 SHIPPED WITH, AND THE HALF OF IT THE OPERATOR OVERTURNED.
 *
 * As shipped, a launch that NAMED an account was checked against the pool and
 * REFUSED when the pool did not contain it. That refusal is now gone, by
 * explicit operator directive (2026-09-10): the binding is a default for what
 * the Viewer picks BY ITSELF, and a control a person works is a capability. It
 * is the rule `explicitAccountChoice` has stated in `projectBindings.ts` since
 * #1279 — the two switch seams honoured it and the launch seam did not.
 *
 * Do not restore the refusal. What it actually produced in production: the
 * orchestrator's rotate draft prefills the INCUMBENT's account, so a seat that
 * was already running outside its project's pool could not be rotated at all,
 * and the panel answered "the last designation failed" over a live incumbent.
 *
 * The other half stands and is asserted beside it in every test below: nothing
 * the Viewer picks by itself may leave the pool.
 */
test("an explicitly named account outside the pool LAUNCHES at the direct seam, and capacity never speaks for it", async () => {
  registryWith(spare, [observation(reserved, 100), observation(spare, 5)]);
  bind(reserved);

  /* In the pool and exhausted: naming it still resolves — nobody may quietly
     substitute an account somebody asked for, which is unchanged. */
  expect((await resolveHealthySpawnAccount("codex", reserved, ATLAS)).accountId).toBe(reserved);
  /* Outside the pool: the choice is carried out, on the account named. */
  expect((await resolveHealthySpawnAccount("codex", spare, ATLAS)).accountId).toBe(spare);
});

test("the AUTOMATIC pick still refuses the very account an explicit choice may have", async () => {
  /* The same account, the same project, the same record — the difference is
     only whether anybody named it. Both readings in one test on purpose: an
     explicit choice widening the automatic pick is the failure mode this
     change could have introduced. */
  registryWith(spare, [observation(reserved, 5), observation(spare, 5)]);
  bind(reserved);

  expect((await resolveHealthySpawnAccount("codex", spare, ATLAS)).accountId).toBe(spare);
  /* Nothing named: the pool decides, and the spare account is not in it. */
  expect((await resolveHealthySpawnAccount("codex", undefined, ATLAS)).accountId).toBe(reserved);
  /* And a PREFERENCE for it — the shape every automatic caller passes — is
     still ordering only, so it cannot reach outside the pool either. */
  const headless = accountManager.resolveHeadlessSpawn("codex", spare, [], ATLAS);
  expect(headless.kind === "available" && headless.account.accountId).toBe(reserved);
  const owned = accountManager.resolveProjectSpawn("codex", { project: ATLAS, requestedId: spare });
  expect(owned.kind).toBe("not_allowed");
});

test("an explicitly named Claude account outside the pool goes THROUGH the health pass, not around it", async () => {
  /* The named account must not be filtered out of the candidate set: filtered,
     the pass reports "the request named nobody I have" and silently launches on
     the automatic account instead — the substitution this seam refuses to make
     everywhere else. Neither Claude home here carries a usable credential, so
     the pass refuses BOTH; what this asserts is which account it was asked
     about, read out of its own message. */
  registryWith(spare, [], claudeReserved);
  bind(claudeReserved, ATLAS, "claude");

  const refused = await resolveHealthySpawnAccount("claude", claudeSpare, ATLAS)
    .then(() => null, (error: unknown) => error);
  expect(refused).not.toBeNull();
  /* The failure is the health pass's own — an unauthenticated account is still
     an unauthenticated account — and it names the account that was CHOSEN. */
  expect((refused as Error).name).not.toBe("ProjectAccountRefusedError");
  expect((refused as { accountIds?: string[] }).accountIds).toContain(claudeSpare);
});

test("the incumbent fallback reaches the health check and remains excluded from new seats", async () => {
  registryWith(reserved, [observation(reserved, 25), observation(spare, 5)], claudeReserved);
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [
    { engine: "codex", accountId: reserved, project: ATLAS, createdAt: new Date(NOW).toISOString() },
    { engine: "codex", accountId: spare, project: ATLAS, createdAt: new Date(NOW).toISOString(), fallback: true },
    { engine: "claude", accountId: claudeReserved, project: ATLAS, createdAt: new Date(NOW).toISOString(), fallback: true },
  ] });
  const rotate = (id?: string, incumbent?: string) =>
    resolveHealthySpawnAccount("codex", id, ATLAS, null, undefined, "seat-recovery", incumbent);
  expect((await rotate(spare, spare)).accountId).toBe(spare);
  expect((await rotate()).accountId).toBe(reserved);
  await expect(rotate(spare, reserved)).rejects.toThrow("is not allowed");
  // No valid credentials in this fixture. A retained Claude account must
  // still reach the normal authentication check.
  const refused = await resolveHealthySpawnAccount("claude", claudeReserved, ATLAS, null, undefined, "seat-recovery", claudeReserved)
    .then(() => null, (error: unknown) => error);
  expect((refused as { accountIds?: string[] }).accountIds).toContain(claudeReserved);
  await expect(resolveHealthySpawnAccount("claude", claudeSpare, ATLAS, null, undefined, "seat-recovery", claudeSpare))
    .rejects.toThrow(`allowed claude accounts: ${claudeReserved}`);
});

test("a damaged binding record refuses the AUTOMATIC pick and stands out of an explicit choice's way", async () => {
  registryWith(spare, []);
  fs.mkdirSync(STATE, { recursive: true });
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [{ engine: "codex" }] });

  /* Nothing named: no pool can be seen, so nothing may be picked. */
  expect(resolveHealthySpawnAccount("codex", undefined, ATLAS))
    .rejects.toThrow(AccountProjectBindingsUnreadableError);
  /* Named: a file this process cannot parse is not a decision anybody made,
     and it does not get to veto a control the operator worked. */
  expect((await resolveHealthySpawnAccount("codex", spare, ATLAS)).accountId).toBe(spare);
});

test("an unbound project with nothing routed keeps the engine-default fallback for a named account that is gone", async () => {
  /* `available` with a NULL account id is a real answer, not a missing one: no
     pool, no routing, and the fallback IS the engine's own default. Reading the
     absent id as an absent ANSWER turns this into a throw — which is what the
     record-unreadable guard beside it must not reach past. */
  /* Its OWN registry file: the shared one carries routing written by the tests
     above, and routing is exactly what must be absent here. */
  const registry = new AgentRegistry(path.join(SANDBOX, "unrouted-registry.json"), undefined, undefined, { sqliteMode: "off" });
  setAgentRegistryForTests(registry);
  expect(registry.engineRouting("codex").activeAccountId).toBeNull();
  clearAccountFixture(BINDINGS_SOURCE);

  const resolved = await resolveHealthySpawnAccount("codex", "codex-account-that-was-deleted", ATLAS);
  expect(listCodexAccounts().some((account) => account.id === resolved.accountId)).toBe(true);
  /* And it says so: the account the request named was not the one it got. */
  expect(resolved.requestedAdmission).toBeDefined();
});

test("a damaged record leaves a named CLAUDE account nowhere to degrade onto either", async () => {
  /* The Codex branch's guard has a Claude twin, and it is easy to miss: there,
     "no pool" arrives as `allowed === null`, which is also how an UNBOUND
     project reads — so the candidate set would quietly become every Claude
     account, and a named-but-inadmissible one would degrade onto whichever the
     health pass picked. The record was never read; nothing may be picked from
     it. Both homes here carry an unusable credential, so the pass refuses
     either way; what this asserts is which account it was ASKED about. */
  registryWith(spare, [], claudeSpare);
  fs.mkdirSync(STATE, { recursive: true });
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [{ engine: "codex" }] });

  const refused = await resolveHealthySpawnAccount("claude", claudeReserved, ATLAS)
    .then(() => null, (error: unknown) => error);
  expect(refused).not.toBeNull();
  expect((refused as { accountIds?: string[] }).accountIds).toEqual([claudeReserved]);
  expect((refused as { accountIds?: string[] }).accountIds).not.toContain(claudeSpare);
});

test("a damaged record and a named account that is GONE answers about the record, not about logins", async () => {
  /* The one corner where narrowing the candidate set could hand the operator
     the wrong repair: with no pool readable and the named account deleted, the
     set is empty and the health pass would refuse with "no healthy Claude
     account is available. Re-login…" — a true sentence about a state nobody is
     in. Both engines name the thing that is actually wrong. */
  registryWith(spare, [], claudeSpare);
  fs.mkdirSync(STATE, { recursive: true });
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [{ engine: "codex" }] });

  const claude = await resolveHealthySpawnAccount("claude", "claude-account-that-was-deleted", ATLAS)
    .then(() => null, (error: unknown) => error);
  expect(claude).toBeInstanceOf(AccountProjectBindingsUnreadableError);
  expect((claude as Error).message).toContain("account-project-bindings.json");
  expect((claude as Error).message).not.toContain("Re-login");

  /* Codex says it its own way, naming the account the request asked for. */
  const codex = await resolveHealthySpawnAccount("codex", "codex-account-that-was-deleted", ATLAS)
    .then(() => null, (error: unknown) => error);
  expect((codex as Error).message).toContain("codex-account-that-was-deleted");
});

test("a damaged record leaves a named account that does NOT exist with nowhere to fall back to", async () => {
  /* The fallback below the named account is the AUTOMATIC pick, and on an
     unreadable record there isn't one. Falling back here would be the machine
     selecting with the fence unread — the exact inversion the refusal above
     exists to prevent, arrived at through the explicit path. */
  registryWith(spare, []);
  fs.mkdirSync(STATE, { recursive: true });
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [{ engine: "codex" }] });

  expect(resolveHealthySpawnAccount("codex", "codex-account-that-was-deleted", ATLAS))
    .rejects.toThrow();
});

/**
 * The last seam that could still choose an account without being asked: the
 * RESUME of an existing conversation. It resolved through `resolveSpawn`,
 * whose second argument is nullable — and a null there silently answered with
 * the engine's routing account, reading neither the pool nor any quota. The
 * two halves are separated below because they are different questions.
 */
test("a resume of work that records an account continues on it, pool or no pool (#1279)", () => {
  /* The conversation's session lives in that account's home. Nobody is
     choosing here, so neither the pool nor a spent quota may re-seat it —
     resuming anywhere else would resume nothing. */
  registryWith(spare, [observation(spare, 100)]);
  bind(reserved);

  expect(resolveContinuityAccount("codex", spare, ATLAS).accountId).toBe(spare);
});

test("a resume of work that records no account draws from the pool, not the engine's routing (#1279)", () => {
  /* Routed at the spare account, bound to the reserved one, and the
     conversation names neither — an adopted thread whose account was never
     recorded. That makes this resume a PICK, and a pick draws from the pool.
     Both accounts carry room, so the pool is the only thing left deciding. */
  registryWith(spare, [observation(reserved, 5), observation(spare, 5)]);
  bind(reserved);
  expect(resolveContinuityAccount("codex", null, ATLAS).accountId).toBe(reserved);

  /* Unbound, the same call answers with the routing account exactly as it
     always did, so the line above is the pool deciding rather than agreeing. */
  clearAccountFixture(BINDINGS_SOURCE);
  expect(resolveContinuityAccount("codex", null, ATLAS).accountId).toBe(spare);
});

test("a resume that has to pick reports an exhausted pool instead of the idle account beside it (#1279)", () => {
  registryWith(spare, [observation(reserved, 100), observation(spare, 5)]);
  bind(reserved);

  const refused = (() => { try { resolveContinuityAccount("codex", null, ATLAS); return null; } catch (error) { return error; } })();
  expect((refused as Error).name).toBe("ProjectAccountRefusedError");
  expect((refused as Error).message).toContain("no allowed codex account has capacity");
  expect((refused as Error).message).not.toContain(spare);
});

test("a damaged binding record refuses a resume that has to pick, and only that one (#1279)", () => {
  registryWith(spare, []);
  fs.mkdirSync(STATE, { recursive: true });
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [{ engine: "codex" }] });

  expect(() => resolveContinuityAccount("codex", null, ATLAS)).toThrow(AccountProjectBindingsUnreadableError);
  /* A record nobody can read never vetoes continuity: the conversation is
     already running there and no routing decision is being taken. */
  expect(resolveContinuityAccount("codex", spare, ATLAS).accountId).toBe(spare);
});

/**
 * The same two halves one layer lower, for the LEGACY resume-spec builder.
 *
 * `resumeSpecFor` is handed PROVENANCE rather than a decision — the registry's
 * record of where the transcript ran — and provenance can be empty (an adopted
 * conversation) or name an account that has since been deleted. Neither was a
 * refusal: inside the shared transcript store, where every cut-over home
 * resolves to one root and the path names no owner (#935), the ownership
 * fallback answered from the engine's ACTIVE account. That is a pick, and it
 * read neither the pool nor any quota to make it.
 */
test("a resume-spec account that provenance still names is continuity, pool and capacity both silent (#1279)", () => {
  /* Bound elsewhere AND out of capacity, and it still wins: the session lives
     in that home, so nothing here is choosing anything. */
  registryWith(reserved, [observation(spare, 100)]);
  bind(reserved);

  expect(resolveResumeAccountId("codex", spare, ATLAS)).toBe(spare);
});

test("a resume-spec account provenance cannot supply is drawn from the pool, not the engine's routing (#1279)", () => {
  registryWith(spare, [observation(reserved, 5), observation(spare, 5)]);
  bind(reserved);

  /* Nothing recorded — the adopted conversation, which is most of the live
     ones — and an id naming an account the machine no longer has. Both are
     "nobody chose", and the fallback answered both from the routed account. */
  expect(resolveResumeAccountId("codex", null, ATLAS)).toBe(reserved);
  expect(resolveResumeAccountId("codex", "codex-account-that-was-deleted", ATLAS)).toBe(reserved);
});

test("a resume-spec pick reports an exhausted pool rather than the idle account beside it (#1279)", () => {
  registryWith(spare, [observation(reserved, 100), observation(spare, 5)]);
  bind(reserved);

  const refused = (() => {
    try { resolveResumeAccountId("codex", null, ATLAS); return null; } catch (error) { return error; }
  })();
  expect((refused as Error).name).toBe("ProjectAccountRefusedError");
  expect((refused as Error).message).toContain("no allowed codex account has capacity");
  expect((refused as Error).message).not.toContain(spare);
});

test("a damaged binding record refuses a resume-spec pick before any spec is built (#1279)", () => {
  registryWith(spare, []);
  fs.mkdirSync(STATE, { recursive: true });
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [{ engine: "codex" }] });

  expect(() => resolveResumeAccountId("codex", null, ATLAS)).toThrow(AccountProjectBindingsUnreadableError);
  /* Continuity is never vetoed by a record nobody can read. */
  expect(resolveResumeAccountId("codex", spare, ATLAS)).toBe(spare);
});

test("an unbound resume with no recorded account uses the shared capacity choice", () => {
  registryWith(spare, [observation(spare, 5)]);

  expect(resolveResumeAccountId("codex", null, ATLAS)).toBe(spare);
});

/* Task 8feee404: after a redeemed reset the Viewer kept a transcript's 100%
   for the account and refused every Codex launch on it, while the provider
   answered 0%. These drive the launch seam with the production Codex reader
   (`codexObservationFromProbe`, transcript reconciliation included) and a
   stubbed app-server answer, so no real provider is ever asked. */
const WEEK_S = 7 * 86_400;

function exhaustedTranscript(accountId: string, resetsAt: number): void {
  const account = listCodexAccounts().find((candidate) => candidate.id === accountId)!;
  const session = path.join(account.sessionsDir, "2026", "09", "27", "exhausted.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  fs.writeFileSync(session, JSON.stringify({
    timestamp: new Date(NOW - 2 * 60_000).toISOString(),
    payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 100, window_minutes: 10_080, resets_at: resetsAt }, secondary: null, plan_type: "prolite" } },
  }) + "\n");
}

/** The reading the controller recorded from that transcript: reconciled, not
    live, and fresh enough that the capacity gate believes its 100%. */
function transcriptExhaustion(accountId: string, resetsAt: number) {
  return {
    ...observation(accountId, 100),
    limits: {
      session: null,
      weekly: { usedPercent: 100, resetsAt, windowMinutes: 10_080 },
      plan: "prolite",
      capturedAt: Math.floor((NOW - 2 * 60_000) / 1_000),
    },
    provenance: { source: "transcript" as const, reason: "transcript-reconciled", staleSince: null },
  };
}

function providerStub(answer: () => { usedPercent: number; resetsAt: number } | Error) {
  let reads = 0;
  return {
    get reads() { return reads; },
    port: {
      list: () => listCodexAccounts(),
      active: () => reserved,
      async probe(_engine: string, account: unknown, now: number) {
        reads += 1;
        const reading = answer();
        if (reading instanceof Error) throw reading;
        return await codexObservationFromProbe(account as ReturnType<typeof listCodexAccounts>[number], {
          account: { account: { type: "chatgpt", planType: "prolite" }, requiresOpenaiAuth: true },
          rateLimits: {
            primary: { usedPercent: reading.usedPercent, resetsAt: reading.resetsAt, windowDurationMins: 10_080 },
            secondary: null,
            planType: "prolite",
          },
          resetCredits: null,
          authenticated: true,
          envelope: null,
        }, now);
      },
    },
  };
}

test("a stale exhausted Codex observation is read once and the launch lands when the provider says 0% (8feee404)", async () => {
  const oldReset = Math.floor(NOW / 1_000) + 3 * 86_400;
  exhaustedTranscript(reserved, oldReset);
  registryWith(spare, [transcriptExhaustion(reserved, oldReset), observation(spare, 5)]);
  bind(reserved);
  expect(accountManager.resolveProjectSpawn("codex", { project: ATLAS }).kind).toBe("exhausted");

  /* The redeemed reset opened a new weekly cycle just now. */
  const provider = providerStub(() => ({ usedPercent: 0, resetsAt: Math.floor(Date.now() / 1_000) + WEEK_S }));
  const resolution = await resolveProjectSpawnAfterLiveRead("codex", { project: ATLAS }, { probe: provider.port });

  expect(resolution.kind).toBe("available");
  expect(resolution.kind === "available" && resolution.account.accountId).toBe(reserved);
  expect(provider.reads).toBe(1);
  /* What the read recorded is the provider's live word, so the plain seam
     agrees without reading again. */
  expect(accountManager.resolveProjectSpawn("codex", { project: ATLAS }).kind).toBe("available");
});

test("a provider still at 100% refuses with its own reset, and a live 100% is not read again (8feee404)", async () => {
  const oldReset = Math.floor(NOW / 1_000) + 3 * 86_400;
  exhaustedTranscript(reserved, oldReset);
  registryWith(spare, [transcriptExhaustion(reserved, oldReset), observation(spare, 5)]);
  bind(reserved);

  const provider = providerStub(() => ({ usedPercent: 100, resetsAt: oldReset }));
  const refused = await resolveProjectSpawnAfterLiveRead("codex", { project: ATLAS }, { probe: provider.port });
  expect(refused).toEqual({ kind: "exhausted", resetsAt: oldReset, allowedAccountIds: [reserved] });
  expect(provider.reads).toBe(1);

  /* The recorded 100% is now live with its reset ahead: the provider's answer,
     refused as it stands with no second read even once the interval passes. */
  resetAdmissionReadsForTests();
  expect(await resolveProjectSpawnAfterLiveRead("codex", { project: ATLAS }, { probe: provider.port })).toEqual(refused);
  expect(provider.reads).toBe(1);
});

test("launches racing on a stale exhaustion share one read per account and interval (8feee404)", async () => {
  const oldReset = Math.floor(NOW / 1_000) + 3 * 86_400;
  exhaustedTranscript(reserved, oldReset);
  registryWith(spare, [transcriptExhaustion(reserved, oldReset), observation(spare, 5)]);
  bind(reserved);

  /* A provider that cannot answer leaves the stale reading in place, which is
     exactly when an unbounded re-read would storm. */
  const provider = providerStub(() => new Error("app-server unavailable"));
  const launches = await Promise.all(Array.from({ length: 5 }, () =>
    resolveProjectSpawnAfterLiveRead("codex", { project: ATLAS }, { probe: provider.port })));
  const later = await resolveProjectSpawnAfterLiveRead("codex", { project: ATLAS }, { probe: provider.port });

  expect([...launches, later].every((resolution) => resolution.kind === "exhausted")).toBe(true);
  expect(provider.reads).toBe(1);
});

function tierCatalogs() {
  const accounts = listCodexAccounts();
  for (const account of accounts) { fs.mkdirSync(account.home, { recursive: true }); fs.writeFileSync(path.join(account.home, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6-astra", service_tiers: [{ id: "priority" }, ...(account.id === spare ? [{ id: "ultrafast" }] : [])] }] })); }
}

test("a tier every account offers keeps the unbound pick capacity-aware", async () => {
  tierCatalogs();
  registryWith(reserved, [observation(reserved, 80), observation(spare, 0)]);
  const tier = { id: "priority", model: "gpt-6-astra", required: true };
  expect(await resolveHealthySpawnAccount("codex", undefined, ATLAS, tier.model, tier))
    .toMatchObject({ accountId: spare, serviceTier: "priority" });
});

test("headless tier eligibility removes lacking accounts even after every offering account was attempted", () => {
  tierCatalogs();
  registryWith(reserved, [observation(reserved, 0), observation(spare, 20)]);
  expect(accountManager.resolveHeadlessSpawn("codex", null, [spare], ATLAS, "gpt-6-astra", [reserved]))
    .toMatchObject({ kind: "available", account: { accountId: spare } });
  registryWith(reserved, [observation(reserved, 0), observation(spare, 100)]);
  expect(accountManager.resolveHeadlessSpawn("codex", null, [spare], ATLAS, "gpt-6-astra", [reserved]))
    .toMatchObject({ kind: "exhausted" });
});

test("required tier narrows an unbound pick and refuses a named account without it", async () => {
  tierCatalogs();
  registryWith(reserved, [observation(reserved, 0), observation(spare, 20)]);
  const tier = { id: "ultrafast", model: "gpt-6-astra", required: true };
  expect(await resolveHealthySpawnAccount("codex", undefined, ATLAS, tier.model, tier)).toMatchObject({ accountId: spare, serviceTier: "ultrafast" });
  await expect(resolveHealthySpawnAccount("codex", reserved, ATLAS, tier.model, tier)).rejects.toThrow(`serviceTier ultrafast for model gpt-6-astra; evaluated pinned account "${reserved}"`);
  expect(await resolveHealthySpawnAccount("codex", reserved, ATLAS, tier.model, { ...tier, required: false })).toMatchObject({ accountId: reserved, serviceTier: null });
});

test("required exhausted tier refuses while a role preference falls back visibly", async () => {
  tierCatalogs();
  registryWith(reserved, [observation(reserved, 0), observation(spare, 100)]);
  const tier = { id: "ultrafast", model: "gpt-6-astra", required: true };
  await expect(resolveHealthySpawnAccount("codex", undefined, ATLAS, tier.model, tier)).rejects.toThrow("serviceTier ultrafast is offered by");
  expect(await resolveHealthySpawnAccount("codex", undefined, ATLAS, tier.model, { ...tier, required: false })).toMatchObject({ accountId: reserved, serviceTier: null });
});

test("a missing named account clears a preferred tier on its automatic fallback", async () => {
  tierCatalogs();
  registryWith(reserved, [observation(reserved, 0), observation(spare, 20)]);
  const tier = { id: "ultrafast", model: "gpt-6-astra", required: false };
  expect(await resolveHealthySpawnAccount("codex", "missing-account", ATLAS, tier.model, tier))
    .toMatchObject({ accountId: reserved, serviceTier: null });
});

test("a required tier never widens a bound pool to its offering account", async () => {
  tierCatalogs(); registryWith(spare, [observation(reserved, 0), observation(spare, 0)]); bind(reserved);
  await expect(resolveHealthySpawnAccount("codex", undefined, ATLAS, "gpt-6-astra", { id: "ultrafast", model: "gpt-6-astra", required: true })).rejects.toThrow(`evaluated allowed accounts: account "Reserved carrier" (${reserved}): gpt-6-astra offered: priority`);
});


test.each(["claude", "codex"] as const)("automatic %s recovery admission checks its target's latest quota", async engine => {
  const target = engine === "codex" ? reserved : claudeReserved;
  const other = engine === "codex" ? spare : claudeSpare;
  const registry = new AgentRegistry(path.join(SANDBOX, "recovery-registry.json"), undefined, undefined, { sqliteMode: "off" });
  setAgentRegistryForTests(registry);
  registry.recordQuotaObservation({ ...observation(target, 100), engine });
  registry.recordQuotaObservation({ ...observation(other, 5), engine });
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1,
    bindings: [target, other].map(accountId => ({ engine, accountId, project: ATLAS, createdAt: new Date(NOW).toISOString() })) });
  const request = { project: ATLAS, requestedId: target, requireCapacity: true };
  const provider = providerStub(() => new Error("fresh exhaustion must not ask the provider"));
  const refused = await resolveProjectSpawnAfterLiveRead(engine, request, { probe: provider.port });
  expect(refused.kind).toBe("exhausted");
  if (refused.kind !== "exhausted") return;
  expect(refused.resetsAt).toBe(Math.floor(NOW / 1000) + 3600);
  expect(refused.allowedAccountIds).toEqual([target]);
  expect(provider.reads).toBe(0);
  expect(accountManager.resolveProjectSpawn(engine, { ...request, requireCapacity: false }).kind).toBe("available");
  registry.recordQuotaObservation({ ...observation(target, 25), engine, observedAt: new Date(NOW).toISOString() });
  const recovered = await resolveProjectSpawnAfterLiveRead(engine, request, { probe: provider.port });
  expect(recovered.kind === "available" && recovered.account.accountId).toBe(target);
});

/* Task d7759de2: routing a crash or a race left on an account the operator
   removed (a hidden Main, a retired managed account) names nothing. A launch
   that names no account, and a project launch on an unbound project, resolve
   to a listed account instead of failing on the removed one. */
for (const removal of ["hidden Main", "retired account"] as const) {
  test(`routing left on a ${removal} is never what a launch resolves to`, async () => {
    const { hideLegacyCodexAccount, removeManagedCodexAccount } = await import("./codex");
    registryWith(reserved, []);
    let removed = "default";
    if (removal === "hidden Main") hideLegacyCodexAccount();
    else {
      const gone = createManagedCodexAccount("Gone carrier");
      removeManagedCodexAccount(gone.id);
      removed = gone.id;
    }
    const { agentRegistry } = await import("@/lib/agent/registry");
    agentRegistry().setEngineRouting("codex", removed);
    const listed = listCodexAccounts().map((account) => account.id);
    expect(listed).not.toContain(removed);

    expect(listed).toContain(accountManager.resolveSpawn("codex").accountId);
    const project = accountManager.resolveProjectSpawn("codex", { project: ATLAS, preferredId: null });
    expect(project.kind).toBe("available");
    if (project.kind === "available") expect(listed).toContain(project.account.accountId);
  });
}

test("an aged live reading permits a project launch while the paid guard still requires confirmation", async () => {
  const at = new Date(NOW - 6 * 60_000).toISOString();
  const expired = { ...observation(reserved, 100), observedAt: at, authCheckedAt: at };
  registryWith(reserved, [expired]);
  bind(reserved);
  const request = { project: ATLAS, requestedId: reserved, requireCapacity: true };
  const failed = providerStub(() => new Error("offline"));
  expect((await resolveProjectSpawnAfterLiveRead("codex", request, { probe: failed.port })).kind).toBe("available");
  expect(failed.reads).toBe(0);
  const guarded = { ...expired, limits: { ...expired.limits, credits: { hasCredits: true, balance: "1", unlimited: false } } };
  registryWith(reserved, [guarded]);
  expect((await resolveProjectSpawnAfterLiveRead("codex", request, { probe: failed.port })).kind).toBe("exhausted");
  expect(failed.reads).toBe(1);
});
