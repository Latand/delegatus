import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-migration-binding-"));
const STATE = path.join(SANDBOX, "state");
const PREVIOUS_STATE = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = STATE;

const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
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


let sequence = 0;

function observation(project: string, accountId: string) {
  sequence += 1;
  return {
    engine: "codex" as const,
    path: `/sessions/${project}-${sequence}.jsonl`,
    accountId,
    launchProfile: emptyLaunchProfile({ cwd: `/checkouts/${project}`, project, title: "Worker" }),
    turn: { state: "idle" as const, source: "empty" as const, terminalAt: null },
    observedAt: "2026-08-30T09:00:00.000Z",
  };
}

/** A registry holding one idle conversation per named project, all on the
    account the migration is moving away from. */
function registryWith(projects: readonly string[]): { store: Registry; ids: Map<string, string> } {
  sequence = 0;
  const store = new AgentRegistry(
    path.join(SANDBOX, `registry-${crypto.randomUUID()}.json`),
    undefined,
    undefined,
    { sqliteMode: "off" },
  );
  const observations = projects.map((project) => observation(project, ORIGIN_ACCOUNT));
  store.reconcileConversations(observations);
  const ids = new Map(observations.map((item, index) =>
    [projects[index]!, store.conversationForPath(item.path)!.id] as const));
  return { store, ids };
}

/** A live, fresh sample: `usedPercent` 100 is a confirmed exhaustion. */
function bind(rows: readonly { project: string; accountId: string }[]): void {
  fs.mkdirSync(STATE, { recursive: true });
  seedAccountSource(BINDINGS_SOURCE, {
    schemaVersion: 1,
    bindings: rows.map((row) => ({
      engine: "codex",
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

test("retired automatic intents cannot change routing or enroll conversations", () => {
  const { store, ids } = registryWith([ATLAS, ORION]);
  const before = store.engineRouting("codex");
  const targets = queuedTargets(store, ids);
  expect(() => drain(store, "auto")).toThrow("Automatic account migration has retired");
  expect(store.engineRouting("codex")).toEqual(before);
  expect(queuedTargets(store, ids)).toEqual(targets);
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
