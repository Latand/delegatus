import { afterAll, expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import type { McpToolBindings, McpToolName } from "./server";
import type { Pipeline } from "@/lib/pipelines/types";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-call-cost-"));
for (const key of ["HOME", "XDG_CONFIG_HOME", "LLV_STATE_DIR", "LLV_CODEX_HOME", "LLV_CLAUDE_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR"]) {
  process.env[key] = path.join(sandbox, key);
  fs.mkdirSync(process.env[key]!, { recursive: true });
}
process.env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:1";
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createMcpToolService, createViewerMcpServer, MemoryMcpReceiptStore, SqliteMcpReceiptStore, MCP_TOOL_NAMES, MUTATING_MCP_TOOL_NAMES, OPTIONAL_READ_KEY_TOOLS } = await import("./server");
const { viewerMcpBindings, productionDomainDependencies, viewerMcpRecoverableTools } = await import("./bindings");
const { runAsMcpHttpCaller } = await import("./callerContext");
const { pipelineCorpus } = await import("@/lib/pipelines/fixtures/corpus");
const { saveTasks } = await import("@/lib/tasks/store");
const { savePipelines, loadPipelines } = await import("@/lib/pipelines/store");
const { registerPipelineTick } = await import("@/lib/pipelines/controllerSignal");
const { agentRegistry } = await import("@/lib/agent/registry");
const { beginLegacySpawnFixture } = await import("@/lib/agent/registryTestFixtures");
const { taskAcknowledgement } = await import("./listAnswers");
afterAll(registerPipelineTick(async () => {}));

async function createLoopProgressObserver() {
  const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const ticks = new Int32Array(shared);
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const ticks = new Int32Array(workerData);
    const timer = setInterval(() => Atomics.add(ticks, 0, 1), 1);
    parentPort.postMessage("ready");
    parentPort.on("message", () => { clearInterval(timer); process.exit(0); });
  `, { eval: true, workerData: shared });
  const ready = new Promise<void>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  try {
    let closed = false;
    return {
      async arm() {
        await ready;
        while (Atomics.load(ticks, 0) === 0) await new Promise(resolve => setTimeout(resolve, 1));
      },
      abort(caller: AbortController) {
        const before = Atomics.load(ticks, 0);
        caller.abort();
        return Atomics.load(ticks, 0) - before;
      },
      close: async () => {
        if (closed) return;
        closed = true;
        await worker.terminate();
      },
    };
  } catch (error) {
    await worker.terminate();
    throw error;
  }
}

async function protocol(bindings: McpToolBindings) {
  const server = createViewerMcpServer(createMcpToolService(bindings, new MemoryMcpReceiptStore()));
  const client = new Client({ name: "call-cost-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

const ACTION_KEYED_TOOLS: ReadonlyArray<readonly [McpToolName, Record<string, unknown>, Record<string, unknown>]> = [
  ["relay_clones", { action: "list" }, { action: "cancel", requestId: "fixture" }],
  ["codex_cloud_environment", { action: "read", project: "fixture" }, { action: "set", project: "fixture", accountId: "fixture", environmentId: null, expectedRevision: 0 }],
  ["claude_cloud_task", { action: "read", project: "fixture" }, { action: "prepare", project: "fixture" }],
];

test("only allowlisted pure reads may omit keys; explicit keys still replay after restart", async () => {
  let version = 0;
  const bindings = Object.fromEntries(MCP_TOOL_NAMES.map(name => [name, async () => ({ version: ++version })])) as unknown as McpToolBindings;
  const receipts = new SqliteMcpReceiptStore(path.join(sandbox, "reads.sqlite"));
  try {
    const service = createMcpToolService(bindings, receipts);
    for (const name of OPTIONAL_READ_KEY_TOOLS) {
      expect(MUTATING_MCP_TOOL_NAMES.has(name)).toBe(false);
      const args = name === "relay_owner_history" ? { action: "groups" }
        : name === "relay_service_tools" ? { op: "list" }
        : name === "relay_trusted_requesters" ? { action: "list", relay: "fixture", target: "clone" } : {};
      const first = await service.callTool(name, args);
      const second = await service.callTool(name, args);
      expect(first).toMatchObject({ ok: true, clientRequestId: null, replayed: false });
      if (!first.ok || !second.ok) throw new Error("read refused");
      expect(second.version).not.toBe(first.version);
    }
    const count = version;
    for (const name of MCP_TOOL_NAMES.filter(name => !OPTIONAL_READ_KEY_TOOLS.has(name))) {
      expect(await service.callTool(name, name === "backfill_worktree_projects" ? { dryRun: false } : {})).toMatchObject({ ok: false, code: "invalid_request" });
    }
    expect(version).toBe(count);
    const first = await service.callTool("get_pipeline", { clientRequestId: "stable", pipelineId: "fixture" });
    expect(await createMcpToolService(bindings, receipts).callTool("get_pipeline", { clientRequestId: "stable", pipelineId: "fixture" }))
      .toEqual({ ...first, replayed: true });
    expect(await service.callTool("get_pipeline", { clientRequestId: "stable", pipelineId: "changed" }))
      .toMatchObject({ ok: false, code: "idempotency_conflict" });
    expect(await service.callTool("get_pipeline", { clientRequestId: " " })).toMatchObject({ ok: false, code: "invalid_request" });
    // The read runs without a key. The write must fail before dispatch.
    for (const [name, read, write] of ACTION_KEYED_TOOLS) {
      const before = version;
      expect(await service.callTool(name, read)).toMatchObject({ ok: true, clientRequestId: null, replayed: false });
      expect(version).toBe(before + 1);
      expect(await service.callTool(name, write)).toMatchObject({ ok: false, code: "invalid_request", error: "clientRequestId is required" });
      expect(version).toBe(before + 1);
    }
  } finally { receipts.close(); }
  const mcp = await protocol(bindings);
  try {
    const tools = await mcp.client.listTools();
    for (const name of OPTIONAL_READ_KEY_TOOLS) expect(tools.tools.find(tool => tool.name === name)!.inputSchema.required ?? []).not.toContain("clientRequestId");
    for (const name of MUTATING_MCP_TOOL_NAMES) {
      const required = tools.tools.find(tool => tool.name === name)!.inputSchema.required ?? [];
      // Backfill defaults to a keyless preview; its write path above requires a key.
      if (name === "backfill_worktree_projects") expect(required).not.toContain("clientRequestId");
      else if (ACTION_KEYED_TOOLS.some(([tool]) => tool === name)) {
        expect(required).toContain("action");
        expect(required).not.toContain("clientRequestId");
      } else expect(required).toContain("clientRequestId");
    }
    expect((await mcp.client.callTool({ name: "get_pipeline", arguments: { pipelineId: "fixture" } })).isError).toBeUndefined();
  } finally { await mcp.close(); }
});

test("unkeyed reads retain authorization and cancellation, without touching receipts", async () => {
  let dispatched = 0;
  const read = Object.assign(async () => { dispatched++; return {}; }, { authorizeReceipt: async () => { throw new Error("private read refused"); } });
  const receipts = new MemoryMcpReceiptStore();
  receipts.claim = () => { throw new Error("keyless reads must never claim"); };
  const bindings = { get_pipeline: read } as unknown as McpToolBindings;
  const service = createMcpToolService(bindings, receipts);
  expect(await service.callTool("get_pipeline", {})).toMatchObject({ ok: false, error: "private read refused" });
  expect(dispatched).toBe(0);
  const denied = createMcpToolService(bindings, receipts, { permit: () => ({ allowed: false, code: "tool_not_permitted", error: "denied" }) });
  expect(await denied.callTool("get_pipeline", {})).toMatchObject({ ok: false, code: "tool_not_permitted" });
  const plain = createMcpToolService({ get_pipeline: async () => { dispatched++; return {}; } } as unknown as McpToolBindings, receipts);
  expect(await plain.callTool("get_pipeline", {}, { signal: AbortSignal.abort(new Error("cancelled")) })).toMatchObject({ ok: false, error: "cancelled" });
  expect(dispatched).toBe(0);
});

test("pipeline defaults keep graph guards and full views; status-only pages preserve scope and cursors", async () => {
  const lanes = pipelineCorpus(27, 6);
  savePipelines(lanes);
  const bindings = viewerMcpBindings();
  const mcp = await protocol(bindings);
  const id = lanes[1]!.id;
  try {
    const call = async (args: Record<string, unknown>) => (await mcp.client.callTool({ name: "get_pipeline", arguments: { pipelineId: id, ...args } })).structuredContent as Record<string, unknown>;
    const compact = await call({});
    expect(compact).not.toHaveProperty("pipeline");
    expect(compact).toMatchObject({ revision: expect.stringMatching(/^[a-f0-9]{8}$/), graphDigest: expect.stringMatching(/^[a-f0-9]{8}$/) });
    const full = await call({ full: true });
    const legacy = await call({ compact: false });
    expect(full.pipeline).toEqual(legacy.pipeline);
    // Each compact digest must match the prefix of its full counterpart.
    const fullDigests = full.stageDigests as Record<string, string>;
    expect(Object.keys(fullDigests).sort()).toEqual(Object.keys(compact.stageDigests as object).sort());
    for (const [stage, digest] of Object.entries(compact.stageDigests as Record<string, string>)) {
      expect(fullDigests[stage]).toMatch(/^[a-f0-9]{64}$/);
      expect(digest).toBe(fullDigests[stage]!.slice(0, 8));
    }
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(full).length / 10);
    const first = await bindings.list_pipelines({ limit: 2, statusOnly: true, includeClosed: true });
    expect(first).not.toHaveProperty("readMore");
    expect(first.pipelines).toHaveLength(2);
    expect((first.pipelines as Array<Record<string, unknown>>)[0]).not.toHaveProperty("stages");
    const next = await bindings.list_pipelines({ limit: 2, statusOnly: true, includeClosed: true, cursor: first.nextCursor });
    expect((next.pipelines as Array<{ id: string }>)[0]!.id).not.toBe((first.pipelines as Array<{ id: string }>)[0]!.id);
    const hints = await bindings.list_pipelines({ limit: 2, includeHints: true });
    expect(hints.readMore).toBeString();
    // Change just the filter to reach the scope check with a valid query.
    const reset = await bindings.list_pipelines({ limit: 2, statusOnly: true, includeClosed: false, cursor: first.nextCursor });
    expect(reset.cursorReset).toBe(true);
  } finally { await mcp.close(); }
});

test("routine actions omit unchanged delivery and digests; graph edits and full answers retain them", async () => {
  const lane = pipelineCorpus(2, 6)[1]!;
  lane.delivery = { target: { repository: "fixture", branch: "refs/heads/fixture", remote: "origin" }, disposition: "owner", ownerId: lane.id, epoch: 1, active: true, publish: "enabled", journal: [] } as Pipeline["delivery"];
  const domain = { ...productionDomainDependencies, readPipelineRecord: () => lane,
    callerAttribution: () => ({ kind: "agent" as const, conversationId: "conversation_fixture", role: "builder" }),
    patchPipeline: async () => ({ pipeline: lane }) };
  const bindings = viewerMcpBindings(undefined, undefined, domain);
  const args = { clientRequestId: "action", pipelineId: lane.id, action: "pause" };
  const ack = await bindings.pipeline_action(args);
  for (const field of ["delivery", "stageDigests", "graphDigest", "readMore"]) expect(ack).not.toHaveProperty(field);
  expect(ack).toHaveProperty("revision");
  const full = await bindings.pipeline_action({ ...args, full: true });
  expect(full).toHaveProperty("delivery");
  expect(full).toHaveProperty("stageDigests");
  const edit = await bindings.pipeline_action({ ...args, action: "override-stage" });
  expect(edit).toHaveProperty("graphDigest");
  const takeover = await bindings.pipeline_action({ ...args, action: "takeover" });
  expect(takeover).toHaveProperty("delivery");
});

test("resources hands its one-second budget to the reader and reports a first collection as pending", async () => {
  const waits: Array<{ fresh: boolean; waitMs: number | undefined }> = [];
  const diagnostic = { fresh: false, durationMs: 750, phases: {}, generation: 1, startedAt: "2026-10-01T00:00:00Z", completedAt: "2026-10-01T00:00:01Z", collectorId: "fixture", cache: { status: "miss" } };
  const bindings = viewerMcpBindings(undefined, undefined, {
    readResourcesWithDiagnostic: async (fresh: boolean, options: { waitMs?: number } = {}) => {
      waits.push({ fresh, waitMs: options.waitMs });
      return fresh
        ? { payload: { system: null, sessions: [], sessionsCapturedAt: "2026-10-01T00:00:01Z", sessionsStale: false }, diagnostic: { ...diagnostic, fresh: true, status: "complete" } }
        : { payload: { system: null, sessions: [], sessionsCapturedAt: null, sessionsStale: true }, diagnostic: { ...diagnostic, status: "pending" } };
    },
  } as never);

  const pending = await bindings.resources({}) as { sessionSummary: { count: number }; freshness: Record<string, unknown> };
  expect(pending.sessionSummary.count).toBe(0);
  expect(pending.freshness).toMatchObject({ pending: true, reason: "collecting", cache: "miss", sessionsStale: true, sessionsCapturedAt: null, refreshSucceeded: null });
  const fresh = await bindings.resources({ fresh: true }) as { freshness: Record<string, unknown> };
  expect(fresh.freshness).not.toHaveProperty("pending");
  expect(fresh.freshness).toMatchObject({ reason: null, refreshSucceeded: true });
  expect(waits.map((wait) => wait.waitMs)).toEqual([750, 750]);
  expect(waits[0]!.waitMs).toBeLessThan(1_000);
});

test("agent_activity with no completed catalog names the hosted conversations and says the catalog is pending", async () => {
  const now = Date.now();
  const hosted = Array.from({ length: 3 }, (_, i) => `/fixtures/hosted-${i}.jsonl`);
  const entries = Object.fromEntries(hosted.map((artifactPath, i) => [`entry-${i}`, {
    key: { engine: "codex", accountId: null, sessionId: `session-${i}` }, artifactPath,
    status: "live", host: null, accountId: null,
    structuredHost: { process: { pid: 1000 + i, startIdentity: `identity-${i}` } },
    updatedAt: new Date(now).toISOString(),
  }]));
  const budgets: Array<number | undefined> = [];
  const bindings = viewerMcpBindings(undefined, undefined, {
    livenessSources: (catalog: { catalogBudgetMs?: number } = {}) => {
      budgets.push(catalog.catalogBudgetMs);
      return {
        now: () => now,
        probe: { now: () => now, pidAlive: () => true, processIdentity: (pid: number) => `identity-${pid - 1000}` },
        registrySnapshot: () => ({ entries, conversations: {} }), pipelines: () => [],
        /* What the selection answers once its budget is spent with nothing completed. */
        selectInventory: async () => ({ entries: [], matched: 0, scanned: 0, hostedSeen: new Set<string>(), generation: null, cacheStatus: "pending", freshScan: false, selectionMs: 700 }),
        describeTranscript: async (pathname: string) => ({ path: pathname, project: "activity-board", title: pathname.slice(pathname.lastIndexOf("/") + 1), engine: "codex", mtimeMs: now, conversationId: `conversation-${pathname.slice(pathname.lastIndexOf("/") + 1)}`, activity: "live", activityReason: null }),
        transcriptEvidence: async () => ({ turn: "idle", lastRecordTs: now, providerProgressAt: null }),
      };
    }, refreshLifecycleJournal: () => ({ appended: 0 }),
  } as never);

  const compact = await bindings.agent_activity({ clientRequestId: "pending-compact" });
  expect(compact).toMatchObject({ catalog: "pending", count: 3 });
  const full = await bindings.agent_activity({ clientRequestId: "pending-full", full: true });
  expect(full).toMatchObject({ catalog: "pending", selection: { cacheStatus: "pending", generation: null, scanned: 0, recovered: 3 } });
  expect(budgets).toEqual([650, 650]);
});

/** A catalog row as a completed generation publishes it. */
const catalogRow = (pathname: string, mtime: number) => ({
  path: pathname, project: "activity-board", title: path.basename(pathname), engine: "codex", kind: "session", root: "codex",
  name: path.basename(pathname), fmt: "jsonl", parent: null, mtime, size: 1024, activity: "live", proc: null, pid: null,
  conversationId: `conversation-${path.basename(pathname)}`,
});

/** One live structured host per transcript, verified by the probe below. */
function hostedRegistry(paths: string[], now: number) {
  return {
    entries: Object.fromEntries(paths.map((artifactPath, i) => [`entry-${i}`, {
      key: { engine: "codex", accountId: null, sessionId: `session-${i}` }, artifactPath,
      status: "live", host: null, accountId: null,
      structuredHost: { process: { pid: 1000 + i, startIdentity: `identity-${i}` } },
      updatedAt: new Date(now).toISOString(),
    }])),
    conversations: {},
  };
}
const hostedProbe = (now: number) => ({ now: () => now, pidAlive: () => true, processIdentity: (pid: number) => `identity-${pid - 1000}` });

/** A scan the test completes by hand, recording every subscriber's signal. */
function heldScan(files: () => unknown[]) {
  const signals: AbortSignal[] = [];
  let done = false;
  const waiting: Array<() => void> = [];
  const read = ({ signal }: { signal?: AbortSignal | null } = {}) => new Promise((resolve, reject) => {
    const answer = () => resolve({ snapshot: { files: files(), projectCatalog: [], complete: true }, generation: 2, targetGeneration: 2, cacheStatus: "hit", requestCount: 1, cloneDurationMs: 0 });
    if (done) return answer();
    if (signal) {
      signals.push(signal);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }
    waiting.push(answer);
  });
  return { read, signals, complete: () => { done = true; for (const answer of waiting.splice(0)) answer(); } };
}

test("agent_activity says the catalog is stale in every projection until the scan completes", async () => {
  const { completedGenerationSelection } = await import("@/lib/lifecycle/inventorySelection");
  const now = Date.now();
  const older = catalogRow("/fixtures/stale/old.jsonl", now / 1000 - 60);
  const newer = catalogRow("/fixtures/stale/new.jsonl", now / 1000);
  const scan = heldScan(() => [newer, older]);
  const bindings = viewerMcpBindings(undefined, undefined, {
    livenessSources: () => ({
      now: () => now, probe: hostedProbe(now), registrySnapshot: () => ({ entries: {}, conversations: {} }), pipelines: () => [],
      selectInventory: (request: never, options: { signal?: AbortSignal | null } = {}) => completedGenerationSelection(request, {
        completedFileScan: scan.read as never, signal: options.signal ?? null, budgetMs: 20, lastCompletedFiles: () => [older] as never,
      }),
      describeTranscript: async () => null,
      transcriptEvidence: async () => ({ turn: "idle", lastRecordTs: now, providerProgressAt: null }),
    }), refreshLifecycleJournal: () => ({ appended: 0 }),
  } as never);
  const titles = (answer: unknown) => (answer as { conversations: Array<{ title: string }> }).conversations.map((row) => row.title);

  for (const args of [{}, { compact: true }, { full: true }]) {
    const answer = await bindings.agent_activity({ clientRequestId: `stale-${JSON.stringify(args)}`, ...args });
    expect(answer).toMatchObject({ catalog: "stale", count: 1 });
    expect(titles(answer)).toEqual(["old.jsonl"]);
  }

  scan.complete();
  for (const args of [{}, { compact: true }, { full: true }]) {
    const answer = await bindings.agent_activity({ clientRequestId: `fresh-${JSON.stringify(args)}`, ...args });
    expect(answer).not.toHaveProperty("catalog");
    expect(titles(answer)).toEqual(["new.jsonl", "old.jsonl"]);
  }
});

test("a cold agent_activity over slow hosted tails answers inside a second and the next call carries the evidence", async () => {
  const { completedGenerationSelection } = await import("@/lib/lifecycle/inventorySelection");
  const now = Date.now();
  const hosted = Array.from({ length: 6 }, (_, i) => `/fixtures/slow-tail/hosted-${i}.jsonl`);
  const scan = heldScan(() => hosted.map((pathname) => catalogRow(pathname, now / 1000)));
  let tailReads = 0;
  const bindings = viewerMcpBindings(undefined, undefined, {
    livenessSources: (catalog: { catalogBudgetMs?: number } = {}) => ({
      now: () => now, probe: hostedProbe(now), registrySnapshot: () => hostedRegistry(hosted, now), pipelines: () => [],
      selectInventory: (request: never, options: { signal?: AbortSignal | null } = {}) => completedGenerationSelection(request, {
        completedFileScan: scan.read as never, signal: options.signal ?? null, budgetMs: catalog.catalogBudgetMs, lastCompletedFiles: () => null,
      }),
      describeTranscript: async (pathname: string) => ({ path: pathname, project: "activity-board", title: path.basename(pathname), engine: "codex", mtimeMs: now, sizeBytes: 1024, conversationId: `conversation-${path.basename(pathname)}`, activity: "live", activityReason: null }),
      transcriptIdentity: async () => "unchanged",
      transcriptEvidence: async () => {
        tailReads += 1;
        await new Promise((resolve) => setTimeout(resolve, 1_100));
        return { turn: "busy", lastRecordTs: now, providerProgressAt: null };
      },
    }), refreshLifecycleJournal: () => ({ appended: 0 }),
  } as never);

  // Live host reads keep the 800 ms answer budget even with full evidence.
  const startedAt = performance.now();
  const first = await bindings.agent_activity({ clientRequestId: "slow-tail-first", full: true, liveOnly: true }) as { conversations: Array<{ evidenceSource: string; transcriptPath: string }> };
  expect(performance.now() - startedAt).toBeLessThan(1_000);
  /* Every hosted row is there; none of them claims a tail it has not read. */
  expect(first).toMatchObject({ catalog: "pending", count: 6, evidence: "pending", unverifiedCount: 6, selection: { recovered: 6, hydrated: 0, projected: 6, budget: "deadline" } });
  expect(first.conversations.map((row) => row.transcriptPath).sort()).toEqual(hosted);
  expect(first.conversations.every((row) => row.evidenceSource === "projection")).toBe(true);
  const compactStartedAt = performance.now();
  const compact = await bindings.agent_activity({ clientRequestId: "slow-tail-compact" });
  expect(performance.now() - compactStartedAt).toBeLessThan(1_000);
  expect(compact).toMatchObject({ catalog: "pending", count: 6 });

  /* The reads an answer leaves behind finish and a later call takes them, four
     tails at a time; every answer in between keeps all six rows. */
  scan.complete();
  let settled = compact as { conversations: Array<{ evidenceSource?: string; turnState: string }> };
  for (let call = 0; call < 6 && (call === 0 || (settled as { evidence?: string }).evidence !== undefined); call += 1) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const callStartedAt = performance.now();
    settled = await bindings.agent_activity({ clientRequestId: `slow-tail-follow-${call}`, full: true, liveOnly: true }) as typeof settled;
    expect(performance.now() - callStartedAt).toBeLessThan(1_000);
    expect(settled).toMatchObject({ count: 6 });
    expect(settled).not.toHaveProperty("catalog");
  }
  expect(settled).not.toHaveProperty("evidence");
  expect(settled).toMatchObject({ count: 6, selection: { hydrated: 6, projected: 0, budget: "complete" } });
  expect(settled.conversations.every((row) => row.evidenceSource === "transcript" && row.turnState === "busy")).toBe(true);
  /* An unchanged file is read once however many calls ask about it. */
  expect(tailReads).toBe(6);
}, 30_000);

test("a tail read left behind is not evidence once the transcript has changed", async () => {
  const now = Date.now();
  const transcript = path.join(sandbox, "carried-append.jsonl");
  fs.writeFileSync(transcript, "{\"type\":\"task_complete\"}\n");
  /* The catalog row keeps its generation's mtime and size through the append. */
  const row = { ...catalogRow(transcript, now / 1000), size: fs.statSync(transcript).size };
  let tailReads = 0;
  let turn: "idle" | "busy" = "idle";
  let tailMs = 1_100;
  const bindings = viewerMcpBindings(undefined, undefined, {
    livenessSources: () => ({
      now: () => now, probe: hostedProbe(now), registrySnapshot: () => hostedRegistry([transcript], now), pipelines: () => [],
      selectInventory: async () => ({ entries: [row], matched: 1, scanned: 1, hostedSeen: new Set([transcript]), generation: 1, cacheStatus: "hit", freshScan: false, selectionMs: 0 }),
      describeTranscript: async () => null,
      transcriptEvidence: async () => {
        tailReads += 1;
        const seen = turn;
        await new Promise((resolve) => setTimeout(resolve, tailMs));
        return { turn: seen, lastRecordTs: now, providerProgressAt: null };
      },
    }), refreshLifecycleJournal: () => ({ appended: 0 }),
  } as never);
  const read = (key: string) => bindings.agent_activity({ clientRequestId: key, full: true, liveOnly: true }) as Promise<{ evidence?: string; conversations: Array<{ turnState: string; evidenceSource: string }> }>;

  expect(await read("append-first")).toMatchObject({ evidence: "pending", unverifiedCount: 1 });
  await new Promise((resolve) => setTimeout(resolve, 400));
  fs.appendFileSync(transcript, "{\"type\":\"task_started\"}\n");
  turn = "busy";
  tailMs = 0;
  const second = await read("append-second");
  expect(second).not.toHaveProperty("evidence");
  expect(second.conversations).toMatchObject([{ turnState: "busy", evidenceSource: "transcript" }]);
  expect(tailReads).toBe(2);
}, 15_000);

test("repeated agent_activity calls over slow tails reach every row and read each tail once", async () => {
  const now = Date.now();
  const rows = Array.from({ length: 24 }, (_, i) => catalogRow(`/fixtures/progress/row-${String(i).padStart(2, "0")}.jsonl`, now / 1000 - i));
  const reads = new Map<string, number>();
  const bindings = viewerMcpBindings(undefined, undefined, {
    livenessSources: () => ({
      now: () => now, probe: hostedProbe(now), registrySnapshot: () => ({ entries: {}, conversations: {} }), pipelines: () => [],
      selectInventory: async () => ({ entries: rows, matched: rows.length, scanned: rows.length, hostedSeen: new Set<string>(), generation: 1, cacheStatus: "hit", freshScan: false, selectionMs: 0 }),
      describeTranscript: async () => null,
      transcriptIdentity: async () => "unchanged",
      transcriptEvidence: async (_engine: string, pathname: string) => {
        reads.set(pathname, (reads.get(pathname) ?? 0) + 1);
        await new Promise((resolve) => setTimeout(resolve, 1_100));
        return { turn: "idle", lastRecordTs: now, providerProgressAt: null };
      },
    }), refreshLifecycleJournal: () => ({ appended: 0 }),
  } as never);

  // The compact inventory has an 800 ms budget. A full inventory can take eight seconds.
  type Answer = { evidence?: string; unverifiedCount?: number; count: number; conversations: Array<{ verified: boolean }> };
  let answer: Answer = { evidence: "pending", count: 0, conversations: [] };
  let verified = 0;
  for (let call = 0; call < 40 && answer.evidence !== undefined; call += 1) {
    const startedAt = performance.now();
    answer = await bindings.agent_activity({ clientRequestId: `progress-${call}`, limit: 24 }) as Answer;
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(answer.count).toBe(24);
    /* Every answer names the rest as pending, and no call loses ground. */
    const read = answer.conversations.filter((row) => row.verified).length;
    expect(read + (answer.unverifiedCount ?? 0)).toBe(24);
    expect(read).toBeGreaterThanOrEqual(verified);
    verified = read;
  }
  expect(answer).not.toHaveProperty("evidence");
  expect(verified).toBe(24);
  const full = await bindings.agent_activity({ clientRequestId: "progress-full", limit: 24, full: true });
  expect(full).toMatchObject({ selection: { hydrated: 24, projected: 0, budget: "complete" } });
  expect([...reads.values()]).toEqual(Array.from({ length: 24 }, () => 1));
}, 60_000);

test("a targeted agent_activity with a slow description answers inside its budget and the next call returns that transcript", async () => {
  const now = Date.now();
  const byPath = "/fixtures/targeted/by-path.jsonl";
  const byConversation = "/fixtures/targeted/by-conversation.jsonl";
  let describes = 0;
  let catalogReads = 0;
  const observer = await createLoopProgressObserver();
  await observer.arm();
  const caller = new AbortController();
  let abortTicks: number | null = null;
  let releaseCancellationDescription!: () => void;
  const bindings = viewerMcpBindings(undefined, undefined, {
    livenessSources: () => ({
      now: () => now, probe: hostedProbe(now), pipelines: () => [],
      registrySnapshot: () => ({ entries: {}, conversations: { conversation_targeted: { id: "conversation_targeted", generations: [{ path: byConversation }] } } }),
      selectInventory: async () => { catalogReads += 1; return { entries: [], matched: 0, scanned: 0, hostedSeen: new Set<string>(), generation: 1, cacheStatus: "hit", freshScan: false, selectionMs: 0 }; },
      describeTranscript: async (pathname: string) => {
        describes += 1;
        if (pathname === "/fixtures/targeted/cancelled.jsonl") {
          abortTicks = observer.abort(caller);
          await new Promise<void>(resolve => { releaseCancellationDescription = resolve; });
        } else {
          await new Promise((resolve) => setTimeout(resolve, 1_100));
        }
        return { path: pathname, project: "activity-board", title: path.basename(pathname), engine: "codex", mtimeMs: now, sizeBytes: 1024, conversationId: null, activity: null, activityReason: null };
      },
      transcriptEvidence: async () => ({ turn: "idle", lastRecordTs: now, providerProgressAt: null }),
    }), refreshLifecycleJournal: () => ({ appended: 0 }),
  } as never);

  for (const [target, transcriptPath] of [[{ transcriptPath: byPath }, byPath], [{ conversationId: "conversation_targeted" }, byConversation]] as const) {
    const startedAt = performance.now();
    const first = await bindings.agent_activity({ clientRequestId: `targeted-first-${transcriptPath}`, full: true, ...target });
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(first).toMatchObject({ count: 0, evidence: "pending", unverifiedCount: 0, undescribedTargetCount: 1, selection: { scope: "targeted", recoveryPending: 1 } });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const followUpStartedAt = performance.now();
    const followUp = await bindings.agent_activity({ clientRequestId: `targeted-follow-${transcriptPath}`, full: true, ...target }) as { conversations: Array<{ transcriptPath: string; evidenceSource: string }> };
    expect(performance.now() - followUpStartedAt).toBeLessThan(1_000);
    expect(followUp).not.toHaveProperty("evidence");
    expect(followUp).toMatchObject({ count: 1, selection: { scope: "targeted", recoveryPending: 0 } });
    expect(followUp.conversations).toMatchObject([{ transcriptPath, evidenceSource: "transcript" }]);
  }
  expect(describes).toBe(2);
  expect(catalogReads).toBe(0);

  const cancelled = bindings.agent_activity({ clientRequestId: "targeted-cancel", transcriptPath: "/fixtures/targeted/cancelled.jsonl" }, { signal: caller.signal });
  try {
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect(abortTicks, "the slow description must reach cancellation").not.toBeNull();
    expect(abortTicks, "abort dispatch must return before an independent loop timer fires").toBeLessThanOrEqual(1);
  } finally {
    await observer.close();
    releaseCancellationDescription();
  }
}, 30_000);

test("cancelling agent_activity after its catalog budget releases the scan it was waiting on", async () => {
  const { completedGenerationSelection } = await import("@/lib/lifecycle/inventorySelection");
  const now = Date.now();
  const hosted = ["/fixtures/cancel/hosted.jsonl"];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  const scans: Array<ReturnType<typeof heldScan>> = [];
  const observer = await createLoopProgressObserver();
  await observer.arm();
  const caller = new AbortController();
  let abortTicks: number | null = null;
  const releaseTailRead: { current: (() => void) | null } = { current: null };
  const bindings = viewerMcpBindings(undefined, undefined, {
    livenessSources: (catalog: { catalogBudgetMs?: number } = {}) => ({
      now: () => now, probe: hostedProbe(now), registrySnapshot: () => hostedRegistry(hosted, now), pipelines: () => [],
      selectInventory: (request: never, options: { signal?: AbortSignal | null } = {}) => completedGenerationSelection(request, {
        completedFileScan: scans.at(-1)!.read as never, signal: options.signal ?? null, budgetMs: Math.min(50, catalog.catalogBudgetMs ?? 50), lastCompletedFiles: () => null,
      }),
      describeTranscript: async (pathname: string) => ({ path: pathname, project: "activity-board", title: "hosted", engine: "codex", mtimeMs: now, sizeBytes: 1024, conversationId: "conversation-cancel", activity: "live", activityReason: null }),
      transcriptEvidence: () => new Promise((resolve) => {
        abortTicks ??= observer.abort(caller);
        releaseTailRead.current = () => resolve({ turn: "idle", lastRecordTs: now, providerProgressAt: null });
      }),
    }), refreshLifecycleJournal: () => ({ appended: 0 }),
  } as never);

  try {
    scans.push(heldScan(() => []));
    const cancelled = bindings.agent_activity({ clientRequestId: "cancel-after-budget" }, { signal: caller.signal });
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect(abortTicks, "the catalog-budget tail read must reach cancellation").not.toBeNull();
    expect(abortTicks, "abort dispatch must return before an independent loop timer fires").toBeLessThanOrEqual(1);
    expect(scans[0]!.signals).toHaveLength(1);
    expect(scans[0]!.signals[0]!.aborted).toBe(true);

    /* An ordinary pending answer keeps the scan, and the next call gets its generation. */
    scans.push(heldScan(() => [catalogRow(hosted[0]!, now / 1000)]));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const pending = await bindings.agent_activity({ clientRequestId: "pending-keeps-scan" });
    expect(pending).toMatchObject({ catalog: "pending", count: 1 });
    expect(scans[1]!.signals[0]!.aborted).toBe(false);
    scans[1]!.complete();
    const complete = await bindings.agent_activity({ clientRequestId: "generation-arrived" });
    expect(complete).not.toHaveProperty("catalog");
    expect(complete).toMatchObject({ count: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unhandled).toEqual([]);
  } finally {
    releaseTailRead.current?.();
    await observer.close();
    process.off("unhandledRejection", onUnhandled);
  }
}, 15_000);

test("resource summaries retain freshness and cleanup holds; full rows remain available", async () => {
  const sessions = [{ target: "fixture", panePid: 1, path: null, engine: "codex", title: "worker", project: "fixture", activity: null, lastActiveAt: null, cwd: null, rssBytes: 123, swapBytes: 45, procCount: 2 }];
  const tempSweep = { at: "2026-10-01T00:00:00Z", removed: 0, removedBytes: 0,
    kept: { young: 1, inUse: 1, worktree: 1, deferred: 1 },
    keptBytes: { young: 128 * 1024, inUse: 64 * 1024, worktree: 256 * 1024, deferred: 32 * 1024 }, heldCounts: { "git-checkout": 1 },
    heldBytes: { "git-checkout": 256 * 1024 }, errors: 0,
    summary: "1 temporary checkout held for inspection" };
  const bindings = viewerMcpBindings(undefined, undefined, { readResourcesWithDiagnostic: undefined,
    readResources: async () => ({ system: null, sessions, sessionsCapturedAt: "2026-10-01T00:00:00Z", sessionsStale: true, viewer: null, viewerUnavailable: "not-the-viewer", tempSweep }) } as never);
  const compact = await bindings.resources({});
  expect(compact).not.toHaveProperty("sessions");
  expect(compact).toMatchObject({ sessionSummary: { count: 1, rssBytes: 123, swapBytes: 45, procCount: 2 }, freshness: { sessionsStale: true }, viewerUnavailable: "not-the-viewer" });
  const full = await bindings.resources({ full: true });
  expect(full).toMatchObject({ sessions: [{ ...sessions[0], stale: true, capturedAt: "2026-10-01T00:00:00Z" }] });
  expect(compact.tempSweep).toEqual(tempSweep);
  expect(full.tempSweep).toEqual(tempSweep);
  expect((await bindings.resources({ compact: false })).sessions).toEqual(full.sessions);
  const task = { id: "fixture", project: "fixture", text: "Task", status: "inbox", createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z", placement: "unplaced", assignments: [] };
  expect(taskAcknowledgement(task as never, {}, ["status"])).not.toHaveProperty("readMore");
  expect(taskAcknowledgement(task as never, { includeHints: true }, ["status"])).toHaveProperty("readMore");
});

test("hint flags preserve task age for color, icon and priority edits at the MCP boundary", async () => {
  const mcp = await protocol(viewerMcpBindings());
  try {
    for (const [field, value] of [["color", "sky"], ["icon", "zap"], ["priority", "high"]]) {
      for (const includeHints of [undefined, false, true]) {
        const task = { id: "presentation-fixture", project: "fixture", text: "Task", status: "inbox", placement: "unplaced", assignments: [], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
        saveTasks([task] as never);
        const result = await mcp.client.callTool({ name: "update_task", arguments: {
          clientRequestId: `${field}-${includeHints}`, taskId: task.id, [field!]: value,
          ...(includeHints === undefined ? {} : { includeHints }),
        } });
        expect(result.isError).toBeUndefined();
        const payload = result.structuredContent as Record<string, unknown>;
        expect(payload.changedFields).toEqual([field]);
        const read = await viewerMcpBindings().get_task({ taskId: task.id });
        expect(read.task).toMatchObject({ [field!]: value, updatedAt: task.updatedAt });
        if (includeHints === true) expect(payload).toHaveProperty("readMore");
        else expect(payload).not.toHaveProperty("readMore");
      }
    }
  } finally { await mcp.close(); }
});

test("task notes round-trip through compact and full MCP paths without restoring default hints", async () => {
  const task = { id: "note-cost-fixture", project: "fixture", text: "Task", details: "Private working details", status: "inbox", placement: "unplaced", assignments: [], createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z" };
  saveTasks([task] as never);
  const bindings = viewerMcpBindings(undefined, undefined, {
    ...productionDomainDependencies,
    callerAttribution: () => ({ kind: "agent", conversationId: "conversation_fixture", role: "builder" }),
  } as never);
  const mcp = await protocol(bindings);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await mcp.client.callTool({ name, arguments: { taskId: task.id, ...args } });
    expect(result.structuredContent).toMatchObject({ ok: true });
    return result.structuredContent as Record<string, unknown>;
  };
  try {
    for (const [index, options] of [{}, { includeHints: true }, { full: true }, { compact: false }].entries()) {
      const text = `Waiting for review ${index}. `.padEnd(280, ".");
      const written = await call("update_task", { clientRequestId: `note-cost-${index}`, note: text, ...options });
      expect(written.changedFields).toContain("note");
      expect(written.task).toMatchObject({ note: { text, author: { kind: "agent", conversationId: "conversation_fixture" } } });
      if (index === 0) expect(written).not.toHaveProperty("readMore");
      else expect(written).toHaveProperty("readMore");
      if (index < 2) expect(written.task).not.toHaveProperty("details");
      else expect(written.task).toHaveProperty("details", task.details);
      const read = await call("get_task", {});
      expect(read.task).toMatchObject({ details: task.details, note: { text } });
      const compactRead = await call("get_task", { compact: true });
      expect(compactRead.task).toMatchObject({ note: { text } });
      expect(compactRead.task).not.toHaveProperty("details");
      const listed = await call("list_tasks", { project: "fixture", ...options });
      expect(listed.tasks).toEqual([expect.objectContaining({ note: expect.objectContaining({ text }) })]);
      const note = (read.task as { note: unknown }).note;
      expect(taskAcknowledgement({ ...task, note } as never, {}, []).omittedFieldCount)
        .toBe(taskAcknowledgement(task as never, {}, []).omittedFieldCount);
    }
    const cleared = await call("update_task", { clientRequestId: "note-cost-clear", note: null });
    expect(cleared.changes).toMatchObject({ note: null });
    expect(cleared.task).not.toHaveProperty("note");
    expect((await call("get_task", {})).task).not.toHaveProperty("note");
  } finally { await mcp.close(); }
});

test("create sources pin the authenticated generation and reject ambiguous or stale lineage", async () => {
  setSystemTime(new Date("2026-10-27T10:00:00Z"));
  let sequence = 0;
  const ids = spyOn(crypto, "randomUUID").mockImplementation(() => `fff${(++sequence).toString(16).padStart(5, "0")}-0000-4000-8000-000000000000`);
  const directory = path.join(sandbox, "creator-repo");
  fs.mkdirSync(directory);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_DATE: "2026-10-27T10:00:00Z", GIT_COMMITTER_DATE: "2026-10-27T10:00:00Z" } }).trim();
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture.invalid", "commit", "-q", "--allow-empty", "-m", "Fixture base");
  const store = agentRegistry();
  const begun = beginLegacySpawnFixture(store, { engine: "codex", cwd: directory, role: "builder", origin: { kind: "operator" } });
  if (begun.kind !== "created") throw new Error("fixture admission failed");
  const transcript = path.join(process.env.LLV_CODEX_HOME!, "sessions", "creator.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { id: "fixture-creator" } }) + "\n");
  const settled = store.settleSpawn(begun.receipt.launchId, { key: { engine: "codex", sessionId: "fixture-creator" }, artifactPath: transcript, cwd: directory, accountId: null, status: "live", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
  if (settled.kind !== "settled") throw new Error("fixture settlement failed");
  const cid = settled.conversation.id;
  const capability = store.rotateSpawnCapabilityForReceipt(begun.receipt.launchId);
  // The read-only registry can expose lazy proxies. Mutate a detached fixture snapshot.
  let snapshot = store.snapshot();
  const domain = { ...productionDomainDependencies, registrySnapshot: () => snapshot,
    attentionAuthority: () => ({ kind: "worker" as const, conversationId: cid, role: "builder" }),
    callerAttribution: () => ({ kind: "agent" as const, conversationId: cid, role: "builder" }) };
  const receipts = new SqliteMcpReceiptStore(path.join(sandbox, "create.sqlite"));
  const service = createMcpToolService(viewerMcpBindings(undefined, undefined, domain), receipts, undefined, { recovery: viewerMcpRecoverableTools(domain) });
  const args = { task: "Draft fixture", spec: "Verify admission", repoDir: directory, baseRef: git("rev-parse", "HEAD"), autoStart: false, stages: [{ id: "build", kind: "run", prompt: "Build fixture", next: null }] };
  try {
    const call = (clientRequestId: string, extra = {}) => runAsMcpHttpCaller({ capability }, () => service.callTool("create_pipeline", { ...args, clientRequestId, ...extra }));
    const created = await call("infer");
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.error);
    expect(loadPipelines().find(row => row.id === created.pipelineId)?.srcPath).toBe(transcript);
    expect((await call("infer")).replayed).toBe(true);
    expect((await call("explicit", { src: transcript })).ok).toBe(true);
    const original = structuredClone(snapshot);
    snapshot.conversations[cid]!.generations.push({ ...snapshot.conversations[cid]!.generations[0]!, id: "successor", path: path.join(path.dirname(transcript), "successor.jsonl") });
    const count = loadPipelines().length;
    expect((await call("stale")).ok).toBe(false);
    expect(loadPipelines()).toHaveLength(count);
    expect(await call("explicit-stale", { src: transcript })).toMatchObject({ ok: false, code: "caller_source_mismatch" });
    expect(loadPipelines()).toHaveLength(count);
    // An admitted result remains recoverable; it creates no stale lineage anew.
    expect(await call("explicit", { src: transcript, recoveryOnly: true })).toMatchObject({ ok: true, replayed: true });
    expect(loadPipelines()).toHaveLength(count);
    snapshot = structuredClone(original);
    snapshot.receipts.duplicate = { ...snapshot.receipts[begun.receipt.launchId]!, launchId: "duplicate" };
    expect((await call("ambiguous")).ok).toBe(false);
    expect(await call("explicit-ambiguous", { src: transcript })).toMatchObject({ ok: false, code: "caller_source_unavailable" });
    snapshot = structuredClone(original);
    snapshot.receipts[begun.receipt.launchId]!.artifactPath = path.join(path.dirname(transcript), "foreign.jsonl");
    expect((await call("foreign")).ok).toBe(false);
    const production = createMcpToolService(viewerMcpBindings(), receipts, undefined, {
      recovery: viewerMcpRecoverableTools(),
    });
    const native = await runAsMcpHttpCaller({ capability }, () => production.callTool("create_pipeline", { ...args, clientRequestId: "production-infer" }));
    if (!native.ok) throw new Error(JSON.stringify({ code: native.code, error: native.error, details: native.details }));
    expect(native.ok).toBe(true);
    expect(loadPipelines().find(row => row.id === native.pipelineId)?.srcPath).toBe(transcript);
    const admittedCount = loadPipelines().length;
    const refused = await runAsMcpHttpCaller({ capability: "invalid-capability" }, () => production.callTool("create_pipeline", { ...args, clientRequestId: "production-invalid" }));
    expect(refused).toMatchObject({ ok: false, code: "caller_unidentified" });
    expect(loadPipelines()).toHaveLength(admittedCount);
  } finally { receipts.close(); ids.mockRestore(); setSystemTime(); }
});
