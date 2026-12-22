import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* Counts of registry rows the main loop reads over a registry the size of the
   one the loop-gap readings of 2026-12-22 came from. Counts, not timings: a
   whole-history walk is 28 400 rows here whatever machine runs it. */
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "registry-busy-reads-"));
const ambientState = process.env.LLV_STATE_DIR;
const ambientStructured = process.env.LLV_STRUCTURED_HOSTS;
process.env.LLV_STATE_DIR = path.join(directory, "state");
process.env.LLV_STRUCTURED_HOSTS = "0";
fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true, mode: 0o700 });

const { AgentRegistry, setAgentRegistryForTests } = await import("./registry");
const { buildRegistryPerformanceDataset, REGISTRY_BUSY_SHAPE } = await import("./registryPerformanceDataset");
const { SqliteAgentRegistryStore } = await import("./sqliteRegistryStore");
const { normalizeRegistry } = await import("./registry");
const { beginLegacySpawnFixture } = await import("./registryTestFixtures");
const { readAttribution } = await import("@/lib/readAttribution");
const { captureProcessIdentity } = await import("@/lib/processIdentity");
const { stopPipelineStageAgent } = await import("@/lib/pipelines/engine");
const { tickPipelinesController } = await import("@/lib/pipelines/controllerPass");
const { settlePipelineStopReadLanes } = await import("@/lib/pipelines/controllerStopRead");
const { registerPipelineTick } = await import("@/lib/pipelines/controllerSignal");
const { archiveSettledPipelines, loadPipelines, pipelineIdentity, savePipelines } = await import("@/lib/pipelines/store");
type Pipeline = import("@/lib/pipelines/types").Pipeline;
type PipelinePorts = import("@/lib/pipelines/engine").PipelinePorts;

registerPipelineTick(async () => {});

/** Closed pipelines the board behind those readings retained. */
const ARCHIVED_PIPELINES = 5_800;
const reads = new Map<string, number>();
const parses = new Map<string, number>();
const tally = (counts: Map<string, number>) => (collection: string, count: number) => {
  counts.set(collection, (counts.get(collection) ?? 0) + count);
};
const clearCounts = () => { reads.clear(); parses.clear(); };
const children: ChildProcess[] = [];
let registry: InstanceType<typeof AgentRegistry>;

beforeAll(() => {
  buildRegistryPerformanceDataset(path.join(directory, "registry"), REGISTRY_BUSY_SHAPE);
  registry = new AgentRegistry(path.join(directory, "registry", "agent-registry.json"), undefined, undefined, {
    sqliteMode: "sqlite",
    onSqliteRowPayloadRead: tally(reads),
    onSqliteRowPayloadParse: tally(parses),
  });
  setAgentRegistryForTests(registry);
  registry.readOnlySnapshot();
}, 240_000);

afterAll(() => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  setAgentRegistryForTests(null);
  registry?.close();
  if (ambientState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = ambientState;
  if (ambientStructured === undefined) delete process.env.LLV_STRUCTURED_HOSTS; else process.env.LLV_STRUCTURED_HOSTS = ambientStructured;
  fs.rmSync(directory, { recursive: true, force: true });
});

test("the dataset has the retained rows the readings found", () => {
  const file = registry.readOnlySnapshot();
  expect(Object.keys(file.deliveryOperationOwners).length).toBeGreaterThanOrEqual(78_000);
  expect(Object.keys(file.conversations).length).toBeGreaterThanOrEqual(28_000);
});

/** Rows of the delivery owners any statement returned since the last clear,
    keys alone included: a walk of the keys holds the loop like one of the rows. */
const ownerRowsRead = () => readAttribution.snapshot(Number.MAX_SAFE_INTEGER).top
  .filter(read => read.reader.startsWith("registry.deliveryOperationOwners.")).reduce((sum, read) => sum + read.calls, 0);

test("a delivery write is followed by a view refresh that reads the owners it changed", () => {
  const peer = new SqliteAgentRegistryStore(path.join(directory, "registry", "agent-registry.sqlite"), {
    initialSnapshot: () => { throw new Error("dataset is already imported"); }, normalize: normalizeRegistry,
  });
  try {
    const before = registry.readOnlySnapshot();
    const template = Object.values(before.heldDeliveries).find(delivery => delivery.state === "held")!;
    const operationId = template.command.operationId;
    const total = Object.keys(before.deliveryOperationOwners).length;
    // `change` answers how many registry rows it changed.
    const refresh = (change: () => number) => {
      const changed = change();
      clearCounts();
      readAttribution.clear();
      const view = registry.readOnlySnapshot();
      const rows = ownerRowsRead();
      console.info("view refresh owner reads", JSON.stringify({ changed, rows, payloads: reads.get("deliveryOperationOwners") ?? 0 }));
      expect(rows).toBeLessThanOrEqual(4 * changed);
      expect(reads.get("deliveryOperationOwners") ?? 0).toBeLessThanOrEqual(changed);
      return view;
    };
    // One owner settles, as every delivery does.
    const settled = refresh(() => {
      peer.mutate(file => { file.deliveryOperationOwners[operationId]!.terminalReason = "settled by the fixture"; }, false);
      return 1;
    });
    expect(settled.deliveryOperationOwners[operationId]!.terminalReason).toBe("settled by the fixture");
    expect(Object.keys(settled.deliveryOperationOwners)).toHaveLength(total);
    // One send is accepted: a new delivery and its new owner.
    const accepted = refresh(() => {
      peer.mutate(file => {
        const command = { ...template.command, operationId: "busy-operation" };
        file.heldDeliveries["busy-delivery"] = { ...template, id: "busy-delivery", command };
        file.deliveryOperationOwners["busy-operation"] = {
          ...before.deliveryOperationOwners[operationId]!, deliveryId: "busy-delivery", command,
        };
      }, false);
      return 2;
    });
    const keys = Object.keys(accepted.deliveryOperationOwners);
    expect(keys).toHaveLength(total + 1);
    expect(keys.at(-1)).toBe("busy-operation");
    expect(accepted.deliveryOperationOwners["busy-operation"]!.deliveryId).toBe("busy-delivery");
    // The hygiene pass archives a page of rows.
    const archived = refresh(() => {
      const moved = peer.archiveInactive(8);
      expect(moved).toBeGreaterThan(0);
      return moved;
    });
    expect(Object.keys(archived.deliveryOperationOwners)).toHaveLength(total + 1);
  } finally { peer.close(); }
});

/** A structured launch whose spawner let go of it before a host started. */
function structuredLaunch() {
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex", cwd: "/repo", transport: "structured", launchProfile: { title: "Busy registry fixture" },
  });
  if (begun.kind !== "created") throw new Error("fixture launch was not created");
  registry.releaseStructuredSpawnAdmissionOwner(begun.receipt.launchId, begun.receipt.admissionOwner!);
  return begun.receipt;
}
const settledEntry = (sessionId: string, artifactPath: string) => ({
  key: { engine: "codex" as const, sessionId }, artifactPath, cwd: "/repo", accountId: null,
  status: "dead" as const, host: null, claimEpoch: 1, claimOwner: null, pendingAction: null,
});
const transcript = (sessionId: string) => `/sessions/rollout-2026-12-22T00-00-00-${sessionId}.jsonl`;

test("a write that claims one transcript reads the conversations that hold it", () => {
  const write = <T>(name: string, change: () => T): T => {
    registry.readOnlySnapshot();
    clearCounts();
    const result = change();
    console.info("registry write reads", name, JSON.stringify(Object.fromEntries(reads)));
    for (const collection of ["conversations", "heldDeliveries", "deliveryOperationOwners", "entries", "receipts"]) {
      expect(reads.get(collection) ?? 0).toBeLessThanOrEqual(12);
      expect(parses.get(collection) ?? 0).toBeLessThanOrEqual(12);
    }
    return result;
  };
  // A launch settles on a transcript nobody holds.
  const fresh = registry.beginSpawn("codex", "/repo", { title: "Busy registry fixture" });
  const freshSession = crypto.randomUUID();
  expect(write("launch settlement", () => registry.settleSpawn(fresh.launchId, settledEntry(freshSession, transcript(freshSession)))).kind).toBe("settled");
  // The scanner allocated a conversation to the transcript first; the launch adopts it.
  const adopted = registry.beginSpawn("codex", "/repo", { title: "Busy registry fixture" });
  const adoptedSession = crypto.randomUUID();
  const provisional = write("scanner allocation", () => registry.ensureConversation("codex", transcript(adoptedSession), null));
  expect(provisional.id).not.toBe(adopted.conversationId);
  expect(write("launch adoption", () => registry.settleSpawn(adopted.launchId, settledEntry(adoptedSession, transcript(adoptedSession)))).kind).toBe("settled");
  expect(registry.conversationForPath(transcript(adoptedSession))?.id).toBe(adopted.conversationId);
  expect(registry.canonicalConversationId(provisional.id)).toBe(adopted.conversationId);
  // An archived conversation answers for its own transcript.
  const archived = Object.values(registry.readOnlySnapshot().conversations)[100]!;
  expect(write("archived transcript", () => registry.ensureConversation("codex", archived.generations[0]!.path, null)).id).toBe(archived.id);
  // A stage launch that never started ends on its own rows' evidence.
  const unstarted = structuredLaunch();
  expect(write("unstarted launch", () =>
    registry.failNeverStartedStageSpawnNow(unstarted.launchId, unstarted.conversationId, "the host never started"))).toBe(true);
});

/** A finished launch whose engine outlived its host's stream: the row is
    terminal, the recorded process runs. The pass ends it by that identity. */
function orphanedLaunch() {
  const child = spawn("sleep", ["300"], { stdio: "ignore" });
  children.push(child);
  const identity = captureProcessIdentity(child.pid!);
  const launch = registry.beginSpawn("codex", "/repo", { title: "Busy registry fixture" });
  const sessionId = crypto.randomUUID();
  const artifactPath = transcript(sessionId);
  expect(registry.settleSpawn(launch.launchId, {
    ...settledEntry(sessionId, artifactPath),
    structuredHost: { kind: "codex-app-server", process: identity, endpoint: "stdio:fixture", eventCursor: 0,
      protocolVersion: null, writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
  }).kind).toBe("settled");
  return { child, launchId: launch.launchId, conversationId: launch.conversationId, artifactPath };
}

const AT = "2026-12-22T00:00:00.000Z";
const ROLE = { roleId: null, engine: "codex", model: "gpt-5.6-sol", effort: null, access: "read-write", promptScaffold: null } as const;
function lane(id: string, state: Pipeline["state"], launch?: ReturnType<typeof orphanedLaunch>): Pipeline {
  return {
    id, task: "Busy registry", taskIds: [], project: "fixture", repoDir: "/repo", ...pipelineIdentity(id, "Busy registry", "/repo"),
    baseBranch: "main", baseRef: "4".repeat(40), lastPassedCommit: "4".repeat(40), publishedCommit: null,
    stages: [{ id: "build", kind: "run", prompt: "{{task}}", next: null, onFail: null, effectiveRole: { ...ROLE } }],
    runs: [{ stageId: "build", attempts: launch ? [{
      n: 1, state: "passed", effectiveRole: { ...ROLE }, launchId: launch.launchId, conversationId: launch.conversationId,
      sessionId: null, agentPath: launch.artifactPath, paneId: null, flowId: null, startedAt: AT, completedAt: AT,
      input: null, activatedBy: null, output: "done", verdict: { status: "pass" }, error: null,
    }] : [] }],
    cursor: null, state, pausedState: null, stateDetail: null, srcPath: null, srcConversationId: null,
    createdAt: AT, closedAt: AT, hiddenAt: null,
    ...(launch ? {} : { terminalReap: { rounds: 1, stopped: 0, lastAt: AT, settledAt: AT, settledAttempts: [] } }),
  };
}

test("a controller pass reads registry rows for the open lanes it handles, each at most once", async () => {
  savePipelines(Array.from({ length: ARCHIVED_PIPELINES }, (_, index) => lane(`archived-${index}`, "closed")));
  expect(await archiveSettledPipelines(Date.parse(AT) + 30 * 86_400_000)).toBe(ARCHIVED_PIPELINES);
  let clock = Date.parse(AT);
  let turns = 0;
  const stopTurns: number[] = [];
  const ports = {
    exec: () => ({ code: 0, stdout: "", stderr: "" }),
    preflightRepo: (repoDir: string) => ({ ok: true, repoDir, gitCommonDir: "/repo/.git", worktreeParent: "/" }),
    roleLookup: () => null,
    spawnAgent: async () => { throw new Error("this pass launches nothing"); },
    spawnReceipt: () => null,
    claimSpawnRetry: () => "claimed",
    paneAgentAlive: async () => false,
    stopStageAgent: async (target: Parameters<PipelinePorts["stopStageAgent"]>[0]) => {
      stopTurns.push(turns);
      return await stopPipelineStageAgent(target, { termination: { terminateOwnedHost: async () => false } });
    },
    stopStagePane: async () => ({ outcome: "not-running" }),
    stageHostResident: async () => true,
    monotonicNow: () => performance.now(),
    worktreePresent: () => false,
    conversationAgentActive: async () => false,
    durableTurnEvidence: async () => null,
    headCwd: () => null,
    lastMessage: () => null,
    pathForConversation: () => null,
    sourcePathAllowed: () => true,
    conversationIdForPath: () => null,
    pipelineAdoptionCandidates: () => [],
    patchFlow: () => ({}),
    closeFlow: async () => {},
    getFlow: () => null,
    projectForCwd: () => "fixture",
    now: () => new Date((clock += 1_000)).toISOString(),
  } as unknown as PipelinePorts;
  const pass = async (lanes: number) => {
    const launches = Array.from({ length: lanes }, orphanedLaunch);
    savePipelines(launches.map((launch, index) => lane(`open-${lanes}-${index}`, "completed", launch)));
    registry.readOnlySnapshot();
    clearCounts();
    stopTurns.length = 0;
    let watching = true;
    const watch = () => { turns++; if (watching) setImmediate(watch); };
    setImmediate(watch);
    try {
      await tickPipelinesController([], ports);
      // A stop outlasting the inline budget finishes in its lane's own slot.
      await settlePipelineStopReadLanes();
    }
    finally { watching = false; }
    const stopped = loadPipelines().filter(row => row.id.startsWith(`open-${lanes}-`) && row.terminalReap?.stopped === 1);
    expect(stopped).toHaveLength(lanes);
    for (const { child } of launches) expect(child.exitCode === null && child.signalCode === null).toBe(false);
    const counts = { lanes, conversations: reads.get("conversations") ?? 0, entries: reads.get("entries") ?? 0, rows: [...reads.values()].reduce((sum, count) => sum + count, 0),
      parsed: [...parses.values()].reduce((sum, count) => sum + count, 0) };
    console.info("controller pass registry reads", JSON.stringify({ ...counts, reads: Object.fromEntries(reads), parses: Object.fromEntries(parses) }));
    // The loop turned between every two lanes.
    expect(new Set(stopTurns).size).toBe(lanes);
    return counts;
  };
  const one = await pass(1);
  const four = await pass(4);
  for (const counts of [one, four]) {
    expect(counts.conversations).toBeLessThanOrEqual(counts.lanes);
    // The stop records its capture on the entry, so each of its two versions is read once.
    expect(counts.entries).toBeLessThanOrEqual(2 * counts.lanes);
    expect(counts.rows).toBeLessThanOrEqual(12 * counts.lanes);
    expect(counts.parsed).toBeLessThanOrEqual(12 * counts.lanes);
  }
}, 120_000);
