import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { systemScheduler } from "@/lib/deadline";
import { productionLivenessSources } from "@/lib/lifecycle/liveness";
import { installHistoryProjection, readHistoryHeadlessFlows } from "@/lib/state/historyProjection";
import type { FileEntry } from "@/lib/types";
import { fleetRegistry, fleetRow, FLEET_NOW } from "./agentFleet.fixture";
import { viewerMcpBindings, type ViewerMcpDomainDependencies } from "./bindings";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

function fixture({ headlessOnly = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "activity-inventory-"));
  cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  const row = fleetRow("inventory");
  const initial = fleetRegistry([row]);
  if (headlessOnly) initial.entries = {};
  initial.version = 2;
  initial.conversations[row.conversationId!] = {
    id: row.conversationId!, engine: row.engine, projectOwnership: { project: row.project }, continuityPaths: [], abandonedContinuityPaths: [],
    providerForkPaths: [], supersededBy: null,
    generations: [{ id: row.conversationId!, path: row.transcriptPath, accountId: "account-one", launchProfile: emptyLaunchProfile(),
      createdAt: new Date(FLEET_NOW).toISOString(), archivedAt: null, historyHash: null, host: null }],
  } as never;
  const registryFile = path.join(directory, "registry.json");
  fs.writeFileSync(registryFile, JSON.stringify(initial));
  const registry = new AgentRegistry(registryFile, undefined, undefined, { sqliteMode: "sqlite" });
  cleanup.push(() => registry.close());
  setAgentRegistryForTests(registry);
  cleanup.push(() => setAgentRegistryForTests(null));
  const filename = path.join(directory, "state.sqlite");
  const db = new Database(filename);
  cleanup.push(() => db.close());
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("CREATE TABLE state_rows(collection TEXT,row_key TEXT,value_json TEXT,row_order INTEGER,PRIMARY KEY(collection,row_key))");
  db.exec("BEGIN IMMEDIATE");
  installHistoryProjection(db, directory);
  db.exec("COMMIT");
  const putFlow = () => db.query("INSERT OR REPLACE INTO state_rows VALUES ('flows','flow_inventory',?,0)").run(JSON.stringify({
    id: "flow_inventory", project: "project-one", template: "implement-review-loop", cwd: "/repo", implementerPath: "/sessions/implementer.jsonl",
    baseRef: "a".repeat(40), roles: { implementer: { engine: "claude", model: null, effort: null }, reviewer: { engine: "claude", model: null, effort: null } },
    reviewerMode: "headless", rounds: [{ reviewerPath: row.transcriptPath, reviewerConversationId: row.conversationId,
      reviewerPid: 100, reviewerIdentity: "fixture-start" }],
  }));
  putFlow();
  const pending = () => (db.query("SELECT count(*) AS n FROM history_pending").get() as { n: number }).n;
  const sources = productionLivenessSources();
  sources.now = () => FLEET_NOW;
  sources.probe = { now: () => FLEET_NOW, pidAlive: () => true, processIdentity: () => "fixture-start" };
  sources.pipelines = () => [];
  let projected = 0;
  sources.flows = Object.assign(() => [], { forLiveness: async options => {
    const flows = await readHistoryHeadlessFlows({ ...options, filename });
    if (Array.isArray(flows)) projected += flows.length;
    return flows;
  } } satisfies Pick<NonNullable<typeof sources.flows>, "forLiveness">);
  const file = { path: row.transcriptPath, conversationId: row.conversationId, project: row.project, title: row.title,
    engine: row.engine, kind: "session", mtime: FLEET_NOW / 1000, size: 100 } as FileEntry;
  sources.selectInventory = async () => ({ entries: [file], scanned: 1, matched: 1, hostedSeen: new Set([file.path]), generation: 1,
    cacheStatus: "hit", freshScan: false, selectionMs: 0 });
  sources.describeTranscript = async () => ({ ...file, engine: "claude", mtimeMs: FLEET_NOW, sizeBytes: 100,
    conversationId: row.conversationId, activity: null, activityReason: null });
  sources.transcriptIdentity = async () => "inventory-file";
  sources.transcriptEvidence = async () => ({ turn: "busy", lastRecordTs: FLEET_NOW });
  sources.workProcesses = () => [];
  sources.readHostTurnRecord = () => ({ state: "absent" });
  let journaled = 0;
  const bindings = viewerMcpBindings(undefined, undefined, {
    livenessSources: () => sources,
    refreshLifecycleJournal: () => { journaled++; return { appended: 0, skipped: 0, throttled: false }; },
  } as unknown as ViewerMcpDomainDependencies);
  let elapsed = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
  cleanup.push(() => clock.mockRestore());
  return { db, row, registry, sources, bindings, pending, putFlow, projected: () => projected, journaled: () => journaled,
    advance: (ms: number) => { elapsed += ms; } };
}

for (const args of [{}, { compact: true }, { full: true, liveOnly: true }, { compact: false, liveOnly: true }]) {
  test(`bounded activity retains the 800ms answer policy (${JSON.stringify(args)})`, async () => {
    const f = fixture();
    const prepare = spyOn(f.registry, "prepareReadOnlySnapshot");
    cleanup.push(() => prepare.mockRestore());
    const select = f.sources.selectInventory!;
    f.sources.selectInventory = async (...options) => {
      const selection = await select(...options);
      f.advance(801);
      return selection;
    };
    const answer = await f.bindings.agent_activity(args);
    expect(prepare).not.toHaveBeenCalled();
    expect(answer).toMatchObject({ evidence: "pending", unverifiedCount: 1, conversations: [{ verified: false }] });
    expect(f.pending()).toBe(0);
  });
}

test("compact inventory without liveOnly still requires prepared history", async () => {
  const f = fixture();
  const original = f.registry.readOnlySnapshot.bind(f.registry);
  const snapshot = spyOn(f.registry, "readOnlySnapshot").mockImplementation(() => { f.advance(1_200); return original(); });
  cleanup.push(() => snapshot.mockRestore());
  await expect(f.bindings.agent_activity({})).rejects.toThrow("history projection preparation exceeded its deadline");
  expect(f.pending()).toBe(1);
  expect(f.journaled()).toBe(0);
});

for (const barrier of ["cold registry", "held writer"] as const) {
  test(`compact liveOnly reports pending flow evidence and verifies the same row after ${barrier}`, async () => {
    const f = fixture({ headlessOnly: true });
    const snapshot = f.registry.readOnlySnapshot.bind(f.registry);
    const cold = spyOn(f.registry, "readOnlySnapshot");
    const select = f.sources.selectInventory!;
    f.sources.selectInventory = async () => ({
      entries: [], scanned: 0, matched: 0, hostedSeen: new Set(), generation: null,
      cacheStatus: "pending", freshScan: false, selectionMs: 0,
    });
    cleanup.push(() => cold.mockRestore());
    if (barrier === "cold registry") cold.mockImplementation(() => { f.advance(820); return snapshot(); });
    const describe = f.sources.describeTranscript;
    f.sources.describeTranscript = async () => { throw new Error("transcript description unavailable during preparation"); };
    const args = { compact: true, liveOnly: true };
    expect(f.pending()).toBe(1);
    if (barrier === "held writer") f.db.exec("BEGIN IMMEDIATE");
    try {
      const first = await f.bindings.agent_activity(args);
      expect(first).toMatchObject({ count: 1, catalog: "pending", evidence: "pending", unverifiedCount: 1,
        conversations: [{ conversationId: f.row.conversationId, verified: false }] });
      expect(f.pending()).toBe(1);
      expect(f.projected()).toBe(0);
    } finally {
      if (barrier === "held writer") f.db.exec("ROLLBACK");
    }
    cold.mockImplementation(snapshot);
    f.sources.describeTranscript = describe;
    f.sources.selectInventory = select;
    const next = await f.bindings.agent_activity(args);
    expect(next).toMatchObject({ count: 1, conversations: [{ conversationId: f.row.conversationId, verified: true }] });
    expect(next).not.toHaveProperty("evidence");
    expect(f.pending()).toBe(0);
    expect(f.projected()).toBe(1);
  });
}

test("compact liveOnly propagates cancellation at the pending flow read", async () => {
  const f = fixture();
  const controller = new AbortController();
  const flows = f.sources.flows!;
  const prepare = flows.forLiveness!;
  flows.forLiveness = async options => {
    const pending = await prepare(options);
    expect(pending).toMatchObject({ pending: true });
    controller.abort(new DOMException("caller left during flow preparation", "AbortError"));
    return pending;
  };
  f.db.exec("BEGIN IMMEDIATE");
  try {
    await expect(f.bindings.agent_activity({ compact: true, liveOnly: true }, { signal: controller.signal }))
      .rejects.toThrow("caller left during flow preparation");
    expect(f.pending()).toBe(1);
    expect(f.journaled()).toBe(0);
  } finally {
    f.db.exec("ROLLBACK");
  }
});

for (const target of [{ conversationId: "conversation_inventory" }, { transcriptPath: "/sessions/inventory.jsonl" }, { path: "/sessions/inventory.jsonl" }]) {
  test(`full targeted reads keep their existing registry path (${JSON.stringify(target)})`, async () => {
    const f = fixture();
    const prepare = spyOn(f.registry, "prepareReadOnlySnapshot");
    const keyed = spyOn(f.registry, "livenessConversationSnapshot");
    const whole = spyOn(f.registry, "readOnlySnapshot");
    cleanup.push(() => { prepare.mockRestore(); keyed.mockRestore(); whole.mockRestore(); });
    expect(await f.bindings.agent_activity({ full: true, ...target })).toMatchObject({ count: 1 });
    expect(prepare).not.toHaveBeenCalled();
    if ("conversationId" in target) {
      expect(keyed).toHaveBeenCalledWith(target.conversationId);
      expect(whole).not.toHaveBeenCalled();
    } else expect(whole).toHaveBeenCalledTimes(1);
  });
}

for (const args of [{}, { full: true }, { compact: false }]) {
  for (const unavailable of ["stale-catalog", "pending-catalog", "unselected", "undescribed", "unreadable", "pending-evidence"] as const) {
    test(`inventory keeps ${unavailable} explicitly incomplete (${JSON.stringify(args)})`, async () => {
      const f = fixture();
      const select = f.sources.selectInventory!;
      f.sources.selectInventory = async (...options) => {
        const selected = await select(...options);
        if (unavailable === "stale-catalog") selected.cacheStatus = "stale";
        if (unavailable === "pending-catalog") selected.cacheStatus = "pending";
        if (unavailable === "unselected") selected.matched = 2;
        if (unavailable === "undescribed") { selected.entries = []; selected.hostedSeen = new Set(); }
        if (unavailable === "pending-evidence") f.advance(8_001);
        return selected;
      };
      if (unavailable === "undescribed") f.sources.describeTranscript = async () => null;
      if (unavailable === "unreadable") f.sources.transcriptEvidence = async () => null;
      const answer = await f.bindings.agent_activity(args);
      if (unavailable === "stale-catalog") expect(answer).toMatchObject({ catalog: "stale" });
      else if (unavailable === "pending-catalog") expect(answer).toMatchObject({ catalog: "pending" });
      else if (unavailable === "unselected" || unavailable === "undescribed") expect(answer).toMatchObject({ unselectedCount: 1 });
      else if (unavailable === "unreadable") {
        expect(answer).toMatchObject({ conversations: [{ verified: false, turnState: "unknown" }] });
        if (args.full || args.compact === false) expect(answer).toMatchObject({ selection: { unreadable: 1 } });
      } else {
        expect(answer).toMatchObject({ evidence: "pending", unverifiedCount: 1, conversations: [{ verified: false }] });
      }
    });
  }
}

function deadlineClock() {
  const timers = new Map<number, { fire: () => void; ms: number }>();
  let next = 0;
  const set = spyOn(systemScheduler, "setTimeout").mockImplementation((fire, ms) => {
    const id = ++next;
    timers.set(id, { fire, ms });
    return id;
  });
  const clear = spyOn(systemScheduler, "clearTimeout").mockImplementation(id => { timers.delete(id as number); });
  cleanup.push(() => { set.mockRestore(); clear.mockRestore(); });
  return {
    timers,
    expire: (last = false) => {
      const entries = [...timers.entries()];
      const [id, timer] = last ? entries.at(-1)! : entries[0]!;
      timers.delete(id);
      timer.fire();
    },
  };
}

for (const args of [{ full: true }, { compact: false }, { full: true, liveOnly: true, includeGone: true }]) {
  test(`explicit full inventory prepares cooperatively before pending history (${JSON.stringify(args)})`, async () => {
    const f = fixture();
    const original = f.registry.prepareReadOnlySnapshot.bind(f.registry);
    let heartbeat = false;
    const prepare = spyOn(f.registry, "prepareReadOnlySnapshot").mockImplementation(async (...options) => {
      await new Promise<void>(resolve => setImmediate(() => { heartbeat = true; resolve(); }));
      f.advance(1_200);
      const snapshot = await original(...options);
      // A write during preparation must still be projected before answering.
      f.putFlow();
      return snapshot;
    });
    const synchronous = f.registry.readOnlySnapshot.bind(f.registry);
    const sync = spyOn(f.registry, "readOnlySnapshot").mockImplementation(() => { f.advance(1_200); return synchronous(); });
    cleanup.push(() => { prepare.mockRestore(); sync.mockRestore(); });
    expect(f.pending()).toBe(1);
    const answer = await f.bindings.agent_activity(args);
    expect(heartbeat).toBe(true);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(sync).not.toHaveBeenCalled();
    expect(f.pending()).toBe(0);
    expect(f.projected()).toBe(1);
    expect(answer).toMatchObject({ count: 1, unselectedCount: 0, selection: { budget: "complete", recoveryPending: 0 },
      conversations: [{ verified: true, evidenceSource: "transcript", host: { state: "alive" } }] });
    expect(answer).not.toHaveProperty("evidence");
    expect(answer).not.toHaveProperty("catalog");
  });
}

for (const end of ["cancel", "caller-deadline", "inventory-deadline", "preparation-deadline"] as const) {
  test(`full inventory ${end} stops real preparation and releases its lifetime`, async () => {
    const f = fixture();
    const clock = deadlineClock();
    const now = spyOn(Date, "now").mockReturnValue(FLEET_NOW);
    cleanup.push(() => now.mockRestore());
    const controller = new AbortController();
    const added = spyOn(controller.signal, "addEventListener");
    const removed = spyOn(controller.signal, "removeEventListener");
    cleanup.push(() => { added.mockRestore(); removed.mockRestore(); });
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    let cleaned = false;
    const original = f.registry.prepareReadOnlySnapshot.bind(f.registry);
    const preparation = spyOn(f.registry, "prepareReadOnlySnapshot").mockImplementation(async (...options) => {
      try {
        const work = original(...options);
        started();
        return await work;
      } finally { cleaned = true; }
    });
    cleanup.push(() => preparation.mockRestore());
    const read = f.bindings.agent_activity({ full: true }, {
      signal: controller.signal,
      ...(end === "caller-deadline" ? { deadlineAt: FLEET_NOW + 300 } : {}),
    });
    const outcome = read.then(value => ({ value }), error => ({ error }));
    await ready;
    expect(clock.timers.size).toBe(2);
    expect([...clock.timers.values()].map(timer => timer.ms)).toEqual(end === "caller-deadline" ? [300, 300] : [8_000, 8_000]);
    if (end === "cancel") controller.abort(new Error("caller left"));
    else clock.expire(end === "preparation-deadline");
    expect(await outcome).toMatchObject({ error: { message: end === "cancel" ? "caller left"
      : end === "preparation-deadline" ? "full inventory registry preparation exceeded its deadline" : "agent_activity full inventory deadline exceeded" } });
    expect(cleaned).toBe(true);
    expect(clock.timers.size).toBe(0);
    expect(removed.mock.calls.filter(call => call[0] === "abort").map(call => call[1]))
      .toEqual(added.mock.calls.filter(call => call[0] === "abort").map(call => call[1]));
    expect(f.pending()).toBe(1);
    expect(f.projected()).toBe(0);
    expect(f.journaled()).toBe(0);
    // A cancelled owner leaves the same registry usable by a subsequent read.
    expect(await f.bindings.agent_activity({ full: true })).toMatchObject({ count: 1 });
    expect(f.pending()).toBe(0);
    expect(clock.timers.size).toBe(0);
  });
}

test("cancellation as registry preparation returns prevents history and journal work", async () => {
  const f = fixture();
  const controller = new AbortController();
  const prepare = f.sources.prepareRegistrySnapshot!;
  f.sources.prepareRegistrySnapshot = async signal => {
    const snapshot = await prepare(signal);
    controller.abort(new Error("caller revoked after preparation"));
    return snapshot;
  };
  const outcome = await f.bindings.agent_activity({ full: true }, { signal: controller.signal })
    .then(value => ({ value }), error => ({ error }));
  expect(outcome).toMatchObject({ error: { message: "caller revoked after preparation" } });
  expect(f.pending()).toBe(1);
  expect(f.projected()).toBe(0);
  expect(f.journaled()).toBe(0);
});

test("registry preparation refusal preserves its reason without a synchronous fallback", async () => {
  const f = fixture();
  const prepare = spyOn(f.registry, "prepareReadOnlySnapshot").mockRejectedValue(new Error("registry view unavailable"));
  const synchronous = spyOn(f.registry, "readOnlySnapshot");
  cleanup.push(() => { prepare.mockRestore(); synchronous.mockRestore(); });
  await expect(f.bindings.agent_activity({ full: true })).rejects.toThrow("registry view unavailable");
  expect(synchronous).not.toHaveBeenCalled();
  expect(f.pending()).toBe(1);
  expect(f.projected()).toBe(0);
  expect(f.journaled()).toBe(0);
});

for (const args of [{}, { compact: true }, { full: true }]) {
  test(`activity distinguishes verified lifecycle from failed delivery (${JSON.stringify(args)})`, async () => {
    const f = fixture();
    f.sources.transcriptEvidence = async () => ({ turn: "idle", lastRecordTs: FLEET_NOW });
    const conversation = Object.values(f.registry.readOnlySnapshot().conversations)[0]!;
    const delivery = f.registry.holdDelivery(conversation.id, "repair", "failed-repair", "text", [], null,
      { operationId: "failed-repair-operation", kind: "send", policy: "queue" });
    f.registry.terminalizeHeldDelivery(delivery.id, "structured host recovery failed: stage Git rehost cannot prove its original attempt");
    const answer = await f.bindings.agent_activity(args);
    expect(answer).toMatchObject({ deliveryEvidence: "not_checked", conversations: [{ lifecycle: "waiting", verified: true }] });
    expect(f.registry.deliveryAdmissionForKey(conversation.id, "failed-repair")).toMatchObject({ outcome: "admitted", state: "failed" });
  });
}
