import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const original = process.env.LLV_STATE_DIR;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "journal-projection-"));
process.env.LLV_STATE_DIR = root;
const { agentRegistry, closeAgentRegistryForTests } = await import("@/lib/agent/registry");
const { mergedLane: lane } = await import("./journal.fixture");
const { savePipelines } = await import("@/lib/pipelines/store");
const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
const { shutdownFilesResponseWorker } = await import("@/lib/scanner/filesResponseWorker");
const { injectStateWriteFaultForTests } = await import("@/lib/state/sqliteStateStore");
const { appendLifecycleEvents, lifecycleEventId, lifecycleJournalPath, readLifecycleJournal, resetLifecycleJournalForTests } = await import("./journal");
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
    let last = performance.now(), gap = 0;
    const sample = () => { const now = performance.now(); gap = Math.max(gap, now - last); last = now; };
    const timer = setInterval(sample, 1);
    try {
      const result = await poll(key);
      sample();
      expect(result.journaled).toBe(count);
      expect(gap).toBeLessThan(100);
    } finally { clearInterval(timer); }
  }
  const state = new Database(path.join(dir, "state.sqlite"), { readonly: true });
  try {
    const rows = state.query("SELECT substr(row_key,1,1) AS kind,count(*) AS n FROM state_rows WHERE collection='lifecycle' GROUP BY kind ORDER BY kind").all();
    expect(rows).toEqual([{ kind: "e", n: 2000 }, { kind: "m", n: 1 }, { kind: "p", n: expect.any(Number) }, { kind: "x", n: 8000 }]);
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

afterAll(() => {
  if (original === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = original;
  fs.rmSync(root, { force: true, recursive: true });
});
