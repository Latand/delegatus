import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* The journal and the registry resolve their state while they load. */
const SANDBOX = process.env.LLV_DELIVERY_OUTCOMES_CHILD ?? fs.mkdtempSync(path.join(os.tmpdir(), "llv-delivery-outcomes-"));
process.env.LLV_STATE_DIR = SANDBOX;

const { AgentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
const { defaultSeatTickSources } = await import("@/lib/monitor/seatTickSources");
const { appendLifecycleEvents, journaledDeliveries, lifecycleEventId, readLifecycleJournal, resetLifecycleJournalForTests } = await import("./journal");
type RegistryFile = import("@/lib/agent/registry").RegistryFile;
type Registry = InstanceType<typeof AgentRegistry>;
type Conversation = ReturnType<Registry["ensureConversation"]>["id"];

const AT = "2026-12-23T04:00:00.000Z";
const refresh = defaultSeatTickSources().refreshLifecycle!;
let dir = "";
let registry: Registry;

const open = (at: string) => new AgentRegistry(path.join(at, "registry.json"), () => false, undefined,
  { sqliteMode: "sqlite", sqliteFilename: path.join(at, "registry.sqlite") });

/** One production check, clear of the projection throttle. */
function check(): void {
  delete (globalThis as { __llvLifecycleProjectionAt?: unknown }).__llvLifecycleProjectionAt;
  refresh([], []);
}

/** A conversation whose account switch holds every message sent to it. */
function switching(name: string): Conversation {
  const { id } = registry.ensureConversation("codex", path.join(dir, `${name}.jsonl`), null);
  registry.setConversationMigration(id, { intentId: `switch-${name}`, phase: "requested", targetId: "default", revision: 1, error: null, updatedAt: AT });
  return id;
}

const hold = (conversation: Conversation, count: number, prefix: string) =>
  Array.from({ length: count }, (_, index) => registry.holdDelivery(conversation, "pending", `${prefix}-${index}`).id);
const withdraw = (id: string) => expect(registry.withdrawHeldDelivery(id, null, "withdrawn")).toBe("withdrawn");
const mutate = (edit: (file: RegistryFile) => void) => (registry as unknown as { mutate(edit: (file: RegistryFile) => void): void }).mutate(edit);
const dropRow = (id: string) => mutate(file => { delete file.heldDeliveries[id]; });
/** Moves every settled row to the archive, as the reaper does. */
const archive = () => {
  const { sqliteStore } = registry as unknown as { sqliteStore: { archiveInactive(limit: number): number } };
  while (sqliteStore.archiveInactive(1_000) > 0) { /* the next page */ }
};
/** The plan of every query `run` makes by delivery id. */
function deliveryIdPlans(run: () => void): string[][] {
  const seen = new Map<string, Database>();
  const { query } = Database.prototype;
  Database.prototype.query = function (this: Database, sql: string) {
    if (sql.includes("'$.deliveryId'")) seen.set(sql, this);
    return query.call(this, sql);
  } as typeof query;
  try { run(); } finally { Database.prototype.query = query; }
  return [...seen].map(([sql, db]) => db.prepare<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail));
}
/** What the journal retained for one delivery, oldest first. */
const history = (id: string) => readLifecycleJournal().events.filter(event => event.summary.startsWith(`delivery ${id} `)).map(event => event.type);
const filler = (batch: string) => appendLifecycleEvents(Array.from({ length: 1_000 }, (_, index) => ({ key: `filler:${batch}:${index}`, type: "stage_started" as const, at: AT })));

if (process.env.LLV_DELIVERY_OUTCOMES_CHILD) {
  // The restarted server: a fresh process over the same files, one check.
  test("restarted check", () => {
    dir = SANDBOX;
    registry = open(dir);
    setAgentRegistryForTests(registry);
    check();
    registry.close();
  });
} else {
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(SANDBOX, "case-"));
    process.env.LLV_STATE_DIR = dir;
    resetLifecycleJournalForTests();
    registry = open(dir);
    await registry.prepareRecoveryIndexes();
    setAgentRegistryForTests(registry);
  });
  afterEach(() => {
    setAgentRegistryForTests(null);
    registry.close();
    resetLifecycleJournalForTests();
  });
  afterAll(() => fs.rmSync(SANDBOX, { recursive: true, force: true }));

  for (const outcome of ["delivery_expired", "delivery_delivered"] as const) {
    test(`a hold that settles behind 20 newer deliveries records ${outcome} once`, () => {
      const conversation = switching("recipient");
      const [first] = hold(conversation, 1, "first");
      check();
      expect(history(first!)).toEqual(["delivery_held"]);
      hold(conversation, 20, "newer");
      if (outcome === "delivery_expired") withdraw(first!);
      else registry.recordDeliveryOutcome(first!, "delivered");
      check();
      expect(history(first!)).toEqual(["delivery_held", outcome]);
      const { lastSeq } = readLifecycleJournal();
      check();
      expect(readLifecycleJournal().lastSeq).toBe(lastSeq);
    });
  }

  test("every hold of a restart and every outcome is recorded, whatever fills the page", () => {
    const conversations = Array.from({ length: 3 }, (_, index) => switching(`restart-${index}`));
    const holds = conversations.flatMap((conversation, index) => hold(conversation, 100, `restart-${index}`));
    for (let pass = 0; pass < 3; pass += 1) check();
    expect(holds.filter(id => history(id).join() !== "delivery_held")).toEqual([]);

    /* The first conversation's messages were handed to a host and have no
       outcome yet; the rest settle behind 20 newer deliveries. */
    const [waiting, settled] = [holds.slice(0, 100), holds.slice(100)];
    registry.setConversationMigration(conversations[0]!, null);
    for (const id of waiting) registry.requeueHeldDelivery(id);
    expect(registry.readOnlySnapshot().heldDeliveries[waiting[0]!]!.state).not.toBe("held");
    for (const [index, id] of settled.entries()) {
      if (index % 2) registry.recordDeliveryOutcome(id, "delivered"); else withdraw(id);
    }
    hold(switching("later"), 20, "later");
    for (let pass = 0; pass < 3; pass += 1) check();
    expect(settled.filter((id, index) => history(id).join() !== `delivery_held,${index % 2 ? "delivery_delivered" : "delivery_expired"}`)).toEqual([]);
    expect(waiting.filter(id => history(id).join() !== "delivery_held")).toEqual([]);
  }, 60_000);

  test("the outcome is recorded after the journal trimmed old events and the server restarted", () => {
    const conversation = switching("recipient");
    const [first, never] = hold(conversation, 2, "first");
    check();
    for (const batch of ["a", "b", "c"]) filler(batch);
    // Bounded as before; only the unresolved holds outlive the trim.
    expect(readLifecycleJournal().events).toHaveLength(2_000);
    expect([history(first!), history(never!)]).toEqual([["delivery_held"], ["delivery_held"]]);
    hold(conversation, 20, "newer");
    withdraw(first!);
    registry.close();

    const child = spawnSync(process.execPath, ["test", import.meta.path], { env: { ...process.env, LLV_DELIVERY_OUTCOMES_CHILD: dir }, encoding: "utf8", timeout: 60_000 });
    expect(child.status, child.stderr).toBe(0);
    registry = open(dir);
    setAgentRegistryForTests(registry);
    resetLifecycleJournalForTests();
    /* The journal is full, so the write that recorded the outcome also retired
       the hold it settled: the oldest event, and no longer spared. */
    expect([history(first!), history(never!)]).toEqual([["delivery_expired"], ["delivery_held"]]);
    expect(readLifecycleJournal().retired).toContain(lifecycleEventId(`delivery:${first}:held`));
    const { lastSeq } = readLifecycleJournal();
    check();
    expect(readLifecycleJournal().lastSeq).toBe(lastSeq);
  }, 90_000);

  test("a hold whose row is gone gets the outcome its operation kept, or a closing record", () => {
    const [compacted, removed] = hold(switching("recipient"), 2, "gone");
    check();
    registry.recordDeliveryOutcome(compacted!, "delivered");
    dropRow(compacted!);
    registry.discardDelivery(removed!);
    check();
    expect([history(compacted!), history(removed!)]).toEqual([["delivery_held", "delivery_delivered"], ["delivery_held", "delivery_expired"]]);
    expect(readLifecycleJournal().events.at(-1)!.summary).toContain("no recorded outcome");
    expect(journaledDeliveries().open).toEqual([]);
    const { lastSeq } = readLifecycleJournal();
    check();
    expect(readLifecycleJournal().lastSeq).toBe(lastSeq);
  });

  test("60 holds whose rows are gone each get their outcome once, through the delivery id index alone", () => {
    const [delivered, failed, retried, removed] = ["delivered", "failed", "retried", "removed"]
      .map(name => hold(switching(name), name === "retried" ? 1 : name === "removed" ? 19 : 20, name)) as [string[], string[], string[], string[]];
    const holds = [...delivered, ...failed, ...retried, ...removed];
    check();
    for (const id of delivered) registry.recordDeliveryOutcome(id, "delivered");
    for (const id of [...failed, ...retried]) withdraw(id);
    /* The one that was resent until it arrived: the delivered owner is the last
       of as many settled owners as a recipient keeps. */
    mutate(file => {
      const [operationId, first] = Object.entries(file.deliveryOperationOwners).find(([, owner]) => owner.deliveryId === retried[0])!;
      for (let attempt = 1; attempt < 200; attempt += 1) {
        const next = `retry-${String(attempt).padStart(3, "0")}`;
        file.deliveryOperationOwners[next] = { ...first, command: { ...first.command, operationId: next }, retryOfOperationId: operationId,
          ...(attempt === 199 ? { terminalState: "delivered" as const, terminalDisposition: null } : {}) };
      }
    });
    for (const id of [...delivered, ...failed, ...retried]) dropRow(id);
    for (const id of removed) registry.discardDelivery(id);
    archive();
    const file = registry.readOnlySnapshot();
    expect(holds.filter(id => file.heldDeliveries[id])).toEqual([]);
    expect(Object.values(file.deliveryOperationOwners).filter(owner => owner.deliveryId === retried[0])).toHaveLength(200);

    const plans = deliveryIdPlans(check);
    expect(plans).not.toEqual([]);
    for (const plan of plans) expect(plan).toEqual(["SEARCH registry_rows USING INDEX registry_lookup_deliveryId (collection=? AND <expr>=?)"]);

    expect(history(retried[0]!)).toEqual(["delivery_held", "delivery_expired", "delivery_delivered"]);
    expect(delivered.filter(id => history(id).join() !== "delivery_held,delivery_delivered")).toEqual([]);
    expect([...failed, ...removed].filter(id => history(id).join() !== "delivery_held,delivery_expired")).toEqual([]);
    const lost = readLifecycleJournal().events.filter(event => event.summary.includes("no recorded outcome"));
    expect(lost).toHaveLength(removed.length);
    expect(journaledDeliveries().open).toEqual([]);
    const { lastSeq } = readLifecycleJournal();
    check();
    expect(readLifecycleJournal().lastSeq).toBe(lastSeq);
  }, 60_000);

  test("a producer with an older reading cannot put a hold after its outcome", () => {
    const event = (state: "held" | "failed") => ({ key: `delivery:late:${state}`, type: state === "held" ? "delivery_held" as const : "delivery_expired" as const, at: AT, summary: `delivery late ${state}` });
    appendLifecycleEvents([event("failed")]);
    expect(appendLifecycleEvents([event("held")])).toEqual({ appended: [], skipped: 1 });
    expect(journaledDeliveries().open).toEqual([]);
  });

  test("unresolved holds never take more than half of the retained history", () => {
    const held = Array.from({ length: 1_500 }, (_, index) => ({ key: `delivery:h${index}:held`, type: "delivery_held" as const, at: AT, summary: `delivery h${index} held` }));
    appendLifecycleEvents(held);
    for (const batch of ["a", "b", "c"]) filler(batch);
    const { events } = readLifecycleJournal();
    expect(events).toHaveLength(2_000);
    expect(events.filter(event => event.type === "delivery_held")).toHaveLength(1_000);
  });
}
