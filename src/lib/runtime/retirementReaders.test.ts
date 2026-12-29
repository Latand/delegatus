import { expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry, normalizeRegistry, type RegistryFile } from "@/lib/agent/registry";
import { SqliteAgentRegistryStore, registryStartupSelectionUnchanged } from "@/lib/agent/sqliteRegistryStore";
import { runStructuredHostRetirementSweep } from "./structuredHostRetirement";
import { adoptStructuredHostsAtStartup, pipelineStartupMemberships, pipelineStartupMembershipsAsync, startupConversationRows, structuredStartupDeferral } from "./startup";
import { demoteSkippedStructuredRegistryHosts, reconcileDeadStructuredRegistryHostsOffLoop } from "./registry";
import { determined } from "./determinable";
import { handOverHostForDemotion } from "./structuredDeliveryController";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { sessionKeyId, type SessionKey } from "@/lib/agent/sessionKey";
import * as activity from "@/lib/scanner/activity";
import { addStructuredRestartConversation, recipientDispatchPipeline, runtimeJournalClient } from "./startupRecipient.fixture";
import { savePipelines } from "@/lib/pipelines/store";
import { scheduleInventoryAfterStartup } from "@/lib/accounts/migration/controller";
import { reconcilePagedMigrationInventory } from "@/lib/accounts/migration/coordinator";
import type { FileEntry } from "@/lib/types";
import * as startupStatus from "./startupStatus";
import { structuredStartupStatus } from "./startupStatus";
import { STRUCTURED_STARTUP_PASS_DEADLINE_MS } from "./startupWork";
import { runtimeScope, type RuntimePendingEffect } from "./contracts";
import { RuntimeHostUnavailableError, type RuntimeHostClient } from "./client";
import { runStructuredHostStartup } from "@/lib/viewerInstrumentation";

const NOW = Date.parse("2026-10-16T00:00:00Z");
const CREATED = new Date(NOW).toISOString();
const retirementSession = (index: number) => ["00000000", "0000", "0000", "0000", String(index + 1).padStart(12, "0")].join("-");
function seeded(root: string, history: number, sessionId = (index: number) => `reader-${index}`) {
  const seed = new AgentRegistry(path.join(root, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = seed.ensureConversation("codex", "/fixture/template.jsonl", null);
  const receipt = seed.beginSpawn("codex", "/fixture", { title: "Reader fixture" });
  seed.close();
  const file = normalizeRegistry({ version: 2, entries: {}, receipts: {} });
  for (let n = 0; n <= history; n++) {
    const id = `conversation_reader_${n}` as `conversation_${string}`, session = sessionId(n);
    file.conversations[id] = { ...conversation, id, createdAt: CREATED, updatedAt: CREATED, generations: [{ ...conversation.generations[0]!, createdAt: CREATED, id: session, path: `/fixture/${n}.jsonl` }],
      turn: { ...conversation.turn, state: "idle" } };
    file.entries[`codex:${session}`] = { key: { engine: "codex", sessionId: session }, artifactPath: `/fixture/${n}.jsonl`, cwd: "/fixture", accountId: null,
      status: n ? "dead" : "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null, updatedAt: "2026-10-01T00:00:00Z",
      ...(n ? {} : { structuredHost: { kind: "codex-app-server", endpoint: "fixture", process: { pid: 990001, startIdentity: "fixture", bootEpoch: "fixture" },
        eventCursor: 0, protocolVersion: null, writerClaimEpoch: 0, activeTurnRef: null, pendingAttention: [], activeFlags: [] } }) };
    file.receipts[`reader-receipt-${n}`] = { ...receipt, createdAt: CREATED, launchId: `reader-receipt-${n}`, conversationId: id, key: { engine: "codex", sessionId: session }, state: "completed" };
    file.memberships[id] = [{ conversationId: id, kind: "pipeline", containerId: `lane-${n}`, role: "builder", slot: "build", stageId: "build", stageOrder: 0, round: 1, parentConversationId: null, createdAt: CREATED }];
  }
  const alias = "conversation_reader_alias";
  file.conversationAliases[alias] = "conversation_reader_0";
  file.memberships[alias] = [{ ...file.memberships["conversation_reader_0"]![0]!, conversationId: alias }];
  const pending = "conversation_reader_pending";
  file.receipts["pending"] = { ...receipt, createdAt: CREATED, launchId: "pending", conversationId: pending, state: "starting", key: null, transport: "structured" };
  file.memberships[pending] = [{ ...file.memberships["conversation_reader_0"]![0]!, conversationId: pending, containerId: "lane-pending" }];
  return file;
}
test("retirement and startup membership payload reads stay flat across tenfold registry history, cold and reopened", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retirement-readers-"));
  const results: number[][] = [];
  try {
    for (const history of [10, 100]) {
      const directory = path.join(root, String(history)); fs.mkdirSync(directory);
      const initial = seeded(directory, history, retirementSession);
      const counts: number[] = [];
      for (let reopened = 0; reopened < 2; reopened++) {
        let reads = 0;
        const filename = path.join(directory, "registry.sqlite");
        const store = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry,
          onRowPayloadRead: (_collection, count) => { reads += count; } });
        try {
          while (store.archiveInactive(1000)) { /* Archive the generated history. */ }
          const snapshot = store.readOnlySnapshot().file; reads = 0;
          const report = await runStructuredHostRetirementSweep({ now: () => NOW, snapshot: () => snapshot,
            publicationState: () => "ready", handoffRows: () => determined([]), orchestratorSeatConversations: () => determined(new Set()), revokedSeatConversations: () => determined(new Set()),
            durableEventTail: () => determined(0), realtimeBound: () => determined(false), transcriptStat: () => determined({ mtimeMs: NOW - 24 * 3_600_000 }),
            processIdentity: () => determined("fixture"), bootEpoch: () => determined("fixture"), owned: () => false, record: () => {} });
          expect(report.evaluated).toBe(1); expect(report.retired).toEqual([]);
          counts.push(reads);
          // Exercise the production startup selector over the same indexed view.
          const registry = { readOnlySnapshot: () => snapshot,
            structuredHostEntries: () => [snapshot.entries[`codex:${retirementSession(0)}`]!] } as AgentRegistry;
          reads = 0;
          const selected = pipelineStartupMemberships(registry);
          expect(Object.keys(selected.memberships)).toEqual(["conversation_reader_0", "conversation_reader_alias", "conversation_reader_pending"]);
          expect(selected.byPipeline.get("lane-pending")).toEqual(["conversation_reader_pending"]);
          expect(selected.resolve("conversation_reader_alias")).toBe("conversation_reader_0");
          expect([...selected.selectedIds]).toEqual(["conversation_reader_0", "conversation_reader_alias", "conversation_reader_pending"]);
          expect(selected.byPipeline.get("lane-0")).toEqual(["conversation_reader_0", "conversation_reader_alias"]);
          counts.push(reads);
        } finally { store.close(); }
      }
      results.push(counts);
    }
    expect(results[1]).toEqual(results[0]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test("a host ownership recheck reads only its current memberships, including aliases", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-keyed-"));
  try {
    const file = seeded(root, 32);
    for (const entry of Object.values(file.entries)) entry.structuredHost = { ...file.entries["codex:reader-0"]!.structuredHost! };
    const registry = { readOnlySnapshot: () => file } as AgentRegistry;
    const entry = file.entries["codex:reader-0"]!;
    // Other resident hosts and pending launches belong to the bulk selection,
    // never to one host's fresh authorization check.
    const selected = pipelineStartupMemberships(registry, entry);
    expect([...selected.selectedIds]).toEqual(["conversation_reader_0", "conversation_reader_alias"]);
    expect([...selected.byPipeline.keys()]).toEqual(["lane-0"]);
    file.memberships["conversation_reader_0"]![0]!.containerId = "replacement-lane";
    expect(pipelineStartupMemberships(registry, entry).byPipeline.has("replacement-lane")).toBe(true);
    delete file.conversations["conversation_reader_0"];
    expect(pipelineStartupMemberships(registry, entry).selectedIds.size).toBe(0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test("bulk membership preparation yields, validates its revision and observes cancellation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-slices-"));
  try {
    const file = seeded(root, 128);
    for (const entry of Object.values(file.entries)) entry.structuredHost = { ...file.entries["codex:reader-0"]!.structuredHost! };
    let current = file;
    const registry = { readOnlySnapshot: () => current } as AgentRegistry;
    let serviced = false;
    setImmediate(() => { serviced = true; });
    const selected = await pipelineStartupMembershipsAsync(registry);
    expect(serviced).toBe(true);
    expect(selected.selectedIds.size).toBe(131);
    setImmediate(() => { current = { ...file, conversationRevision: { ...file.conversationRevision, codex: file.conversationRevision.codex + 1 } }; });
    await expect(pipelineStartupMembershipsAsync(registry)).rejects.toThrow("changed");
    const abort = new AbortController();
    setImmediate(() => abort.abort(new Error("cancelled census")));
    await expect(pipelineStartupMembershipsAsync(registry, { signal: abort.signal })).rejects.toThrow("cancelled census");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("membership retries finish a census larger than one budget and discard a changed selection", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-checkpoint-"));
  let clock = 0;
  const time = spyOn(performance, "now").mockImplementation(() => clock);
  try {
    const file = seeded(root, 80);
    const host = file.entries["codex:reader-0"]!.structuredHost!;
    const reads = new Map<string, number>();
    const view = (data: RegistryFile): RegistryFile => {
      const selectingKeys = new Set<string>();
      return {
        ...data,
        entries: new Proxy(data.entries, {
          ownKeys(entries) {
            const keys = Object.keys(entries);
            keys.forEach(key => selectingKeys.add(key));
            return keys;
          },
          get(entries, key: string) {
            if (!selectingKeys.delete(key) && Object.hasOwn(entries, key)) {
              clock++;
              reads.set(key, (reads.get(key) ?? 0) + 1);
            }
            return Reflect.get(entries, key);
          },
        }),
      };
    };
    for (const entry of Object.values(file.entries)) entry.structuredHost = host;
    let current = view(file);
    const registry = { readOnlySnapshot: () => current } as AgentRegistry;
    const checkpoint = {};
    let progress = { completed: 0, remaining: 0 };
    const read = () => pipelineStartupMembershipsAsync(registry, {
      deadline: clock + 22, checkpoint,
      onProgress: (completed, remaining) => { progress = { completed, remaining }; },
    });
    await expect(read()).rejects.toThrow("startup membership deadline exceeded");
    expect(progress.completed).toBeGreaterThan(0);
    expect(progress.remaining).toBeGreaterThan(0);
    expect(progress.completed + progress.remaining).toBe(82);
    const changed = "conversation_reader_0";
    current = view({ ...file, memberships: { ...file.memberships,
      [changed]: [{ ...file.memberships[changed]![0]!, containerId: "replacement-lane" }],
    } });
    let selected: Awaited<ReturnType<typeof read>> | undefined;
    for (let i = 0; i < 12 && !selected; i++) {
      try { selected = await read(); }
      catch (error) { expect(String(error)).toContain("startup membership deadline exceeded"); }
    }
    expect(selected?.selectedIds.size).toBe(83);
    expect(selected?.byPipeline.get("replacement-lane")).toEqual([changed]);
    expect(progress).toEqual({ completed: 82, remaining: 0 });
    expect(reads.get("codex:reader-0")).toBe(2);
    expect(reads.get("codex:reader-80")).toBe(1);
  } finally { time.mockRestore(); fs.rmSync(root, { recursive: true, force: true }); }
});

test.each(["off", "sqlite"] as const)("Viewer membership census keeps verified rows as late memberships change between deadlines (%s)", async sqliteMode => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-membership-churn-"));
  const file = seeded(root, 63);
  const host = file.entries["codex:reader-0"]!.structuredHost!;
  for (const entry of Object.values(file.entries)) entry.structuredHost = host;
  const filename = path.join(root, "registry.json");
  fs.writeFileSync(filename, JSON.stringify(file));
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode });
  // The snapshot reader also uses a real abort timer. Scale the virtual row
  // cost so the test exercises the census deadline under a loaded runner.
  const rowCostMs = 1_000;
  let clock = 0;
  const time = spyOn(performance, "now").mockImplementation(() => clock);
  const checkpoint = {};
  const changed = "conversation_reader_63";
  let completed = 0;
  let changes = 0;
  try {
    let result: Awaited<ReturnType<typeof pipelineStartupMembershipsAsync>> | undefined;
    for (let attempt = 0; attempt < 6; attempt++) {
      const saved = completed;
      let firstReport = true;
      try {
        result = await pipelineStartupMembershipsAsync(registry, {
          checkpoint, deadline: clock + 24 * rowCostMs,
          onProgress: count => {
            const previous = firstReport ? (count >= saved ? saved : 0) : completed;
            clock += (count - previous) * rowCostMs;
            completed = count;
            firstReport = false;
          },
        });
        break;
      } catch (error) {
        expect(error).toMatchObject({ deadline: "startup membership deadline exceeded" });
      }
      changes++;
      const next = structuredClone(registry.readOnlySnapshot().memberships[changed]!);
      next[0]!.containerId = `moved-${changes}`;
      if (sqliteMode === "off") {
        const draft = path.join(root, "next.json");
        fs.writeFileSync(draft, JSON.stringify({ ...file, memberships: { ...file.memberships, [changed]: next } }));
        fs.renameSync(draft, filename);
      } else {
        const store = new SqliteAgentRegistryStore(path.join(root, "registry.sqlite"), { initialSnapshot: file, normalize: normalizeRegistry });
        try { store.mutate(rows => { rows.memberships[changed] = next; }, false); }
        finally { store.close(); }
      }
    }
    expect(changes).toBeGreaterThan(0);
    expect(completed).toBe(65);
    expect(result?.selectedIds.size).toBe(66);
    expect(result?.byPipeline.get("lane-0")).toEqual(["conversation_reader_0", "conversation_reader_alias"]);
    expect(result?.byPipeline.get(`moved-${changes}`)).toEqual([changed]);
    expect(result?.byPipeline.has("lane-63")).toBe(false);
  } finally {
    time.mockRestore();
    registry.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a checkpointed census reconciles moved aliases, generations, hosts and pending launches before use", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-selection-delta-"));
  const initial = seeded(root, 64);
  for (const entry of Object.values(initial.entries)) entry.structuredHost = initial.entries["codex:reader-0"]!.structuredHost;
  const peer = new SqliteAgentRegistryStore(path.join(root, "registry.sqlite"), { initialSnapshot: initial, normalize: normalizeRegistry });
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  let changes = 0;
  try {
    const selection = await pipelineStartupMembershipsAsync(registry, {
      checkpoint: {},
      onProgress: (_, remaining) => {
        if (!remaining) return;
        if (++changes > 12) throw new Error("membership cursor repeatedly reset");
        peer.mutate(rows => {
          rows.memberships.conversation_reader_0![0]!.containerId = `moved-${changes}`;
          if (changes === 1) rows.conversationAliases.conversation_reader_alias = "conversation_reader_1";
          if (changes === 2) rows.conversations.conversation_reader_2!.generations[0]!.id = "reader-3";
          if (changes === 3) delete rows.entries["codex:reader-4"];
          if (changes === 4) {
            rows.receipts.pending!.state = "completed";
            rows.receipts["reader-receipt-4"]!.state = "starting";
          }
        }, false);
      },
    });
    expect(changes).toBeGreaterThanOrEqual(4);
    expect(selection.resolve("conversation_reader_alias")).toBe("conversation_reader_1");
    expect(selection.byPipeline.get(`moved-${changes}`)).toEqual(["conversation_reader_0"]);
    expect(selection.selectedIds.has("conversation_reader_pending")).toBe(false);
    expect(selection.selectedIds.has("conversation_reader_4")).toBe(true);
    expect(selection.bySessionId.has("reader-4")).toBe(false);
    const fresh = pipelineStartupMemberships(registry);
    expect(selection.memberships).toEqual(fresh.memberships);
    expect(selection.byPipeline).toEqual(fresh.byPipeline);
    expect(selection.byAgentPath).toEqual(fresh.byAgentPath);
    expect(selection.bySessionId).toEqual(fresh.bySessionId);
  } finally { registry.close(); peer.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("a completed census applies membership deletions and alias moves from the final SQLite cut", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-final-cut-"));
  const initial = seeded(root, 32);
  for (const entry of Object.values(initial.entries)) entry.structuredHost = initial.entries["codex:reader-0"]!.structuredHost;
  const peer = new SqliteAgentRegistryStore(path.join(root, "registry.sqlite"), { initialSnapshot: initial, normalize: normalizeRegistry });
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  let edits = 0;
  try {
    const selection = await pipelineStartupMembershipsAsync(registry, {
      checkpoint: {},
      onProgress: (_, remaining) => {
        if (remaining) return;
        if (++edits > 1) throw new Error("completed census restarted");
        peer.mutate(rows => {
          delete rows.memberships.conversation_reader_0;
          rows.memberships.conversation_reader_alias![0]!.containerId = "moved-alias";
          rows.memberships.conversation_reader_pending![0]!.containerId = "moved-launch";
          for (let index = 1; index <= 17; index++) delete rows.memberships[`conversation_reader_${index}`];
        }, false);
      },
    });
    expect(edits).toBe(1);
    expect(selection.resolve("conversation_reader_alias")).toBe("conversation_reader_0");
    const fresh = pipelineStartupMemberships(registry);
    expect(selection.memberships).toEqual(fresh.memberships);
    expect(selection.byPipeline).toEqual(fresh.byPipeline);
    expect(selection.selectedIds).toEqual(fresh.selectedIds);
  } finally { registry.close(); peer.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test.each(["slices", "admission"] as const)("Viewer startup finishes with continuous membership changes during %s", async boundary => {
  const state = await import("@/lib/state/sqliteStateStore");
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { bindStructuredDeliveryQueue } = await import("./structuredDeliveryController");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-continuous-"));
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = root;
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { structuredHosts: true });
  let clock = 0;
  const time = spyOn(performance, "now").mockImplementation(() => clock);
  setSystemTime(NOW);
  const report = startupStatus.markStructuredHostStartupProgress;
  const counts: number[] = [];
  try {
    const workers = Array.from({ length: 65 }, (_, index) => addStructuredRestartConversation(registry, root, {
      sessionId: retirementSession(index), status: index < 30 ? "live" : "idle", turn: index === 29 ? "busy" : "idle",
    }));
    const pending = registry.beginSpawnRequest({ engine: "claude", cwd: root, transport: "structured", accountId: null, launchProfile: { title: "Pending" } });
    if (pending.kind !== "created") throw new Error("pending launch unavailable");
    const { launchId, conversationId, admissionOwner } = pending.receipt;
    expect(registry.releaseSpawnActuation(launchId, admissionOwner!).released).toBe(true);
    const pipelines = Array.from({ length: 170 }, (_, index) =>
      recipientDispatchPipeline(index < 30 ? workers[index]!.conversation.id : undefined, `lane-${index}`));
    pipelines[29]!.runs[0]!.attempts[0]!.unresolvedTermination = {
      recordedAt: CREATED, survivors: [captureProcessIdentity(process.pid)], error: "writer retained",
    };
    savePipelines(pipelines);
    const peer = new SqliteAgentRegistryStore(path.join(root, "registry.sqlite"), {
      initialSnapshot: registry.readOnlySnapshot(), normalize: normalizeRegistry,
    });
    let admissions = 0;
    const move = (ids: typeof conversationId[], step: number, fencePending = true) => peer.mutate(rows => {
      for (const [index, id] of ids.entries()) {
        rows.memberships[id] = [{ conversationId: id, kind: "pipeline", containerId: index || !fencePending ? `lane-${40 + index + step}` : "lane-29",
          role: "builder", slot: "build", stageId: "build", stageOrder: 0, round: step, parentConversationId: null, createdAt: CREATED }];
      }
    }, false);
    const read = state.readCompactPipelineEvidence;
    const evidence = spyOn(state, "readCompactPipelineEvidence").mockImplementation(async (...args) => {
      const result = await read(...args);
      const phase = structuredStartupStatus()?.phase;
      if (boundary === "admission" && (phase === "reading startup memberships" || phase === "refreshing transcripts"
        || phase === "reading runtime startup signals" || phase === "kicking recovered deliveries")) {
        await new Promise<void>(resolve => setImmediate(resolve));
        // Only the last admission moves the open launch behind the survivor.
        move([conversationId], ++admissions, phase === "kicking recovered deliveries");
        clock += 10_000;
      }
      return result;
    });
    const inventory = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "sqlite" });
    const writes = spyOn(inventory, "reconcileConversations");
    let launch: Promise<void> | undefined;
    let check: (() => void) | undefined;
    const progress = spyOn(startupStatus, "markStructuredHostStartupProgress").mockImplementation(value => {
      report(value);
      if (!value.membership) return;
      if (!check) scheduleInventoryAfterStartup(() => {
        launch = reconcilePagedMigrationInventory(inventory, workers.map(({ artifactPath }) => ({
          path: artifactPath, engine: "codex", fmt: "codex", cwd: root, parent: null,
          size: 0, mtime: NOW / 1000, activity: "idle", nativeForkSourceThreadId: null,
        } as FileEntry)));
      }, run => { check = run; });
      else if (clock < 180_000) check();
      expect(launch).toBeUndefined();
      counts.push(value.membership.completed);
      // Meter the wait between slices so a restart loop reaches the real pass deadline.
      clock += 10_000;
      if (boundary === "slices") move([conversationId, ...workers.slice(0, 17).map(worker => worker.conversation.id)], counts.length);
    });
    try {
      await runStructuredHostStartup(() => adoptStructuredHostsAtStartup({
        registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [], refreshTranscriptState: async () => {},
        adopt: async () => [], adoptClaude: async () => [], schedule: () => ({}),
      }), () => {}, { schedule: () => ({}) });
      expect(structuredStartupStatus(), JSON.stringify(counts)).toMatchObject({ state: "ready" });
      expect(counts.length).toBeGreaterThanOrEqual(4);
      expect(clock).toBeLessThanOrEqual(180_000);
      if (boundary === "admission") expect(admissions).toBeGreaterThan(1);
      expect(structuredStartupDeferral()).toMatchObject({ fencedReceipts: 1 });
      expect(registry.spawnReceipt(launchId)?.state).toBe("starting");
      expect(registry.hostEntry({ engine: "codex", sessionId: retirementSession(29) })).toMatchObject({ status: "live", claimEpoch: 3 });
      expect(registry.conversation(workers[29]!.conversation.id)?.turn.state).toBe("busy");
      check!();
      await launch;
      expect(writes.mock.calls.flatMap(([rows]) => rows)).toHaveLength(workers.length);
      expect(Math.max(...writes.mock.calls.map(([rows]) => rows.length))).toBeLessThanOrEqual(4);
    } finally { evidence.mockRestore(); progress.mockRestore(); writes.mockRestore(); inventory.close(); peer.close(); }
  } finally {
    time.mockRestore(); setSystemTime();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close(); registry.close();
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("consecutive passes that exhaust their budget inside one resumed census each retry at the first delay", async () => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { bindStructuredDeliveryQueue } = await import("./structuredDeliveryController");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-census-resume-"));
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = root;
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { structuredHosts: true });
  let clock = 0;
  const time = spyOn(performance, "now").mockImplementation(() => clock);
  setSystemTime(NOW);
  const report = startupStatus.markStructuredHostStartupProgress;
  const abort = new AbortController();
  let retry = Promise.withResolvers<() => void>();
  const failures: Array<{ delayMs: number; phase: string | undefined; completed: number | undefined }> = [];
  const completedByAttempt: number[][] = [];
  let lastMembership: number | undefined;
  let completion: Promise<void> | undefined;
  const progress = spyOn(startupStatus, "markStructuredHostStartupProgress").mockImplementation(value => {
    report(value);
    if (!value.membership) return;
    completedByAttempt.at(-1)!.push(value.membership.completed);
    lastMembership = value.membership.completed;
    // Each census report costs just over a third of the pass budget, so a
    // pass ends after its third report and 96 rows take three passes.
    clock += STRUCTURED_STARTUP_PASS_DEADLINE_MS / 3 + 1;
  });
  try {
    for (let index = 0; index < 96; index++) addStructuredRestartConversation(registry, root, {
      sessionId: retirementSession(index), status: "idle", turn: "idle",
    });
    completion = runStructuredHostStartup(() => {
      completedByAttempt.push([]);
      return adoptStructuredHostsAtStartup({
        registry, client: runtimeJournalClient(journal), signal: abort.signal, orchestratorSeats: () => [],
        refreshTranscriptState: async () => {}, adopt: async () => [], adoptClaude: async () => [], schedule: () => ({}),
      });
    }, () => {}, {
      signal: abort.signal, waitUntilReady: true, jitterRatio: 0,
      schedule: (callback, delayMs) => {
        const status = structuredStartupStatus();
        failures.push({ delayMs, phase: status?.phase, completed: lastMembership });
        retry.resolve(callback);
        return {};
      },
    });
    void completion.catch(() => {});
    for (let attempt = 0; attempt < 8; attempt++) {
      const callback = await Promise.race([retry.promise, completion.then(() => null)]);
      if (!callback) break;
      retry = Promise.withResolvers<() => void>();
      callback();
    }
    await completion;
    expect(structuredStartupStatus()).toMatchObject({ state: "ready" });
    const inCensus = failures.filter(failure => failure.phase === "reading startup memberships");
    expect(inCensus.length, JSON.stringify({ failures, completedByAttempt })).toBeGreaterThanOrEqual(2);
    // The first two attempts both ran out inside the census; the second
    // continued the same census from the first one's cursor.
    expect(failures[0]!.phase).toBe("reading startup memberships");
    expect(failures[1]!.phase).toBe("reading startup memberships");
    expect(completedByAttempt[1]![0]).toBe(failures[0]!.completed!);
    expect(failures[1]!.completed!).toBeGreaterThan(failures[0]!.completed!);
    for (const failure of inCensus) expect(failure.delayMs).toBe(5_000);
  } finally {
    abort.abort();
    await completion?.catch(() => {});
    progress.mockRestore(); time.mockRestore(); setSystemTime();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close(); registry.close();
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test.each(["off", "sqlite"] as const)("Viewer startup checkpoints transcript batches and re-reads changed transcripts (%s)", async sqliteMode => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-transcript-checkpoint-"));
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode });
  let clock = 0;
  const time = spyOn(performance, "now").mockImplementation(() => clock);
  const read = activity.readStableTailRecords;
  const visits = new Map<string, number>();
  const tail = spyOn(activity, "readStableTailRecords").mockImplementation(async (file, ...args) => {
    if (structuredStartupStatus()?.phase === "refreshing transcripts") {
      clock += 12_000;
      visits.set(file, (visits.get(file) ?? 0) + 1);
    }
    return read(file, ...args);
  });
  const terminal = { type: "event_msg", timestamp: CREATED, payload: { type: "task_complete", turn_id: "test-turn" } };
  try {
    const self = captureProcessIdentity(process.pid);
    const fixtures = Array.from({ length: 33 }, (_, index) => addStructuredRestartConversation(registry, root, {
      sessionId: retirementSession(index), status: "live", turn: "busy", transcriptRecords: [terminal],
    }));
    for (const entry of registry.structuredHostEntries()) {
      registry.upsert({ ...entry, claimOwner: `structured-host:${JSON.stringify(self)}` });
    }
    const options = {
      registry, client: null, orchestratorSeats: () => [],
      pipelineEvidence: () => ({ settled: new Set<string>(), deferred: new Set<string>() }),
      adopt: async () => [], adoptClaude: async () => [], schedule: () => ({}),
    };
    await expect(adoptStructuredHostsAtStartup(options)).rejects.toThrow("deadline exceeded");
    expect(structuredStartupStatus()).toMatchObject({ phase: "refreshing transcripts", completedHosts: 16, totalHosts: 33 });
    const changed = fixtures.find(fixture => visits.has(fixture.artifactPath))!;
    fs.appendFileSync(changed.artifactPath, JSON.stringify({ ...terminal, timestamp: new Date(NOW + 60_000).toISOString() }) + "\n");
    let finished = false;
    for (let i = 0; i < 6 && !finished; i++) {
      try { await adoptStructuredHostsAtStartup(options); finished = true; }
      catch (error) { expect(String(error)).toContain("deadline exceeded"); }
    }
    expect(finished).toBe(true);
    expect(visits.get(changed.artifactPath)).toBe(2);
    expect([...visits.values()].filter(count => count === 1).length).toBeGreaterThanOrEqual(15);
    expect(visits.size).toBe(33);
  } finally {
    tail.mockRestore(); time.mockRestore(); registry.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Viewer startup resumes predecessor transcript reads before refreshing host state", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-predecessor-checkpoint-"));
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  let clock = 0;
  const time = spyOn(performance, "now").mockImplementation(() => clock);
  setSystemTime(NOW);
  const read = activity.readStableTailRecords;
  const visits = new Map<string, number>();
  const tail = spyOn(activity, "readStableTailRecords").mockImplementation(async (file, ...args) => {
    if (structuredStartupStatus()?.phase === "recognizing interrupted hosts") {
      clock += 12_000;
      visits.set(file, (visits.get(file) ?? 0) + 1);
    }
    return read(file, ...args);
  });
  const terminal = { type: "event_msg", timestamp: CREATED, payload: { type: "task_complete", turn_id: "test-turn" } };
  try {
    for (let index = 0; index < 33; index++) {
      addStructuredRestartConversation(registry, root, {
        sessionId: retirementSession(index), status: "live", turn: "busy", transcriptRecords: [terminal],
      });
    }
    const options = {
      registry, client: null, orchestratorSeats: () => [],
      pipelineEvidence: () => ({ settled: new Set<string>(), deferred: new Set<string>() }),
      adopt: async () => [], adoptClaude: async () => [], schedule: () => ({}),
    };
    await expect(adoptStructuredHostsAtStartup(options)).rejects.toMatchObject({
      deadline: "structured startup read deadline exceeded", hostKey: expect.any(String),
    });
    expect(structuredStartupStatus()).toMatchObject({ phase: "recognizing interrupted hosts", completedHosts: 24 });
    const changed = visits.keys().next().value!;
    fs.appendFileSync(changed, JSON.stringify({ ...terminal, timestamp: new Date(NOW + 1).toISOString() }) + "\n");
    await adoptStructuredHostsAtStartup(options);
    expect(visits.size).toBe(33);
    expect(visits.get(changed)).toBe(2);
    expect([...visits.values()].filter(count => count === 1)).toHaveLength(31);
  } finally {
    tail.mockRestore(); time.mockRestore(); setSystemTime(); registry.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a scheduled row retry cannot supply the result of full Viewer startup", async () => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { bindStructuredDeliveryQueue } = await import("./structuredDeliveryController");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-scoped-retry-"));
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { structuredHosts: true });
  const rowEntered = Promise.withResolvers<void>();
  const finishRow = Promise.withResolvers<void>();
  const scheduled: Array<() => void | Promise<void>> = [];
  const key = `codex:${retirementSession(0)}`;
  let clock = 0, refreshes = 0, holdRow = false;
  const time = spyOn(performance, "now").mockImplementation(() => clock);
  setSystemTime(NOW);
  let retry: Promise<void> | undefined;
  try {
    addStructuredRestartConversation(registry, root, { sessionId: retirementSession(0), status: "idle", turn: "terminal" });
    const entry = registry.readOnlySnapshot().entries[key]!;
    const options: NonNullable<Parameters<typeof adoptStructuredHostsAtStartup>[0]> = {
      registry, orchestratorSeats: () => [],
      client: { ...emptyJournalClient(journal), append: async event => journal.append(event), startupGeneration: async () => {
        if (holdRow) { rowEntered.resolve(); await finishRow.promise; }
        return "fixture-runtime";
      } },
      pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
      refreshTranscriptState: async () => { refreshes++; },
      adopt: async (_registry, _launch, _env, _filter, _processed, hooks) => {
        if (scheduled.length === 0 && refreshes === 1) hooks?.onFailure?.(entry, new Error("synthetic host refusal"));
        return [];
      },
      adoptClaude: async () => [],
      schedule: callback => {
        if (scheduled.length === 0 && refreshes === 1 && !holdRow) clock += STRUCTURED_STARTUP_PASS_DEADLINE_MS;
        scheduled.push(callback);
        return {};
      },
    };
    const failures: unknown[] = [];
    const run = () => runStructuredHostStartup(() => adoptStructuredHostsAtStartup(options),
      (_message, diagnostic) => { failures.push(diagnostic); }, { schedule: () => ({}) });
    await run();
    expect(structuredStartupStatus()?.state).toBe("failed");
    expect(failures[0]).toMatchObject({ category: "timeout" });
    expect(scheduled).toHaveLength(1);
    setSystemTime(NOW + 60_000);
    holdRow = true;
    await scheduled.shift()!();
    await rowEntered.promise;
    retry = run();
    expect(structuredStartupStatus()?.state).toBe("failed");
    holdRow = false;
    finishRow.resolve();
    await retry;
    expect(refreshes).toBe(2);
    expect(structuredStartupStatus()?.state).toBe("ready");
  } finally {
    finishRow.resolve();
    await retry?.catch(() => {});
    setSystemTime();
    time.mockRestore();
    await bindStructuredDeliveryQueue([]);
    journal.close(); registry.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test("reconciliation services the loop while selecting hosts, before any mutation", async () => {
  const row = { key: { engine: "codex", sessionId: "released" }, status: "dead", claimOwner: null,
    structuredHost: { process: null, endpoint: "stdio:released", activeTurnRef: null, pendingAttention: [], activeFlags: [] } } as unknown as RegistryFile["entries"][string];
  const entries = Array.from({ length: 512 }, () => row);
  const registry = { structuredHostEntries: () => entries } as unknown as AgentRegistry;
  let examined = 0, observed = -1, mutations = 0;
  setImmediate(() => { observed = examined; });
  await demoteSkippedStructuredRegistryHosts(registry, () => { examined++; return false; }, async () => { mutations++; return undefined; });
  expect(observed).toBeGreaterThanOrEqual(0);
  expect(observed).toBeLessThan(512);
  expect(examined).toBe(512);
  expect(mutations).toBe(0);
});


test("retained startup conversation traversal yields without omitting history and cancels at a slice boundary", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-conversations-"));
  try {
    const file = seeded(root, 256);
    let examined = 0, observed = -1;
    setImmediate(() => { observed = examined; });
    const ids: string[] = [];
    for await (const conversation of startupConversationRows(file)) { ids.push(conversation.id); examined++; }
    expect(ids).toEqual(Object.keys(file.conversations));
    expect(observed).toBeGreaterThanOrEqual(0);
    expect(observed).toBeLessThan(examined);
    const abort = new AbortController();
    setImmediate(() => abort.abort(new Error("cancelled history traversal")));
    await expect((async () => {
      for await (const _row of startupConversationRows(file, { signal: abort.signal })) { /* no effect */ }
    })()).rejects.toThrow("cancelled history traversal");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test("bulk selection survives unrelated registry writes but refuses moved membership", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-selection-revision-"));
  try {
    const initial = seeded(root, 32);
    const store = new SqliteAgentRegistryStore(path.join(root,"registry.sqlite"), { initialSnapshot: initial, normalize: normalizeRegistry });
    try {
      await store.prepareReadOnlySnapshot();
      const registry = { readOnlySnapshot: () => store.readOnlySnapshot().file } as AgentRegistry;
      setImmediate(() => store.mutate(file => { file.entries["codex:reader-0"]!.updatedAt = "2026-10-22T00:00:00.000Z"; }, false));
      const selected = await pipelineStartupMembershipsAsync(registry);
      expect(selected.byPipeline.has("lane-0")).toBe(true);
      setImmediate(() => store.mutate(file => { file.memberships["conversation_reader_0"]![0]!.containerId = "moved-lane"; }, false));
      await expect(pipelineStartupMembershipsAsync(registry)).rejects.toThrow("changed");
    } finally { store.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test("selection validation covers every membership input and refuses a lost or capped journal", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-input-revisions-"));
  const cases: Array<(file: RegistryFile) => void> = [
    file => { file.entries["codex:reader-0"]!.structuredHost = null; },
    file => { file.entries["codex:reader-0"]!.artifactPath = "/fixture/replacement.jsonl"; },
    file => { file.conversations["conversation_reader_0"]!.generations[0]!.id = "replacement-generation"; },
    file => { file.conversations["conversation_reader_0"]!.generations[0]!.path = "/fixture/replacement.jsonl"; },
    file => { file.memberships["conversation_reader_0"]![0]!.containerId = "replacement-owner"; },
    file => { file.conversationAliases["conversation_reader_alias"] = "conversation_reader_1"; },
    file => { file.receipts.pending!.state = "completed"; },
  ];
  try {
    for (const [index, change] of cases.entries()) {
      const directory = path.join(root,String(index));fs.mkdirSync(directory);
      const store = new SqliteAgentRegistryStore(path.join(directory,"registry.sqlite"), { initialSnapshot: seeded(directory,8), normalize: normalizeRegistry });
      try {
        const view = (await store.prepareReadOnlySnapshot()).file;
        expect(registryStartupSelectionUnchanged(view)).toBe(true);
        store.mutate(change,false);
        expect(registryStartupSelectionUnchanged(view)).toBe(false);
      } finally { store.close(); }
    }
    const directory=path.join(root,"journal");fs.mkdirSync(directory);
    const filename=path.join(directory,"registry.sqlite");
    const store=new SqliteAgentRegistryStore(filename,{initialSnapshot:seeded(directory,8),normalize:normalizeRegistry});
    const {Database}=await import("bun:sqlite");const db=new Database(filename);
    try {
      let view=(await store.prepareReadOnlySnapshot()).file;
      db.run("DELETE FROM registry_changes");
      expect(registryStartupSelectionUnchanged(view)).toBe(false);
      view=(await store.prepareReadOnlySnapshot()).file;
      db.transaction(()=>{ for(let i=0;i<129;i++) db.run("INSERT INTO registry_changes(collection,row_key) VALUES ('meta',?)", [`selection-fixture-${i}`]); })();
      expect(registryStartupSelectionUnchanged(view)).toBe(false);
    } finally {db.close();store.close();}
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test("repeated host progress keeps the startup selection valid while a later membership change still refuses it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-progress-selection-"));
  const filename = path.join(root, "registry.sqlite");
  const initial = seeded(root, 8);
  const store = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry });
  const peer = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry });
  try {
    const view = (await store.prepareReadOnlySnapshot()).file;
    for (let index = 0; index < 192; index++) peer.mutate(file => {
      file.entries["codex:reader-0"]!.updatedAt = new Date(Date.UTC(2026, 9, 22) + index * 1000).toISOString();
    }, false);
    expect(registryStartupSelectionUnchanged(view)).toBe(true);
    for (let index = 0; index < 192; index++) peer.mutate(file => {
      file.entries["codex:reader-0"]!.updatedAt = new Date(Date.UTC(2026, 9, 23) + index * 1000).toISOString();
    }, false);
    peer.mutate(file => { file.memberships["conversation_reader_0"]![0]!.containerId = "new-owner"; }, false);
    expect(registryStartupSelectionUnchanged(view)).toBe(false);
  } finally { peer.close(); store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("a prepared membership selection is reused only while its native revision proof stands", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-prepared-memberships-"));
  const filename = path.join(root, "registry.sqlite");
  const initial = seeded(root, 8);
  const seed = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry }); seed.close();
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const peer = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry });
  const snapshot = await registry.prepareReadOnlySnapshot();
  const prepare = registry.prepareReadOnlySnapshot.bind(registry);
  let preparations = 0;
  const observed = spyOn(registry, "prepareReadOnlySnapshot").mockImplementation((...args) => { preparations++; return prepare(...args); });
  try {
    const selected = await pipelineStartupMembershipsAsync(registry, {}, snapshot);
    expect(selected.byPipeline.has("lane-0")).toBe(true);
    expect(preparations).toBe(0);
    setImmediate(() => peer.mutate(file => { file.memberships.conversation_reader_0![0]!.containerId = "replacement-owner"; }, false));
    await expect(pipelineStartupMembershipsAsync(registry, {}, snapshot)).rejects.toThrow("changed");
    const current = await pipelineStartupMembershipsAsync(registry, {}, snapshot);
    expect(current.byPipeline.has("replacement-owner")).toBe(true);
    expect(current.byPipeline.get("lane-0")).toEqual(["conversation_reader_alias"]);
    expect(preparations).toBe(1);
    // A copied or submitted object has no native proof and cannot choose its
    // own memberships for admission.
    const copied = { ...current.snapshot, memberships: {} };
    expect((await pipelineStartupMembershipsAsync(registry, {}, copied)).byPipeline.has("replacement-owner")).toBe(true);
    expect(preparations).toBe(2);
  } finally { observed.mockRestore(); peer.close(); registry.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("startup does not prepare an unused snapshot before asking for pipeline evidence", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-evidence-preparation-"));
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const prepare = registry.prepareReadOnlySnapshot.bind(registry);
  let refreshed = false, unrelatedPreparations = 0, initialPreparations = 0;
  const observed = spyOn(registry, "prepareReadOnlySnapshot").mockImplementation((...args) => {
    if (refreshed) unrelatedPreparations++;
    else initialPreparations++;
    return prepare(...args);
  });
  const boundary = new Error("pipeline evidence boundary reached");
  try {
    await expect(adoptStructuredHostsAtStartup({
      registry, client: null, orchestratorSeats: () => [],
      refreshTranscriptState: async () => { refreshed = true; },
      pipelineEvidence: () => { throw boundary; },
    })).rejects.toBe(boundary);
    expect(refreshed).toBe(true);
    expect(initialPreparations).toBe(1);
    expect(unrelatedPreparations).toBe(0);
  } finally { observed.mockRestore(); registry.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

function emptyJournalClient(journal: import("@/runtime-host/journal").RuntimeJournal) {
  return {
    snapshot: async () => journal.snapshot(),
    events: async (after: number) => journal.replay(after),
    waitEvents: async (after: number) => journal.replay(after),
    operation: async (event: Parameters<typeof journal.append>[0]) => journal.append(event),
    command: async (command: Parameters<typeof journal.executeOperation>[0]) => journal.executeOperation(command),
    operationStatus: async (id: string) => journal.operationResult(id),
    effectBatch: async () => [],
  } as unknown as import("./client").RuntimeHostClient;
}

// The simulated clock enforces the startup budget. Allow the 257 SQLite
// fixtures and cleanup to finish under load before the next startup test.
test("Viewer completes runtime evidence across session and operation deadlines and consumes only current evidence", async () => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { bindStructuredDeliveryQueue } = await import("./structuredDeliveryController");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-runtime-evidence-"));
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { structuredHosts: true });
  let clock = 0;
  const time = spyOn(performance, "now").mockImplementation(() => clock);
  setSystemTime(NOW);
  const abort = new AbortController();
  const visits = new Map<string, number>();
  const effectCursors: number[] = [];
  let retry = Promise.withResolvers<() => void>();
  let completion: Promise<void> | undefined;
  let changedSession: string | undefined;
  let sessionReads = 0;
  let changeEffectsBeforeUse = false;
  let effectsChanged = false;
  let pageFinished = false;
  let candidateEvidence: boolean[] = [];
  let witnessReads = 0;
  let unrelatedWrites = 0;
  const retryDelays: number[] = [];
  try {
    const fixtures = Array.from({ length: 257 }, (_, index) => addStructuredRestartConversation(registry, root, {
      sessionId: retirementSession(index), status: "idle", turn: "idle",
    }));
    const [removed, added] = fixtures.slice(-2);
    const table = new Map(fixtures.map((fixture, i) => [fixture.conversation.id, i]));
    const pending = (seq: number, conversationId: string): RuntimePendingEffect => ({
      id: `test-effect-${seq}`, kind: "runtime.send", eventSeq: seq, payload: { conversationId },
    });
    const startupSessionEvidence: NonNullable<RuntimeHostClient["startupSessionEvidence"]> = async (ids, options) => {
      if (!options?.includeEvidence) {
        journal.append({ scope: runtimeScope("session", "conversation_unselected"), kind: "session-status",
          payload: { turn: ++unrelatedWrites % 2 === 0 ? "idle" : "running" } });
        // Bound a regression even if startup loops without reading any detail.
        if (++witnessReads === 32) clock += STRUCTURED_STARTUP_PASS_DEADLINE_MS;
      }
      const read = journal.startupSessionEvidence(ids, options?.includeEvidence);
      if (options?.includeEvidence) {
        await Promise.resolve();
        if (sessionReads++ % 16 === 0) clock += 18_000;
        visits.set(ids[0]!, (visits.get(ids[0]!) ?? 0) + 1);
      }
      return read;
    };
    const client: RuntimeHostClient = {
      ...emptyJournalClient(journal),
      append: async event => journal.append(event),
      startupSessionEvidence,
      // This also meters the session reads made before checkpoint support.
      readSession: async ({ conversationId }) => {
        if (structuredStartupStatus()?.phase === "reading runtime startup signals") {
          await Promise.resolve();
          if (sessionReads++ % 16 === 0) clock += 18_000;
          visits.set(conversationId!, (visits.get(conversationId!) ?? 0) + 1);
        }
        return journal.readSession({ conversationId });
      },
      effectBatch: async (kinds, after = 0) => {
        if (!kinds?.includes("runtime.spawn") || structuredStartupStatus()?.phase !== "reading runtime startup signals") return [];
        effectCursors.push(after);
        clock += 145_000;
        const rows = Array.from({ length: 201 }, (_, index) => pending(index + 1,
          (effectsChanged ? added : removed)!.conversation.id)).slice(after, after + 100);
        pageFinished = rows.length < 100;
        return rows;
      },
    };
    const startup = {
      registry, client, signal: abort.signal, orchestratorSeats: () => [],
      pipelineEvidence: () => {
        if (changeEffectsBeforeUse && !effectsChanged && pageFinished) {
          effectsChanged = true;
          journal.append({ scope: runtimeScope("session", added!.conversation.id), kind: "session-status",
            payload: { host: "hosted", turn: "running", hostKind: "codex-app-server" } });
          const operation = journal.executeOperation({ kind: "send", conversationId: added!.conversation.id, text: "queued",
            idempotencyKey: "startup-effect-changed" });
          expect(journal.effectBatch(1, ["runtime.send"])).toMatchObject([{ payload: { operationId: operation.operationId } }]);
        }
        return { settled: new Set<string>(), deferred: new Set<string>() };
      },
      adopt: async (_registry, _options, _env, eligible) => {
        candidateEvidence = [removed, added].map(fixture => {
          const index = table.get(fixture!.conversation.id)!;
          const key = sessionKeyId({ engine: "codex", sessionId: retirementSession(index) });
          return eligible!(registry.readOnlySnapshot().entries[key]!);
        });
        return [];
      },
      adoptClaude: async () => [], schedule: () => ({}),
    } satisfies NonNullable<Parameters<typeof adoptStructuredHostsAtStartup>[0]>;
    completion = runStructuredHostStartup(() => {
      sessionReads = 0;
      witnessReads = 0;
      return adoptStructuredHostsAtStartup(startup);
    }, () => {}, {
      signal: abort.signal, waitUntilReady: true, jitterRatio: 0,
      schedule: (callback, delayMs) => { retryDelays.push(delayMs); retry.resolve(callback); return {}; },
    });
    void completion.catch(() => {});
    const advance = async () => {
      const callback = await Promise.race([retry.promise, completion!.then(() => null)]);
      if (!callback) return false;
      expect(structuredStartupStatus()).toMatchObject({ state: "failed", deadline: "structured startup read deadline exceeded" });
      retry = Promise.withResolvers<() => void>();
      callback();
      return true;
    };
    await retry.promise;
    changedSession = visits.keys().next().value!;
    expect(visits.size).toBeGreaterThan(0);
    expect(effectCursors).toEqual([]);
    journal.append({ scope: runtimeScope("session", changedSession), kind: "session-status", payload: { turn: "running" } });
    expect(await advance()).toBe(true);
    await retry.promise;
    expect(effectCursors).toEqual([0, 100]);
    // A different session version still leaves those operation pages current.
    journal.append({ scope: runtimeScope("session", changedSession), kind: "session-status", payload: { turn: "idle" } });
    changeEffectsBeforeUse = true;
    for (let attempt = 0; attempt < 4 && await advance(); attempt++) { /* Each retry gets the same pass budget. */ }
    expect(structuredStartupStatus()).toMatchObject({ state: "ready", deadline: null, nextRetryAt: null });
    await completion;
    expect(visits.size).toBe(257);
    expect(visits.get(changedSession)).toBe(3);
    expect(visits.get(added!.conversation.id)).toBe(2);
    expect([...visits.values()].filter(count => count === 1)).toHaveLength(255);
    expect(effectCursors).toEqual([0, 100, 200, 0, 100, 200]);
    // Every exhausted pass added to its checkpoint, so each retry resumed
    // at the first delay instead of backing off.
    expect(retryDelays.length).toBeGreaterThanOrEqual(3);
    expect(new Set(retryDelays)).toEqual(new Set([5_000]));
    expect(candidateEvidence).toEqual([false, true]);
    expect(unrelatedWrites).toBeGreaterThan(6);
    expect(visits.has("conversation_unselected")).toBe(false);
  } finally {
    abort.abort();
    await completion?.catch(() => {});
    setSystemTime();
    time.mockRestore();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    registry.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

for (const mode of ["current", "copied", "other-registry", "changed-before-completion", "marker-changed-before-completion"] as const) test(`startup publication validates its prepared selection (${mode})`, async () => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { bindStructuredDeliveryQueue, completeStructuredDeliveryQueueStartup } = await import("./structuredDeliveryController");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-publication-selection-"));
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const other = new AgentRegistry(path.join(root, "other.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const peer = new SqliteAgentRegistryStore(path.join(root, "registry.sqlite"), {
    initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }), normalize: normalizeRegistry,
  });
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"));
  const client = emptyJournalClient(journal);
  let preparations = 0;
  const prepare = registry.prepareReadOnlySnapshot.bind(registry);
  let observed: ReturnType<typeof spyOn> | undefined;
  const repaired: string[] = [];
  const repair = spyOn(registry, "repairCompletedStructuredSpawnMarkers").mockImplementation(key => {
    repaired.push(`${key!.engine}:${key!.sessionId}`);
    return 0;
  });
  try {
    if (mode === "marker-changed-before-completion") registry.upsert(seeded(root, 0).entries["codex:reader-0"]!);
    await bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true });
    const snapshot = await prepare();
    observed = spyOn(registry, "prepareReadOnlySnapshot").mockImplementation((...args) => { preparations++; return prepare(...args); });
    const completion = completeStructuredDeliveryQueueStartup([], undefined, undefined, undefined, {
      registry: mode === "other-registry" ? other : registry,
      snapshot: mode === "copied" ? { ...snapshot } : snapshot,
    });
    // The completion starts on its queued turn. A peer can change the facts
    // after its caller captured the selection and before reuse is admitted.
    if (mode === "changed-before-completion") peer.mutate(file => {
      file.memberships.conversation_fixture = [{ conversationId: "conversation_fixture", kind: "pipeline", containerId: "lane-fixture",
        role: "builder", slot: "build", stageId: "build", stageOrder: 0, round: 1, parentConversationId: null, createdAt: CREATED }];
    }, false);
    if (mode === "marker-changed-before-completion") peer.mutate(file => {
      file.entries["codex:reader-0"]!.pendingAction = "spawn";
    }, false);
    await completion;
    expect(preparations).toBe(mode === "current" || mode === "marker-changed-before-completion" ? 0 : 1);
    expect(repaired).toEqual(mode === "marker-changed-before-completion" ? ["codex:reader-0"] : []);
  } finally {
    observed?.mockRestore(); repair.mockRestore();
    await bindStructuredDeliveryQueue([]);
    journal.close(); peer.close(); other.close(); registry.close(); fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const retainedHost of [false, true]) test(`startup finalization reads selected retry rows and captures open receipts before its evidence fence (host=${retainedHost})`, async () => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { bindStructuredDeliveryQueue } = await import("./structuredDeliveryController");
  const { structuredStartupStatus } = await import("./startupStatus");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-empty-finalization-"));
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"));
  const client = emptyJournalClient(journal);
  const preparations: string[] = [];
  let initialPreparation = true;
  const prepare = registry.prepareReadOnlySnapshot.bind(registry);
  const observed = spyOn(registry, "prepareReadOnlySnapshot").mockImplementation((...args) => {
    // Bootstrap prepares the initial view before the phase-specific reads.
    if (initialPreparation) initialPreparation = false;
    else preparations.push(structuredStartupStatus({ LLV_STRUCTURED_HOSTS: "1" })?.phase ?? "initial");
    return prepare(...args);
  });
  let capturedReceipts = false, fencedAfterCapture = false;
  const open = registry.openSpawnReceipts.bind(registry);
  const receipts = spyOn(registry, "openSpawnReceipts").mockImplementation(() => {
    capturedReceipts = true;
    return open();
  });
  try {
    if (retainedHost) registry.upsert(seeded(root, 0).entries["codex:reader-0"]!);
    expect(await adoptStructuredHostsAtStartup({
      registry, client, orchestratorSeats: () => [], adopt: async () => [], adoptClaude: async () => [], schedule: () => ({}),
      pipelineEvidence: () => {
        if (capturedReceipts) fencedAfterCapture = true;
        return { settled: new Set(), deferred: new Set() };
      },
    })).toEqual([]);
    // Publication reuses its validated selection. There is no contested host
    // or continuation selection to prepare beside it.
    expect(preparations).not.toContain("finalizing structured delivery");
    expect(preparations).not.toContain("recovering orchestrator deliveries");
    expect(preparations).not.toContain("kicking recovered deliveries");
    expect(preparations).not.toContain("recovering pending spawns");
    expect(preparations).not.toContain("adopting Claude hosts");
    // After runtime reads, adoption needs one current view. The identity-only
    // selectors before it share the validated initial selection.
    expect(preparations.filter(phase => phase === "reading runtime startup signals")).toHaveLength(1);
    expect(capturedReceipts).toBe(true);
    expect(fencedAfterCapture).toBe(true);
  } finally {
    observed.mockRestore(); receipts.mockRestore();
    await bindStructuredDeliveryQueue([]);
    journal.close(); registry.close(); fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restart recognition, transcript refresh and adoption selection read only current hosted conversations", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-hosted-readers-"));
  const results: number[] = [];
  try {
    for (const history of [10, 100]) {
      const directory = path.join(root, String(history)); fs.mkdirSync(directory);
      const filename = path.join(directory, "registry.sqlite");
      const store = new SqliteAgentRegistryStore(filename, { initialSnapshot: seeded(directory, history), normalize: normalizeRegistry });
      while (store.archiveInactive(1000)) { /* Retained history is deliberately cold. */ }
      store.close();
      let reads = 0;
      const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, {
        sqliteMode: "sqlite", onSqliteRowPayloadRead: (collection, count) => { if (collection === "conversations") reads += count; },
      });
      const boundary = new Error("adoption selection reached");
      try {
        reads = 0;
        await expect(adoptStructuredHostsAtStartup({
          registry, client: null, orchestratorSeats: () => [],
          pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
          adopt: async () => { throw boundary; },
        })).rejects.toBe(boundary);
        results.push(reads);
      } finally { registry.close(); }
    }
    expect(results[0]).toBeGreaterThan(0);
    expect(results[1]).toBe(results[0]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("demotion reads only its own host while a peer advances registry progress", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demotion-hosted-readers-"));
  const results: number[] = [];
  try {
    for (const history of [10, 100]) {
      const directory = path.join(root, String(history)); fs.mkdirSync(directory);
      const filename = path.join(directory, "registry.sqlite");
      const initial = seeded(directory, history);
      const seed = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry }); seed.close();
      let reads = 0, healthReads = 0;
      const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, {
        sqliteMode: "sqlite", onSqliteRowPayloadRead: (collection, count) => { if (collection === "conversations") reads += count; },
      });
      const peer = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry });
      const owner = captureProcessIdentity(process.pid);
      const current = { status: "idle" as const, sessionKey: "reader-0", endpoint: "fixture", pid: owner.pid,
        processStartIdentity: owner.startIdentity, eventCursor: 0, protocolVersion: null,
        activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null };
      try {
        reads = 0;
        expect(await handOverHostForDemotion(registry, { engine: "codex", sessionId: "reader-0" }, current, { seats: () => [] }, async () => {
          await Promise.resolve();
          peer.mutate(file => { file.entries["codex:reader-0"]!.updatedAt = "2026-10-25T00:00:00.000Z"; }, false);
          healthReads++;
          return current;
        })).toBe(false);
        expect(healthReads).toBe(1);
        results.push(reads);
      } finally { peer.close(); registry.close(); }
    }
    expect(results[0]).toBeGreaterThan(0);
    expect(results[1]).toBe(results[0]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("startup terminal selection reads current uncertain and failed deliveries without retained delivered payloads", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-terminal-readers-"));
  const reads: number[] = [];
  try {
    for (const history of [10, 100]) {
      const directory = path.join(root, String(history)); fs.mkdirSync(directory);
      const initial = seeded(directory, 1);
      for (let index = 0; index < history + 2; index++) {
        const id = `terminal-fixture-${index}`;
        initial.heldDeliveries[id] = {
          id, conversationId: "conversation_reader_0", runtimeConversationId: "conversation_reader_0", text: "Fixture",
          createdAt: CREATED, clientMessageId: id, payloadKind: "text", runtimeImages: [], contentDigest: null, artifactPaths: [],
          command: { operationId: `terminal-operation-${index}`, kind: "send", policy: "queue" }, requestDigest: null,
          state: index === 0 ? "failed" : index === 1 ? "delivery-uncertain" : "delivered", generationId: "reader-0",
          attempts: 1, assignedAt: CREATED, deliveredAt: index > 1 ? CREATED : null, error: index === 0 ? "fixture failure" : null,
        };
      }
      const filename = path.join(directory, "registry.sqlite");
      const seed = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry });
      while (seed.archiveInactive(1000)) { /* Keep delivered history cold. */ } seed.close();
      let payloads = 0;
      const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, {
        sqliteMode: "sqlite", onSqliteRowPayloadRead: (_collection, count) => { payloads += count; },
      });
      const peer = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry });
      const select = () => typeof registry.terminalDeliveryCandidates === "function" ? registry.terminalDeliveryCandidates()
        : Object.values(registry.readOnlySnapshot().heldDeliveries).filter(row => row.state === "failed" || row.state === "delivery-uncertain");
      try {
        payloads = 0;
        expect(select().map(row => row.id).sort()).toEqual(["terminal-fixture-0", "terminal-fixture-1"]);
        expect(registry.deadSupersededHeldDeliveryCandidates()).toEqual([]);
        reads.push(payloads);
        peer.mutate(file => {
          file.heldDeliveries["terminal-fixture-0"]!.state = "delivered";
          file.heldDeliveries["terminal-fixture-2"]!.state = "failed";
        }, false);
        expect(select().map(row => row.id).sort()).toEqual(["terminal-fixture-1", "terminal-fixture-2"]);
      } finally { peer.close(); registry.close(); }
    }
    expect(reads).toEqual([0, 0]);

  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("historical fallback publication selects current structured hosts without decoding retained conversations", async () => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { bindStructuredDeliveryQueue, completeStructuredDeliveryQueueStartup } = await import("./structuredDeliveryController");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-fallback-readers-"));
  const reads: number[] = [];
  try {
    for (const history of [10, 100]) {
      const directory = path.join(root, String(history)); fs.mkdirSync(directory);
      const initial = seeded(directory, history);
      initial.receipts = {}; initial.memberships = {}; initial.conversationAliases = {};
      // An old generation's structured row is retained, while the current
      // generation has no host and must receive no fallback publication.
      initial.entries["codex:reader-2"]!.structuredHost = { ...initial.entries["codex:reader-0"]!.structuredHost!, process: null };
      const conversation = initial.conversations.conversation_reader_2!;
      conversation.generations.push({ ...conversation.generations[0]!, id: "reader-2-current", path: "/fixture/2-current.jsonl" });
      const shared = initial.conversations.conversation_reader_4!;
      shared.generations.push({ ...shared.generations[0]!, id: "reader-4-current", path: "/fixture/4-current.jsonl" });
      initial.entries["codex:reader-4"]!.structuredHost = { ...initial.entries["codex:reader-0"]!.structuredHost!, process: null };
      initial.entries["codex:reader-4-current"] = { ...initial.entries["codex:reader-4"]!,
        key: { engine: "codex", sessionId: "reader-4-current" }, artifactPath: "/fixture/4-current.jsonl", status: "idle" };
      const seed = new SqliteAgentRegistryStore(path.join(directory, "registry.sqlite"), { initialSnapshot: initial, normalize: normalizeRegistry });
      while (seed.archiveInactive(1000)) { /* Retain hostless history cold. */ } seed.close();
      let inPublication = false, payloads = 0;
      const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, {
        sqliteMode: "sqlite", now: () => NOW, onSqliteRowPayloadRead: (collection, count) => {
          if (inPublication && (collection === "entries" || collection === "conversations")) payloads += count;
        },
      });
      const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { now: () => NOW });
      const published: string[] = [];
      const client = { ...emptyJournalClient(journal),
        append: async (event: Parameters<typeof journal.append>[0]) => {
          if (event.kind === "session-status") published.push(String(event.payload.conversationId));
          return journal.append(event);
        },
      } as import("./client").RuntimeHostClient;
      try {
        await bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true,
          watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0, settlementSweepMs: 0 });
        await completeStructuredDeliveryQueueStartup([], phase => {
          inPublication = phase === "publishing historical host fallbacks";
        });
        expect(published.sort()).toEqual(["conversation_reader_0", "conversation_reader_4"]);
        reads.push(payloads);
      } finally {
        await bindStructuredDeliveryQueue([]);
        journal.close(); registry.close();
      }
    }
    expect(reads[0]).toBeGreaterThan(0);
    expect(reads[1]).toBe(reads[0]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const confirmed of [false, true]) test(`startup terminal reconciliation retains operation-bound recipient evidence (confirmed=${confirmed})`, async () => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { FileClaudeDeliveryLedger } = await import("./claudeStreamBrokerHost");
  const { bindStructuredDeliveryQueue, completeStructuredDeliveryQueueStartup } = await import("./structuredDeliveryController");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-terminal-evidence-"));
  const initial = seeded(root, 0);
  const conversation = initial.conversations.conversation_reader_0!;
  conversation.engine = "claude";
  const generationId = `terminal-evidence-${confirmed}`;
  conversation.generations[0]!.id = generationId;
  const entry = initial.entries["codex:reader-0"]!;
  entry.key = { engine: "claude", sessionId: generationId };
  entry.structuredHost = { ...entry.structuredHost!, kind: "claude-broker", process: null };
  initial.entries = { [`claude:${generationId}`]: entry };
  fs.writeFileSync(path.join(root, "registry.json"), JSON.stringify(initial));
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite", now: () => NOW });
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { structuredHosts: true, now: () => NOW });
  const operationId = `terminal-evidence-operation-${confirmed}`;
  const text = "Retain the confirmed delivery";
  try {
    const delivery = registry.holdDelivery(conversation.id, text, operationId, "text", [], null,
      { operationId, kind: "send", policy: "queue" });
    registry.beginDeliveryAttempt(delivery.id, generationId);
    journal.append({ scope: { type: "session", id: conversation.id }, kind: "session-status", payload: {
      conversationId: conversation.id, sessionKey: entry.key, hostKind: "claude-broker", host: "hosted", turn: "idle", provenance: "structured",
    } });
    journal.executeOperation({ kind: "send", operationId, conversationId: conversation.id, idempotencyKey: operationId, text, policy: "queue" });
    journal.transitionOperation(operationId, "delivering");
    journal.transitionOperation(operationId, "uncertain", { reason: "fixture delivery uncertain" });
    registry.recordDeliveryOutcome(delivery.id, "failed", "fixture delivery uncertain", "unverified");
    const ledger = new FileClaudeDeliveryLedger();
    ledger.recordQueued(generationId, { id: operationId, text }, "turn-started");
    if (confirmed) expect(ledger.confirmDelivered(generationId, operationId, "terminal-evidence-user", "operation-bound")).toBe("accepted");
    const client = { ...emptyJournalClient(journal),
      append: async (event: Parameters<typeof journal.append>[0]) => journal.append(event),
      transitionOperation: async (id: string, status: Parameters<typeof journal.transitionOperation>[1], details: Parameters<typeof journal.transitionOperation>[2], options: Parameters<typeof journal.transitionOperation>[3]) => journal.transitionOperation(id, status, details, options),
    } as import("./client").RuntimeHostClient;
    await bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true,
      watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0, settlementSweepMs: 0 });
    await completeStructuredDeliveryQueueStartup([]);
    expect(registry.deliverySnapshotForOperation(operationId).heldDeliveries[delivery.id]!.state).toBe(confirmed ? "delivered" : "failed");
    expect(journal.operationResult(operationId)!.receipt.status).toBe(confirmed ? "delivered" : "uncertain");
  } finally {
    await bindStructuredDeliveryQueue([]);
    journal.close(); registry.close(); fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runtime startup evidence reads hosted aliases and owed conversations without expanding retained history", async () => {
  const { structuredStartupSignals } = await import("./startup");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-hosted-readers-"));
  const results: number[] = [];
  try {
    for (const history of [10, 100]) {
      const directory = path.join(root, String(history)); fs.mkdirSync(directory);
      const initial = seeded(directory, history);
      initial.conversations.conversation_reader_alias = { ...initial.conversations.conversation_reader_1!, id: "conversation_reader_alias" };
      const filename = path.join(directory, "registry.sqlite");
      const seed = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry });
      while (seed.archiveInactive(1000)) { /* Keep unrelated payloads cold. */ } seed.close();
      let reads = 0;
      const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, {
        sqliteMode: "sqlite", onSqliteRowPayloadRead: (collection, count) => { if (collection === "conversations") reads += count; },
      });
      const selected: string[] = [];
      const client = { readSession: async (identity: { conversationId: string }) => { selected.push(identity.conversationId); return null; },
        effectBatch: async () => [] } as unknown as import("./client").RuntimeHostClient;
      try {
        reads = 0;
        const signals = await structuredStartupSignals(registry, client, new Set(["conversation_reader_7"]));
        expect(selected.sort()).toEqual(["conversation_reader_0", "conversation_reader_7", "conversation_reader_alias"]);
        expect(signals.pendingOperationConversationIds.size).toBe(0);
        results.push(reads);
      } finally { registry.close(); }
    }
    expect(results[0]).toBeGreaterThan(0);
    expect(results[1]).toBe(results[0]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test("a production host membership recheck never rebuilds the global snapshot", async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"startup-keyed-snapshot-"));
  const filename=path.join(root,"source.json");
  fs.writeFileSync(filename,JSON.stringify(seeded(root,16)));
  const registry=new AgentRegistry(filename,undefined,undefined,{sqliteMode:"sqlite",sqliteFilename:path.join(root,"registry.sqlite")});
  try {
    await registry.prepareReadOnlySnapshot();
    const entry=registry.readOnlySnapshot().entries["codex:reader-0"]!;
    const read=registry.readOnlySnapshot;
    registry.readOnlySnapshot=()=>{throw new Error("global snapshot rebuilt during keyed recheck");};
    try {
      const selected=pipelineStartupMemberships(registry,entry);
      expect([...selected.selectedIds]).toEqual(["conversation_reader_0","conversation_reader_alias"]);
      expect([...selected.byPipeline.keys()]).toEqual(["lane-0"]);
    } finally {registry.readOnlySnapshot=read;}
  } finally {registry.close();fs.rmSync(root,{recursive:true,force:true});}
});


test("startup batches consume retained rows incrementally and close their iterator on refusal", async () => {
  const { forEachStartupBatch } = await import("./startupWork");
  let selected = 0, observed = -1, closed = false;
  function* rows() { try { for (let n=0;n<128;n++) { selected++; yield n; } } finally { closed=true; } }
  setImmediate(() => { observed=selected; });
  await forEachStartupBatch(rows(), async () => {});
  expect(selected).toBe(128); expect(observed).toBeGreaterThan(0); expect(observed).toBeLessThan(128); expect(closed).toBe(true);
  selected=0;closed=false;let joined=0;
  await expect(forEachStartupBatch(rows(), async n => { await Promise.resolve(); joined++; if(n===0)throw new Error("refused row"); })).rejects.toThrow("refused row");
  expect(joined).toBe(selected); expect(selected).toBeLessThanOrEqual(16); expect(closed).toBe(true);
});


test("a host with no recorded process skips the empty dead-process admission", async () => {
  const entry={ key:{engine:"codex",sessionId:"no-process"},status:"unhosted",claimOwner:null,claimEpoch:0,
    structuredHost:{kind:"codex-app-server",process:null,endpoint:"stdio:waiting",writerClaimEpoch:0,activeTurnRef:null,pendingAttention:[],activeFlags:[]} } as unknown as RegistryFile["entries"][string];
  const file=normalizeRegistry({version:2,entries:{"codex:no-process":entry},receipts:{}});
  let claims=0,demotions=0,admissions=0;
  const registry={structuredHostEntries:()=>[entry],readOnlySnapshot:()=>file,conversationForPath:()=>({id:"conversation_no_process"}),
    withOperationLock:async (_key:unknown,_owner:unknown,run:()=>Promise<void>)=>run(),
    claimStructuredHost:()=>{claims++;entry.claimOwner="owned";entry.claimEpoch++;return entry;},
    setStructuredHostClaimed:()=>{demotions++;return entry;},
  } as unknown as AgentRegistry;
  await demoteSkippedStructuredRegistryHosts(registry,()=>false,async (_entry,mutation)=>{admissions++;return mutation();});
  expect(claims).toBe(1);expect(demotions).toBe(1);expect(admissions).toBe(2);
});


test("dead-process reconciles go through the batch admission in bounded prefixes, and a refused row is claimed in order", async () => {
  const process_={pid:990002,startIdentity:"fixture",bootEpoch:"fixture"};
  const entries=Array.from({length:40},(_,n)=>({ key:{engine:"codex",sessionId:`batched-${n}`},artifactPath:`/fixture/batched-${n}.jsonl`,status:"idle",claimOwner:null,claimEpoch:0,
    structuredHost:{kind:"codex-app-server",process:{...process_},endpoint:"stdio:waiting",writerClaimEpoch:0,activeTurnRef:null,pendingAttention:[],activeFlags:[]} }) as unknown as RegistryFile["entries"][string]);
  const file=normalizeRegistry({version:2,entries:Object.fromEntries(entries.map(entry=>[`codex:${entry.key.sessionId}`,entry])),receipts:{}});
  const events:string[]=[];
  const registry={structuredHostEntries:()=>entries,readOnlySnapshot:()=>file,
    conversationForPath:(artifactPath:string)=>({id:`conversation_${path.basename(artifactPath,".jsonl")}`}),
    terminateInactiveStructuredHost:(_conversation:string,key:{sessionId:string})=>{
      if(key.sessionId==="batched-9")return null;
      events.push(`reconciled ${key.sessionId}`);return {};
    },
    withOperationLock:async (_key:unknown,_owner:unknown,run:()=>Promise<void>)=>run(),
    claimStructuredHost:(key:{sessionId:string})=>{events.push(`claimed ${key.sessionId}`);const entry=file.entries[`codex:${key.sessionId}`]!;entry.claimOwner="owned";entry.claimEpoch++;return entry;},
    setStructuredHostClaimed:(key:{sessionId:string})=>{events.push(`demoted ${key.sessionId}`);return file.entries[`codex:${key.sessionId}`]!;},
  } as unknown as AgentRegistry;
  const offered:number[]=[];let single=0;
  await demoteSkippedStructuredRegistryHosts(registry,()=>false,async (_entry,mutation)=>{single++;return mutation();},undefined,undefined,async rows=>{
    offered.push(rows.length);
    // A hold that ends after seven rows; the rest are offered again.
    return rows.slice(0,7).map(row=>row.mutation());
  });
  expect(offered.every(size=>size>=1&&size<=16)).toBe(true);
  expect(offered.length).toBeLessThan(40);
  // Only the refused row takes the single-row claim path: claim and demote.
  expect(single).toBe(2);
  const refused=events.indexOf("claimed batched-9");
  expect(events.slice(refused,refused+2)).toEqual(["claimed batched-9","demoted batched-9"]);
  expect(events.filter(event=>event.startsWith("reconciled")).length).toBe(39);
  // The refused row settles before any row of a later batch is offered.
  expect(events.indexOf("reconciled batched-8")).toBeLessThan(refused);
  expect(events.indexOf("reconciled batched-16")).toBeGreaterThan(refused);
  await expect(demoteSkippedStructuredRegistryHosts(registry,()=>false,undefined,undefined,undefined,async ()=>[]))
    .rejects.toThrow("answered no prefix");
});


/* Retained termination survivors refuse the dead-process reconcile and every
   claim. A Codex row that still holds them settles in its batched admission;
   survivors settled meanwhile, or a broker whose claim refusal may stop its
   recorded orphan, keep the single-row claim path. */
for (const variant of ["codex row still fenced", "survivors settled during the batch", "broker row with a recorded process"] as const) {
  test(`a dead-process row fenced by termination survivors skips the claim path unless it can claim (${variant})`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-survivor-fence-"));
    const session = ["22222222", "2222", "4222", "8222", "222222222222"].join("-");
    const key = { engine: "codex" as const, sessionId: session };
    const artifactPath = `/sessions/${session}.jsonl`;
    // Every recorded process reads as gone, so only the survivors fence the row.
    const registry = new AgentRegistry(path.join(root, "registry.json"), () => false, undefined,
      { sqliteMode: "sqlite", sqliteFilename: path.join(root, "registry.sqlite") });
    try {
      const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
      registry.reconcileConversations([{ engine: "codex", path: artifactPath, accountId: null, launchProfile: emptyLaunchProfile({ cwd: "/repo", title: "Survivor fence" }),
        turn: { state: "terminal", source: "lifecycle", terminalAt: CREATED }, observedAt: CREATED }]);
      const survivor = { pid: 990003, startIdentity: "fixture-survivor", bootEpoch: "fixture-boot" };
      const recorded = { pid: 990002, startIdentity: "fixture-process", bootEpoch: "fixture-boot" };
      registry.upsert({ key, artifactPath, cwd: "/repo", accountId: null, status: "dead", host: null, claimEpoch: 3, claimOwner: null, pendingAction: null,
        structuredHost: { kind: variant === "broker row with a recorded process" ? "claude-broker" : "codex-app-server", endpoint: "stdio:fixture",
          process: recorded, eventCursor: 0, protocolVersion: "1", writerClaimEpoch: 3, activeTurnRef: null, pendingAttention: [], activeFlags: [] } });
      const capture = registry.captureStructuredTerminationSurvivors(key, recorded, [survivor], "survivor-fence-test")!;
      const before = registry.readOnlySnapshot().entries[`codex:${session}`]!;
      let locks = 0, single = 0;
      const lock = registry.withOperationLock.bind(registry);
      const locked = spyOn(registry, "withOperationLock").mockImplementation(((...args: Parameters<typeof lock>) => {
        locks++;
        // The broker's claim path would run its orphan stop; counting its entry suffices.
        return variant === "broker row with a recorded process" ? Promise.resolve(undefined) : lock(...args);
      }) as typeof lock);
      const answers: Array<boolean | undefined> = [];
      try {
        await demoteSkippedStructuredRegistryHosts(registry, () => false, async (_entry, mutation) => { single++; return mutation(); },
          undefined, undefined, async rows => rows.map(row => {
            const answer = row.mutation();
            answers.push(answer);
            if (variant === "survivors settled during the batch") {
              expect(registry.withdrawStructuredTerminationSurvivors(key, recorded, capture, "survivor-fence-test")).toBe(true);
            }
            return answer;
          }));
      } finally { locked.mockRestore(); }
      // The reconcile refused under the survivors in every variant.
      expect(answers).toEqual([false]);
      const after = registry.readOnlySnapshot().entries[`codex:${session}`]!;
      if (variant === "codex row still fenced") {
        expect({ locks, single }).toEqual({ locks: 0, single: 0 });
        expect(after).toMatchObject({ status: "dead", claimOwner: null, claimEpoch: 3, structuredTerminationSurvivors: [survivor] });
        expect(after.structuredHost).toEqual(before.structuredHost);
      } else if (variant === "survivors settled during the batch") {
        expect(locks).toBe(1);
        expect(single).toBe(2);
        expect(after).toMatchObject({ status: "dead", claimOwner: null });
        expect(after.structuredTerminationSurvivors ?? []).toEqual([]);
        expect(after.structuredHost).toMatchObject({ endpoint: "stdio:released", process: null });
      } else {
        expect({ locks, single }).toEqual({ locks: 1, single: 0 });
      }
    } finally { registry.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });
}


test("a synchronous startup visitor refusal joins the work already started", async () => {
  const { forEachStartupBatch } = await import("./startupWork");
  const release=Promise.withResolvers<void>();let settled=false;
  const pending=forEachStartupBatch([0,1],n=>{ if(n===1)throw new Error("synchronous refusal");return release.promise; }).finally(()=>{settled=true;});
  await Promise.resolve();await Promise.resolve();
  expect(settled).toBe(false);
  release.resolve();await expect(pending).rejects.toThrow("synchronous refusal");
});


test("orphan authorization uses keyed evidence and preserves a protected owner", async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"startup-orphan-keyed-"));
  const { captureProcessIdentity }=await import("@/lib/processIdentity");
  const { stopTerminalStructuredOrphan }=await import("./registry");
  const filename=path.join(root,"registry.json");
  const initial=seeded(root,1);const entry=initial.entries["codex:reader-0"]!;
  entry.status="dead";entry.structuredHost!.process=captureProcessIdentity(process.pid);
  fs.writeFileSync(filename,JSON.stringify(initial));
  const registry=new AgentRegistry(filename,undefined,undefined,{sqliteMode:"sqlite"});
  const original=registry.readOnlySnapshot.bind(registry);let signals=0;
  registry.readOnlySnapshot=()=>{throw new Error("orphan authorization rebuilt the registry");};
  try {
    expect(await stopTerminalStructuredOrphan(registry,entry.key,{protectedPids:()=>new Set([process.pid]),signal:()=>{signals++;}})).toBe(false);
    expect(signals).toBe(0);
    expect(registry.startupHostSnapshot(entry.key).entries["codex:reader-0"]!.structuredHost!.process).toEqual(entry.structuredHost!.process);
  } finally {registry.readOnlySnapshot=original;registry.close();fs.rmSync(root,{recursive:true,force:true});}
});

test("reconciliation retains custody replaced at the preparation boundary", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-custody-boundary-"));
  const filename = path.join(root, "registry.json");
  const initial = seeded(root, 0);
  const entry = initial.entries["codex:reader-0"]!;
  initial.conversations["conversation_reader_0"]!.turn.state = "terminal";
  fs.writeFileSync(filename, JSON.stringify(initial));
  const registry = new AgentRegistry(filename, () => false, undefined, { sqliteMode: "sqlite" });
  let replaced = false;
  try {
    await reconcileDeadStructuredRegistryHostsOffLoop(registry, () => false, () => {
      if (replaced) return;
      replaced = true;
      registry.upsert({ ...entry, claimOwner: "replacement", claimEpoch: 8,
        structuredHost: { ...entry.structuredHost!, writerClaimEpoch: 8 } });
    });
    expect(replaced).toBe(true);
    expect(registry.startupHostSnapshot(entry.key).entries["codex:reader-0"]).toMatchObject({
      claimOwner: "replacement", claimEpoch: 8, structuredHost: { writerClaimEpoch: 8 },
    });
  } finally { registry.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("one startup spawn marker repair does not assemble registry history", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-marker-keyed-"));
  const filename = path.join(root, "registry.json");
  const initial = seeded(root, 32);
  const entry = initial.entries["codex:reader-0"]!;
  entry.pendingAction = "spawn";
  fs.writeFileSync(filename, JSON.stringify(initial));
  const registry = new AgentRegistry(filename, () => false, undefined, { sqliteMode: "sqlite" });
  const original = registry.readOnlySnapshot.bind(registry);
  registry.readOnlySnapshot = () => { throw new Error("marker repair assembled registry history"); };
  try {
    // An unproven process remains protected even on the keyed repair path.
    expect(registry.repairCompletedStructuredSpawnMarkers(entry.key)).toBe(0);
    expect(registry.startupHostSnapshot(entry.key).entries["codex:reader-0"]?.pendingAction).toBe("spawn");
  } finally { registry.readOnlySnapshot = original; registry.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("spawn recovery selection services timers between keyed batches without losing receipts", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-spawn-selection-"));
  const filename = path.join(root, "registry.json");
  const initial = seeded(root, 64);
  fs.writeFileSync(filename, JSON.stringify(initial));
  new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" }).close();
  let reads = 0, observed = -1, armed = false;
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite",
    onSqliteRowPayloadRead: (collection, count) => {
      if (collection !== "receipts") return;
      reads += count;
      if (!armed) { armed = true; setImmediate(() => { observed = reads; }); }
    } });
  try {
    const ids = Object.keys(initial.receipts);
    const snapshot = await registry.prepareSpawnRecoverySnapshot(ids);
    expect(Object.keys(snapshot.receipts).sort()).toEqual(ids.sort());
    expect(observed).toBeGreaterThan(0);
    expect(observed).toBeLessThan(reads);
    const abort = new AbortController();
    setImmediate(() => abort.abort(new Error("cancelled spawn selection")));
    await expect(registry.prepareSpawnRecoverySnapshot(ids, [], () => abort.signal.throwIfAborted()))
      .rejects.toThrow("cancelled spawn selection");
  } finally { registry.close(); fs.rmSync(root, { recursive: true, force: true }); }
});


for (const engine of ["codex", "claude"] as const) for (const prepared of [false, true]) for (const revoked of [false, true]) test(`${engine} adoption prepares selection once and checks each admission with keyed evidence (prepared=${prepared}, revoked=${revoked})`, async () => {
  const { adoptCodexRegistryHosts, adoptClaudeRegistryHosts } = await import("./registry");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-admission-selection-"));
  try {
    const file = seeded(root, 1);
    const rows = Object.values(file.entries).map(entry => ({ ...entry, key: { ...entry.key, engine },
      status: "idle" as const, claimOwner: JSON.stringify({ pid: 990001, startIdentity: "fixture", bootEpoch: "fixture" }), claimEpoch: 1,
      structuredHost: { ...file.entries["codex:reader-0"]!.structuredHost!, kind: engine === "codex" ? "codex-app-server" as const : "claude-broker" as const,
        process: null, endpoint: "stdio:released" } }));
    const view: RegistryFile = { ...file, entries: Object.fromEntries(rows.map(entry => [`${engine}:${entry.key.sessionId}`, entry])) };
    let preparations = 0, admissions = 0;
    const registry = {
      prepareReadOnlySnapshot: async () => { if (++preparations > 1) throw new Error("admission repeated the registry preparation"); return view; },
      structuredHostEntries: () => rows,
      startupHostSnapshot: () => view,
      withOperationLock: async (key: { sessionId: string }, _owner: unknown, work: () => Promise<void>) => {
        await Promise.resolve();
        if (revoked) view.entries[`${engine}:${key.sessionId}`]!.structuredHost = null;
        return work();
      },
      deliveryWriteOrBusy: async (_options: unknown, work: () => unknown) => work(),
      setStructuredHostClaimed: () => null,
      // Same lookup as AgentRegistry.spawnReceiptForHost: the host operation
      // is authoritative, else the latest receipt for this native generation.
      spawnReceiptForHost: (key: SessionKey) => {
        const entry = view.entries[sessionKeyId(key)];
        const receipt = entry?.structuredHostOperationId ? view.receipts[entry.structuredHostOperationId]
          : Object.values(view.receipts).findLast(row => row.key?.sessionId === key.sessionId
            && row.key?.engine === key.engine && row.artifactPath === entry?.artifactPath);
        return receipt ? structuredClone(receipt) : null;
      },
    } as unknown as AgentRegistry;
    const adopt = engine === "codex" ? adoptCodexRegistryHosts : adoptClaudeRegistryHosts;
    await adopt(registry, async () => { throw new Error("refused admission reached options"); }, { NODE_ENV: "test" }, () => true, undefined, {
      ...(prepared ? { preparedSnapshot: view } : {}),
      claimHost: async entry => entry,
      admit: () => { admissions++; return { error: "fixture admission refused" }; },
    });
    expect(preparations).toBe(prepared ? 0 : 1);
    expect(admissions).toBe(revoked ? 0 : rows.length);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


for (const sqliteMode of ["off", "sqlite"] as const) test(`keyed admission evidence retains path aliases as well as session identity (${sqliteMode})`, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-admission-alias-"));
  const initial = seeded(root, 1);
  initial.conversations["conversation_reader_1"]!.generations[0]!.path = initial.entries["codex:reader-0"]!.artifactPath;
  initial.conversations = { conversation_reader_1: initial.conversations["conversation_reader_1"]!,
    conversation_reader_0: initial.conversations["conversation_reader_0"]! };
  const filename = path.join(root, "registry.json");
  fs.writeFileSync(filename, JSON.stringify(initial));
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode });
  try {
    const key = initial.entries["codex:reader-0"]!.key;
    expect(registry.startupHostSnapshot(key).conversations["conversation_reader_1"]).toBeUndefined();
    const admission = registry.startupHostSnapshot(key, true);
    expect(admission.conversations["conversation_reader_1"]?.id).toBe("conversation_reader_1");
    expect(admission.memberships["conversation_reader_1"]?.[0]?.containerId).toBe("lane-1");
    expect(Object.keys(admission.conversations)).toEqual(Object.keys(registry.readOnlySnapshot().conversations));
  } finally { registry.close(); fs.rmSync(root, { recursive: true, force: true }); }
});


test("startup resource planning reads current active hosts without expanding retained history", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-resource-selection-"));
  const initial = seeded(root, 8);
  const statuses = ["idle", "starting", "live", "handoff", "dead", "unhosted", "future-status", undefined, "live"];
  for (const [i, entry] of Object.values(initial.entries).entries()) {
    entry.status = statuses[i] as typeof entry.status;
    entry.structuredHost = i === 8 ? null : { ...initial.entries["codex:reader-0"]!.structuredHost! };
  }
  const filename = path.join(root, "registry.json");
  fs.writeFileSync(filename, JSON.stringify(initial));
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  const peer = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  const memory = await import("./agentMemory");
  const cpu = await import("./cpuPlacement");
  const counts: number[] = [];
  const plan = spyOn(memory, "planAgentMemory").mockImplementation(input => { counts.push(input.liveAgents); return null; });
  const cpuPlan = spyOn(cpu, "planAgentCpu").mockReturnValue(null);
  const { structuredHostCell } = await import("./structuredSpawn");
  registry.readOnlySnapshot = () => { throw new Error("resource planning expanded registry history"); };
  try {
    expect(structuredHostCell(registry, "codex", "reader-0", "conversation_reader_0")).toBeNull();
    peer.upsert({ ...initial.entries["codex:reader-1"]!, status: "dead" });
    expect(structuredHostCell(registry, "codex", "reader-0", "conversation_reader_0")).toBeNull();
    expect(counts).toEqual([7, 6]);
  } finally { plan.mockRestore(); cpuPlan.mockRestore(); peer.close(); registry.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("startup connector admission rereads only its keyed host and still refuses a withdrawn grant", async () => {
  const { startupTelegramGrantCheck } = await import("./startup");
  const entry = { key: { engine: "codex", sessionId: "grant-reader" }, launchProfile: { mcpServers: ["viewer", "telegram"] } } as unknown as RegistryFile["entries"][string];
  const file = normalizeRegistry({ version: 2, entries: {}, receipts: {} });
  file.entries["codex:grant-reader"] = entry;
  const registry = {
    readOnlySnapshot: () => { throw new Error("connector admission expanded registry history"); },
    startupHostSnapshot: () => file,
  } as unknown as AgentRegistry;
  const check = startupTelegramGrantCheck(registry, entry)!;
  check();
  file.entries["codex:grant-reader"] = { ...entry, launchProfile: { ...entry.launchProfile!, mcpServers: ["viewer"] } };
  const { TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH } = await import("./telegramConnectorEnv");
  expect(check).toThrow(TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH);
});


for (const outcome of ["none", "delivered", "safe", "uncertain"] as const) test(`startup signals prepare settlement evidence only for an ambiguous failure (${outcome})`, async () => {
  const { structuredStartupSignals } = await import("./startup");
  const file = normalizeRegistry({ version: 2, entries: {}, receipts: {} });
  let preparations = 0;
  const registry = {
    readOnlySnapshot: () => { throw new Error("startup phase refreshed synchronously"); },
    prepareReadOnlySnapshot: async () => { preparations++; return file; },
    canonicalConversationId: (id: string) => id,
  } as unknown as AgentRegistry;
  const client = { snapshot: async () => ({ sessions: [], recentOperations: outcome === "none" ? [] : [{
    kind: "send", status: outcome === "delivered" ? "delivered" : "failed", resend: outcome === "safe" ? "safe" : outcome === "delivered" ? "not-needed" : "verify-first",
    operationId: "signal-fixture-operation", idempotencyKey: "signal-fixture-message", conversationId: "conversation_signal_fixture", at: CREATED,
  }] }), effectBatch: async () => [] } as unknown as import("./client").RuntimeHostClient;
  const signals = await structuredStartupSignals(registry, client);
  expect(signals.pendingOperationConversationIds.size).toBe(0);
  expect(preparations).toBe(outcome === "uncertain" ? 2 : 1);
  expect(signals.admittedMessages.get("conversation_signal_fixture")?.[0]?.pending).toBe(outcome === "none" ? undefined : outcome === "uncertain");
  if (outcome === "uncertain") {
    preparations = 0;
    registry.prepareReadOnlySnapshot = async () => {
      if (++preparations === 2) throw new Error("settlement evidence refused");
      return file;
    };
    await expect(structuredStartupSignals(registry, client)).rejects.toThrow("settlement evidence refused");
  }
  registry.prepareReadOnlySnapshot = async () => { throw new Error("phase snapshot refused"); };
  await expect(structuredStartupSignals(registry, client)).rejects.toThrow("phase snapshot refused");
});

test("startup signal identity selection reuses a validated view and refreshes moved membership", async () => {
  const { structuredStartupSignals } = await import("./startup");
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-signal-selection-"));
  const initial = seeded(root, 32);
  const filename = path.join(root, "registry.sqlite");
  const seed = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry }); seed.close();
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const peer = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry });
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"));
  const snapshot = await registry.prepareReadOnlySnapshot();
  const prepare = registry.prepareReadOnlySnapshot.bind(registry);
  let preparations = 0;
  const observed = spyOn(registry, "prepareReadOnlySnapshot").mockImplementation((...args) => { preparations++; return prepare(...args); });
  try {
    peer.mutate(file => { file.entries["codex:reader-0"]!.updatedAt = "2026-10-25T00:00:00.000Z"; }, false);
    await structuredStartupSignals(registry, emptyJournalClient(journal), new Set(), null, snapshot);
    expect(preparations).toBe(0);
    peer.mutate(file => { file.memberships["conversation_reader_0"]![0]!.containerId = "replacement-lane"; }, false);
    await structuredStartupSignals(registry, emptyJournalClient(journal), new Set(), null, snapshot);
    expect(preparations).toBe(1);
    observed.mockImplementation(async () => { throw new Error("selection refresh refused"); });
    await expect(structuredStartupSignals(registry, emptyJournalClient(journal), new Set(), null, snapshot))
      .rejects.toThrow("selection refresh refused");
  } finally {
    observed.mockRestore(); journal.close(); peer.close(); registry.close(); fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const mode of ["dead", "demote"] as const) test(`startup ${mode} selection reuses its view and refuses an unavailable refresh`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-reconcile-selection-"));
  const initial = seeded(root, 8);
  const filename = path.join(root, "registry.sqlite");
  const seed = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry }); seed.close();
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const peer = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry });
  const snapshot = await registry.prepareReadOnlySnapshot();
  // The dead-host reaper now refreshes through the paged index.
  const observed = mode === "dead" ? spyOn(registry, "reaperKeys") : spyOn(registry, "prepareReadOnlySnapshot");
  const run = () => mode === "dead"
    ? reconcileDeadStructuredRegistryHostsOffLoop(registry, () => true, () => {}, snapshot)
    : demoteSkippedStructuredRegistryHosts(registry, () => true, undefined, undefined, undefined, undefined, snapshot);
  try {
    await run();
    expect(observed).toHaveBeenCalledTimes(0);
    expect(registry.startupHostSnapshot({ engine: "codex", sessionId: "reader-0" }).entries["codex:reader-0"]?.status).toBe("idle");
    peer.mutate(file => { file.memberships["conversation_reader_0"]![0]!.containerId = "replacement-lane"; }, false);
    await run();
    expect(observed).toHaveBeenCalledTimes(1);
    observed.mockImplementation(() => { throw new Error("reconciliation selection refused"); });
    await expect(run()).rejects.toThrow("reconciliation selection refused");
  } finally {
    observed.mockRestore(); peer.close(); registry.close(); fs.rmSync(root, { recursive: true, force: true });
  }
});

test("startup host selection yields while materializing rows before its mutation loop", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-materialize-"));
  try {
    const file = seeded(root, 64);
    const template = file.entries["codex:reader-0"]!.structuredHost!;
    let cloned = 0, observed = -1;
    for (const entry of Object.values(file.entries)) {
      entry.status = "dead";
      entry.structuredHost = { ...template, endpoint: "stdio:released", process: null };
      const plain = { ...entry };
      Object.defineProperty(entry, "toJSON", { value: () => { cloned++; return plain; } });
    }
    const registry = { readOnlySnapshot: () => file, prepareReadOnlySnapshot: async () => file,
      structuredHostEntries: (prepared?: RegistryFile) => AgentRegistry.prototype.structuredHostEntries.call(registry, prepared),
    } as unknown as AgentRegistry;
    const turn = setTimeout(() => { observed = cloned; }, 0);
    try {
      await demoteSkippedStructuredRegistryHosts(registry, () => false, async () => { throw new Error("released row was mutated"); });
      expect(observed).toBeGreaterThanOrEqual(0);
      expect(observed).toBeLessThanOrEqual(16);
      expect(cloned).toBe(65);
    } finally { clearTimeout(turn); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test.each(["queue", "generation"])("adoption samples pending work after the session census (%s changes)", async change => {
  const { structuredStartupSignals } = await import("./startup");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-queue-"));
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  try {
    const id = registry.ensureConversation("codex", path.join(root, retirementSession(0) + ".jsonl"), null).id;
    let generation = "first", revision = 0, scans = 0, pending = true;
    const client: Pick<RuntimeHostClient, "effectBatch" | "startupSessionEvidence"> = {
      effectBatch: async () => [],
      startupSessionEvidence: async (keys, options) => {
        if (keys.length && !options?.includeEvidence) {
          // An unrelated delivery advances the queue on every census, even
          // when the session is cached. Bound the old retry loop in the test.
          if (++scans > 3) throw new Error("startup keeps re-reading stable sessions");
          revision++;
        }
        // A host replacement just after the detail read invalidates that read.
        const observed = generation;
        if (change === "generation" && options?.includeEvidence) generation = "second";
        return {
          generation: observed, version: "session", effectsVersion: String(revision), sessions: keys.map(() => 1),
          pendingOperations: options?.pendingOperationsAfter && pending ? [{
            operationId: "queued", idempotencyKey: "queued", kind: "send", status: "queued",
            conversationId: id, revision: 1, at: CREATED,
          }] : [],
        };
      },
    };
    const signals = await structuredStartupSignals(registry, client as RuntimeHostClient, new Set([id]), null, undefined, { adoption: {} });
    expect(scans).toBe(change === "generation" ? 2 : 1);
    expect(signals.pendingOperationConversationIds.has(id)).toBe(true);
    pending = false;
    revision++;
    expect(await signals.changedForAdoption!(new Set([id]))).toEqual(new Set([id]));
  } finally {
    registry.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("startup adopts stable candidates while unrelated sessions stream and retries only a moving host", async () => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { bindStructuredDeliveryQueue } = await import("./structuredDeliveryController");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-moving-"));
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { structuredHosts: true });
  const scheduled: Array<() => void | Promise<void>> = [];
  const reads = new Map<string, number>();
  let ticks = 0, streaming = true, changed = false;
  setSystemTime(NOW);
  try {
    const fixtures = Array.from({ length: 50 }, (_, i) =>
      addStructuredRestartConversation(registry, root, { sessionId: retirementSession(i), status: "idle", turn: "idle" }));
    const ids = fixtures.map(item => item.conversation.id);
    const moving = ids[1]!, unrelated = ids[2]!, once = ids[3]!, pending = ids[4]!;
    for (const i of [0, 1, 3]) registry.holdDelivery(fixtures[i]!.conversation.id, "Queued work", `queued-${i}`);
    const client = runtimeJournalClient(journal);
    client.startupSessionEvidence = async (keys, options) => {
      if (++ticks > 120) throw new Error("unbounded startup evidence reads");
      for (const id of streaming ? [moving, unrelated] : [unrelated]) {
        journal.append({ scope: runtimeScope("session", id), kind: "session-status",
          payload: { turn: ticks % 2 ? "running" : "idle" } });
      }
      if (options?.includeEvidence) reads.set(keys[0]!, (reads.get(keys[0]!) ?? 0) + 1);
      const result = journal.startupSessionEvidence(keys, options?.includeEvidence, options?.pendingOperationsAfter);
      if (!changed) {
        if (!options?.pendingOperationsAfter) return result;
        changed = true;
        journal.append({ scope: runtimeScope("session", once), kind: "session-status", payload: { turn: "idle" } });
        return result;
      }
      // A receipt can change independently of its session stamp.
      return { ...result, effectsVersion: "new",
        ...(options?.pendingOperationsAfter ? { pendingOperations: [{
          operationId: "pending-send", conversationId: pending, kind: "send" as const, status: "queued" as const,
          idempotencyKey: "pending-send", at: CREATED, revision: 1,
        }] } : {}) };
    };
    const passes: number[][] = [];
    await runStructuredHostStartup(() => adoptStructuredHostsAtStartup({
      registry, client, orchestratorSeats: () => [], refreshTranscriptState: async () => {},
      pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
      adopt: async (_registry, _options, _env, eligible) => {
        const view = registry.readOnlySnapshot();
        passes.push(fixtures.flatMap((_, i) => eligible!(view.entries[`codex:${retirementSession(i)}`]!) ? [i] : []));
        return [];
      },
      adoptClaude: async () => [],
      schedule: callback => { scheduled.push(callback); return {}; },
    }), console.error, { waitUntilReady: true, schedule: () => { throw new Error("unexpected global retry"); } });
    expect(structuredStartupStatus()?.state).toBe("ready");
    expect(passes).toEqual([[0, 3, 4]]);
    expect(ids.map(id => reads.get(id))).toEqual([1, 4, 1, 2, 2, ...Array(45).fill(1)]);
    expect(structuredStartupDeferral()?.hostKeys).toEqual([`codex:${retirementSession(1)}`]);
    streaming = false;
    expect(scheduled).toHaveLength(1);
    await scheduled[0]!();
    expect(passes[1]).toEqual([1]);
    expect(structuredStartupDeferral()).toBeNull();
  } finally {
    setSystemTime();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close(); registry.close(); fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

async function startupRetries(
  prepare: (context: {
    registry: AgentRegistry;
    journal: import("@/runtime-host/journal").RuntimeJournal;
    client: RuntimeHostClient;
    root: string;
    spend(ms: number): void;
  }) => (pass: number) => void,
) {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { bindStructuredDeliveryQueue } = await import("./structuredDeliveryController");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-retry-"));
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const abort = new AbortController();
  const delays: number[] = [];
  let clock = 0, pass = 0;
  const time = spyOn(performance, "now").mockImplementation(() => clock);
  setSystemTime(NOW);
  let completion: Promise<void> | undefined;
  try {
    const start = prepare({ registry, journal, client, root, spend: ms => { clock += ms; } });
    let retry = Promise.withResolvers<() => void>();
    completion = runStructuredHostStartup(() => adoptStructuredHostsAtStartup({
      registry, client, signal: abort.signal, orchestratorSeats: () => [],
      refreshTranscriptState: async () => { start(++pass); },
      pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
      adopt: async () => [], adoptClaude: async () => [], schedule: () => ({}),
    }), () => {}, {
      signal: abort.signal, waitUntilReady: true, jitterRatio: 0,
      schedule: (callback, delay) => { delays.push(delay); retry.resolve(callback); return {}; },
    });
    for (;;) {
      const resume = await Promise.race([retry.promise, completion.then(() => null)]);
      if (!resume) break;
      if (delays.length > 6) throw new Error("startup repeatedly exhausted its pass budget");
      retry = Promise.withResolvers<() => void>();
      resume();
    }
    expect(structuredStartupStatus()?.state).toBe("ready");
    return delays;
  } finally {
    abort.abort();
    await completion?.catch(() => {});
    setSystemTime();
    time.mockRestore();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    registry.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test.each(["stable", "changed"])("hostless pending sends resume at the unread session (stamp %s)", async stamp => {
  const changed = stamp === "changed";
  const visits: number[][] = [];
  const delays = await startupRetries(({ client, registry, journal, root, spend }) => {
    const ids = Array.from({ length: 193 }, (_, i) =>
      registry.ensureConversation("codex", path.join(root, retirementSession(i) + ".jsonl"), null).id);
    client.effectBatch = async (kinds, after = 0) => kinds?.includes("runtime.spawn")
      ? ids.slice(after, after + 100).map((conversationId, i) => ({
        kind: "runtime.send", id: `pending-${after + i}`, eventSeq: after + i + 1, payload: { conversationId },
      })) : [];
    client.startupSessionEvidence = async (keys, options) => {
      if (options?.includeEvidence) {
        const batch = visits.at(-1)!;
        const count = batch.push(ids.findIndex(id => id === keys[0]));
        await Promise.resolve();
        if (count % 16 === 0) spend(25_000);
      }
      return journal.startupSessionEvidence(keys, options?.includeEvidence, options?.pendingOperationsAfter);
    };
    return pass => {
      visits.push([]);
      if (changed && pass === 2) journal.append({ scope: runtimeScope("session", ids[0]!), kind: "session-status", payload: { turn: "idle" } });
    };
  });
  expect(delays).toEqual([5_000]);
  expect(visits).toEqual([Array.from({ length: 192 }, (_, i) => i), changed ? [0, 192] : [192]]);
}, 60_000);

test.each(["stable", "between passes", "during page"])("pending receipts resume under a verified revision (%s)", async change => {
  const pages: number[][] = [];
  const reads: number[] = [];
  const delays = await startupRetries(({ client, registry, journal, root, spend }) => {
    const ids = Array.from({ length: 3 }, (_, i) =>
      registry.ensureConversation("codex", path.join(root, retirementSession(i) + ".jsonl"), null).id);
    let revised = false;
    client.startupSessionEvidence = async (keys, options) => {
      const start = options?.pendingOperationsAfter?.eventSeq;
      if (change === "during page" && start === 1200) revised = true;
      const witness = { ...journal.startupSessionEvidence(keys, options?.includeEvidence), effectsVersion: revised ? "changed" : "initial" };
      if (options?.includeEvidence) reads.push(ids.findIndex(id => id === keys[0]));
      if (start === undefined) return witness;
      pages.at(-1)!.push(start);
      spend(25_000);
      return {
        ...witness,
        pendingOperations: Array.from({ length: 100 }, (_, i) => ({
          operationId: `send-${start + i}`, idempotencyKey: `key-${start + i}`, kind: "send" as const, status: "queued" as const,
          conversationId: ids[start === 0 ? (revised ? 1 : 0) : 2]!, revision: 1, at: CREATED,
        })),
        pendingOperationsNext: start < 1200 ? { eventSeq: start + 100, rowId: start + 100 } : undefined,
      };
    };
    return pass => {
      pages.push([]);
      if (pass === 2 && change === "between passes") revised = true;
    };
  });
  const prefix = Array.from({ length: 12 }, (_, i) => i * 100);
  if (change === "stable") expect(pages).toEqual([prefix, [1200]]);
  if (change === "between passes") expect(pages).toEqual([prefix, prefix, [1200]]);
  if (change === "during page") expect(pages).toEqual([prefix, [1200, ...prefix.slice(0, 11)], [1100, 1200]]);
  expect(delays).toEqual(change === "stable" ? [5_000] : [5_000, 5_000]);
  expect(reads).toEqual([change === "stable" ? 0 : 1, 2]);
}, 30_000);

test("RPCs at the pass deadline retry promptly while reads advance and back off when stalled", async () => {
  const saved = new Set<string>();
  const progress: number[] = [];
  const deadlines: number[] = [];
  const delays = await startupRetries(({ client, registry, journal, root, spend }) => {
    for (let i = 0; i < 50; i++) addStructuredRestartConversation(registry, root, {
      sessionId: retirementSession(i), status: "idle", turn: "idle",
    });
    let count = 0, stalled = false;
    client.startupSessionEvidence = async (keys, options) => {
      if (options?.includeEvidence) {
        if (stalled || ++count === 16) {
          progress.push(saved.size);
          deadlines.push(options.timeoutMs!);
          spend(options.timeoutMs!);
          throw new RuntimeHostUnavailableError("runtime host request timed out");
        }
        saved.add(keys[0]!);
      }
      return journal.startupSessionEvidence(keys, options?.includeEvidence, options?.pendingOperationsAfter);
    };
    return pass => {
      count = 0;
      stalled = pass >= 4 && pass <= 6;
      spend(STRUCTURED_STARTUP_PASS_DEADLINE_MS - 10_000);
    };
  });
  expect(progress).toEqual([15, 30, 45, 45, 45, 45]);
  expect(deadlines).toEqual(Array(6).fill(10_000));
  expect(delays).toEqual([5_000, 5_000, 5_000, 5_000, 10_000, 20_000]);
  expect(saved.size).toBe(50);
}, 60_000);

test("hosted preparation resumes after expiry with fixed work after a warm peer write", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-resume-"));
  const counts: number[] = [];
  try {
    for (const history of [32, 320]) {
      const dir = path.join(root, String(history));
      fs.mkdirSync(dir);
      const initial = seeded(dir, history);
      for (let n = 1; n < 16; n++) initial.entries[`codex:reader-${n}`]!.structuredHost = initial.entries["codex:reader-0"]!.structuredHost;
      let reads = 0;
      const filename = path.join(dir, "registry.sqlite");
      const store = new SqliteAgentRegistryStore(filename, { normalize: normalizeRegistry, initialSnapshot: initial,
        onRowPayloadRead: (_, count) => { reads += count; } });
      const peer = new SqliteAgentRegistryStore(filename, { normalize: normalizeRegistry, initialSnapshot: initial });
      try {
        while (store.archiveInactive(1000)) { /* seed retained history */ }
        const options = { startup: { kinds: ["codex-app-server"] } };
        await store.prepareReadOnlySnapshot(undefined, options);
        peer.mutate(file => { file.entries["codex:reader-0"]!.claimEpoch++; }, false);
        reads = 0;
        const abort = new AbortController();
        await expect(store.prepareReadOnlySnapshot(abort.signal, { ...options, onSlice: () => abort.abort(new Error("deadline")) })).rejects.toThrow("deadline");
        expect(reads).toBeGreaterThan(0);
        const resumed = await store.prepareReadOnlySnapshot(undefined, options);
        counts.push(reads);
        expect(Object.keys(resumed.file.entries)).toHaveLength(16);
        expect(resumed.file.entries["codex:reader-0"]?.claimEpoch).toBe(1);
        expect(registryStartupSelectionUnchanged(resumed.file)).toBe(true);
        expect(Object.keys(resumed.file.receipts)).toEqual(["pending"]);
        expect(resumed.file.conversationAliases.conversation_reader_alias).toBe("conversation_reader_0");
        expect(resumed.file.memberships.conversation_reader_pending?.[0]?.containerId).toBe("lane-pending");
        peer.mutate(file => { file.entries["codex:reader-0"]!.claimEpoch++; }, false);
        reads = 0;
        await store.prepareReadOnlySnapshot(undefined, options);
        expect(reads).toBe(counts.at(-1)!);
        // A peer can commit while a slice is suspended. Never resume its
        // earlier prefix under the new revision.
        peer.mutate(file => { file.entries["codex:reader-0"]!.claimEpoch++; }, false);
        const retired = new AbortController();
        await expect(store.prepareReadOnlySnapshot(retired.signal, { ...options, onSlice: () => {
          peer.mutate(file => { file.entries["codex:reader-0"]!.claimEpoch++; }, false);
          retired.abort(new Error("retired"));
        } })).rejects.toThrow("retired");
        const current = await store.prepareReadOnlySnapshot(undefined, options);
        expect(current.file.entries["codex:reader-0"]?.claimEpoch).toBe(4);
        expect(resumed.file.entries["codex:reader-0"]?.claimEpoch).toBe(1);
      } finally { peer.close(); store.close(); }
    }
    expect(counts[0]).toBe(counts[1]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

async function startupRegistryFixture(archived: number, pages = false, receipts = pages ? 40 : 0) {
  const { buildRegistryPerformanceDataset } = await import("@/lib/agent/registryPerformanceDataset");
  const { Database } = await import("bun:sqlite");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-rows-"));
  setSystemTime(NOW);
  const { filename } = buildRegistryPerformanceDataset(root, {
    startupCensus: { archived, failedDead: 0, failedUnhosted: 0, closedStaged: 0, live: 0, idle: 40 - archived, unhosted: 0 },
    conversations: 40, entries: 40, receipts, heldDeliveries: pages ? 40 : 0,
    deliveryOperationOwners: 0, lineageEdges: 0, memberships: 0, migrationIntents: 0, activeEntries: 0,
    hotTerminalRows: 0, grantEvery: 50, pendingDeliveries: pages ? 16 : 0, uncertainDeliveries: pages ? 24 : 0,
    outstandingReceipts: 0, workers: 0, transcripts: 0, projects: 8,
  });
  const db = new Database(filename);
  const registry = new AgentRegistry(path.join(root, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite", sqliteFilename: filename });
  const ownerAt = (order: number) => db.query<{ row_key: `conversation_${string}` }, [number]>(
    "SELECT row_key FROM registry_rows WHERE collection='conversations' AND row_order=?").get(order)!.row_key;
  return { db, registry, filename, ownerAt, close() {
    registry.close(); db.close(); setSystemTime(); fs.rmSync(root, { recursive: true, force: true });
  } };
}

for (const indexed of [true, false]) test(`startup pages keep tied hosts, launches and reservations once (indexed ${indexed})`, async () => {
  const fixture = await startupRegistryFixture(0, true);
  const { db, registry } = fixture;
  try {
    db.exec(`UPDATE registry_rows SET value_json=json_set(value_json,'$.state',CASE WHEN row_order%2 THEN 'starting' ELSE 'path-pending' END)
      WHERE collection='receipts';
      UPDATE registry_rows SET value_json=json_set(value_json,'$.conversationId',(SELECT row_key FROM registry_rows
        WHERE collection='conversations' AND row_order=0)) WHERE collection='heldDeliveries';
      UPDATE registry_rows SET row_order=15 WHERE collection IN ('entries','receipts','heldDeliveries') AND row_order BETWEEN 16 AND 33`);
    if (indexed) await registry.prepareReadOnlySnapshot();
    else db.exec("DROP INDEX IF EXISTS registry_lookup_structuredHost_kind; DROP INDEX IF EXISTS registry_lookup_state");
    expect(db.query("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('registry_lookup_structuredHost_kind','registry_lookup_state')").all())
      .toHaveLength(indexed ? 2 : 0);
    const snapshot = await registry.prepareReadOnlySnapshot(undefined, { startup: { kinds: ["codex-app-server"] } });
    for (const collection of ["entries", "receipts", "heldDeliveries"] as const) {
      const expected = db.query<{ row_key: string }, [string]>("SELECT row_key FROM registry_rows WHERE collection=? ORDER BY row_order,rowid")
        .all(collection).map(row => row.row_key);
      expect(expected).toHaveLength(40);
      expect(Object.keys(snapshot[collection])).toEqual(expected);
    }
  } finally { fixture.close(); }
});

test("startup completes amid unrelated writes and retries a selected generation change", async () => {
  const { structuredStartupSignals } = await import("./startup");
  const fixture = await startupRegistryFixture(23);
  const { registry, filename, ownerAt } = fixture;
  const peer = new SqliteAgentRegistryStore(filename, { normalize: normalizeRegistry,
    initialSnapshot: () => { throw new Error("expected an initialized registry"); } });
  try {
    const omitted = ownerAt(4), selected = ownerAt(39);
    const client = { readSession: async () => null, effectBatch: async () => [] } as unknown as RuntimeHostClient;
    const run = async (move: boolean) => {
      let validations = 0;
      await structuredStartupSignals(registry, client, new Set(), null, undefined, { adoption: {}, beforeUse: async () => {
        if (++validations > 3) throw new Error("unrelated writer stalled selection");
        peer.mutate(file => {
          file.conversations[omitted]!.updatedAt = new Date(NOW + validations * 1000).toISOString();
          if (move && validations === 1) file.conversations[selected]!.generations[0]!.id = "replacement";
        }, false);
      } });
      return validations;
    };
    expect(await run(false)).toBe(1);
    expect(await run(true)).toBe(2);
    const snapshot = await registry.prepareReadOnlySnapshot(undefined, { startup: { kinds: ["codex-app-server"] } });
    peer.mutate(file => {
      file.conversations[omitted]!.generations[0]!.id = file.conversations[ownerAt(38)]!.generations[0]!.id;
    }, false);
    expect(registryStartupSelectionUnchanged(snapshot)).toBe(false);
  } finally { peer.close(); fixture.close(); }
});

test("startup revives the same archived host for direct and aliased sends after retry", async () => {
  const { structuredStartupSignals, structuredStartupAdoptionFilter } = await import("./startup");
  const { withStartupWork } = await import("./startupSnapshot");
  const fixture = await startupRegistryFixture(40);
  const { registry, db, ownerAt } = fixture;
  try {
    const owner = ownerAt(4), prior = "conversation_prior";
    db.query("INSERT INTO registry_rows(collection,row_key,row_order,value_json) VALUES('conversationAliases',?,0,?)")
      .run(prior, JSON.stringify(owner));
    const key = "codex:" + registry.conversation(owner)!.generations.at(-1)!.id;
    expect(db.query("SELECT 1 FROM registry_cold WHERE collection='entries' AND row_key=?").get(key)).toBeTruthy();
    for (const conversationId of [owner, prior]) {
      const work = new Set<string>();
      await withStartupWork(work, async () => {
        const client = { readSession: async () => null, effectPage: async () => ({ version: "stable" }), effectBatch: async () => [
          { kind: "runtime.send", id: "send", eventSeq: 1, payload: { conversationId, operationId: "pending-send" } },
        ] } as unknown as RuntimeHostClient;
        const checkpoint = { sessions: new Map() };
        for (let pass = 0; pass < 2; pass++) {
          const signals = await structuredStartupSignals(registry, client, new Set(), null, undefined, { checkpoint, adoption: {} });
          for (const id of signals.pendingOperationConversationIds) {
            const row = registry.conversation(id as `conversation_${string}`, { skipColdKeyInitialization: true })!;
            work.add(row.engine + ":" + row.generations.at(-1)!.id);
          }
          const eligible = await structuredStartupAdoptionFilter(registry, signals, undefined, new Map(), () => []);
          const entry = registry.readOnlySnapshot().entries[key]!;
          expect([[...signals.pendingOperationConversationIds], [...work], eligible.pendingWork(entry), eligible(entry)])
            .toEqual([[owner], [key], true, true]);
          expect(await signals.changedForAdoption!(new Set([owner]))).toEqual(new Set());
          if (!pass && conversationId === prior) {
            db.run("UPDATE registry_rows SET value_json=? WHERE collection='conversationAliases' AND row_key=?", [JSON.stringify(ownerAt(5)), prior]);
            expect(await signals.changedForAdoption!(new Set([owner]))).toEqual(new Set([owner]));
            db.run("UPDATE registry_rows SET value_json=? WHERE collection='conversationAliases' AND row_key=?", [JSON.stringify(owner), prior]);
          }
          work.clear();
        }
      });
    }
  } finally { fixture.close(); }
});

test("root lookup follows full registry order after a tied root is retitled", async () => {
  const { liveRootSession } = await import("@/lib/root/adopt");
  const fixture = await startupRegistryFixture(0);
  const { db, registry, ownerAt } = fixture;
  try {
    const first = ownerAt(15), second = ownerAt(16);
    db.exec(`UPDATE registry_rows SET row_order=15,value_json=json_set(value_json,
      '$.generations[0].launchProfile.role','root','$.updatedAt','2026-10-16T00:00:00.000Z')
      WHERE collection='conversations' AND row_order IN (15,16)`);
    const compare = () => {
      const conversations = Object.values(registry.readOnlySnapshot().conversations);
      for (const configuredRootId of [null, "missing", first, second]) {
        const expected = liveRootSession({ conversations, configuredRootId });
        expect(expected?.path).toBeTruthy();
        expect(registry.liveRootSession(configuredRootId)).toEqual(expected);
      }
    };
    compare();
    db.run(`UPDATE registry_rows SET value_json=json_set(value_json,'$.generations[0].launchProfile.title','Renamed')
      WHERE collection='conversations' AND row_key=?`, [first]);
    compare();
    db.run("UPDATE registry_rows SET row_order=16 WHERE collection='conversations' AND row_key=?", [second]);
    compare();
    expect(registry.liveRootSession(null)?.conversationId).toBe(second);
  } finally { fixture.close(); }
});

test.each(["entry", "receipt"])("startup ignores edits to an omitted %s until it enters the census", async kind => {
  const { structuredStartupSignals } = await import("./startup");
  const fixture = await startupRegistryFixture(0, false, 20);
  const { db, filename, registry } = fixture;
  const peer = new SqliteAgentRegistryStore(filename, { normalize: normalizeRegistry,
    initialSnapshot: () => { throw new Error("expected an initialized registry"); } });
  try {
    const key = db.query<{ row_key: string }, []>("SELECT row_key FROM registry_rows WHERE collection='entries' AND row_order=4").get()!.row_key;
    const { result: host } = peer.mutate(file => {
      const saved = file.entries[key]!.structuredHost!;
      delete file.entries[key]!.structuredHost;
      return saved;
    }, false);
    const run = async (include: boolean) => {
      let validations = 0, reads = 0;
      const client = { readSession: async () => { reads++; return null; }, effectBatch: async () => [] } as unknown as RuntimeHostClient;
      await structuredStartupSignals(registry, client, new Set(), null, undefined, { adoption: {}, beforeUse: async () => {
        if (++validations > 6) throw new Error("unrelated writer stalled selection");
        peer.mutate(file => {
          if (kind === "entry") {
            file.entries[key]!.claimEpoch++;
            if (include) file.entries[key]!.structuredHost = host;
          } else {
            const receipt = file.receipts["performance-launch-13"]!;
            receipt.launchProfile.title = `Edit ${reads}`;
            if (include) receipt.state = "starting";
          }
        }, false);
      } });
      return { validations, reads };
    };
    expect(await run(false)).toEqual({ validations: 1, reads: 39 });
    expect(await run(true)).toEqual({ validations: 2, reads: kind === "entry" ? 79 : 78 });
  } finally { peer.close(); fixture.close(); }
});

test.each(["omitted", "new host", "buffered host removed"] as const)(
  "startup advances across repeated deadlines and omitted writes (%s)", async mode => {
  const fixture = await startupRegistryFixture(0);
  const { db, filename, registry } = fixture;
  const peer = new SqliteAgentRegistryStore(filename, { normalize: normalizeRegistry,
    initialSnapshot: () => { throw new Error("expected an initialized registry"); } });
  const time = spyOn(performance, "now").mockReturnValue(0);
  try {
    const keys = db.query<{ row_key: string }, []>(
      "SELECT row_key FROM registry_rows WHERE collection='entries' ORDER BY row_order").all().map(row => row.row_key);
    const key = keys[0]!;
    const { result: host } = peer.mutate(file => {
      const saved = file.entries[key]!.structuredHost!;
      delete file.entries[key]!.structuredHost;
      return saved;
    }, false);
    let result: RegistryFile | undefined;
    for (let attempt = 1; attempt <= 32; attempt++) {
      const abort = new AbortController();
      const deadline = new Error("slice expired");
      try {
        result = await registry.prepareReadOnlySnapshot(abort.signal, {
          startup: { kinds: ["codex-app-server"] }, onSlice: () => abort.abort(deadline),
        });
        break;
      } catch (error) { expect(error).toBe(deadline); }
      if (mode !== "new host" || attempt <= 3) peer.mutate(file => {
        file.entries[key]!.claimEpoch++;
        if (mode === "new host" && attempt === 3) file.entries[key]!.structuredHost = host;
        if (mode === "buffered host removed" && attempt === 1) delete file.entries[keys[14]!]!.structuredHost;
      }, false);
      expect(db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0 });
    }
    expect(result).toBeDefined();
    const expected = keys.filter((_, index) => (index !== 0 || mode === "new host")
      && (index !== 14 || mode !== "buffered host removed"));
    expect(Object.keys(result!.entries)).toEqual(expected);
    expect(registryStartupSelectionUnchanged(result!)).toBe(true);
  } finally { time.mockRestore(); peer.close(); fixture.close(); }
});

test.each(["completed", "reopened", "settled"] as const)(
  "startup progresses through completed receipt edits and rechecks launch eligibility (%s)", async mode => {
  const fixture = await startupRegistryFixture(0, false, 20);
  const { db, filename, registry } = fixture;
  const peer = new SqliteAgentRegistryStore(filename, { normalize: normalizeRegistry,
    initialSnapshot: () => { throw new Error("expected an initialized registry"); } });
  const time = spyOn(performance, "now").mockReturnValue(0);
  try {
    const key = "performance-launch-13";
    if (mode === "settled") peer.mutate(file => { file.receipts[key]!.state = "starting"; }, false);
    const startup = { kinds: ["codex-app-server"] };
    const control = await peer.prepareReadOnlySnapshot(undefined, { startup });
    expect(Object.keys(control.file.entries)).toHaveLength(40);
    expect(Object.keys(control.file.receipts)).toEqual(mode === "settled" ? [key] : []);
    let result: RegistryFile | undefined;
    for (let attempt = 1; attempt <= 32; attempt++) {
      const abort = new AbortController();
      const deadline = new Error("slice expired");
      try {
        result = await registry.prepareReadOnlySnapshot(abort.signal, {
          startup, onSlice: () => abort.abort(deadline),
        });
        break;
      } catch (error) { expect(error).toBe(deadline); }
      // Seven full slices take the cursor past launches and into the final
      // host checks. A newly eligible launch is now behind the cursor.
      if (mode === "completed" || attempt === 7) peer.mutate(file => {
        const receipt = file.receipts[key]!;
        receipt.launchProfile.title = `Edit ${attempt}`;
        if (mode === "reopened") receipt.state = "starting";
        if (mode === "settled") receipt.state = "completed";
      }, false);
      expect(db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0 });
    }
    expect(result).toBeDefined();
    expect(result!.entries).toEqual(control.file.entries);
    expect(Object.keys(result!.receipts)).toEqual(mode === "reopened" ? [key] : []);
    expect(registryStartupSelectionUnchanged(result!)).toBe(true);
  } finally { time.mockRestore(); peer.close(); fixture.close(); }
});

test.each(["omitted", "new owner", "lost owner", "new continuity path"] as const)(
  "startup resumes through conversation edits and rechecks ownership (%s)", async mode => {
  const fixture = await startupRegistryFixture(0);
  const { db, filename, registry, ownerAt } = fixture;
  const peer = new SqliteAgentRegistryStore(filename, { normalize: normalizeRegistry,
    initialSnapshot: () => { throw new Error("expected an initialized registry"); } });
  const time = spyOn(performance, "now").mockReturnValue(0);
  try {
    const omitted = "conversation_omitted";
    const source = peer.readOnlySnapshot().file;
    const owner = source.conversations[ownerAt(7)]!;
    const startup = { kinds: ["codex-app-server"], scope: mode === "new continuity path" ? Object.keys(source.entries) : undefined };
    peer.mutate(file => {
      file.conversations[omitted] = { ...owner, id: omitted, generations: mode === "lost owner" ? [...owner.generations] : [], continuityPaths: [] };
    }, false);
    const before = (await peer.prepareReadOnlySnapshot(undefined, { startup })).file;
    expect(Object.keys(before.entries)).toHaveLength(40);
    expect(Boolean(before.conversations[omitted])).toBe(mode === "lost owner");
    let result: RegistryFile | undefined;
    for (let attempt = 1; attempt <= 32; attempt++) {
      const abort = new AbortController();
      const deadline = new Error("slice expired");
      try {
        result = await registry.prepareReadOnlySnapshot(abort.signal, {
          startup, onSlice: () => abort.abort(deadline),
        });
        break;
      } catch (error) { expect(error).toBe(deadline); }
      if (mode === "omitted" || attempt <= 3) peer.mutate(file => {
        const row = file.conversations[omitted]!;
        row.updatedAt = new Date(NOW + attempt * 1000).toISOString();
        if (attempt === 3 && mode === "new owner") row.generations = [...owner.generations];
        if (attempt === 3 && mode === "lost owner") row.generations = [];
        if (attempt === 3 && mode === "new continuity path") row.continuityPaths = [owner.generations[0]!.path];
      }, false);
      expect(db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0 });
    }
    const after = (await peer.prepareReadOnlySnapshot(undefined, { startup })).file;
    expect(Boolean(after.conversations[omitted])).toBe(mode === "new owner" || mode === "new continuity path");
    if (mode === "omitted") expect(after).toEqual(before);
    expect(result).toBeDefined();
    expect(result).toEqual(after);
    expect(registryStartupSelectionUnchanged(result!)).toBe(true);
  } finally { time.mockRestore(); peer.close(); fixture.close(); }
});
