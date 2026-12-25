import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * #1279 on the two migration paths that select an account without being told
 * which — the engine-wide automatic drain, and the lazy reseat onto whatever
 * the engine's routing currently points at.
 *
 * Both used to be project-blind in the same way: one global target, then every
 * unpinned conversation queued behind it, with nothing between the decision and
 * the conversation that could say "not this project's work". So a target that
 * one project's pool allowed carried a DIFFERENT project's conversations onto
 * an account their own pool forbids, and a binding record nobody could read
 * stopped none of it.
 *
 * The tests below are the three shapes that broke: disjoint pools, a pool whose
 * allowed target has no capacity left, and a damaged record. Each is paired
 * with the case that must NOT change — a project whose pool allows the target,
 * and a migration that NAMES its target, which is a control and is carried out.
 *
 * A message moves nothing by itself while the conversation's own account has
 * room, whatever the project's list names. An engine-wide switch the operator made
 * reaches inactive conversations through its own record.
 *
 * Account and project names here are invented.
 */

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-migration-binding-"));
const STATE = path.join(SANDBOX, "state");
const RECORD = path.join(STATE, "account-project-bindings.json");
const PREVIOUS_STATE = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = STATE;

const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
const { accountProjectBindings, AccountProjectBindingsUnreadableError, chooseProjectAccounts } = await import("@/lib/accounts/projectBindings");
const { AgentRegistry } = await import("./registry");
const { resetProjectAliasesForTests } = await import("@/lib/projects/aliases");
const { BINDINGS_SOURCE, resetAccountCollectionsForTests } = await import("@/lib/accounts/accountsStore");
const { clearAccountFixture, seedAccountSource } = await import("@/lib/accounts/accountsStoreFixture");

type Registry = InstanceType<typeof AgentRegistry>;

const ATLAS = "project-atlas";
const ORION = "project-orion";
/** The account both projects are being migrated TOWARDS. */
const TARGET = "carrier-north";
const ORIGIN_ACCOUNT = "carrier-origin";
const NOW = Date.now();

let sequence = 0;

function observation(project: string, accountId: string, engine: "claude" | "codex" = "codex") {
  sequence += 1;
  return {
    engine,
    path: `/sessions/${project}-${sequence}.jsonl`,
    accountId,
    launchProfile: emptyLaunchProfile({ cwd: `/checkouts/${project}`, project, title: "Worker" }),
    turn: { state: "idle" as const, source: "empty" as const, terminalAt: null },
    observedAt: "2026-08-30T09:00:00.000Z",
  };
}

/** A registry holding one idle conversation per named project, all on the
    account the migration is moving away from. */
function registryWith(projects: readonly string[], engine: "claude" | "codex" = "codex", accountId = ORIGIN_ACCOUNT): { store: Registry; ids: Map<string, string> } {
  sequence = 0;
  const store = new AgentRegistry(
    path.join(SANDBOX, `registry-${crypto.randomUUID()}.json`),
    undefined,
    undefined,
    { sqliteMode: "off" },
  );
  const observations = projects.map((project) => observation(project, accountId, engine));
  store.reconcileConversations(observations);
  const ids = new Map(observations.map((item, index) =>
    [projects[index]!, store.conversationForPath(item.path)!.id] as const));
  return { store, ids };
}

/** A live, fresh sample: `usedPercent` 100 is a confirmed exhaustion. */
function quota(store: Registry, accountId: string, usedPercent: number, engine: "claude" | "codex" = "codex", authenticated = true): void {
  store.recordQuotaEvaluation({
    engine,
    observations: [{
      engine,
      accountId,
      authenticated,
      authCheckedAt: new Date(NOW - 1_000).toISOString(),
      limits: {
        session: { usedPercent, resetsAt: Math.floor(NOW / 1_000) + 3_600 },
        weekly: null,
        plan: "max",
        capturedAt: Math.floor((NOW - 1_000) / 1_000),
      },
      provenance: { source: "live", reason: null, staleSince: null },
      observedAt: new Date(NOW - 1_000).toISOString(),
      bootId: "boot-registry-migration-binding",
    }],
    signature: null,
    bootId: "boot-registry-migration-binding",
    now: new Date(NOW).toISOString(),
    minimumGapMs: 60_000,
  });
}

function bind(rows: readonly { project: string; accountId: string }[], engine: "claude" | "codex" = "codex"): void {
  fs.mkdirSync(STATE, { recursive: true });
  seedAccountSource(BINDINGS_SOURCE, {
    schemaVersion: 1,
    bindings: rows.map((row) => ({
      engine,
      accountId: row.accountId,
      project: row.project,
      createdAt: "2026-08-30T00:00:00.000Z",
    })),
  });
}

function damageRecord(): void {
  fs.mkdirSync(STATE, { recursive: true });
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [{ engine: "codex" }] });
}

/** The target each conversation is queued to move to, or null for parked. */
function queuedTargets(store: Registry, ids: Map<string, string>): Record<string, string | null> {
  const state: Record<string, string | null> = {};
  for (const [project, id] of ids) {
    state[project] = store.conversation(id as never)?.migration?.targetId ?? null;
  }
  return state;
}

function drain(store: Registry, origin: "auto" | "manual") {
  return store.commitMigrationIntent({
    engine: "codex",
    targetId: TARGET,
    origin,
    requestId: `drain-${origin}-${crypto.randomUUID()}`,
    expectedRevision: store.engineRouting("codex").revision,
  });
}

function failAutomaticMigration(store: Registry, id: string) {
  const intent = drain(store, "auto");
  const armed = store.conversation(id as never)?.migration;
  if (!armed) throw new Error("expected the automatic migration to enroll the conversation");
  const failed = store.transitionConversationMigration(id as never, armed.revision, [armed.phase], {
    phase: "failed-recoverable",
    error: "successor provider failed a recoverable preflight",
    errorCode: "provider-failed",
  });
  store.setMigrationIntentState(intent.id, "complete");
  return { failed, intent };
}

function unreadableBindingReason(): string {
  try {
    accountProjectBindings();
  } catch (error) {
    if (error instanceof AccountProjectBindingsUnreadableError) return error.message;
    throw error;
  }
  throw new Error("expected the binding record to be unreadable");
}

beforeEach(() => {
  process.env.LLV_STATE_DIR = STATE;
  resetAccountCollectionsForTests();
  clearAccountFixture(BINDINGS_SOURCE);
  resetProjectAliasesForTests();
});

afterAll(() => {
  if (PREVIOUS_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = PREVIOUS_STATE;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

test("an automatic engine drain moves only the projects whose own pool allows the target", () => {
  /* The failure this replaces: one global target, and every unpinned
     conversation queued behind it. Atlas allows the target; Orion allows a
     different account entirely, and its conversation was carried across that
     boundary by a decision taken for a project it has nothing to do with. */
  const { store, ids } = registryWith([ATLAS, ORION]);
  bind([
    { project: ATLAS, accountId: TARGET },
    { project: ORION, accountId: "carrier-south" },
  ]);

  drain(store, "auto");

  expect(queuedTargets(store, ids)).toEqual({ [ATLAS]: TARGET, [ORION]: null });
});

test("an automatic engine drain parks a project whose allowed target has no capacity left", () => {
  /* Being IN the pool is not the same as having room in it. The target is the
     only account Atlas allows, and it carries a fresh, confirmed, zero-capacity
     sample — so moving Atlas's work onto it is an automatic selection landing
     somewhere it cannot be served, and the binding alone would have waved it
     through. */
  const exhausted = registryWith([ATLAS]);
  quota(exhausted.store, TARGET, 100);
  bind([{ project: ATLAS, accountId: TARGET }]);

  drain(exhausted.store, "auto");
  expect(queuedTargets(exhausted.store, exhausted.ids)).toEqual({ [ATLAS]: null });

  /* The identical binding with room left in the same account moves, so the
     park above is the capacity reading and not the pool. */
  const spare = registryWith([ATLAS]);
  quota(spare.store, TARGET, 5);

  drain(spare.store, "auto");
  expect(queuedTargets(spare.store, spare.ids)).toEqual({ [ATLAS]: TARGET });
});

test("an automatic engine drain refuses a damaged record before the routing revision moves", () => {
  /* Answered as "unbound" a damaged record reads as "every account is allowed",
     which is every fence disappearing at once. The refusal has to land BEFORE
     the routing change, because the engine's default account is where every
     later automatic pick starts from. */
  const { store, ids } = registryWith([ATLAS]);
  const before = store.engineRouting("codex");
  damageRecord();

  expect(() => drain(store, "auto")).toThrow(AccountProjectBindingsUnreadableError);

  expect(store.engineRouting("codex")).toEqual(before);
  expect(queuedTargets(store, ids)).toEqual({ [ATLAS]: null });
  expect(Object.keys(store.readOnlySnapshot().migrationIntents)).toEqual([]);
});

test("a migration that names its target is carried out, outside the pool and past a damaged record", () => {
  /* The other half of the rule, and it must not regress: a manual migration
     NAMES an account. It is a control, it is carried out even where the pool
     would not have chosen it, and evidence this process cannot read is not a
     veto on a choice somebody made. */
  const disallowed = registryWith([ATLAS, ORION]);
  bind([{ project: ATLAS, accountId: "carrier-south" }, { project: ORION, accountId: "carrier-south" }]);
  drain(disallowed.store, "manual");
  expect(queuedTargets(disallowed.store, disallowed.ids)).toEqual({ [ATLAS]: TARGET, [ORION]: TARGET });

  const damaged = registryWith([ATLAS]);
  damageRecord();
  drain(damaged.store, "manual");
  expect(queuedTargets(damaged.store, damaged.ids)).toEqual({ [ATLAS]: TARGET });
});

test("the lazy active-account migration draws the same boundary as the engine drain", () => {
  /* The same decision on the delivery path: a send arrives, the engine's
     routing has moved, and the Viewer decides by itself that this conversation
     should follow. Nobody named the conversation and nobody named its project,
     so the pool and the capacity both apply — and a project the target is
     forbidden on simply stays where it is, still running, still sendable. */
  const { store, ids } = registryWith([ATLAS, ORION]);
  store.setEngineRouting("codex", TARGET);
  quota(store, ORIGIN_ACCOUNT, 100);
  bind([{ project: ORION, accountId: "carrier-south" }]);

  store.requestConversationMigrationToActiveAccount(ids.get(ATLAS)! as never);
  store.requestConversationMigrationToActiveAccount(ids.get(ORION)! as never);

  expect(queuedTargets(store, ids)).toEqual({ [ATLAS]: TARGET, [ORION]: null });
});

test("the lazy active-account migration parks an allowed target that is out of capacity", () => {
  const { store, ids } = registryWith([ATLAS]);
  store.setEngineRouting("codex", TARGET);
  quota(store, TARGET, 100);
  bind([{ project: ATLAS, accountId: TARGET }]);

  store.requestConversationMigrationToActiveAccount(ids.get(ATLAS)! as never);

  expect(queuedTargets(store, ids)).toEqual({ [ATLAS]: null });
});

test("the lazy active-account migration refuses a damaged record instead of reading it as unbound", () => {
  const { store, ids } = registryWith([ATLAS]);
  store.setEngineRouting("codex", TARGET);
  damageRecord();

  expect(() => store.requestConversationMigrationToActiveAccount(ids.get(ATLAS)! as never))
    .toThrow(AccountProjectBindingsUnreadableError);
  expect(queuedTargets(store, ids)).toEqual({ [ATLAS]: null });
});

test("an automatic engine drain moves every project with no binding", () => {
  const drained = registryWith([ATLAS, ORION]);
  drain(drained.store, "auto");
  expect(queuedTargets(drained.store, drained.ids)).toEqual({ [ATLAS]: TARGET, [ORION]: TARGET });
});

/** One send per conversation, as message admission asks. */
function sendToEach(store: Registry, ids: Map<string, string>): void {
  for (const id of ids.values()) store.requestConversationMigrationToActiveAccount(id as never);
}

for (const binding of ["unbound", "bound"] as const) {
  test(`${binding}: a message leaves a conversation on its account until that account is confirmed full`, () => {
    const { store, ids } = registryWith([ATLAS]);
    if (binding === "bound") bind([ORIGIN_ACCOUNT, TARGET].map((accountId) => ({ project: ATLAS, accountId })));
    store.setEngineRouting("codex", TARGET);
    /* An account nobody has sampled is not confirmed full. */
    sendToEach(store, ids);
    expect(queuedTargets(store, ids)).toEqual({ [ATLAS]: null });
    quota(store, ORIGIN_ACCOUNT, 60);
    sendToEach(store, ids);
    expect(queuedTargets(store, ids)).toEqual({ [ATLAS]: null });
    expect(store.readOnlySnapshot().migrationIntents).toEqual({});

    const full = registryWith([ATLAS]);
    full.store.setEngineRouting("codex", TARGET);
    quota(full.store, ORIGIN_ACCOUNT, 100);
    sendToEach(full.store, full.ids);
    expect(queuedTargets(full.store, full.ids)).toEqual({ [ATLAS]: TARGET });
  });
}

for (const before of ["any account", "a list of two"] as const) for (const turn of ["busy", "idle"] as const) {
  test(`a ${turn} conversation stays on its account when the project's choice moves from ${before} to a list without it`, () => {
    const { store, ids } = registryWith([ATLAS]);
    const id = ids.get(ATLAS)! as never;
    store.reconcileConversations([{
      ...observation(ATLAS, ORIGIN_ACCOUNT), path: store.conversation(id)!.generations.at(-1)!.path,
      turn: turn === "busy" ? { state: "busy", source: "assistant", terminalAt: null } : { state: "idle", source: "empty", terminalAt: null },
      observedAt: "2026-08-30T09:01:00.000Z",
    }]);
    quota(store, ORIGIN_ACCOUNT, 20);
    store.setEngineRouting("codex", TARGET);
    const own = before === "any account" ? null : [TARGET, ORIGIN_ACCOUNT];
    if (own) bind(own.map((accountId) => ({ project: ATLAS, accountId })));
    expect(chooseProjectAccounts("codex", [TARGET], { accountIds: own, workspace: null, accounts: [TARGET, ORIGIN_ACCOUNT] },
      ATLAS, [TARGET, ORIGIN_ACCOUNT])).toMatchObject({ ok: true, changed: true });

    sendToEach(store, ids);
    expect(queuedTargets(store, ids)).toEqual({ [ATLAS]: null });
    expect(store.readOnlySnapshot().migrationIntents).toEqual({});
  });
}

test("a Codex conversation the project's list dropped still leaves an account that is full, and follows an engine-wide switch", () => {
  const full = registryWith([ATLAS]);
  bind([{ project: ATLAS, accountId: TARGET }]);
  full.store.setEngineRouting("codex", TARGET);
  quota(full.store, ORIGIN_ACCOUNT, 100);
  sendToEach(full.store, full.ids);
  expect(queuedTargets(full.store, full.ids)).toEqual({ [ATLAS]: TARGET });

  const switched = registryWith([ATLAS]);
  quota(switched.store, ORIGIN_ACCOUNT, 20);
  operatorSwitch(switched.store);
  sendToEach(switched.store, switched.ids);
  expect(queuedTargets(switched.store, switched.ids)).toEqual({ [ATLAS]: TARGET });
});

function operatorSwitch(store: Registry, targetId = TARGET, scope: "active" | "all" = "active", engine: "claude" | "codex" = "codex") {
  return store.commitMigrationIntent({ engine, targetId, origin: "manual", scope,
    requestId: `switch-${crypto.randomUUID()}`, expectedRevision: store.engineRouting(engine).revision });
}

/* Operator decision of 2026-12-19: Claude work never changes account by itself
   once it runs, whatever the project's list names. Only the operator's own
   engine-wide switch moves it. */
for (const binding of ["unbound", "bound", "dropped by the list"] as const) {
  for (const problem of ["full", "signed out"] as const) {
    test(`${binding}: a message leaves a Claude conversation on its ${problem} account until the operator switches the engine`, () => {
      const { store, ids } = registryWith([ATLAS], "claude");
      if (binding !== "unbound") bind((binding === "bound" ? [ORIGIN_ACCOUNT, TARGET] : [TARGET])
        .map((accountId) => ({ project: ATLAS, accountId })), "claude");
      store.setEngineRouting("claude", TARGET);
      quota(store, ORIGIN_ACCOUNT, problem === "full" ? 100 : 40, "claude", problem === "full");
      sendToEach(store, ids);
      expect(queuedTargets(store, ids)).toEqual({ [ATLAS]: null });
      expect(store.readOnlySnapshot().migrationIntents).toEqual({});

      operatorSwitch(store, TARGET, "active", "claude");
      expect(queuedTargets(store, ids)).toEqual({ [ATLAS]: null });
      sendToEach(store, ids);
      expect(queuedTargets(store, ids)).toEqual({ [ATLAS]: TARGET });
    });
  }
}

test.each(["intact", "without its plan"] as const)("a switch to a project's fallback account waits for a primary whose sign-in is %s only while it can work", async (primary) => {
  const { createManagedClaudeAccount } = await import("@/lib/accounts/claude");
  const { claudeSignIn } = await import("@/lib/accounts/claudeSignIn.fixture");
  const signedIn = (label: string, over?: Record<string, unknown>) => {
    const account = createManagedClaudeAccount(`${label} ${crypto.randomUUID().slice(0, 8)}`);
    fs.writeFileSync(path.join(account.home, ".credentials.json"), claudeSignIn(over), { mode: 0o600 });
    return account.id;
  };
  const kept = signedIn("Primary", primary === "intact" ? {} : { subscriptionType: null });
  const fallback = signedIn("Fallback");
  const seed = () => seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [kept, fallback].map((accountId) => ({ engine: "claude", accountId,
    project: ATLAS, createdAt: "2026-08-30T00:00:00.000Z", ...(accountId === fallback ? { fallback: true } : {}) })) });
  const moves = { [ATLAS]: primary === "intact" ? null : fallback };

  const sent = registryWith([ATLAS], "claude");
  seed();
  operatorSwitch(sent.store, fallback, "active", "claude");
  sendToEach(sent.store, sent.ids);
  expect(queuedTargets(sent.store, sent.ids)).toEqual(moves);

  const held = registryWith([ATLAS], "claude");
  operatorSwitch(held.store, fallback, "active", "claude");
  held.store.holdDelivery(held.ids.get(ATLAS)! as never, "Continue the fixture.", "fallback-send", "text", [], null, {}, { reseatToActiveAccount: {} });
  expect(queuedTargets(held.store, held.ids)).toEqual(moves);

  const drained = registryWith([ATLAS], "claude");
  drained.store.commitMigrationIntent({ engine: "claude", targetId: fallback, origin: "auto", scope: "all",
    requestId: `drain-${crypto.randomUUID()}`, expectedRevision: drained.store.engineRouting("claude").revision });
  expect(queuedTargets(drained.store, drained.ids)).toEqual(moves);
});

/* A hidden account no longer holds its work, so a message moves it to the
   engine's default, unless that account is known to lack what work needs. */
for (const binding of ["unbound", "bound"] as const) {
  test.each(["intact", "unread", "without its plan", "without its token", "without its credentials"] as const)(`${binding}: a message of work on a hidden account finds the default account %s`, async (state) => {
    const { createManagedClaudeAccount, setClaudeAccountInactive } = await import("@/lib/accounts/claude");
    const { claudeSignIn } = await import("@/lib/accounts/claudeSignIn.fixture");
    const create = (label: string, text: string | null) => {
      const account = createManagedClaudeAccount(`${label} ${crypto.randomUUID().slice(0, 8)}`);
      if (text !== null) fs.writeFileSync(path.join(account.home, ".credentials.json"), text, { mode: 0o600 });
      return account.id;
    };
    const hidden = create("Hidden", claudeSignIn());
    const target = create("Default", { intact: claudeSignIn(), unread: "{", "without its plan": claudeSignIn({ subscriptionType: null }),
      "without its token": claudeSignIn({ ["access" + "Token"]: "" }), "without its credentials": null }[state]);
    setClaudeAccountInactive(hidden, true);
    if (binding === "bound") bind([hidden, target].map((accountId) => ({ project: ATLAS, accountId })), "claude");
    const moves = { [ATLAS]: state === "intact" || state === "unread" ? target : null };

    const sent = registryWith([ATLAS], "claude", hidden);
    sent.store.setEngineRouting("claude", target);
    sendToEach(sent.store, sent.ids);
    expect(queuedTargets(sent.store, sent.ids)).toEqual(moves);

    const held = registryWith([ATLAS], "claude", hidden);
    held.store.setEngineRouting("claude", target);
    held.store.holdDelivery(held.ids.get(ATLAS)! as never, "Continue the fixture.", "hidden-send", "text", [], null, {}, { reseatToActiveAccount: {} });
    expect(queuedTargets(held.store, held.ids)).toEqual(moves);

    const drained = registryWith([ATLAS], "claude", hidden);
    drained.store.commitMigrationIntent({ engine: "claude", targetId: target, origin: "auto", scope: "all",
      requestId: `drain-${crypto.randomUUID()}`, expectedRevision: drained.store.engineRouting("claude").revision });
    expect(queuedTargets(drained.store, drained.ids)).toEqual(moves);

    /* The operator's own engine-wide switch goes through whatever the sign-in lacks. */
    const switched = registryWith([ATLAS], "claude", hidden);
    operatorSwitch(switched.store, target, "active", "claude");
    sendToEach(switched.store, switched.ids);
    expect(queuedTargets(switched.store, switched.ids)).toEqual({ [ATLAS]: target });
  });
}

for (const mode of ["off", "sqlite"] as const) {
  test(`${mode}: an engine-wide switch reaches hosted conversations at once and inactive ones with their next message`, () => {
    const filename = path.join(SANDBOX, `switch-${crypto.randomUUID()}.json`);
    const store = new AgentRegistry(filename, undefined, undefined, { sqliteMode: mode });
    const inactive = observation(ATLAS, ORIGIN_ACCOUNT);
    const busy = { ...observation(ORION, ORIGIN_ACCOUNT), turn: { state: "busy" as const, source: "empty" as const, terminalAt: null } };
    const hosted = observation("project-vega", ORIGIN_ACCOUNT);
    store.reconcileConversations([inactive, busy, hosted]);
    store.upsert({ key: { engine: "codex", sessionId: "hosted-session" }, artifactPath: hosted.path, cwd: "/checkouts/vega",
      accountId: ORIGIN_ACCOUNT, status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
    const idOf = (row: { path: string }) => store.conversationForPath(row.path)!.id;

    operatorSwitch(store);
    expect(store.conversation(idOf(busy))?.migration).toMatchObject({ targetId: TARGET, phase: "waiting-turn" });
    expect(store.conversation(idOf(hosted))?.migration).toMatchObject({ targetId: TARGET, phase: "requested" });
    expect(store.conversation(idOf(inactive))?.migration).toBeNull();

    /* A conversation that starts after the switch was placed by room, so the
       switch says nothing about it. */
    const later = observation("project-lyra", ORIGIN_ACCOUNT);
    store.reconcileConversations([later]);

    /* The record outlives the process that wrote it. */
    const reopened = new AgentRegistry(filename, undefined, undefined, { sqliteMode: mode });
    expect(reopened.requestConversationMigrationToActiveAccount(idOf(later)).migration).toBeNull();
    expect(reopened.requestConversationMigrationToActiveAccount(idOf(inactive)).migration)
      .toMatchObject({ targetId: TARGET, phase: "requested" });
  });
}

test("a conversation that changed account after the switch stays on the account it was given", () => {
  const { store, ids } = registryWith([ATLAS]);
  operatorSwitch(store);
  const pathname = store.conversation(ids.get(ATLAS)! as never)!.generations.at(-1)!.path;
  store.reconcileConversations([{ ...observation(ATLAS, "carrier-south"), path: pathname }]);
  sendToEach(store, ids);
  expect(queuedTargets(store, ids)).toEqual({ [ATLAS]: null });
});

test("a stopped engine-wide switch moves no inactive conversation", async () => {
  const { store, ids } = registryWith([ATLAS]);
  const intent = operatorSwitch(store);
  await store.stopMigrationIntent(intent.id);
  sendToEach(store, ids);
  expect(queuedTargets(store, ids)).toEqual({ [ATLAS]: null });
});

test("choosing another default account ends a switch still waiting for messages", () => {
  const { store, ids } = registryWith([ATLAS]);
  operatorSwitch(store);
  /* Choosing the same default again changes nothing. */
  store.setEngineRouting("codex", TARGET);
  expect(store.engineRouting("codex").switchOnMessage).toBeDefined();
  store.setEngineRouting("codex", "carrier-south");
  store.setEngineRouting("codex", TARGET);
  sendToEach(store, ids);
  expect(queuedTargets(store, ids)).toEqual({ [ATLAS]: null });
});

/**
 * The eleventh selector (#1279): SETTLEMENT-time enrollment.
 *
 * A spawn reserved on its birth account before a drain existed settles while
 * that drain is running, and the settlement enrolls it. Nobody named an
 * account for that enrollment, so for an automatic drain it is an automatic
 * selection and asks what every other one asks — through the same admission.
 * It used to ask nothing: an exhausted target, a pool that forbids the target
 * and a record nobody can read all passed this point untouched.
 *
 * The drain has to still be ENROLLABLE when the spawn settles, so every case
 * below commits it with one conversation it is allowed to move. A drain that
 * moves nothing completes on the spot and enrolls nobody, which would prove
 * nothing about the admission.
 */

const UNBOUND = "project-unbound";

/** A spawn reserved on the birth account, settled as a fresh conversation. */
function settleFreshSpawn(store: Registry, project: string, engine: "claude" | "codex" = "codex"): string {
  const begun = store.beginSpawnRequest({
    engine,
    cwd: `/checkouts/${project}`,
    accountId: ORIGIN_ACCOUNT,
    launchProfile: { cwd: `/checkouts/${project}`, project, title: `Settling ${project} worker` },
  });
  if (begun.kind !== "created") throw new Error(`expected a fresh spawn, got ${begun.kind}`);
  const sessionId = crypto.randomUUID();
  const settled = store.settleSpawn(begun.receipt.launchId, {
    key: { engine, sessionId },
    artifactPath: `/sessions/settled-${sessionId}.jsonl`,
    cwd: `/checkouts/${project}`,
    accountId: ORIGIN_ACCOUNT,
    status: "live",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  if (settled.kind !== "settled") throw new Error(`settlement conflict: ${settled.code}`);
  return settled.conversation.id;
}

/** Where the settled conversation stands afterwards: the target it was
    enrolled towards, or the birth account it is parked on. */
function settlementOutcome(store: Registry, id: string): { enrolledTo: string | null; account: string | null } {
  const conversation = store.conversation(id as never);
  return {
    enrolledTo: conversation?.migration?.targetId ?? null,
    account: conversation?.generations.at(-1)?.accountId ?? null,
  };
}

test("a settlement enrolls into an automatic drain when the project's own pool allows the target", () => {
  const { store } = registryWith([ATLAS]);
  bind([{ project: ATLAS, accountId: TARGET }]);
  drain(store, "auto");

  const settled = settleFreshSpawn(store, ATLAS);

  expect(settlementOutcome(store, settled)).toEqual({ enrolledTo: TARGET, account: ORIGIN_ACCOUNT });
});

test.each(["intact", "without its plan"] as const)("a Claude spawn that settles into an automatic drain finds the target's sign-in %s", async (state) => {
  const { createManagedClaudeAccount } = await import("@/lib/accounts/claude");
  const { claudeSignIn } = await import("@/lib/accounts/claudeSignIn.fixture");
  const target = createManagedClaudeAccount(`Drained ${crypto.randomUUID().slice(0, 8)}`);
  const signIn = (over?: Record<string, unknown>) => fs.writeFileSync(path.join(target.home, ".credentials.json"), claudeSignIn(over), { mode: 0o600 });
  signIn();
  const { store, ids } = registryWith([ATLAS], "claude");
  store.commitMigrationIntent({ engine: "claude", targetId: target.id, origin: "auto", scope: "all",
    requestId: `drain-${crypto.randomUUID()}`, expectedRevision: store.engineRouting("claude").revision });
  expect(queuedTargets(store, ids)).toEqual({ [ATLAS]: target.id });
  if (state === "without its plan") signIn({ subscriptionType: null });
  expect(settlementOutcome(store, settleFreshSpawn(store, ATLAS, "claude")))
    .toEqual({ enrolledTo: state === "intact" ? target.id : null, account: ORIGIN_ACCOUNT });
});

test("a settlement whose project forbids the drain's target parks on its birth account", () => {
  /* The failure this replaces: the drain was committed for a target Atlas
     allows, Orion's spawn settled a moment later, and the settlement carried
     Orion's work onto an account only Atlas is bound to. */
  const { store } = registryWith([ATLAS]);
  bind([
    { project: ATLAS, accountId: TARGET },
    { project: ORION, accountId: "carrier-south" },
  ]);
  drain(store, "auto");

  const settled = settleFreshSpawn(store, ORION);

  expect(settlementOutcome(store, settled)).toEqual({ enrolledTo: null, account: ORIGIN_ACCOUNT });
});

test("a settlement onto an allowed target with no capacity left parks on its birth account", () => {
  /* Being in the pool is not having room in it. The drain stays enrollable
     because the conversation it moves belongs to an unbound project, where no
     capacity arithmetic applies and never did. */
  const exhausted = registryWith([UNBOUND]);
  bind([{ project: ATLAS, accountId: TARGET }]);
  quota(exhausted.store, TARGET, 100);
  drain(exhausted.store, "auto");

  const parked = settleFreshSpawn(exhausted.store, ATLAS);
  expect(settlementOutcome(exhausted.store, parked)).toEqual({ enrolledTo: null, account: ORIGIN_ACCOUNT });

  /* The identical binding with room left in the same account enrolls, so the
     park above is the capacity reading and not the pool. */
  const spare = registryWith([UNBOUND]);
  quota(spare.store, TARGET, 5);
  drain(spare.store, "auto");

  expect(settlementOutcome(spare.store, settleFreshSpawn(spare.store, ATLAS)))
    .toEqual({ enrolledTo: TARGET, account: ORIGIN_ACCOUNT });
});

test("a settlement parks when the binding record cannot be read", () => {
  /* Read as "unbound" a damaged record means every account is allowed, which
     is the fence disappearing at the one point that never had it. The spawn has
     already happened, so this refuses the ROUTING change and keeps the
     conversation: it settles, and it stays on the account it was born on. */
  const { store } = registryWith([ATLAS]);
  bind([{ project: ATLAS, accountId: TARGET }]);
  drain(store, "auto");
  damageRecord();

  const settled = settleFreshSpawn(store, ATLAS);

  expect(settlementOutcome(store, settled)).toEqual({ enrolledTo: null, account: ORIGIN_ACCOUNT });
});

test("a settlement on an unbound project enrolls exactly as it always did", () => {
  const { store } = registryWith([UNBOUND]);
  drain(store, "auto");

  const settled = settleFreshSpawn(store, UNBOUND);

  expect(settlementOutcome(store, settled)).toEqual({ enrolledTo: TARGET, account: ORIGIN_ACCOUNT });
});

test("a settlement enrolls into a MANUAL drain unrestricted, outside the pool and past a damaged record", () => {
  /* A manual drain NAMED its target. It is a control, it is carried out, and
     the settlement that joins it reads no binding at all. */
  const disallowed = registryWith([ATLAS]);
  bind([{ project: ORION, accountId: "carrier-south" }]);
  drain(disallowed.store, "manual");
  expect(settlementOutcome(disallowed.store, settleFreshSpawn(disallowed.store, ORION)))
    .toEqual({ enrolledTo: TARGET, account: ORIGIN_ACCOUNT });

  const damaged = registryWith([ATLAS]);
  drain(damaged.store, "manual");
  damageRecord();
  expect(settlementOutcome(damaged.store, settleFreshSpawn(damaged.store, ORION)))
    .toEqual({ enrolledTo: TARGET, account: ORIGIN_ACCOUNT });
});

test("an automatic migration retry refuses a target outside the conversation project's pool", () => {
  const { store, ids } = registryWith([ATLAS]);
  bind([{ project: ATLAS, accountId: TARGET }]);
  const id = ids.get(ATLAS)!;
  const { failed, intent } = failAutomaticMigration(store, id);
  bind([{ project: ATLAS, accountId: "carrier-south" }]);

  const refused = store.retryConversationMigration(id as never, failed.migration!.revision);

  expect(refused.migration).toMatchObject({
    phase: "failed-recoverable",
    error: "codex account carrier-north is not allowed on project project-atlas (allowed codex accounts: carrier-south)",
    operationId: failed.migration!.operationId,
  });
  expect(store.readOnlySnapshot().migrationIntents[intent.id]?.state).toBe("complete");
});

test("an automatic migration retry refuses an allowed target whose capacity is exhausted", () => {
  const { store, ids } = registryWith([ATLAS]);
  bind([{ project: ATLAS, accountId: TARGET }]);
  const id = ids.get(ATLAS)!;
  const { failed, intent } = failAutomaticMigration(store, id);
  quota(store, TARGET, 100);
  const resetsAt = new Date((Math.floor(NOW / 1_000) + 3_600) * 1_000).toISOString();

  const refused = store.retryConversationMigration(id as never, failed.migration!.revision);

  expect(refused.migration).toMatchObject({
    phase: "failed-recoverable",
    error: `no allowed codex account has capacity for project project-atlas (allowed codex accounts: carrier-north); resetsAt=${resetsAt}`,
    operationId: failed.migration!.operationId,
  });
  expect(store.readOnlySnapshot().migrationIntents[intent.id]?.state).toBe("complete");
});

test("an automatic migration retry refuses when the binding record cannot be read", () => {
  const { store, ids } = registryWith([ATLAS]);
  bind([{ project: ATLAS, accountId: TARGET }]);
  const id = ids.get(ATLAS)!;
  const { failed, intent } = failAutomaticMigration(store, id);
  damageRecord();
  const reason = unreadableBindingReason();

  const refused = store.retryConversationMigration(id as never, failed.migration!.revision);

  expect(refused.migration).toMatchObject({
    phase: "failed-recoverable",
    error: reason,
    operationId: failed.migration!.operationId,
  });
  expect(store.readOnlySnapshot().migrationIntents[intent.id]?.state).toBe("complete");
});

test("an automatic migration retry re-arms an admitted target with its stable operation identity", () => {
  const { store, ids } = registryWith([ATLAS]);
  bind([{ project: ATLAS, accountId: TARGET }]);
  const id = ids.get(ATLAS)!;
  const { failed, intent } = failAutomaticMigration(store, id);

  const retried = store.retryConversationMigration(id as never, failed.migration!.revision);

  expect(retried.migration).toMatchObject({
    phase: "requested",
    error: null,
    errorCode: null,
    operationId: failed.migration!.operationId,
  });
  expect(store.readOnlySnapshot().migrationIntents[intent.id]?.state).toBe("draining");
});
