import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const original = process.env.LLV_STATE_DIR;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "journal-projection-"));
process.env.LLV_STATE_DIR = root;
const { agentRegistry, closeAgentRegistryForTests } = await import("@/lib/agent/registry");
const { mergedLane: lane } = await import("./journal.fixture");
const { archiveSettledPipelines, savePipelines } = await import("@/lib/pipelines/store");
const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
const { shutdownFilesResponseWorker } = await import("@/lib/scanner/filesResponseWorker");
const { injectStateWriteFaultForTests } = await import("@/lib/state/sqliteStateStore");
const { projectDeploymentEvents } = await import("./projector");
const { journaledDeliveries, appendLifecycleEvents, lifecycleEventId, lifecycleJournalPath, readLifecycleJournal, resetLifecycleJournalForTests } = await import("./journal");
const { seedLifecycleDigestCursor, pollLifecycleDigest } = await import("./digest");
const { refreshLifecycleSources } = await import("./sourceProjection");
const at = "2026-12-24T00:00:00.000Z";
const later = "2026-12-25T00:00:00.000Z";
const bindings = viewerMcpBindings(undefined, { get: async () => ({ deployments: [] }), post: async () => { throw Error("unexpected write"); } });
const poll = (key: string) => bindings.lifecycle_events({ clientRequestId: key, mode: "digest", subscriberId: "observer", acknowledge: false });
let db: Database;
let dir: string;

beforeEach(() => {
  dir = process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(root, "case-"));
  agentRegistry();
  db = new Database(path.join(dir, "agent-registry.sqlite"), { readwrite: true });
});
afterEach(() => {
  injectStateWriteFaultForTests(null);
  shutdownFilesResponseWorker();
  closeAgentRegistryForTests();
  db.close();
  resetLifecycleJournalForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

function delivery(i: number, state = "delivered", time = later) {
  const id = "d" + i;
  db.query(`INSERT INTO registry_rows(collection,row_key,value_json,row_order) VALUES ('heldDeliveries',?,?,?)
    ON CONFLICT(collection,row_key) DO UPDATE SET value_json=excluded.value_json`).run(id, JSON.stringify({
    id, state, createdAt: at, assignedAt: null, deliveredAt: state === "held" ? null : time, attempts: 1, conversationId: "conversation_fixture",
  }), i);
}

test("a full digest and its repeat keep the Viewer responsive and store only bounded history", async () => {
  db.transaction(() => { for (let i = 0; i < 70_000; i++) delivery(i); })();
  savePipelines(Array.from({ length: 6_000 }, (_, i) => lane("lane-" + i, i + 1)));
  for (const [key, count] of [["initial", 76_000], ["unchanged", 0]] as const) {
    const started = performance.now();
    let last = started, gap = 0;
    const sample = () => { const now = performance.now(); gap = Math.max(gap, now - last); last = now; };
    const timer = setInterval(sample, 1);
    try {
      const result = await poll(key);
      sample();
      expect(result.journaled).toBe(count);
      console.info("lifecycle digest", { key, count, gap, wallMs: performance.now() - started });
      expect(gap).toBeLessThan(100);
    } finally { clearInterval(timer); }
  }
  const state = new Database(path.join(dir, "state.sqlite"), { readonly: true });
  try {
    const rows = state.query("SELECT substr(row_key,1,1) AS kind,count(*) AS n FROM state_rows WHERE collection='lifecycle' GROUP BY kind ORDER BY kind").all();
    expect(state.query("SELECT source FROM lifecycle_projection WHERE source IN ('lanes','deliveries') ORDER BY source").all())
      .toEqual([{ source: "deliveries" }, { source: "lanes" }]);
    expect(rows).toEqual([{ kind: "e", n: 2000 }, { kind: "m", n: 1 }, { kind: "x", n: 8000 }]);
  } finally { state.close(); }
  shutdownFilesResponseWorker();
  // A new process, after the oldest merge has left even the retired window.
  delivery(0);
  savePipelines([{ ...lane("lane-0"), stateDetail: "updated description" }]);
  expect((await poll("restart")).journaled).toBe(0);
  expect(readLifecycleJournal().lastSeq).toBe(76_000);
}, 180_000);

test("a transition after the source reads remains pending, even with an older time and no change of lane timestamp", async () => {
  delivery(0, "held");
  const first = lane("first");
  savePipelines([first]);
  const registry = agentRegistry();
  const read = registry.lifecycleDeliveryChanges.bind(registry);
  const spy = spyOn(registry, "lifecycleDeliveryChanges").mockImplementationOnce((...args) => {
    const result = read(...args);
    delivery(0, "delivered", later);
    savePipelines([{ ...first, pausedAt: at }]);
    return result;
  });
  try { expect(refreshLifecycleSources([])).toBe(2); } finally { spy.mockRestore(); }
  const concurrent = await Promise.all([poll("one"), poll("two")]);
  expect(concurrent.map(result => result.journaled).sort()).toEqual([0, 2]);
  expect(readLifecycleJournal().events.map(row => [row.seq, row.type])).toEqual([
    [1, "pipeline_merged"], [2, "delivery_held"], [3, "stage_paused"], [4, "delivery_delivered"],
  ]);
  expect(refreshLifecycleSources([])).toBe(0);
});

test("an inflated legacy head preserves live cursors and accepts late writes after migration", async () => {
  const head = 6_610_000;
  fs.writeFileSync(lifecycleJournalPath(), JSON.stringify({ version: 1, lastSeq: head, retired: [], events: [
    { id: "existing", seq: head, type: "stage_started", at: later, summary: "existing" },
  ] }));
  const now = Date.parse(later);
  seedLifecycleDigestCursor("current", now);
  delivery(0);
  savePipelines([lane("old")]);
  expect(refreshLifecycleSources([])).toBe(0);
  expect(pollLifecycleDigest({ subscriberId: "current", now })).toMatchObject({ cursor: head, relay: null });
  delivery(1, "delivered", at);
  savePipelines([lane("old"), lane("late")]);
  expect(refreshLifecycleSources([])).toBe(2);
  const request = { subscriberId: "current", now: now + 600_000 };
  expect(pollLifecycleDigest(request)).toMatchObject({ cursor: head + 2, relay: { through: head + 2 } });
  expect(pollLifecycleDigest(request).relay).toBeNull();
  expect((await bindings.lifecycle_events({ afterSeq: head, clientRequestId: "after" })).events).toMatchObject([
    { seq: head + 1, pipelineId: "late" }, { seq: head + 2, type: "delivery_delivered" },
  ]);
});

test("the first migration keeps a new merge above the old journal and settles an older open hold", () => {
  const head = 6_610_000;
  fs.writeFileSync(lifecycleJournalPath(), JSON.stringify({ version: 1, lastSeq: head, retired: [], events: [
    { id: lifecycleEventId("delivery:d1:held"), seq: head, type: "delivery_held", at, summary: "delivery d1 held" },
  ] }));
  delivery(1, "delivered", at);
  savePipelines([lane("before"), lane("after", 2, "example", later)]);
  expect(refreshLifecycleSources([])).toBe(2);
  expect(readLifecycleJournal().events.map(row => [row.seq, row.type])).toEqual([
    [head, "delivery_held"], [head + 1, "delivery_delivered"], [head + 2, "pipeline_merged"],
  ]);
  expect(refreshLifecycleSources([])).toBe(0);
});

test("a failed commit publishes neither cursor nor events, and registry log pruning reconciles existing rows", () => {
  savePipelines([lane("first")]);
  delivery(0);
  expect(refreshLifecycleSources([])).toBe(2);
  delivery(1);
  db.run("DELETE FROM registry_changes");
  delivery(2);
  injectStateWriteFaultForTests({ site: "commit", collection: "lifecycle", times: 1, error: new Error("fixture commit failure") });
  expect(() => refreshLifecycleSources([])).toThrow("fixture commit failure");
  expect(readLifecycleJournal().lastSeq).toBe(2);
  expect(refreshLifecycleSources([])).toBe(2);
  appendLifecycleEvents(Array.from({ length: 10_001 }, (_, i) => ({ key: "filler-" + i, at, type: "stage_started" as const })));
  delivery(0);
  expect(refreshLifecycleSources([])).toBe(0);
});

test("an independent process commits between selection and append, losing reader retries from its cut", () => {
  savePipelines([lane("first")]);
  delivery(0);
  const registry = agentRegistry();
  const read = registry.lifecycleDeliveryChanges.bind(registry);
  const spy = spyOn(registry, "lifecycleDeliveryChanges").mockImplementationOnce((...args) => {
    const snapshot = read(...args);
    const child = Bun.spawnSync([process.execPath, "-e", `
      import { refreshLifecycleSources } from "./src/lib/lifecycle/sourceProjection";
      if (refreshLifecycleSources([]) !== 2) throw Error("competing projection lost events");
    `], { env: process.env, timeout: 30_000 });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    delivery(1, "delivered", at);
    return snapshot;
  });
  try { expect(refreshLifecycleSources([])).toBe(1); } finally { spy.mockRestore(); }
  expect(readLifecycleJournal().events.map(row => [row.seq, row.type, row.at])).toEqual([
    [1, "pipeline_merged", at], [2, "delivery_delivered", later], [3, "delivery_delivered", at],
  ]);
}, 60_000);

test("a failed delivery can succeed after eviction, requeue and unrelated edits cannot replay it", () => {
  delivery(1, "held");
  delivery(2, "failed");
  // A pre-upgrade registry has current rows but no delivery index entries.
  db.run("DELETE FROM registry_lifecycle_deliveries WHERE row_key='d2'");
  expect(refreshLifecycleSources([])).toBe(2);
  delivery(1, "failed");
  expect(refreshLifecycleSources([])).toBe(1);
  appendLifecycleEvents(Array.from({ length: 10_000 }, (_, i) => ({ key: "history-" + i, at, type: "stage_started" as const })));
  delivery(2, "assigned");
  delivery(2, "held");
  expect(refreshLifecycleSources([])).toBe(0);
  delivery(2, "failed");
  expect(refreshLifecycleSources([])).toBe(0);
  for (const state of ["assigned", "held", "failed"]) {
    delivery(1, state);
    expect(refreshLifecycleSources([])).toBe(0);
  }
  delivery(1);
  expect(refreshLifecycleSources([])).toBe(1);
  expect(readLifecycleJournal().events.at(-1)).toMatchObject({ type: "delivery_delivered", seq: 10_004 });
  db.run("DELETE FROM registry_rows WHERE collection='heldDeliveries'");
  expect(db.query("SELECT COUNT(*) AS n FROM registry_lifecycle_deliveries").get()).toEqual({ n: 0 });
});

function evict() {
  appendLifecycleEvents(Array.from({ length: 10_000 }, (_, i) => ({ key: "fill-" + i, at: later, type: "stage_started" as const })));
}

function restartProjection(expected = 0) {
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { refreshLifecycleSources } from "./src/lib/lifecycle/sourceProjection";
    const count = refreshLifecycleSources([]);
    if (count !== ${expected}) throw Error("unexpected projection count " + count);
    if (refreshLifecycleSources([]) !== 0) throw Error("replayed after restart");
  `], { env: process.env, timeout: 30_000 });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
}

test("a legacy failure retried across upgrade and rollback closes the journaled hold exactly once", () => {
  delivery(1, "held");
  appendLifecycleEvents([{ key: "delivery:d1:held", type: "delivery_held", at, summary: "delivery d1 held" }]);
  delivery(1, "failed");
  // The old writer committed the failure before the delivery index existed.
  db.run("DELETE FROM registry_lifecycle_deliveries WHERE row_key='d1'");
  delivery(1, "held");
  restartProjection();
  // A rollback writer updates the reservation without touching the cursor.
  delivery(1, "failed");
  restartProjection(1);
  expect(journaledDeliveries().open).toEqual([]);
  expect(readLifecycleJournal().events.map(e => e.type)).toEqual(["delivery_held", "delivery_expired"]);
  evict();
  delivery(1, "held");
  delivery(1, "failed");
  restartProjection();
}, 60_000);

test("a failed hold settles even when requeued before projection, then succeeds once", () => {
  const registry = agentRegistry();
  const c = registry.ensureConversation("codex", path.join(dir, "recipient.jsonl"), null);
  registry.setConversationMigration(c.id, { intentId: "switch", phase: "requested", targetId: "default", revision: 1, error: null, updatedAt: at });
  const id = registry.holdDelivery(c.id, "message", "pending").id;
  expect(refreshLifecycleSources([])).toBe(1);
  registry.recordDeliveryOutcome(id, "failed", "transient");
  registry.requeueHeldDelivery(id);
  injectStateWriteFaultForTests({ site: "commit", collection: "lifecycle", times: 1, error: new Error("failed checkpoint") });
  expect(() => refreshLifecycleSources([])).toThrow("failed checkpoint");
  expect(refreshLifecycleSources([])).toBe(1);
  registry.recordDeliveryOutcome(id, "failed", "transient");
  expect(refreshLifecycleSources([])).toBe(0);
  expect(journaledDeliveries().open).toEqual([]);
  restartProjection();
  registry.requeueHeldDelivery(id);
  registry.recordDeliveryOutcome(id, "delivered");
  expect(refreshLifecycleSources([])).toBe(1);
  expect(refreshLifecycleSources([])).toBe(0);
  expect(readLifecycleJournal().events.map(e => e.type)).toEqual(["delivery_held", "delivery_expired", "delivery_delivered"]);
});

test("a failure and success between polls keep their order and original times", () => {
  expect(refreshLifecycleSources([])).toBe(0);
  delivery(1, "failed", later);
  delivery(1, "held");
  delivery(1, "delivered", at);
  expect(refreshLifecycleSources([])).toBe(2);
  expect(readLifecycleJournal().events.map(e => [e.type, e.at])).toEqual([["delivery_expired", later], ["delivery_delivered", at]]);
  expect(refreshLifecycleSources([])).toBe(0);
});

test("compaction past owner retention still resolves an open hold with its recorded outcome", () => {
  delivery(1, "held");
  expect(refreshLifecycleSources([])).toBe(1);
  delivery(1);
  db.run("DELETE FROM registry_rows WHERE collection='heldDeliveries'");
  expect(refreshLifecycleSources([])).toBe(1);
  expect(readLifecycleJournal().events.at(-1)).toMatchObject({ type: "delivery_delivered", at: later });
  expect(journaledDeliveries().open).toEqual([]);
  expect(refreshLifecycleSources([])).toBe(0);
});

test("normal retention preserves both unread outcomes of a retried hold across restart", () => {
  const registry = agentRegistry();
  setSystemTime(new Date(at));
  try {
    const c = registry.ensureConversation("codex", path.join(dir, "recipient.jsonl"), null);
    registry.setConversationMigration(c.id, { intentId: "switch", phase: "requested", targetId: "default", revision: 1, error: null, updatedAt: at });
    const { id } = registry.holdDelivery(c.id, "message", "first");
    expect(refreshLifecycleSources([])).toBe(1);
    registry.recordDeliveryOutcome(id, "failed", "transient");
    registry.requeueHeldDelivery(id);
    registry.recordDeliveryOutcome(id, "delivered");
    const expected = ["held", "failed", "delivered"].map(state => lifecycleEventId(`delivery:${id}:${state}`));
    for (let i = 0; i < 100; ++i) {
      setSystemTime(new Date(Date.parse(at) + i + 1));
      const next = registry.holdDelivery(c.id, "message", "pending-" + i);
      registry.recordDeliveryOutcome(next.id, "delivered");
      expected.push(lifecycleEventId(`delivery:${next.id}:delivered`));
    }
    const retained = registry.readOnlySnapshot().heldDeliveries;
    expect(Object.keys(retained)).toHaveLength(100);
    expect(retained[id]).toBeUndefined();
    restartProjection(102);
    const events = readLifecycleJournal().events;
    expect(events.map(e => e.id)).toEqual(expected);
    expect(events.slice(0, 3).map(e => e.type)).toEqual(["delivery_held", "delivery_expired", "delivery_delivered"]);
    expect(journaledDeliveries().open).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM registry_lifecycle_pending").get()).toEqual({ n: 0 });
  } finally { setSystemTime(); }
}, 60_000);

test("normal retention of 100 reservations keeps every unpolled terminal fact", () => {
  const registry = agentRegistry();
  const c = registry.ensureConversation("codex", path.join(dir, "recipient.jsonl"), null);
  expect(refreshLifecycleSources([])).toBe(0);
  const expected = new Set<string>();
  for (let i = 0; i < 101; ++i) {
    const { id } = registry.holdDelivery(c.id, "message", "pending-" + i);
    registry.recordDeliveryOutcome(id, "delivered");
    expected.add(lifecycleEventId(`delivery:${id}:delivered`));
  }
  expect(Object.keys(registry.readOnlySnapshot().heldDeliveries)).toHaveLength(100);
  expect(refreshLifecycleSources([])).toBe(101);
  expect(new Set(readLifecycleJournal().events.map(e => e.id))).toEqual(expected);
  expect(refreshLifecycleSources([])).toBe(0);
  expect(db.query("SELECT COUNT(*) AS n FROM registry_lifecycle_pending").get()).toEqual({ n: 0 });
});

test("restoring an identical registry preserves the delivery cursor beyond event retention", () => {
  delivery(1);
  expect(refreshLifecycleSources([])).toBe(1);
  evict();
  closeAgentRegistryForTests();
  const filename = path.join(dir, "agent-registry.sqlite");
  db.run("VACUUM INTO ?", [filename + ".backup"]);
  db.close();
  fs.renameSync(filename + ".backup", filename);
  db = new Database(filename);
  expect(refreshLifecycleSources([])).toBe(0);
  delivery(2);
  expect(refreshLifecycleSources([])).toBe(1);
  expect(refreshLifecycleSources([])).toBe(0);
});

test("an archive move consumes a final merge once and ignores archives predating adoption", async () => {
  const move = () => archiveSettledPipelines(Date.parse(at) + 4 * 86_400_000);
  savePipelines([{ ...lane("ancient"), closedAt: at }]);
  expect(await move()).toBe(1);
  const first = { ...lane("unseen"), closedAt: at };
  const second = { ...lane("seen"), closedAt: at };
  savePipelines([{ ...first, merge: undefined }, second]);
  expect(refreshLifecycleSources([])).toBe(1);
  evict();
  savePipelines([first, second]);
  expect(await move()).toBe(2);
  expect(refreshLifecycleSources([])).toBe(1);
  expect(readLifecycleJournal().events.at(-1)).toMatchObject({ type: "pipeline_merged", pipelineId: "unseen" });
  restartProjection();
});

test("an unavailable ledger then a narrow tick retain the adoption cutoff through the wide read", async () => {
  const deployment = (deploymentId: string, updatedAt = at) => ({
    deploymentId, phase: "succeeded", updatedAt, revision: "1234567890123456",
  } as import("@/lib/runtime/contracts").ViewerDeploymentStatus);
  const old = deployment("older");
  appendLifecycleEvents(projectDeploymentEvents([old]));
  evict();
  seedLifecycleDigestCursor("deployer", Date.parse(later));
  const unavailable = viewerMcpBindings(undefined, { get: async () => { throw Error("offline"); }, post: async () => { throw Error("unexpected"); } });
  expect(await unavailable.lifecycle_events({ clientRequestId: "offline" })).toMatchObject({ journaled: 0, deploymentsError: expect.any(String) });
  const narrow = deployment("recent");
  expect(refreshLifecycleSources([narrow])).toBe(0);
  const ledger = [narrow, old];
  const client = viewerMcpBindings(undefined, { get: async () => ({ deployments: ledger }), post: async () => { throw Error("unexpected"); } });
  expect((await client.lifecycle_events({ clientRequestId: "wide" })).journaled).toBe(0);
  expect(pollLifecycleDigest({ subscriberId: "deployer", now: Date.parse(later) + 600_000 }).relay).toBeNull();
  ledger.push(deployment("new", "2026-12-26T00:00:00.000Z"));
  expect((await client.lifecycle_events({ clientRequestId: "new" })).journaled).toBe(1);
  expect(readLifecycleJournal().events.at(-1)?.id).toBe(lifecycleEventId("deployment:new:succeeded"));
  ledger.push(deployment("late"));
  expect((await client.lifecycle_events({ clientRequestId: "next" })).journaled).toBe(1);
  expect(refreshLifecycleSources(ledger)).toBe(0);
});

for (const [label, times] of [
  ["two pauses before a poll", [at, later, "2026-12-26T00:00:00.000Z"]],
  ["a backwards clock", [later, at]],
] as const) test("lane actions retain commit order across " + label, async () => {
  const { patchPipeline, defaultPipelinePorts } = await import("@/lib/pipelines/engine");
  const id = "actions";
  savePipelines([{ ...lane(id), state: "running", merge: undefined, cursor: { stageId: "build", state: "running", input: null, activatedBy: null } }]);
  expect(refreshLifecycleSources([])).toBe(0);
  for (const [i, time] of times.entries()) {
    const result = await patchPipeline(id, { action: i === 1 ? "resume" : "pause" }, { ...defaultPipelinePorts(), now: () => time });
    expect(result.error).toBeUndefined();
  }
  injectStateWriteFaultForTests({ site: "commit", collection: "lifecycle", times: 1, error: new Error("action checkpoint") });
  expect(() => refreshLifecycleSources([])).toThrow("action checkpoint");
  expect(refreshLifecycleSources([])).toBe(times.length);
  const state = new Database(path.join(dir, "state.sqlite"), { readonly: true });
  try {
    expect(state.query("SELECT COUNT(*) AS n FROM pipeline_lifecycle_actions").get()).toEqual({ n: 0 });
  } finally { state.close(); }
  expect(readLifecycleJournal().events.map(e => [e.type, e.at])).toEqual(times.map((time, i) => [i === 1 ? "stage_resumed" : "stage_paused", time]));
  evict();
  restartProjection();
});

test("replaced takeover refusals keep their original detail and commit order", () => {
  const first = { ...lane("takeover"), merge: undefined };
  savePipelines([first]);
  expect(refreshLifecycleSources([])).toBe(0);
  for (const [id, time] of [["first", later], ["second", at]] as const) {
    savePipelines([{ ...first, remoteAction: { id, action: "takeover", state: "settled", at: time, actor: null, fence: "a".repeat(64),
      takeover: { expectedOwner: "previous", expectedEpoch: 1, reason: "transfer" }, error: id } }]);
  }
  expect(refreshLifecycleSources([])).toBe(2);
  expect(readLifecycleJournal().events.map(e => e.summary)).toEqual(["delivery takeover failed: first", "delivery takeover failed: second"]);
  expect(refreshLifecycleSources([])).toBe(0);
});

test("a skipped non-seat merge is logged by the Viewer once after adoption commits", async () => {
  fs.writeFileSync(lifecycleJournalPath(), JSON.stringify({ version: 1, lastSeq: 6_610_000, retired: [], events: [
    { id: "existing", seq: 6_610_000, type: "stage_started", at: later, summary: "existing" },
  ] }));
  savePipelines([lane("outside", 42, "example", later)]);
  const log = spyOn(console, "warn").mockImplementation(() => {});
  try {
    injectStateWriteFaultForTests({ site: "commit", collection: "lifecycle", times: 1, error: new Error("retry adoption") });
    expect(() => refreshLifecycleSources([])).toThrow("retry adoption");
    expect(log.mock.calls.flat().join(" ")).not.toContain("outside");
    expect((await poll("adopt")).journaled).toBe(0);
    expect((await poll("again")).journaled).toBe(0);
    expect(log.mock.calls.filter(call => call.join(" ").includes("outside")).map(call => call.join(" "))).toEqual([expect.stringMatching(/skipped 1.*outside/)]);
  } finally { log.mockRestore(); }
});

afterAll(() => {
  if (original === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = original;
  fs.rmSync(root, { force: true, recursive: true });
});
