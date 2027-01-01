import { turnStateFromRecords } from "@/lib/agentState/nativeTurnState";
import { readHostExit, recordHostExit, recordHostStop, withHostStopOrigin } from "@/lib/runtime/hostExit";
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AgentRegistryEntry, RegistryFile, SpawnReceipt } from "@/lib/agent/registry";
import { FileRuntimeEventStore } from "@/lib/runtime/eventStore";
import { statePath } from "@/lib/configDir";
import { livenessProbe } from "@/lib/agent/accountLiveness";
import { PROVIDER_THROTTLE_GRACE_MS } from "@/lib/limitsThrottle";
import type { Pipeline, PipelineStageAttempt } from "@/lib/pipelines/types";
import type { Flow } from "@/lib/flows/types";
import type { FileScanSnapshot } from "@/lib/scanner/scanCache";
import type { FileEntry } from "@/lib/types";
import { installHistoryProjection, readHistoryProjection, historyHeadlessFlows, historyPipelineRef } from "@/lib/state/historyProjection";
import { buildPipeline, isStoredPipeline, loadPipelines, savePipelines } from "@/lib/pipelines/store";

import { completedGenerationSelection, type CompletedGenerationRead } from "./inventorySelection";
import {
  agentLivenessSnapshot,
  activeHeadlessTranscriptPaths,
  evaluateLiveness,
  headlessRoundProcess,
  HOSTED_RECOVERY_MAX,
  livenessRecordIsLive,
  STARTING_GRACE_MS,
  type AgentLivenessSources,
} from "./liveness";
import { censusIndex, ownerProcessAlive, registryOwners } from "./owners";
import { projectLivenessEvents } from "./projector";
import { retainedLivenessFixture, retainedTerminatedHost, retainedWriterPathMove } from "./liveness.retained.fixture";
import { readLivenessTranscriptEvidence, type LivenessTranscript, type LivenessTranscriptEvidence } from "./transcript";

const sandboxes: string[] = [];

for (const count of [120, 360]) for (const mode of ["path", "conversation", "corpus"] as const) {
  test(`retained registry: ${mode} preserves terminated host exits among ${count} conversations`, async () => {
    const f = retainedLivenessFixture(count);
    try {
      const exits = retainedTerminatedHost(f);
      f.payloadReads.clear();
      const request = mode === "path" ? { transcriptPath: f.worker.transcript }
        : mode === "conversation" ? { conversationId: f.conversationId } : { liveOnly: true };
      const answer = await agentLivenessSnapshot({ ...request, answerBudgetMs: 800 }, f.sources);
      expect(answer.conversations).toHaveLength(1);
      const row = answer.conversations[0]!;
      expect(row).toMatchObject({ conversationId: f.conversationId, host: { state: "gone" }, ...exits });
      expect(livenessRecordIsLive(row)).toBe(false);
      expect(f.payloadReads.get("entries") ?? 0).toBeLessThanOrEqual(8);
      expect(f.payloadReads.get("conversations") ?? 0).toBeLessThanOrEqual(8);
    } finally { f.close(); }
  });
}

for (const mode of ["path", "corpus"] as const) for (const replace of [false, true]) {
  test(`retained registry: ${mode} holds terminated owner across peer ${replace ? "replacement" : "path move"}`, async () => {
    const f = retainedLivenessFixture();
    try {
      const live = structuredClone(f.registry.readOnlySnapshot().entries[f.worker.key]!);
      const exits = retainedTerminatedHost(f);
      const describe = f.sources.describeTranscript;
      let changed = false;
      f.sources.describeTranscript = async (...args) => {
        const result = await describe(...args);
        if (!changed) {
          changed = true;
          f.peer.mutate(file => {
            if (replace) {
              delete file.entries[f.worker.key];
              const replacement = structuredClone(live);
              replacement.key.sessionId = "terminal-replacement";
              file.entries["codex:terminal-replacement"] = replacement;
            } else file.entries[f.worker.key]!.artifactPath = path.join(f.directory, "moved.jsonl");
          });
        }
        return result;
      };
      const request = { answerBudgetMs: 800, ...(mode === "path" ? { transcriptPath: f.worker.transcript } : { liveOnly: true }) };
      const held = await agentLivenessSnapshot(request, f.sources);
      expect(changed).toBe(true);
      expect(held.conversations).toHaveLength(1);
      expect(held.conversations[0]).toMatchObject({ host: { state: "gone" }, ...exits });
      expect(livenessRecordIsLive(held.conversations[0]!)).toBe(false);
      const fresh = await agentLivenessSnapshot(request, f.sources);
      expect(fresh.conversations[0]!.host.state).toBe(replace ? "alive" : "unknown");
      expect(fresh.conversations[0]!.previousHostExit).toBeUndefined();
      expect(f.payloadReads.get("entries") ?? 0).toBeLessThanOrEqual(12);
    } finally { f.close(); }
  });
}

for (const replace of [false, true]) for (const targeted of [false, true]) {
  test(`retained registry: missing captured writer survives peer ${replace ? "replacement" : "path move"} during ${targeted ? "targeted" : "corpus"} description`, async () => {
    const f = retainedLivenessFixture();
    try {
      const move = retainedWriterPathMove(f, replace);
      const request = { answerBudgetMs: 800, ...(targeted ? { conversationId: f.conversationId } : { liveOnly: true }) };
      const held = await agentLivenessSnapshot(request, f.sources);
      expect(move.changed()).toBe(true);
      expect(held.conversations).toHaveLength(1);
      expect(held.conversations[0]).toMatchObject({ verified: false, evidenceSource: "unreadable" });
      expect(held.selection.unreadable).toBe(1);
      const fresh = await agentLivenessSnapshot(request, f.sources);
      expect(fresh.conversations).toHaveLength(1);
      expect(fresh.conversations[0]).toMatchObject({ conversationId: f.conversationId,
        verified: true, host: { state: "alive", pid: process.pid } });
      expect(fresh.selection.unreadable).toBe(0);
      expect(f.payloadReads.get("entries") ?? 0).toBeLessThanOrEqual(12);
    } finally { f.close(); }
  });
}

test.each([120, 360])("retained registry: production liveness reads only relevant payloads among %i conversations", async count => {
  const f = retainedLivenessFixture(count);
  try {
    expect(f.dataset.coldRows).toBeGreaterThan(count);
    for (const request of [{ liveOnly: true }, { transcriptPath: f.worker.transcript }]) {
      f.payloadReads.clear();
      const snapshot = await agentLivenessSnapshot({ ...request, answerBudgetMs: 800 }, f.sources);
      expect(snapshot.conversations).toHaveLength(1);
      expect(snapshot.conversations[0]).toMatchObject({ conversationId: f.conversationId,
        verified: true, host: { state: "alive" }, pipeline: { pipelineId: f.pipeline.id } });
      expect(snapshot.selection).toMatchObject({ projected: 0, unreadable: 0, recoveryPending: 0 });
      expect(f.payloadReads.get("conversations") ?? 0).toBeLessThanOrEqual(8);
      expect(f.payloadReads.get("entries") ?? 0).toBeLessThanOrEqual(8);
    }
  } finally { f.close(); }
});

test("retained registry: pipeline changes during inventory are current when narrow projection begins", async () => {
  const f = retainedLivenessFixture();
  const select = f.sources.selectInventory!;
  f.sources.selectInventory = async (...args) => {
    const result = await select(...args);
    f.pipeline.runs[0]!.attempts[0]!.state = "passed";
    f.pipeline.state = "completed";
    f.pipeline.cursor = null;
    savePipelines(loadPipelines().map(row => row.id === f.pipeline.id ? f.pipeline : row));
    return result;
  };
  try {
    const result = await agentLivenessSnapshot({ liveOnly: true, answerBudgetMs: 800 }, f.sources);
    expect(result.conversations[0]!.pipeline).toMatchObject({ pipelineId: f.pipeline.id,
      reportedState: "passed", reportedPipelineState: "completed" });
  } finally { f.close(); }
});

test("headless round verdicts reuse unchanged dead owners and recheck live identities",()=>{
  let now=10,probes=0,identity="start-a";
  const probe=livenessProbe({now:()=>now,pidAlive:()=>{probes++;return true;},processIdentity:()=>identity});
  const round={reviewerPid:2_147_000_001,reviewerIdentity:"start-a"};
  expect(headlessRoundProcess(round,probe)).toBe("alive");
  expect(headlessRoundProcess(round,probe)).toBe("alive");
  expect(probes).toBe(1);
  now+=1001;identity="start-b";
  expect(headlessRoundProcess(round,probe)).toBe("gone");
  expect(headlessRoundProcess(round,probe)).toBe("gone");
  expect(probes).toBe(2);
});

test("a round without a saved identity stays unproven after its pid is reused",()=>{
  let now=10,alive=false,probes=0;
  const probe=livenessProbe({now:()=>now,pidAlive:()=>{probes++;return alive;},processIdentity:()=>"new-start"});
  const round={reviewerPid:2_147_000_002,reviewerIdentity:null};
  expect(headlessRoundProcess(round,probe)).toBe("gone");
  expect(headlessRoundProcess(round,probe)).toBe("gone");
  expect(probes).toBe(1);
  now+=1001;alive=true;
  expect(headlessRoundProcess(round,probe)).toBe("unproven");
  expect(probes).toBe(2);
});

test("confirmed dead historical rounds are pruned while live and unproven owners remain",()=>{
  const flows=[{reviewerMode:"headless" as const,rounds:[
    {reviewerPid:31001,reviewerIdentity:"dead-start",reviewerPath:"/dead.jsonl",reviewerConversationId:null},
    {reviewerPid:31002,reviewerIdentity:"live-start",reviewerPath:"/live.jsonl",reviewerConversationId:null},
    {reviewerPid:31003,reviewerIdentity:null,reviewerPath:"/unproven.jsonl",reviewerConversationId:null},
  ]}];
  let probes=0;
  const probe=livenessProbe({now:()=>10,pidAlive:pid=>{probes++;return pid!==31001;},processIdentity:pid=>pid===31002?"live-start":null});
  const registry={entries:{},conversations:{}} as never;
  expect([...activeHeadlessTranscriptPaths(flows,registry,probe,true)]).toEqual(["/live.jsonl","/unproven.jsonl"]);
  expect(flows[0]!.rounds.map(round=>round.reviewerPath)).toEqual(["/live.jsonl","/unproven.jsonl"]);
  const firstProbes=probes;
  expect([...activeHeadlessTranscriptPaths(flows,registry,probe,true)]).toEqual(["/live.jsonl","/unproven.jsonl"]);
  expect(probes).toBe(firstProbes);
});

afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) fs.rmSync(sandbox, { recursive: true, force: true });
});

function sandbox(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-liveness-"));
  sandboxes.push(dir);
  return dir;
}

const NOW = Date.parse("2026-07-26T08:40:00.000Z");
/** The frozen transcript tail from the incident: mid-turn, six hours stale. */
const FROZEN_AT = Date.parse("2026-07-26T02:27:33.000Z");

function fileEntry(overrides: Partial<FileEntry> & { path: string }): FileEntry {
  return {
    root: "claude" as FileEntry["root"],
    name: path.basename(overrides.path),
    project: "viewer",
    title: "stage agent",
    engine: "codex",
    kind: "session",
    fmt: "jsonl" as FileEntry["fmt"],
    parent: null,
    mtime: Math.floor(FROZEN_AT / 1000),
    size: 4096,
    activity: "stalled",
    activityReason: "jsonl_turn_stalled",
    proc: null,
    pid: null,
    conversationId: "conversation_zombie",
    ...overrides,
  } as FileEntry;
}

function structuredEntry(artifactPath: string, pid: number): AgentRegistryEntry {
  return {
    key: { engine: "codex", accountId: null, sessionId: "session-zombie" } as AgentRegistryEntry["key"],
    artifactPath,
    cwd: "/repo",
    accountId: null,
    /* The registry still calls it live — nothing terminalized it. */
    status: "live",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "unix:/tmp/host.sock",
      process: { pid, startIdentity: "start-token-of-a-dead-host" },
      eventCursor: 0,
      protocolVersion: null,
      writerClaimEpoch: 1,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 1,
    claimOwner: null,
    pendingAction: null,
    updatedAt: new Date(FROZEN_AT).toISOString(),
  };
}

function zombiePipeline(conversationId: string, agentPath: string): Pipeline {
  const attempt = {
    n: 1,
    /* The pipeline record from the incident: still `running`, six hours on. */
    state: "running",
    effectiveRole: { engine: "codex", model: null, effort: null, roleId: "builder", access: "read-write", promptScaffold: null },
    launchId: "launch_zombie",
    conversationId,
    sessionId: "session-zombie",
    agentPath,
    /* Pane-less: a structured attempt, the shape the reconciler waits on forever. */
    paneId: null,
    flowId: null,
    startedAt: "2026-07-26T02:10:00.000Z",
    completedAt: null,
    input: null,
    activatedBy: null,
    output: null,
    verdict: null,
    error: null,
  } as unknown as PipelineStageAttempt;
  return {
    id: "pipeline_ae6c1f87",
    task: "implement the thing",
    taskIds: [],
    project: "viewer",
    repoDir: "/repo",
    worktreeDir: "/repo/worktree",
    branch: "pipeline/zombie",
    baseBranch: "main",
    baseRef: "main",
    lastPassedCommit: "",
    stages: [{ id: "build", kind: "run", prompt: "build", next: null } as unknown as Pipeline["stages"][number]],
    runs: [{ stageId: "build", attempts: [attempt] }],
    cursor: { stageId: "build", state: "running", input: null, activatedBy: null },
    state: "running",
    pausedState: null,
    stateDetail: null,
    srcPath: null,
    srcConversationId: null,
    createdAt: "2026-07-26T02:00:00.000Z",
    closedAt: null,
  } as unknown as Pipeline;
}

function sources(
  overrides: Partial<AgentLivenessSources>
    & Pick<AgentLivenessSources, "listFiles" | "registrySnapshot" | "pipelines" | "transcriptEvidence">,
): AgentLivenessSources {
  return {
    now: () => NOW,
    workProcesses: () => [],
    probe: {
      now: () => NOW,
      /* Nothing answers: the structured host process is gone. */
      pidAlive: () => false,
      processIdentity: () => null,
    },
    describeTranscript: async () => {
      throw new Error("a request with no named conversation must not describe one");
    },
    ...overrides,
  };
}

test.each(["passed", "failed", "needs_decision", "skipped"] as const)("issue 1999: an unknown reviewer turn in a matching %s attempt is settled", async state => {
  const transcript = "/sessions/settled-reviewer.jsonl";
  const conversationId = "conversation_settled_reviewer";
  const pipeline = zombiePipeline(conversationId, transcript);
  pipeline.state = "completed";
  pipeline.runs[0]!.attempts[0]!.state = state;
  const snapshot = await agentLivenessSnapshot({}, sources({
    listFiles: async () => [fileEntry({ path: transcript, conversationId })],
    registrySnapshot: () => ({ entries: { reviewer: structuredEntry(transcript, 2222) }, conversations: {} }),
    pipelines: () => [pipeline],
    probe: { now: () => NOW, pidAlive: () => true, processIdentity: () => "start-token-of-a-dead-host" },
    transcriptEvidence: async () => ({ turn: "unknown", lastRecordTs: FROZEN_AT }),
  }));
  expect(snapshot.conversations[0]).toMatchObject({ lifecycle: "waiting", reason: "pipeline_stage_settled" });
});

test.each(["none", "held"] as const)("issue 1999: exact transcript proof without a current id preserves pending work=%s", async work => {
  const pending = work === "held";
  const transcript = "/sessions/settled-reviewer-without-id.jsonl";
  const conversationId = "conversation_settled_without_id";
  const pipeline = zombiePipeline(conversationId, transcript);
  pipeline.runs[0]!.attempts[0]!.state = "passed";
  const snapshot = await agentLivenessSnapshot({}, sources({
    listFiles: async () => [fileEntry({ path: transcript, conversationId: undefined })],
    registrySnapshot: () => ({ entries: { reviewer: structuredEntry(transcript, 2222) }, conversations: {},
      heldDeliveries: pending ? { held: { conversationId, state: "held" } } as never : {} }),
    pipelines: () => [pipeline],
    probe: { now: () => NOW, pidAlive: () => true, processIdentity: () => "start-token-of-a-dead-host" },
    transcriptEvidence: async () => ({ turn: "unknown", lastRecordTs: FROZEN_AT }),
  }));
  expect(snapshot.conversations[0]).toMatchObject(pending
    ? { lifecycle: "stalled", reason: "host_alive_transcript_silent" }
    : { lifecycle: "waiting", reason: "pipeline_stage_settled" });
});

test.each(["busy", "active-turn", "pending-action", "held-delivery", "held-alias", "permission", "tool", "background", "process", "wrong-conversation", "running-attempt", "historical", "unreadable", "receipt", "receipt-alias", "receipt-with-host", "completed-receipt", "dead-receipt"] as const)("issue 1999: settled reviewer proof preserves %s evidence", async control => {
  const transcript = "/sessions/settled-reviewer-control.jsonl";
  const conversationId = "conversation_settled_control";
  const pipeline = zombiePipeline(control === "wrong-conversation" ? "conversation_other" : conversationId, transcript);
  pipeline.state = "completed";
  const attempt = pipeline.runs[0]!.attempts[0]!;
  attempt.state = control === "running-attempt" ? "running" : "passed";
  if (control === "historical") attempt.historical = true;
  const entry = structuredEntry(transcript, 2222);
  if (control === "active-turn") entry.structuredHost!.activeTurnRef = "active-review-turn";
  if (control === "pending-action") entry.pendingAction = "handoff";
  if (control === "permission") entry.structuredHost!.pendingPermissions = [{ requestId: "permission-one" }] as never;
  const receiptConversationId = control === "receipt-alias" ? "conversation_old" : conversationId;
  const receipt = { launchId: "launch_settled_review", state: control === "completed-receipt" ? "completed" : "starting",
    transport: "structured", conversationId: receiptConversationId, artifactPath: transcript,
    admissionOwner: { pid: 3333, startIdentity: "start-token-of-a-live-launch" },
  } as unknown as RegistryFile["receipts"][string];
  const snapshot = await agentLivenessSnapshot({}, sources({
    listFiles: async () => [fileEntry({ path: transcript, conversationId })],
    registrySnapshot: () => ({ entries: { reviewer: entry }, conversations: {},
      conversationAliases: { conversation_old: conversationId },
      receipts: ["receipt", "receipt-alias", "receipt-with-host", "completed-receipt", "dead-receipt"].includes(control)
        ? { [receipt.launchId]: control === "dead-receipt" ? { ...receipt, admissionOwner: { pid: 3333, startIdentity: "different-identity" } } : receipt }
        : {},
      heldDeliveries: ["held-delivery", "held-alias"].includes(control) ? { held: {
        conversationId: control === "held-alias" ? "conversation_old" : conversationId, state: "held" } } as never : {} }),
    pipelines: () => [pipeline],
    probe: { now: () => NOW, pidAlive: () => true, processIdentity: pid => pid === 3333
      ? control === "dead-receipt" ? "reused-pid-identity" : "start-token-of-a-live-launch"
      : "start-token-of-a-dead-host" },
    workProcesses: () => control === "process" ? [{ startedAt: FROZEN_AT, command: "bun test fixture.test.ts" }] : [],
    transcriptEvidence: async () => control === "unreadable" ? null : ({ turn: control === "busy" ? "busy" : "unknown", lastRecordTs: FROZEN_AT,
      activityFacts: { lastRecordAt: FROZEN_AT,
        ...(control === "tool" ? { openCall: { name: "exec", input: { code: "await check()" }, startedAt: FROZEN_AT } } : {}),
        ...(control === "background" ? { background: [{ description: "tests" }] } : {}),
      } }),
  }));
  const record = snapshot.conversations[0]!;
  if (["receipt", "receipt-alias", "receipt-with-host"].includes(control)) {
    expect(record).toMatchObject({ lifecycle: "stalled", reason: "host_alive_transcript_silent" });
    return;
  }
  if (["completed-receipt", "dead-receipt"].includes(control)) {
    expect(record).toMatchObject({ lifecycle: "waiting", reason: "pipeline_stage_settled" });
    return;
  }
  expect(record.reason).not.toBe("pipeline_stage_settled");
  if (["busy", "wrong-conversation", "running-attempt", "historical"].includes(control)) expect(record.lifecycle).toBe("stalled");
  if (["tool", "background", "process"].includes(control)) expect(record.activity?.state).toBe("checking");
  if (control === "permission") expect(record.reason).toBe("permission_request");
});

test.each(["pipelines", "pipelines_archive"])("issue 1999: persisted %s proof settles a stale registry turn without loading pipeline payloads", async collection => {
  const transcript = "/sessions/persisted-reviewer.jsonl";
  const conversationId = "conversation_persisted_reviewer";
  const pipeline = buildPipeline({ id: "settled-reviewer", task: "review", project: "viewer", repoDir: "/repo",
    srcPath: null, srcConversationId: null, now: new Date(FROZEN_AT).toISOString(), stages: [
      { id: "build", kind: "run", prompt: "review", role: { roleId: "reviewer" }, next: null,
        effectiveRole: { roleId: "reviewer", engine: "codex", model: null, effort: null, access: "read-only", promptScaffold: "review" } },
    ] });
  pipeline.state = "completed";
  pipeline.cursor = null;
  pipeline.runs = zombiePipeline(conversationId, transcript).runs;
  pipeline.runs[0]!.attempts[0]!.state = "passed";
  expect(isStoredPipeline(pipeline)).toBe(true);
  const directory = sandbox(), filename = path.join(directory, "state.sqlite");
  const db = new Database(filename);
  db.exec("CREATE TABLE state_rows(collection TEXT,row_key TEXT,value_json TEXT,row_order INTEGER,PRIMARY KEY(collection,row_key))");
  db.exec("BEGIN IMMEDIATE");
  installHistoryProjection(db, directory);
  db.exec("COMMIT");
  db.query("INSERT INTO state_rows VALUES (?,?,?,0)").run(collection, pipeline.id, JSON.stringify(pipeline));
  db.close();
  const snapshot = await agentLivenessSnapshot({}, sources({
    listFiles: async () => [fileEntry({ path: transcript, conversationId })],
    registrySnapshot: () => ({ entries: { reviewer: structuredEntry(transcript, 2222) }, conversations: {
      [conversationId]: { id: conversationId, engine: "codex", generations: [{ path: transcript }], turn: { state: "busy" } },
    } } as unknown as RegistryFile),
    pipelines: Object.assign(() => { throw new Error("no whole-pipeline read"); }, {
      forLiveness: targets => readHistoryProjection(db => targets.map(target => historyPipelineRef(db, target.conversationId, target.path)), { filename, collections: ["pipelines", "pipelines_archive"] }),
    } as Pick<AgentLivenessSources["pipelines"], "forLiveness">),
    probe: { now: () => NOW, pidAlive: () => true, processIdentity: () => "start-token-of-a-dead-host" },
    transcriptEvidence: async () => ({ turn: "unknown", lastRecordTs: FROZEN_AT }),
  }));
  expect(snapshot.conversations[0]).toMatchObject({ lifecycle: "waiting", reason: "pipeline_stage_settled", pipeline: { conversationId, agentPath: transcript } });
});

test.each([120, 240])("liveness fallback bounds archive reads with %i historical rows", async (count) => {
  let reads = 0;
  let entryReads = 0;
  const conversations: RegistryFile["conversations"] = {};
  const entries: RegistryFile["entries"] = {};
  for (let index = 0; index < count; index += 1) {
    const id = `conversation_history_${index}`;
    const transcript = `/sessions/history-${index}.jsonl`;
    const conversation = { id, engine: "codex", generations: [{ id: `history-${index}`, path: transcript }] };
    // The archive compatibility view exposes each row through a getter. Its
    // real getter stats the database even when the payload is cached.
    Object.defineProperty(conversations, id, { enumerable: true, get: () => {
      reads += 1;
      return conversation;
    } });
    const entry = {
      ...structuredEntry(transcript, 10000 + index),
      key: { engine: "codex", sessionId: `history-${index}` },
    };
    Object.defineProperty(entries, `codex:history-${index}`, { enumerable: true, get: () => {
      entryReads += 1;
      return entry;
    } });
  }
  const registry = { entries, conversations } as unknown as RegistryFile;
  const selected = Array.from({ length: 8 }, (_, index) => fileEntry({
    path: `/sessions/selected-${index}.jsonl`,
    conversationId: `conversation_history_${index}`,
  }));
  const snapshot = await agentLivenessSnapshot({}, sources({
    listFiles: async () => selected,
    registrySnapshot: () => registry,
    pipelines: () => [],
    transcriptEvidence: async () => ({ turn: "idle", lastRecordTs: FROZEN_AT }),
  }));

  expect(snapshot.count).toBe(selected.length);
  expect(snapshot.conversations.every(row => row.host.state !== "alive")).toBe(true);
  expect(reads).toBeLessThan(count * 20);
  expect(entryReads).toBeLessThan(count * 20);
  console.log(JSON.stringify({ probe: "liveness-archive-fallback", rows: count, conversationReads: reads, entryReads }));
});

test.each(["generation", "continuity"])("liveness fallback preserves first path owner and aliases through %s", async (kind) => {
  const current = "/sessions/selected.jsonl";
  const previous = "/sessions/previous.jsonl";
  const registry = {
    entries: { previous: structuredEntry(previous, 4243) },
    conversations: {
      conversation_before: { id: "conversation_before", generations: kind === "generation" ? [{ path: previous }] : [],
        continuityPaths: kind === "continuity" ? [previous] : [] },
      conversation_other: { id: "conversation_other", generations: [{ path: previous }] },
      conversation_owner: { id: "conversation_owner", generations: [] },
    },
    conversationAliases: { conversation_before: "conversation_owner" },
  } as unknown as RegistryFile;
  const shared = sources({
    listFiles: async () => [fileEntry({ path: current, conversationId: "conversation_owner" })],
    registrySnapshot: () => registry,
    pipelines: () => [],
    describeTranscript: async () => null,
    transcriptEvidence: async () => ({ turn: "idle", lastRecordTs: FROZEN_AT }),
    probe: { now: () => NOW, pidAlive: pid => pid === 4243, processIdentity: () => "start-token-of-a-dead-host" },
  });
  const first = await agentLivenessSnapshot({}, shared);
  expect(first.conversations).toMatchObject([{ conversationId: "conversation_owner", host: { state: "alive", pid: 4243 } }]);

  // A later request must build from its own view even if a caller reuses the
  // object that supplied the earlier snapshot.
  registry.conversationAliases.conversation_before = "conversation_other";
  const next = await agentLivenessSnapshot({}, shared);
  expect(next.conversations[0]!.host.state).not.toBe("alive");
});

test("a pane-less structured attempt with a dead host and a mid-turn transcript reports as stalled, not the pipeline's running", async () => {
  const dir = sandbox();
  const agentPath = path.join(dir, "session-zombie.jsonl");
  fs.writeFileSync(agentPath, "{}\n", "utf8");
  const entry = fileEntry({ path: agentPath });
  const registry = {
    entries: { "codex:session-zombie": structuredEntry(agentPath, 424242) },
    conversations: {},
  } as unknown as RegistryFile;
  const pipeline = zombiePipeline("conversation_zombie", agentPath);

  const snapshot = await agentLivenessSnapshot({}, sources({
    listFiles: async () => [entry],
    registrySnapshot: () => registry,
    pipelines: () => [pipeline],
    /* Durable transcript evidence: the turn never closed. */
    transcriptEvidence: async (): Promise<LivenessTranscriptEvidence> => ({
      turn: "busy",
      lastRecordTs: FROZEN_AT,
    }),
  }));

  expect(snapshot.stalledCount).toBe(1);
  const record = snapshot.conversations[0]!;
  expect(record.lifecycle).toBe("stalled");
  expect(record.reason).toBe("host_gone_turn_open");
  expect(record.host).toEqual({ state: "gone", kind: "structured", pid: 424242 });
  expect(record.turnState).toBe("busy");
  expect(record.lastRecordAt).toBe("2026-07-26T02:27:33.000Z");
  /* Six hours and change of silence, reported as such. */
  expect(record.stalledForMs).toBe(NOW - FROZEN_AT);
  expect(record.stalledForMs! / 3_600_000).toBeGreaterThan(6);
  /* The pipeline's own claim is carried for contrast and never used as the answer. */
  expect(record.pipeline).toMatchObject({
    pipelineId: "pipeline_ae6c1f87",
    stageId: "build",
    attempt: 1,
    reportedState: "running",
    reportedPipelineState: "running",
    paneId: null,
  });
});

test("a live host with a fresh turn is running, and a live host with a settled turn is waiting", async () => {
  const dir = sandbox();
  const agentPath = path.join(dir, "session-live.jsonl");
  fs.writeFileSync(agentPath, "{}\n", "utf8");
  const registry = {
    entries: { "codex:session-live": structuredEntry(agentPath, 4242) },
    conversations: {},
  } as unknown as RegistryFile;
  const aliveProbe = { now: () => NOW, pidAlive: () => true, processIdentity: () => "start-token-of-a-dead-host" };

  const running = await agentLivenessSnapshot({}, sources({
    probe: aliveProbe,
    listFiles: async () => [fileEntry({ path: agentPath, mtime: Math.floor((NOW - 30_000) / 1000), activity: "live" })],
    registrySnapshot: () => registry,
    pipelines: () => [],
    transcriptEvidence: async () => ({ turn: "busy" as const, lastRecordTs: NOW - 30_000 }),
  }));
  expect(running.conversations[0]!.lifecycle).toBe("running");
  expect(running.stalledCount).toBe(0);

  const waiting = await agentLivenessSnapshot({}, sources({
    probe: aliveProbe,
    listFiles: async () => [fileEntry({ path: agentPath, mtime: Math.floor((NOW - 30_000) / 1000), activity: "idle" })],
    registrySnapshot: () => registry,
    pipelines: () => [],
    transcriptEvidence: async () => ({ turn: "idle" as const, lastRecordTs: NOW - 30_000 }),
  }));
  expect(waiting.conversations[0]!.lifecycle).toBe("waiting");
  expect(waiting.conversations[0]!.reason).toBe("host_alive_turn_idle");
  expect(waiting.conversations[0]!.stalledForMs).toBeNull();
});

/** A Claude transcript replayed from the shape this got wrong: one prose
    message hours ago, then an unbroken tool stretch that is still going. */
function toolStretchTranscript(target: string): void {
  const rows = [
    {
      type: "assistant",
      timestamp: new Date(FROZEN_AT).toISOString(),
      message: { content: [{ type: "text", text: "starting the migration sweep" }], stop_reason: null },
    },
    {
      type: "assistant",
      timestamp: new Date(NOW - 120_000).toISOString(),
      message: { content: [{ type: "tool_use", id: "tool_a", name: "Bash", input: { command: "bun test" } }], stop_reason: "tool_use" },
    },
    {
      type: "user",
      timestamp: new Date(NOW - 90_000).toISOString(),
      message: { content: [{ type: "tool_result", tool_use_id: "tool_a", content: "ok" }] },
    },
    {
      type: "assistant",
      timestamp: new Date(NOW - 45_000).toISOString(),
      message: { content: [{ type: "tool_use", id: "tool_b", name: "Read", input: { file: "a.ts" } }], stop_reason: "tool_use" },
    },
    {
      type: "user",
      timestamp: new Date(NOW - 20_000).toISOString(),
      message: { content: [{ type: "tool_result", tool_use_id: "tool_b", content: "ok" }] },
    },
  ];
  fs.writeFileSync(target, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
}

test("a live agent deep in a tool stretch is running: freshness is the newest RECORD, not the last prose message", async () => {
  const dir = sandbox();
  const agentPath = path.join(dir, "session-tools.jsonl");
  toolStretchTranscript(agentPath);

  /* Read for real: this is the production evidence path, not a stub. */
  const evidence = await readLivenessTranscriptEvidence("claude", agentPath);
  expect(evidence).not.toBeNull();
  expect(evidence!.turn).toBe("busy");
  /* Twenty seconds old — the last tool result — and NOT the six-hour-old prose. */
  expect(evidence!.lastRecordTs).toBe(NOW - 20_000);
  expect(evidence!.lastRecordTs).not.toBe(FROZEN_AT);
  /* The tool result is newer, while provider evidence remains at the assistant
     record that requested the tool. */
  expect(evidence!.providerProgressAt).toBe(FROZEN_AT);

  const registry = {
    entries: { "claude:session-tools": structuredEntry(agentPath, 4242) },
    conversations: {},
  } as unknown as RegistryFile;
  const snapshot = await agentLivenessSnapshot({}, sources({
    probe: { now: () => NOW, pidAlive: () => true, processIdentity: () => "start-token-of-a-dead-host" },
    listFiles: async () => [fileEntry({ path: agentPath, engine: "claude", mtime: (NOW - 20_000) / 1000 })],
    registrySnapshot: () => registry,
    pipelines: () => [],
    transcriptEvidence: readLivenessTranscriptEvidence,
  }));

  const record = snapshot.conversations[0]!;
  expect(record.lastRecordAt).toBe(new Date(NOW - 20_000).toISOString());
  expect(record.silentForMs).toBe(20_000);
  expect(record.lifecycle).toBe("running");
  expect(snapshot.stalledCount).toBe(0);
});

test("a Codex turn re-hosted after a severed tool call reports turnState idle (#1589)", async () => {
  const dir = sandbox();
  const agentPath = path.join(dir, "session-rehosted.jsonl");
  const rows = [
    { type: "response_item", timestamp: new Date(NOW - 240_000).toISOString(), payload: { type: "function_call", call_id: "cut-off-by-the-restart" } },
    { type: "event_msg", timestamp: new Date(NOW - 120_000).toISOString(), payload: { type: "task_started", turn_id: "continued-turn" } },
    { type: "event_msg", timestamp: new Date(NOW - 31_000).toISOString(), payload: { type: "agent_message", message: "finished" } },
    { type: "event_msg", timestamp: new Date(NOW - 30_000).toISOString(), payload: { type: "task_complete", turn_id: "continued-turn" } },
  ];
  fs.writeFileSync(agentPath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");

  /* The production evidence path, read for real: the severed call used to keep
     this turn `busy` forever, which is what `agent_activity` reported while the
     stage sat stranded. */
  const evidence = await readLivenessTranscriptEvidence("codex", agentPath);
  expect(evidence).toMatchObject({ turn: "idle", lastRecordTs: NOW - 30_000 });

  const registry = {
    entries: { "codex:session-rehosted": structuredEntry(agentPath, 4243) },
    conversations: {},
  } as unknown as RegistryFile;
  const snapshot = await agentLivenessSnapshot({}, sources({
    probe: { now: () => NOW, pidAlive: () => true, processIdentity: () => "start-token-of-a-dead-host" },
    listFiles: async () => [fileEntry({ path: agentPath, mtime: (NOW - 30_000) / 1000 })],
    registrySnapshot: () => registry,
    pipelines: () => [],
    transcriptEvidence: readLivenessTranscriptEvidence,
  }));

  expect(snapshot.conversations[0]).toMatchObject({ turnState: "idle", lifecycle: "waiting", reason: "host_alive_turn_idle" });
  expect(snapshot.stalledCount).toBe(0);
});

test("an active headless reviewer uses its exact persisted process identity without a structured host", async () => {
  const agentPath = "/transcripts/headless-reviewer.jsonl";
  const conversationId = "conversation_headless_reviewer";
  const snapshot = await agentLivenessSnapshot({ conversationId }, sources({
    probe: { now: () => NOW, pidAlive: (pid) => pid === 4244, processIdentity: () => "reviewer-start" },
    describeTranscript: async () => ({
      path: agentPath, project: "viewer", title: "review", engine: "codex", mtimeMs: NOW - 5_000,
      conversationId, activity: null, activityReason: null,
    }),
    registrySnapshot: () => ({ entries: {}, conversations: {
      [conversationId]: { id: conversationId, generations: [{ path: agentPath }], continuityPaths: [] },
    } } as unknown as RegistryFile),
    pipelines: () => [],
    flows: () => [{
      reviewerMode: "headless", state: "reviewing", rounds: [{ reviewerPath: agentPath, reviewerConversationId: conversationId, reviewerPid: 4244, reviewerIdentity: "reviewer-start" }],
    } as unknown as Flow],
    transcriptEvidence: async () => ({ turn: "busy", lastRecordTs: NOW - 5_000, providerProgressAt: null }),
  }));

  expect(snapshot.conversations[0]).toMatchObject({
    host: { state: "alive", kind: "headless", pid: 4244 },
    lifecycle: "running",
    reason: "host_alive_turn_active",
  });
});

test("a single-conversation query does no inventory sweep and reads the tail once (#645)", async () => {
  const agentPath = "/transcripts/named-session.jsonl";
  const described: string[] = [];
  const tailReads: string[] = [];
  const registry = {
    entries: {},
    conversations: {
      conversation_named: {
        id: "conversation_named",
        generations: [{ path: "/transcripts/old-generation.jsonl" }, { path: agentPath }],
        continuityPaths: [],
      },
    },
  } as unknown as RegistryFile;

  const snapshot = await agentLivenessSnapshot({ conversationId: "conversation_named" }, sources({
    /* Root discovery, the process-table sweep and the tmux pane map all live
       behind this one call. Reaching it at all is the finding. */
    listFiles: async () => {
      throw new Error("a single-conversation query must not run the inventory sweep");
    },
    describeTranscript: async (transcriptPath): Promise<LivenessTranscript> => {
      described.push(transcriptPath);
      return {
        path: transcriptPath,
        project: "viewer",
        title: "named agent",
        engine: "claude",
        mtimeMs: transcriptPath === agentPath ? NOW - 60_000 : FROZEN_AT,
        conversationId: null,
        activity: null,
        activityReason: null,
      };
    },
    transcriptEvidence: async (_engine, transcriptPath) => {
      tailReads.push(transcriptPath);
      return { turn: "busy" as const, lastRecordTs: NOW - 60_000 };
    },
    registrySnapshot: () => registry,
    pipelines: () => [],
  }));

  /* Stat every generation to choose the newest writer; read only its tail. */
  expect(described).toEqual(["/transcripts/old-generation.jsonl", agentPath]);
  expect(tailReads).toEqual([agentPath]);
  expect(snapshot.count).toBe(1);
  const record = snapshot.conversations[0]!;
  expect(record.transcriptPath).toBe(agentPath);
  /* The registry snapshot the query already read supplies the owner. */
  expect(record.conversationId).toBe("conversation_named");
});

test("a live host whose transcript goes silent past the threshold is stalled", () => {
  expect(evaluateLiveness({ host: { state: "alive" }, turnState: "busy", silentForMs: 9 * 60_000, stallAfterMs: 10 * 60_000 }))
    .toEqual({ lifecycle: "running", reason: "host_alive_turn_active" });
  expect(evaluateLiveness({ host: { state: "alive" }, turnState: "busy", silentForMs: 11 * 60_000, stallAfterMs: 10 * 60_000 }))
    .toEqual({ lifecycle: "stalled", reason: "host_alive_transcript_silent" });
  /* A host that exited after its turn settled finished; it is gone, not stalled. */
  expect(evaluateLiveness({ host: { state: "gone" }, turnState: "idle", silentForMs: 60_000, stallAfterMs: 10 * 60_000 }))
    .toEqual({ lifecycle: "gone", reason: "host_gone_turn_settled" });
  /* No host evidence yet inside the launch grace is a start, not a stall. */
  expect(evaluateLiveness({ host: { state: "unknown" }, turnState: "unknown", silentForMs: 1_000, stallAfterMs: 10 * 60_000 }))
    .toEqual({ lifecycle: "starting", reason: "launch_unproven" });
  /* Throttle provenance cannot turn a settled conversation into scheduled work. */
  expect(evaluateLiveness({
    host: { state: "alive" },
    turnState: "idle",
    silentForMs: 11 * 60_000,
    stallAfterMs: 10 * 60_000,
    providerRetryAt: new Date(NOW + 5 * 60_000).toISOString(),
  })).toEqual({ lifecycle: "waiting", reason: "host_alive_turn_idle" });
});

test("a live busy host follows its own host's provider retry below the threshold and through retryAt plus grace (#2215)", async () => {
  const dir = sandbox();
  const agentPath = path.join(dir, "provider-throttled.jsonl");
  fs.writeFileSync(agentPath, "{}\n", "utf8");
  const retryAtMs = NOW + 5 * 60_000;
  const retryAt = new Date(retryAtMs).toISOString();
  const quiet = structuredEntry(agentPath, 4242);
  const retrying = {
    ...quiet,
    structuredHost: { ...quiet.structuredHost!, providerRetry: { at: new Date(NOW - 90_000).toISOString(), retryAt, status: 429, error: "rate_limit" } },
  };
  const registryOf = (entry: AgentRegistryEntry) => ({
    entries: { "codex:provider-throttled": entry },
    conversations: {},
  } as unknown as RegistryFile);
  const read = (entry: AgentRegistryEntry, overrides: { now?: number; stallAfterMs?: number; turn?: "busy" | "idle"; lastRecordTs?: number } = {}) => {
    const now = overrides.now ?? NOW;
    return agentLivenessSnapshot(overrides.stallAfterMs ? { stallAfterMs: overrides.stallAfterMs } : {}, sources({
      now: () => now,
      probe: { now: () => now, pidAlive: () => true, processIdentity: () => "start-token-of-a-dead-host" },
      listFiles: async () => [fileEntry({ path: agentPath })],
      registrySnapshot: () => registryOf(entry),
      pipelines: () => [],
      transcriptEvidence: async () => ({ turn: overrides.turn ?? "busy", lastRecordTs: overrides.lastRecordTs ?? NOW - 60_000 }),
    }));
  };

  /* The host reported nothing: a quiet busy turn is running, however the
     account's usage poller is doing. The account-wide reading is gone. */
  expect((await read(quiet)).conversations[0]).toMatchObject({ lifecycle: "running", reason: "host_alive_turn_active", retryAt: null });

  const belowThreshold = await read(retrying);
  expect(belowThreshold.stalledCount).toBe(0);
  expect(belowThreshold.conversations[0]).toMatchObject({
    lifecycle: "waiting",
    reason: "provider_throttled",
    retryAt,
    stalledForMs: null,
  });

  const highThreshold = await read(retrying, { stallAfterMs: 12 * 60 * 60_000, lastRecordTs: FROZEN_AT });
  expect(highThreshold.conversations[0]).toMatchObject({ lifecycle: "waiting", reason: "provider_throttled", retryAt, stalledForMs: null });

  const settled = await read(retrying, { turn: "idle", lastRecordTs: FROZEN_AT });
  expect(settled.conversations[0]).toMatchObject({ lifecycle: "waiting", reason: "host_alive_turn_idle", retryAt: null });

  const afterGrace = retryAtMs + PROVIDER_THROTTLE_GRACE_MS + 1;
  const stalled = await read(retrying, { now: afterGrace, lastRecordTs: FROZEN_AT });
  expect(stalled.stalledCount).toBe(1);
  expect(stalled.conversations[0]).toMatchObject({ lifecycle: "stalled", reason: "host_alive_transcript_silent", retryAt: null });
});

test("newer provider progress supersedes an account throttle while tool-only traffic preserves the wait", () => {
  const retryAt = new Date(NOW + 5 * 60_000).toISOString();
  const throttledAt = NOW - 90_000;

  expect(evaluateLiveness({
    host: { state: "alive" },
    turnState: "busy",
    silentForMs: 5_000,
    stallAfterMs: 10 * 60_000,
    providerRetryAt: retryAt,
    providerThrottleAt: throttledAt,
    providerProgressAt: NOW - 5_000,
  })).toEqual({ lifecycle: "running", reason: "host_alive_turn_active" });

  expect(evaluateLiveness({
    host: { state: "alive" },
    turnState: "busy",
    silentForMs: 5_000,
    stallAfterMs: 10 * 60_000,
    providerRetryAt: retryAt,
    providerThrottleAt: throttledAt,
    /* A newer tool result is ordinary activity, not proof the provider left
       its wait. */
    providerProgressAt: null,
  })).toEqual({ lifecycle: "waiting", reason: "provider_throttled", retryAt });

  expect(evaluateLiveness({
    host: { state: "alive" },
    turnState: "busy",
    silentForMs: 5_000,
    stallAfterMs: 10 * 60_000,
    providerRetryAt: retryAt,
    providerThrottleAt: throttledAt,
    /* An older provider record cannot defeat a newer throttle observation. */
    providerProgressAt: throttledAt - 1,
  })).toEqual({ lifecycle: "waiting", reason: "provider_throttled", retryAt });
});

test("provider progress remains superseded after a bounded tail rolls over", async () => {
  const dir = sandbox();
  const agentPath = path.join(dir, "provider-progress-rollover.jsonl");
  const retryAt = new Date(NOW + 5 * 60_000).toISOString();
  const throttledAt = NOW - 90_000;
  const progressAt = NOW - 60_000;
  const progress = JSON.stringify({
    type: "assistant",
    timestamp: new Date(progressAt).toISOString(),
    message: { content: [{ type: "text", text: "provider made progress" }], stop_reason: null },
  }) + "\n";
  fs.writeFileSync(agentPath, progress, "utf8");

  expect((await readLivenessTranscriptEvidence("claude", agentPath))!.providerProgressAt).toBe(progressAt);

  const toolOnly = JSON.stringify({
    type: "user",
    timestamp: new Date(NOW - 1_000).toISOString(),
    message: { content: [{ type: "tool_result", tool_use_id: "call", content: "ok" }] },
  }) + "\n";
  fs.appendFileSync(agentPath, toolOnly.repeat(2_000), "utf8");

  const evidence = await readLivenessTranscriptEvidence("claude", agentPath);
  expect(evidence!.providerProgressAt).toBe(progressAt);
  fs.appendFileSync(agentPath, JSON.stringify({
    type: "assistant",
    timestamp: new Date(progressAt - 1_000).toISOString(),
    message: { content: [{ type: "text", text: "late stale record" }], stop_reason: null },
  }) + "\n", "utf8");
  expect((await readLivenessTranscriptEvidence("claude", agentPath))!.providerProgressAt).toBe(progressAt);
  expect(evaluateLiveness({
    host: { state: "alive" }, turnState: "busy", silentForMs: 1_000, stallAfterMs: 10 * 60_000,
    providerRetryAt: retryAt, providerThrottleAt: throttledAt, providerProgressAt: evidence!.providerProgressAt,
  })).toEqual({ lifecycle: "running", reason: "host_alive_turn_active" });
  expect(evaluateLiveness({
    host: { state: "alive" }, turnState: "busy", silentForMs: 1_000, stallAfterMs: 10 * 60_000,
    providerRetryAt: retryAt, providerThrottleAt: progressAt + 1, providerProgressAt: evidence!.providerProgressAt,
  })).toEqual({ lifecycle: "waiting", reason: "provider_throttled", retryAt });
});

test("a pending permission request reads as waiting on permission_request, never provider_throttled (#2215)", async () => {
  const dir = sandbox();
  const agentPath = path.join(dir, "permission-wedge.jsonl");
  fs.writeFileSync(agentPath, "{}\n", "utf8");
  const base = structuredEntry(agentPath, 4242);
  const permission = {
    id: "request-1",
    tool: "Bash",
    command: "rm -rf $R/*.json",
    reason: "Dangerous rm operation on possibly-empty variable path: $R/*.json",
    reasonType: "safetyCheck",
    since: new Date(NOW - 50 * 60_000).toISOString(),
  };
  const entry = {
    ...base,
    structuredHost: {
      ...base.structuredHost!,
      kind: "claude-broker" as const,
      pendingAttention: [permission.id],
      pendingPermissions: [permission],
      /* Even with a provider retry on record, the request is what holds the turn. */
      providerRetry: { at: new Date(NOW - 60 * 60_000).toISOString(), retryAt: new Date(NOW + 60_000).toISOString(), status: 429, error: "rate_limit" },
    },
  };
  const snapshot = await agentLivenessSnapshot({}, sources({
    probe: { now: () => NOW, pidAlive: () => true, processIdentity: () => "start-token-of-a-dead-host" },
    listFiles: async () => [fileEntry({ path: agentPath })],
    registrySnapshot: () => ({ entries: { "claude:permission-wedge": entry }, conversations: {} }) as unknown as RegistryFile,
    pipelines: () => [],
    /* An hour of silence: without the request this would be a stall. */
    transcriptEvidence: async () => ({ turn: "busy" as const, lastRecordTs: NOW - 50 * 60_000 }),
  }));
  expect(snapshot.stalledCount).toBe(0);
  expect(snapshot.conversations[0]).toMatchObject({
    lifecycle: "waiting",
    reason: "permission_request",
    retryAt: null,
    permission: { tool: "Bash", command: "rm -rf $R/*.json", reason: permission.reason },
  });

  /* Once the host reports it answered, the ordinary table decides again. */
  const answered = await agentLivenessSnapshot({}, sources({
    probe: { now: () => NOW, pidAlive: () => true, processIdentity: () => "start-token-of-a-dead-host" },
    listFiles: async () => [fileEntry({ path: agentPath })],
    registrySnapshot: () => ({ entries: { "claude:permission-wedge": { ...entry, structuredHost: { ...entry.structuredHost, pendingAttention: [], pendingPermissions: [], providerRetry: null } } }, conversations: {} }) as unknown as RegistryFile,
    pipelines: () => [],
    transcriptEvidence: async () => ({ turn: "busy" as const, lastRecordTs: NOW - 5_000 }),
  }));
  expect(answered.conversations[0]).toMatchObject({ lifecycle: "running", reason: "host_alive_turn_active" });
  expect(answered.conversations[0]!.permission).toBeUndefined();
});

test("a structured AskUserQuestion reads as waiting on question with its choices and age (#2357)", async () => {
  const agentPath = path.join(sandbox(), "question-wedge.jsonl");
  fs.writeFileSync(agentPath, "{}\n", "utf8");
  const base = structuredEntry(agentPath, 4242);
  const question = {
    id: "question-one", tool: "AskUserQuestion",
    questions: [{ prompt: "Which scope?", options: ["Small", "All"], multiSelect: false }],
    since: new Date(NOW - 13 * 60_000).toISOString(),
  };
  const entry = { ...base, structuredHost: { ...base.structuredHost!, kind: "claude-broker" as const,
    activeTurnRef: "turn-one", pendingAttention: [question.id], pendingQuestions: [question] } };
  const snapshot = await agentLivenessSnapshot({}, sources({
    probe: { now: () => NOW, pidAlive: () => true, processIdentity: () => "start-token-of-a-dead-host" },
    listFiles: async () => [fileEntry({ path: agentPath })],
    registrySnapshot: () => ({ entries: { "claude:question-wedge": entry }, conversations: {} }) as unknown as RegistryFile,
    pipelines: () => [],
    transcriptEvidence: async () => ({ turn: "busy" as const, lastRecordTs: NOW - 13 * 60_000 }),
  }));
  expect(snapshot.stalledCount).toBe(0);
  expect(snapshot.conversations[0]).toMatchObject({ lifecycle: "waiting", reason: "question", question });
  expect(evaluateLiveness({ host: { state: "gone" }, turnState: "busy", silentForMs: 13 * 60_000,
    stallAfterMs: 10 * 60_000, providerRetryAt: null, pendingQuestion: question }))
    .toEqual({ lifecycle: "stalled", reason: "host_gone_turn_open" });
  expect(evaluateLiveness({ host: { state: "alive" }, turnState: "busy", silentForMs: 1_000,
    stallAfterMs: 10 * 60_000, providerRetryAt: null, pendingQuestion: null }))
    .toEqual({ lifecycle: "running", reason: "host_alive_turn_active" });
});

test("the decision table puts a pending permission ahead of silence and the provider", () => {
  const permission = { id: "r", tool: "Bash", command: "rm -rf $X", reason: "flagged", reasonType: "safetyCheck", since: new Date(NOW).toISOString() };
  expect(evaluateLiveness({
    host: { state: "alive" }, turnState: "busy", silentForMs: 60 * 60_000, stallAfterMs: 10 * 60_000,
    providerRetryAt: new Date(NOW + 60_000).toISOString(), pendingPermission: permission,
  })).toEqual({ lifecycle: "waiting", reason: "permission_request", permission });
  /* A dead host answers nothing; the zombie rule still wins. */
  expect(evaluateLiveness({
    host: { state: "gone" }, turnState: "busy", silentForMs: 60_000, stallAfterMs: 10 * 60_000, pendingPermission: permission,
  })).toEqual({ lifecycle: "stalled", reason: "host_gone_turn_open" });
});

test("an unregistered transcript is aged: past the grace it has stopped starting up", () => {
  const stallAfterMs = 10 * 60_000;
  /* Four minutes in, with nothing registered yet: still a launch. */
  expect(evaluateLiveness({ host: { state: "unknown" }, turnState: "busy", silentForMs: 4 * 60_000, stallAfterMs }))
    .toEqual({ lifecycle: "starting", reason: "launch_unproven" });
  /* Six hours in, mid-turn, still nothing registered: an orphan, not a launch.
     Reporting `starting` here tells an orchestrator to keep waiting for an
     agent that was never proven to exist. */
  expect(evaluateLiveness({ host: { state: "unknown" }, turnState: "busy", silentForMs: 6 * 3_600_000, stallAfterMs }))
    .toEqual({ lifecycle: "stalled", reason: "launch_unproven_expired" });
  /* The same age with a settled turn is simply over. */
  expect(evaluateLiveness({ host: { state: "unknown" }, turnState: "idle", silentForMs: 6 * 3_600_000, stallAfterMs }))
    .toEqual({ lifecycle: "gone", reason: "launch_unproven_expired" });
  /* Nothing to age it by keeps the benefit of the doubt. */
  expect(evaluateLiveness({ host: { state: "unknown" }, turnState: "unknown", silentForMs: null, stallAfterMs }))
    .toEqual({ lifecycle: "starting", reason: "launch_unproven" });
});

test("a headless reviewer needs a readable exact start identity", async () => {
  const agentPath = "/transcripts/headless-identity.jsonl";
  const conversationId = "conversation_headless_identity";
  const snapshotFor = async (reviewerIdentity: string | null, currentIdentity: string | null, alive = true) => agentLivenessSnapshot(
    { conversationId },
    sources({
      probe: { now: () => NOW, pidAlive: () => alive, processIdentity: () => currentIdentity },
      pipelines: () => [],
      describeTranscript: async () => ({ path: agentPath, project: "viewer", title: "review", engine: "codex", mtimeMs: NOW - 5_000, conversationId, activity: null, activityReason: null }),
      registrySnapshot: () => ({ entries: {}, conversations: { [conversationId]: { id: conversationId, generations: [{ path: agentPath }], continuityPaths: [] } } }) as unknown as RegistryFile,
      flows: () => [{ reviewerMode: "headless", state: "reviewing", rounds: [{ reviewerPath: agentPath, reviewerConversationId: conversationId, reviewerPid: 4244, reviewerIdentity }] }] as Flow[],
      transcriptEvidence: async () => ({ turn: "busy" as const, lastRecordTs: NOW - 5_000 }),
    }),
  );

  expect((await snapshotFor("reviewer-start", "reviewer-start")).conversations[0]!.host).toMatchObject({ state: "alive", kind: "headless" });
  for (const [saved, current, alive, expected] of [
    ["reused-start", "reviewer-start", true, "gone"], [null, "reviewer-start", true, "unknown"],
    ["reviewer-start", null, true, "unknown"], ["reviewer-start", "reviewer-start", false, "gone"],
  ] as const) {
    expect((await snapshotFor(saved, current, alive)).conversations[0]!.host.state)
      .toBe(expected);
  }
});

test("projected liveness resolves dead headless evidence through rotated transcript aliases",async()=>{
  const agentPath="/transcripts/dead-reviewer-current.jsonl",previousPath="/transcripts/dead-reviewer-previous.jsonl";
  const conversationId="conversation_dead_reviewer",previousId="conversation_dead_reviewer_previous";
  const saved={reviewerPath:previousPath,reviewerConversationId:previousId,reviewerPid:4244,reviewerIdentity:"dead-start"};
  const flowRecord={id:"flow_dead_reviewer",project:"viewer",template:"implement-review-loop",cwd:"/repo",implementerPath:"/transcripts/implementer.jsonl",baseRef:"a".repeat(40),
    roles:{implementer:{engine:"codex",model:null,effort:null},reviewer:{engine:"codex",model:null,effort:null}},reviewerMode:"headless",rounds:[saved]} as unknown as Flow;
  const dbRoot=sandbox(),filename=path.join(dbRoot,"state.sqlite"),db=new Database(filename);
  db.exec("CREATE TABLE state_rows(collection TEXT,row_key TEXT,value_json TEXT,row_order INTEGER,PRIMARY KEY(collection,row_key))");
  db.exec("BEGIN IMMEDIATE");installHistoryProjection(db,dbRoot);db.exec("COMMIT");
  db.query("INSERT INTO state_rows VALUES ('flows',?,?,0)").run(flowRecord.id,JSON.stringify(flowRecord));
  db.close();
  const registry={entries:{},conversationAliases:{},conversations:{[conversationId]:{id:conversationId,generations:[{path:agentPath}],continuityPaths:[]}}} as unknown as RegistryFile;
  const makeSources=()=>sources({
    pipelines:()=>[],
    describeTranscript:async()=>({path:agentPath,project:"viewer",title:"review",engine:"codex",mtimeMs:NOW-5_000,conversationId,activity:null,activityReason:null}),
    registrySnapshot:()=>registry,
    flows:Object.assign(()=>[flowRecord],{forLiveness:()=>readHistoryProjection(historyHeadlessFlows,{filename,collections:["flows"]})}),
    transcriptEvidence:async()=>({turn:"busy" as const,lastRecordTs:NOW-5_000}),
  });
  const first=await agentLivenessSnapshot({conversationId},makeSources());
  expect(first.conversations[0]!.host.state).toBe("unknown");
  registry.conversationAliases={[previousId]:"conversation_dead_reviewer_previous_two", "conversation_dead_reviewer_previous_two":conversationId};
  const second=await agentLivenessSnapshot({conversationId},makeSources());
  expect(second.conversations[0]).toMatchObject({host:{state:"gone",kind:"headless",pid:4244},lifecycle:"stalled",reason:"host_gone_turn_open"});
});

test("a targeted query with an unknown conversation id returns an empty snapshot, never the full inventory", async () => {
  const registry = {
    entries: {},
    conversations: {},
  } as unknown as RegistryFile;

  const snapshot = await agentLivenessSnapshot({ conversationId: "nonexistent_conversation_id" }, sources({
    listFiles: async () => {
      throw new Error("a targeted query with an unknown id must not run the inventory sweep");
    },
    describeTranscript: async () => null,
    registrySnapshot: () => registry,
    pipelines: () => [],
    transcriptEvidence: async () => null,
  }));

  expect(snapshot.count).toBe(0);
  expect(snapshot.conversations).toEqual([]);
});

/* ------------------------------------------------------------------------- *
 * #2515 — one answer to "can a process still be working on this?", shared by
 * `agent_activity liveOnly` and the update drain.
 * ------------------------------------------------------------------------- */

test("the liveOnly predicate keeps every verdict a process can still stand behind and drops the rest", () => {
  const verdict = (host: "alive" | "gone" | "unknown", turnState: "busy" | "idle" | "unknown", silentForMs: number | null) => {
    const evaluated = evaluateLiveness({ host: { state: host }, turnState, silentForMs, stallAfterMs: 10 * 60_000 });
    return livenessRecordIsLive({ ...evaluated, turnState, host: { state: host } });
  };
  /* A live host counts whatever its turn says, a silent one included. */
  expect(verdict("alive", "busy", 0)).toBe(true);
  expect(verdict("alive", "busy", 11 * 24 * 60 * 60_000)).toBe(true);
  expect(verdict("alive", "idle", 0)).toBe(true);
  /* A launch still inside its grace counts; past it, it does not. */
  expect(verdict("unknown", "busy", STARTING_GRACE_MS - 1)).toBe(true);
  expect(verdict("unknown", "busy", STARTING_GRACE_MS)).toBe(false);
  expect(verdict("unknown", "idle", 12 * 24 * 60 * 60_000)).toBe(false);
  /* A dead host never counts: the zombie with its turn open, and the one that settled. */
  expect(verdict("gone", "busy", 11 * 24 * 60 * 60_000)).toBe(false);
  expect(verdict("gone", "idle", 0)).toBe(false);
});

test("a targeted query follows the registry's aliases to the conversation's transcript", async () => {
  const transcript = "/sessions/aliased.jsonl";
  const registry = {
    entries: { "codex:session-zombie": structuredEntry(transcript, 4242) },
    conversations: { conversation_owner: { id: "conversation_owner", engine: "codex", generations: [{ id: "session-zombie", path: transcript }] } },
    conversationAliases: { conversation_before: "conversation_owner" },
  } as unknown as RegistryFile;
  const read = (conversationId: string) => agentLivenessSnapshot({ conversationId }, sources({
    listFiles: async () => { throw new Error("a targeted query must not run the inventory sweep"); },
    describeTranscript: async (requested) => ({ path: requested, project: "viewer", title: "stage agent", engine: "codex",
      mtimeMs: FROZEN_AT, conversationId: null, activity: null, activityReason: null }),
    registrySnapshot: () => registry,
    pipelines: () => [],
    transcriptEvidence: async () => ({ turn: "busy", lastRecordTs: FROZEN_AT }),
  }));

  const aliased = await read("conversation_before");
  expect(aliased.conversations).toMatchObject([{ transcriptPath: transcript, lifecycle: "stalled", reason: "host_gone_turn_open", host: { state: "gone" } }]);
  expect((await read("conversation_owner")).conversations).toMatchObject([{ transcriptPath: transcript, reason: "host_gone_turn_open" }]);
  expect((await read("conversation_nowhere")).conversations).toEqual([]);
});

/* ------------------------------------------------------------------------- *
 * #860 — bounded project-scoped selection.
 *
 * The incident: `agent_activity(project, liveOnly, limit: 10)` had not returned
 * after seventy seconds on a corpus this shape, while a targeted read of the
 * same deployment answered in 290 ms. Everything below is production-shaped and
 * isolated: a 10,000-row corpus, 1,000 rows in the requested project, six live
 * conversations and one multi-gigabyte transcript whose body is never opened.
 * ------------------------------------------------------------------------- */

const PROJECT = "viewer";
/** 3 GiB, allocated sparsely: the row exists, its bytes are never read. */
const HUGE_TRANSCRIPT_BYTES = 3 * 1024 ** 3;

function liveTranscriptText(at: number): string {
  return [
    { type: "assistant", timestamp: new Date(at - 5_000).toISOString(), message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }], stop_reason: "tool_use" } },
    { type: "user", timestamp: new Date(at).toISOString(), message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n";
}

interface ProductionCorpus {
  files: FileEntry[];
  livePaths: string[];
  hugePath: string;
}

/** 10,000 historical conversations, 1,000 in `PROJECT`, six live, one huge. */
function productionShapedCorpus(dir: string): ProductionCorpus {
  const files: FileEntry[] = [];
  const livePaths: string[] = [];
  for (let index = 0; index < 10_000; index += 1) {
    const inProject = index % 10 === 0;
    const project = inProject ? PROJECT : `other-${index % 41}`;
    const live = inProject && livePaths.length < 6;
    const transcriptPath = live
      ? path.join(dir, `live-${index}.jsonl`)
      : `${dir}/history/${project}/session-${index}.jsonl`;
    if (live) {
      fs.writeFileSync(transcriptPath, liveTranscriptText(NOW - 10_000), "utf8");
      livePaths.push(transcriptPath);
    }
    files.push(fileEntry({
      path: transcriptPath,
      project,
      engine: index % 3 === 0 ? "claude" : "codex",
      conversationId: `conversation_${index}`,
      mtime: Math.floor((NOW - index * 1_000) / 1000),
      activity: live ? "live" : "idle",
      activityReason: live ? "jsonl_turn_open" : "mtime_old",
      size: 4096,
    }));
  }
  /* The multi-gigabyte transcript: a real sparse file, in the project, idle.
     Metadata-only selection must never open it. */
  const hugePath = path.join(dir, "huge-history.jsonl");
  const handle = fs.openSync(hugePath, "w");
  fs.ftruncateSync(handle, HUGE_TRANSCRIPT_BYTES);
  const tail = Buffer.from(liveTranscriptText(NOW - 3_600_000).repeat(1_400), "utf8");
  fs.writeSync(handle, tail, 0, tail.length, HUGE_TRANSCRIPT_BYTES);
  fs.closeSync(handle);
  files.push(fileEntry({
    path: hugePath,
    project: PROJECT,
    engine: "claude",
    conversationId: "conversation_huge",
    mtime: Math.floor((NOW - 3_600_000) / 1000),
    activity: "idle",
    activityReason: "mtime_old",
    size: HUGE_TRANSCRIPT_BYTES + tail.length,
  }));
  files.sort((left, right) => right.mtime - left.mtime);
  return { files, livePaths, hugePath };
}

interface GenerationStub {
  read: CompletedGenerationRead;
  describe: AgentLivenessSources["describeTranscript"];
  starts: () => number;
  reads: () => number;
}

/** One published generation, cloned per read exactly as `completedFileScan`
    does, so the measured cost is the production cost. */
function publishedGeneration(files: FileEntry[], options: { coldDelayMs?: number } = {}): GenerationStub {
  const snapshot = { files, projectCatalog: [], complete: true } as FileScanSnapshot;
  let starts = 0;
  let reads = 0;
  let published: Promise<void> | null = null;
  const read: CompletedGenerationRead = async (readOptions) => {
    reads += 1;
    if (!published) {
      starts += 1;
      published = new Promise((resolve) => setTimeout(resolve, options.coldDelayMs ?? 0));
    }
    await published;
    if (readOptions?.signal?.aborted) throw new DOMException("cancelled", "AbortError");
    return {
      snapshot: structuredClone(snapshot),
      generation: 12,
      targetGeneration: 12,
      cacheStatus: "hit",
      requestCount: reads,
      cloneDurationMs: 0,
    };
  };
  const byPath = new Map(files.map(entry => [entry.path, entry]));
  return { read, starts: () => starts, reads: () => reads, describe: async target => {
    const entry = byPath.get(target);
    if (!entry) throw new Error("host description missing from fixture");
    return { path: entry.path, project: entry.project, title: entry.title, engine: entry.engine,
      mtimeMs: entry.mtime * 1000, sizeBytes: entry.size, conversationId: entry.conversationId ?? null,
      activity: entry.activity ?? null, activityReason: entry.activityReason ?? null };
  } };
}

function corpusSources(
  generation: GenerationStub,
  overrides: Partial<AgentLivenessSources> = {},
): AgentLivenessSources {
  return {
    now: () => NOW,
    workProcesses: () => [],
    probe: { now: () => NOW, pidAlive: () => true, processIdentity: () => "start-token-of-a-dead-host" },
    listFiles: async () => {
      throw new Error("a project-scoped read must never sweep the whole corpus");
    },
    selectInventory: (request, options) => completedGenerationSelection(request, {
      completedFileScan: generation.read,
      signal: options?.signal ?? null,
    }),
    describeTranscript: generation.describe,
    registrySnapshot: () => ({ entries: {}, conversations: {} }) as unknown as RegistryFile,
    pipelines: () => [],
    transcriptEvidence: readLivenessTranscriptEvidence,
    ...overrides,
  };
}

test("a project-scoped live read serves one completed generation, hydrates only the rows it returns, and never sweeps the corpus (#860)", async () => {
  const dir = sandbox();
  const corpus = productionShapedCorpus(dir);
  const generation = publishedGeneration(corpus.files);
  const hydrated: string[] = [];

  const startedAt = performance.now();
  const snapshot = await agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 10 },
    corpusSources(generation, {
      transcriptEvidence: async (engine, transcriptPath) => {
        hydrated.push(transcriptPath);
        return readLivenessTranscriptEvidence(engine, transcriptPath);
      },
    }),
  );
  const elapsedMs = performance.now() - startedAt;

  expect(snapshot.count).toBe(6);
  expect(hydrated).toHaveLength(6);
  expect(hydrated.every((entry) => corpus.livePaths.includes(entry))).toBe(true);
  expect(snapshot.selection).toMatchObject({
    scope: "project",
    scanned: 10_001,
    matched: 6,
    selected: 6,
    hydrated: 6,
    freshScan: false,
    generation: 12,
    budget: "complete",
  });
  expect(generation.starts()).toBe(1);
  expect(snapshot.selection.recovered).toBe(0);
  /* The structural assertions above are what holds the repair: one
     generation, six rows selected out of 10,001, six tails read. The time is
     reported, never asserted (#1761). */
  console.log(JSON.stringify({ probe: "liveness-live-only-10001", ms: Math.round(elapsedMs) }));
});

test("liveOnly limit skips stale headless history and keeps the current exact-identity reviewer", async () => {
  const dir = sandbox();
  const historical = path.join(dir, "historical-review.jsonl");
  const staleLive = path.join(dir, "stale-live-review.jsonl");
  const current = path.join(dir, "current-review.jsonl");
  const generation = publishedGeneration([
    fileEntry({ path: staleLive, project: PROJECT, conversationId: "conversation_stale_live", activity: "live", activityReason: "jsonl_turn_open", mtime: Math.floor((NOW - 90_000) / 1000) }),
    fileEntry({ path: historical, project: PROJECT, conversationId: "conversation_historical", activity: "stalled", activityReason: "jsonl_turn_stalled", mtime: Math.floor((NOW - 60_000) / 1000) }),
    fileEntry({ path: current, project: PROJECT, conversationId: "conversation_current", activity: "idle", activityReason: "mtime_old", mtime: Math.floor((NOW - 1_000) / 1000) }),
  ]);
  const flows = [{ reviewerMode: "headless", state: "reviewing", rounds: [
    { reviewerPath: historical, reviewerConversationId: "conversation_historical", reviewerPid: 4244, reviewerIdentity: null },
    { reviewerPath: current, reviewerConversationId: "conversation_current", reviewerPid: 4245, reviewerIdentity: "current-start" },
  ] }] as unknown as Flow[];
  const shared = corpusSources(generation, {
    flows: () => flows,
    probe: { now: () => NOW, pidAlive: (pid) => pid === 4245, processIdentity: () => "current-start" },
    registrySnapshot: () => ({ entries: {}, conversations: {
      conversation_historical: { id: "conversation_historical", generations: [{ path: historical }], continuityPaths: [] },
      conversation_stale_live: { id: "conversation_stale_live", generations: [{ path: staleLive }], continuityPaths: [] },
      conversation_current: { id: "conversation_current", generations: [{ path: current }], continuityPaths: [] },
    } }) as unknown as RegistryFile,
    transcriptEvidence: async () => ({ turn: "busy" as const, lastRecordTs: NOW - 1_000 }),
  });

  const project = await agentLivenessSnapshot({ project: PROJECT, liveOnly: true, limit: 1 }, shared);
  const targeted = await agentLivenessSnapshot({ conversationId: "conversation_current", limit: 1 }, {
    ...shared,
    describeTranscript: async () => ({ path: current, project: PROJECT, title: "current", engine: "codex", mtimeMs: NOW - 1_000, conversationId: "conversation_current", activity: null, activityReason: null }),
  });

  expect(project.conversations.map((record) => record.transcriptPath)).toEqual([current]);
  expect(project.conversations[0]).toMatchObject({ lifecycle: "running", host: { kind: "headless", state: "alive" } });
  expect(targeted.conversations[0]).toMatchObject({ transcriptPath: current, lifecycle: "running" });
  expect(project.selection).toMatchObject({ selected: 1, hydrated: 1, recoveryTruncated: false });
});

const ownerSelectionCases = (["live", "stalled"] as const).flatMap((activity) =>
  [true, false].flatMap((present) =>
    [false, true].flatMap((capped) =>
      [false, true].map((tied) => ({ activity, present, capped, tied })))));

test.each(ownerSelectionCases)("verified owner survives recovery: cached=$activity present=$present capped=$capped tied=$tied", async ({ activity, present, capped, tied }) => {
  const dir = sandbox();
  const current = path.join(dir, "current.jsonl");
  const history = path.join(dir, "history.jsonl");
  const outside = path.join(dir, "outside.jsonl");
  const ownerMtime = NOW - 60_000;
  // Use the test process's real PID and start identity; no child needs cleanup.
  const probe = livenessProbe();
  const identity = probe.processIdentity(process.pid);
  expect(identity).toBeTruthy();
  expect(probe.pidAlive(process.pid)).toBe(true);
  const flow = (transcriptPath: string, savedIdentity: string | null = identity) => ({
    reviewerMode: "headless", state: "reviewing", rounds: [{
      reviewerPath: transcriptPath, reviewerPid: process.pid, reviewerIdentity: savedIdentity,
    }],
  } as unknown as Flow);
  const extras = capped
    ? Array.from({ length: HOSTED_RECOVERY_MAX + 2 }, (_, index) => path.join(dir, `extra-${index}.jsonl`))
    : [];
  const files = [
    fileEntry({ path: outside, project: "other-project", activity: "live", mtime: NOW / 1000 }),
    fileEntry({ path: history, project: PROJECT, activity, mtime: (tied ? ownerMtime : NOW - 1_000) / 1000 }),
    ...(present ? [fileEntry({ path: current, project: PROJECT, activity: "idle", mtime: ownerMtime / 1000 })] : []),
  ];
  const generation = publishedGeneration(files);
  const described: string[] = [];
  const hydrated: string[] = [];
  const shared = corpusSources(generation, {
    probe,
    flows: () => [...extras.map((target) => flow(target)), flow(outside), flow(history, "reused-start"), flow(current)],
    registrySnapshot: () => ({ entries: { history: structuredEntry(history, process.pid) }, conversations: {
      conversation_current: { id: "conversation_current", generations: [{ path: current }], continuityPaths: [] },
    } }) as unknown as RegistryFile,
    describeTranscript: async (target) => {
      described.push(target);
      return {
        path: target, project: target === outside ? "other-project" : PROJECT, title: "owner", engine: "codex",
        mtimeMs: target === current ? ownerMtime : ownerMtime - 1_000,
        sizeBytes: 4096, conversationId: null, activity: null, activityReason: null,
      };
    },
    transcriptEvidence: async (_engine, target) => {
      hydrated.push(target);
      return { turn: "busy", lastRecordTs: NOW - 1_000, providerProgressAt: null };
    },
  });
  const project = await agentLivenessSnapshot({ project: PROJECT, liveOnly: true, limit: 1 }, shared);

  expect(project.conversations.map((row) => row.transcriptPath)).toEqual([current]);
  expect(project.conversations[0]).toMatchObject({ lifecycle: "running", host: { state: "alive", kind: "headless", pid: process.pid } });
  // The outside owner consumes one description slot; a catalogued current
  // owner is selected rather than recovered.
  expect(project.selection).toMatchObject({
    recovered: capped ? HOSTED_RECOVERY_MAX - (present ? 2 : 1) : present ? 0 : 1,
    recoveryTruncated: capped, selected: 1, hydrated: 1, evidenceBytes: 4096, freshScan: false,
  });
  expect(described).toHaveLength(capped ? HOSTED_RECOVERY_MAX : 2);
  expect(described).toContain(current);
  expect(described).toContain(outside);
  expect(described).not.toContain(history);
  expect(hydrated).toEqual([current]);
  expect(generation.reads()).toBe(1);

  const targeted = await agentLivenessSnapshot({ conversationId: "conversation_current", limit: 1 }, shared);
  expect(targeted.conversations[0]).toMatchObject({ transcriptPath: current, lifecycle: "running", host: project.conversations[0]!.host });
  expect(generation.reads()).toBe(1);
});

test.each([
  { name: "exact saved identity", saved: "start", current: "start", alive: true, pid: 4242 },
  { name: "missing saved identity", saved: null, current: "start", alive: true, pid: 4242 },
  { name: "unreadable current identity", saved: "start", current: null, alive: true, pid: 4242 },
  { name: "reused PID", saved: "old-start", current: "start", alive: true, pid: 4242 },
  { name: "dead PID", saved: "start", current: "start", alive: false, pid: 4242 },
  { name: "missing PID", saved: null, current: "start", alive: true, pid: null },
].flatMap((identity) => [false, true].flatMap((present) => [false, true].map((historical) => ({ ...identity, present, historical })))))(
  "headless selection shares the process ownership verdict: $name present=$present historical=$historical",
  async ({ saved, current, alive, pid, present, historical }) => {
    const candidate = "/transcripts/unverified.jsonl";
    const fallback = "/transcripts/scan-live.jsonl";
    const generation = publishedGeneration([
      fileEntry({ path: fallback, activity: "live", mtime: NOW / 1000 }),
      ...(present ? [fileEntry({ path: candidate, activity: "idle" })] : []),
    ]);
    const held = pid !== null && alive && (!saved || !current || saved === current);
    const snapshot = await agentLivenessSnapshot({ project: "viewer", liveOnly: true, limit: 1 }, corpusSources(generation, {
      probe: { now: () => NOW, pidAlive: () => alive, processIdentity: () => current },
      flows: () => [{ reviewerMode: "headless", state: historical ? "spawning" : "reviewing", rounds: [{
        reviewerPath: candidate, reviewerPid: pid, reviewerIdentity: saved,
      }, ...(historical ? [{}] : [])] }] as unknown as Flow[],
      describeTranscript: async (target) => {
        expect(held).toBe(true);
        expect(target).toBe(candidate);
        return { path: target, project: "viewer", title: "candidate", engine: "codex", mtimeMs: NOW - 60_000,
          sizeBytes: 4096, conversationId: null, activity: null, activityReason: null };
      },
      transcriptEvidence: async (_engine, target) => ({ turn: "busy", lastRecordTs: target === candidate ? NOW - 12 * 60 * 60_000 : NOW - 1_000 }),
    }));
    expect(snapshot.conversations.map((row) => row.transcriptPath)).toEqual([held ? candidate : fallback]);
    expect(snapshot.selection).toMatchObject({ recovered: held && !present ? 1 : 0, recoveryTruncated: false, selected: 1, hydrated: 1 });
  },
);

/** The roles of the live owners the census binds to a conversation, as the
    update drain reads them (docs/design/update-drain-liveness.md, R2, R10). */
function liveRoles(registry: RegistryFile, conversationId: string, probe: ReturnType<typeof livenessProbe>): string[] {
  const census = registryOwners(registry, [], probe);
  return censusIndex(registry).boundTo(census.owners, { conversationId })
    .filter((owner) => ownerProcessAlive(owner, probe)).map((owner) => owner.role).sort();
}

test("an older completed receipt cannot hide newer pending setup custody", () => {
  const process = { pid: 4242, startIdentity: "start" };
  const previous = { launchId: "previous", conversationId: "conversation_host", transport: "structured",
    state: "completed", verifiedHost: { agent: process }, admissionOwner: null } as unknown as SpawnReceipt;
  const pending = { ...previous, launchId: "pending", state: "starting", verifiedHost: null, admissionOwner: process } as SpawnReceipt;
  const registry = { entries: {}, receipts: { previous, pending }, conversationAliases: {}, conversations: {} } as unknown as RegistryFile;
  const probe = { now: () => NOW, pidAlive: () => true, processIdentity: () => "start" };
  expect(liveRoles(registry, "conversation_host", probe)).toEqual(["host", "setup"]);
  delete registry.receipts.pending;
  expect(liveRoles(registry, "conversation_host", probe)).toEqual(["host"]);
});

test.each([
  { owner: "admission", state: "starting", alive: true, saved: "start", held: true },
  { owner: "admission", state: "starting", alive: true, saved: null, held: true },
  { owner: "admission", state: "starting", alive: false, saved: "start", held: false },
  { owner: "admission", state: "starting", alive: true, saved: "reused", held: false },
  { owner: "admission", state: "completed", alive: true, saved: "start", held: false },
  { owner: "verified", state: "completed", alive: true, saved: "start", held: true },
  { owner: "pane", state: "pane-bound", alive: true, saved: "start", held: true },
].flatMap((owner) => [false, true].map((present) => ({ ...owner, present }))))(
  "receipt custody shares fallback, record and inventory verdict: $owner $state alive=$alive saved=$saved present=$present",
  async ({ owner, state, alive, saved, held, present }) => {
    const candidate = "/transcripts/receipt-owned.jsonl";
    const process = { pid: 4242, startIdentity: saved };
    const receipt = {
      launchId: "launch", conversationId: "conversation_old", artifactPath: candidate,
      transport: "structured", state,
      admissionOwner: owner === "admission" ? process : null,
      verifiedHost: owner === "verified" ? { agent: process } : null,
      pane: owner === "pane" ? { panePid: process } : null,
    } as unknown as SpawnReceipt;
    const registry = { entries: {}, receipts: { launch: receipt }, conversationAliases: { conversation_old: "conversation_canonical" },
      conversations: { conversation_canonical: { id: "conversation_canonical", engine: "codex", generations: [{ id: "session", path: candidate }] } },
    } as unknown as RegistryFile;
    const probe = { now: () => NOW, pidAlive: () => alive, processIdentity: () => "start" };
    const expected = !held ? [] : owner === "admission" ? ["setup"] : ["host"];
    expect(liveRoles(registry, "conversation_canonical", probe)).toEqual(expected);
    expect(liveRoles(registry, "conversation_old", probe)).toEqual(expected);
    const generation = publishedGeneration(present ? [fileEntry({ path: candidate, conversationId: "conversation_canonical", activity: "stalled" })] : []);
    const shared = corpusSources(generation, {
      probe, registrySnapshot: () => registry,
      describeTranscript: async (target) => ({ path: target, project: "viewer", title: "candidate", engine: "codex", mtimeMs: FROZEN_AT,
        sizeBytes: 4096, conversationId: "conversation_canonical", activity: null, activityReason: null }),
      transcriptEvidence: async () => ({ turn: "busy", lastRecordTs: FROZEN_AT }),
    });
    const direct = await agentLivenessSnapshot({ conversationId: "conversation_canonical", limit: 1 }, shared);
    expect(direct.conversations).toHaveLength(1);
    expect(livenessRecordIsLive(direct.conversations[0]!)).toBe(held);
    const corpus = await agentLivenessSnapshot({ project: "viewer", liveOnly: true, limit: 1 }, shared);
    expect(corpus.conversations.map((record) => record.transcriptPath)).toEqual(held ? [candidate] : []);
    expect(corpus.selection.recovered).toBe(held && !present ? 1 : 0);
  },
);

test.each([false, true])("tool-only provider wait survives owner selection with present=%s", async (present) => {
  const dir = sandbox();
  const current = path.join(dir, "tool-wait.jsonl");
  const history = path.join(dir, "history.jsonl");
  fs.writeFileSync(current, JSON.stringify({
    type: "user", timestamp: new Date(NOW - 1_000).toISOString(),
    message: { content: [{ type: "tool_result", tool_use_id: "call", content: "ok" }] },
  }) + "\n");
  const generation = publishedGeneration([
    fileEntry({ path: history, project: PROJECT, activity: "live", mtime: NOW / 1000 }),
    ...(present ? [fileEntry({ path: current, project: PROJECT, engine: "claude", activity: "idle", mtime: (NOW - 60_000) / 1000 })] : []),
  ]);
  const retryAt = new Date(NOW + 60_000).toISOString();
  const snapshot = await agentLivenessSnapshot({ project: PROJECT, liveOnly: true, limit: 1 }, corpusSources(generation, {
    registrySnapshot: () => ({ entries: {
      current: (() => {
        const entry = { ...structuredEntry(current, 4242), accountId: "account-a" };
        return { ...entry, structuredHost: { ...entry.structuredHost!, providerRetry: { at: new Date(NOW - 90_000).toISOString(), retryAt, status: 429, error: "rate_limit" } } };
      })(),
    }, conversations: {} }) as unknown as RegistryFile,
    describeTranscript: async (target) => describedTranscript(target, PROJECT, NOW - 60_000),
    transcriptEvidence: async (engine, target) => {
      const evidence = await readLivenessTranscriptEvidence(engine, target);
      expect(evidence).toMatchObject({ lastRecordTs: NOW - 1_000, providerProgressAt: null });
      return { ...evidence!, turn: "busy" };
    },
  }));
  expect(snapshot.conversations[0]).toMatchObject({ transcriptPath: current, lifecycle: "waiting", reason: "provider_throttled", retryAt });
  expect(snapshot.selection).toMatchObject({ selected: 1, hydrated: 1, recovered: present ? 0 : 1 });
});

test("recovery deduplicates owners before final truncation and hydration", async () => {
  const dir = sandbox();
  const current = path.join(dir, "current.jsonl");
  const alias = path.join(dir, "alias.jsonl");
  const cached = path.join(dir, "cached.jsonl");
  const generation = publishedGeneration([fileEntry({ path: cached, activity: "live", mtime: NOW / 1000 })]);
  const hydrated: string[] = [];
  const snapshot = await agentLivenessSnapshot({ liveOnly: true, limit: 2 }, corpusSources(generation, {
    registrySnapshot: () => ({ entries: {
      current: structuredEntry(current, 4242), alias: structuredEntry(alias, 4242),
    }, conversations: {} }) as unknown as RegistryFile,
    describeTranscript: async () => ({ path: current, project: PROJECT, title: "owner", engine: "codex", mtimeMs: NOW - 60_000, conversationId: null, activity: null, activityReason: null }),
    transcriptEvidence: async (_engine, target) => {
      hydrated.push(target);
      return { turn: "busy", lastRecordTs: NOW - 1_000 };
    },
  }));
  expect(snapshot.conversations.map((row) => row.transcriptPath)).toEqual([current, cached]);
  expect(hydrated).toEqual([current, cached]);
  expect(snapshot.selection).toMatchObject({ matched: 2, selected: 2, recovered: 1, hydrated: 2, recoveryTruncated: false });
});

test("a limit of ten hydrates at most ten transcript tails out of a thousand project rows (#860)", async () => {
  const dir = sandbox();
  const corpus = productionShapedCorpus(dir);
  const generation = publishedGeneration(corpus.files);
  let hydrations = 0;

  const snapshot = await agentLivenessSnapshot(
    { project: PROJECT, limit: 10 },
    corpusSources(generation, {
      transcriptEvidence: async () => {
        hydrations += 1;
        return { turn: "idle" as const, lastRecordTs: NOW - 60_000 };
      },
    }),
  );

  expect(snapshot.count).toBe(10);
  expect(hydrations).toBe(10);
  expect(snapshot.selection.matched).toBe(1_001);
  expect(snapshot.selection.selected).toBe(10);
});

test("the multi-gigabyte transcript is selected from metadata and never opened for a metadata-only read (#860)", async () => {
  const dir = sandbox();
  const corpus = productionShapedCorpus(dir);
  const generation = publishedGeneration(corpus.files);
  const opened: string[] = [];

  const liveRead = await agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 10 },
    corpusSources(generation, {
      transcriptEvidence: async (engine, transcriptPath) => {
        opened.push(transcriptPath);
        return readLivenessTranscriptEvidence(engine, transcriptPath);
      },
    }),
  );

  /* Present in the generation, absent from every read. */
  expect(corpus.files.some((entry) => entry.path === corpus.hugePath)).toBe(true);
  expect(liveRead.conversations.map((record) => record.transcriptPath)).not.toContain(corpus.hugePath);
  expect(opened).not.toContain(corpus.hugePath);

  /* When it IS selected, the evidence read stays a bounded tail: every byte
     read out of the three-gigabyte file is counted, and it is the tail. */
  let hugeBytesRead = 0;
  const open = fs.promises.open.bind(fs.promises);
  const opens = spyOn(fs.promises, "open").mockImplementation((async (...args: Parameters<typeof fs.promises.open>) => {
    const handle = await open(...args);
    if (args[0] === corpus.hugePath) {
      const read = handle.read.bind(handle) as (...readArgs: unknown[]) => Promise<{ bytesRead: number }>;
      Object.assign(handle, {
        read: async (...readArgs: unknown[]) => {
          const result = await read(...readArgs);
          hugeBytesRead += result.bytesRead;
          return result;
        },
      });
    }
    return handle;
  }) as typeof fs.promises.open);
  const hugeRead = await agentLivenessSnapshot(
    { project: PROJECT, limit: 1, stallAfterMs: 60_000 },
    corpusSources(generation, {
      selectInventory: async (request, options) => {
        const selection = await completedGenerationSelection(
          { ...request, query: "huge-history" },
          { completedFileScan: generation.read, signal: options?.signal ?? null },
        );
        return selection;
      },
    }),
  ).finally(() => { opens.mockRestore(); });

  expect(hugeRead.conversations[0]!.transcriptPath).toBe(corpus.hugePath);
  expect(hugeRead.conversations[0]!.evidenceSource).toBe("transcript");
  expect(hugeBytesRead).toBeGreaterThan(0);
  expect(hugeBytesRead).toBeLessThanOrEqual(1024 * 1024);
});

test("twenty concurrent project reads share one completed generation and stay bounded (#860)", async () => {
  const dir = sandbox();
  const corpus = productionShapedCorpus(dir);
  const generation = publishedGeneration(corpus.files, { coldDelayMs: 5 });

  const before = process.memoryUsage().rss;
  const startedAt = performance.now();
  const snapshots = await Promise.all(Array.from({ length: 20 }, () => agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 10 },
    corpusSources(generation),
  )));
  const elapsedMs = performance.now() - startedAt;
  const rssDeltaBytes = process.memoryUsage().rss - before;

  expect(generation.starts()).toBe(1);
  expect(generation.reads()).toBe(20);
  expect(snapshots.every((snapshot) => snapshot.selection.generation === 12)).toBe(true);
  expect(snapshots.every((snapshot) => snapshot.count === 6)).toBe(true);
  expect(snapshots.every((snapshot) => snapshot.selection.hydrated === 6)).toBe(true);
  /* Sharing is proved by the counters above; the RSS bar is a coarse backstop
     for what counters cannot see. It tracks what this actually costs — ~85 MiB
     of transient snapshot clones — with room for GC timing, so a regression
     that reintroduced per-caller corpus work moves it. The time is reported,
     never asserted (#1761). */
  console.log(JSON.stringify({ probe: "liveness-twenty-concurrent", ms: Math.round(elapsedMs) }));
  expect(rssDeltaBytes).toBeLessThan(256 * 1024 * 1024);
});

test("a cancelled caller stops the read and starts no further transcript evidence (#860)", async () => {
  const dir = sandbox();
  const corpus = productionShapedCorpus(dir);
  const generation = publishedGeneration(corpus.files);
  const controller = new AbortController();
  const started: string[] = [];

  const pending = agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 10, signal: controller.signal },
    corpusSources(generation, {
      transcriptEvidence: async (_engine, transcriptPath) => {
        started.push(transcriptPath);
        if (started.length === 1) controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 2));
        return { turn: "busy" as const, lastRecordTs: NOW - 1_000 };
      },
    }),
  );

  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  const settled = started.length;
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(started.length).toBe(settled);
  expect(settled).toBeLessThan(6);
});

test("a caller cancelled before the generation is read never touches it (#860)", async () => {
  const dir = sandbox();
  const corpus = productionShapedCorpus(dir);
  const generation = publishedGeneration(corpus.files);
  const controller = new AbortController();
  controller.abort();

  await expect(agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 10, signal: controller.signal },
    corpusSources(generation),
  )).rejects.toMatchObject({ name: "AbortError" });
  expect(generation.reads()).toBe(0);
});

test("phase timings are reported as bare numbers, carrying no identity (#860)", async () => {
  const dir = sandbox();
  const corpus = productionShapedCorpus(dir);
  const generation = publishedGeneration(corpus.files);

  const snapshot = await agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 10 },
    corpusSources(generation),
  );

  expect(Object.keys(snapshot.timings).sort()).toEqual([
    "evidenceReadMs",
    "inventorySelectionMs",
    "journalProjectionMs",
    "serializationMs",
    "totalMs",
  ]);
  for (const value of Object.values(snapshot.timings)) {
    expect(typeof value).toBe("number");
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
  }
  /* Nothing in the phase report can name a path, a project or an account. */
  const reported = { ...snapshot.timings, ...snapshot.selection };
  for (const [key, value] of Object.entries(reported)) {
    if (key === "scope" || key === "cacheStatus" || key === "budget") continue;
    expect(typeof value === "number" || typeof value === "boolean").toBe(true);
  }
});

test("the evidence budget degrades extra rows to the scan projection instead of reading unbounded tails (#860)", async () => {
  const dir = sandbox();
  const corpus = productionShapedCorpus(dir);
  const generation = publishedGeneration(corpus.files);
  let hydrations = 0;

  const snapshot = await agentLivenessSnapshot(
    { project: PROJECT, limit: 50, evidenceByteBudget: 4 * 4096 },
    corpusSources(generation, {
      transcriptEvidence: async () => {
        hydrations += 1;
        return { turn: "busy" as const, lastRecordTs: NOW - 1_000 };
      },
    }),
  );

  expect(hydrations).toBe(4);
  expect(snapshot.count).toBe(50);
  expect(snapshot.selection).toMatchObject({ hydrated: 4, projected: 46, budget: "byte_budget" });
  /* The unread rows still answer honestly, from the generation's projection. */
  expect(snapshot.conversations.filter((record) => record.evidenceSource === "projection")).toHaveLength(46);
});

test("a runtime-hosted conversation survives the liveness filter the completed generation still calls idle (#860)", async () => {
  const dir = sandbox();
  const agentPath = path.join(dir, "just-launched.jsonl");
  fs.writeFileSync(agentPath, liveTranscriptText(NOW - 1_000), "utf8");
  const generation = publishedGeneration([
    fileEntry({ path: agentPath, project: PROJECT, engine: "claude", activity: "idle", activityReason: "mtime_old", conversationId: "conversation_new" }),
    fileEntry({ path: path.join(dir, "old.jsonl"), project: PROJECT, activity: "idle", activityReason: "mtime_old", conversationId: "conversation_old" }),
  ]);

  const snapshot = await agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 10 },
    corpusSources(generation, {
      registrySnapshot: () => ({
        entries: { "claude:just-launched": structuredEntry(agentPath, 4242) },
        conversations: {},
      }) as unknown as RegistryFile,
    }),
  );

  expect(snapshot.conversations.map((record) => record.transcriptPath)).toEqual([agentPath]);
});

test("a targeted read never consults the completed generation (#860)", async () => {
  const dir = sandbox();
  const agentPath = path.join(dir, "targeted.jsonl");
  fs.writeFileSync(agentPath, liveTranscriptText(NOW - 1_000), "utf8");
  const generation = publishedGeneration([]);

  const snapshot = await agentLivenessSnapshot(
    { transcriptPath: agentPath, limit: 1 },
    corpusSources(generation, {
      describeTranscript: async (transcriptPath) => ({
        path: transcriptPath,
        project: PROJECT,
        title: "targeted agent",
        engine: "claude",
        mtimeMs: NOW - 1_000,
        conversationId: null,
        activity: null,
        activityReason: null,
      }),
    }),
  );

  expect(snapshot.count).toBe(1);
  expect(snapshot.selection.scope).toBe("targeted");
  expect(generation.reads()).toBe(0);
});

test("rows the evidence budget degraded never reach the journal as durable alarms (#860)", async () => {
  const dir = sandbox();
  /* Three mid-turn transcripts under live hosts, all six hours silent: every
     one of them reads as `stalled`. Only the row whose tail was actually read
     may be journaled. */
  const paths = ["read.jsonl", "degraded-a.jsonl", "degraded-b.jsonl"].map((name) => path.join(dir, name));
  for (const target of paths) fs.writeFileSync(target, liveTranscriptText(FROZEN_AT), "utf8");
  const generation = publishedGeneration(paths.map((target, index) => fileEntry({
    path: target,
    project: PROJECT,
    engine: "claude",
    conversationId: `conversation_budget_${index}`,
    activity: "live",
    activityReason: "jsonl_turn_open",
    mtime: Math.floor(FROZEN_AT / 1000),
    size: 4096,
  })));

  const snapshot = await agentLivenessSnapshot(
    /* One row's worth of budget: the first is read, the rest are projected. */
    { project: PROJECT, limit: 10, evidenceByteBudget: 4096 },
    corpusSources(generation, {
      registrySnapshot: () => ({
        entries: Object.fromEntries(paths.map((target, index) => [`claude:budget-${index}`, structuredEntry(target, 4242 + index)])),
        conversations: {},
      }) as unknown as RegistryFile,
      transcriptEvidence: async () => ({ turn: "busy" as const, lastRecordTs: FROZEN_AT }),
    }),
  );

  expect(snapshot.count).toBe(3);
  expect(snapshot.stalledCount).toBe(1);
  /* Both counts require transcript evidence; projected rows carry no stall. */
  expect(snapshot.stalledConfirmedCount).toBe(1);
  expect(snapshot.selection).toMatchObject({ hydrated: 1, unreadable: 0, projected: 2, budget: "byte_budget" });

  const events = projectLivenessEvents(snapshot.conversations);
  expect(events.map((event) => event.type)).toEqual(["agent_stalled"]);
  expect(events[0]!.conversationId).toBe("conversation_budget_0");
});

test("a cold generation does not spend the hydration deadline before hydration starts (#860)", async () => {
  const dir = sandbox();
  const corpus = productionShapedCorpus(dir);
  const generation = publishedGeneration(corpus.files);
  let clock = NOW;

  const snapshot = await agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 10, evidenceDeadlineMs: 2_000 },
    corpusSources(generation, {
      now: () => clock,
      selectInventory: async (request, options) => {
        const selection = await completedGenerationSelection(request, {
          completedFileScan: generation.read,
          signal: options?.signal ?? null,
        });
        /* The cold generation took thirty seconds to publish — ten times the
           hydration budget, and none of it hydration's to spend. */
        clock += 30_000;
        return selection;
      },
    }),
  );

  expect(snapshot.selection).toMatchObject({ hydrated: 6, projected: 0, budget: "complete" });
  expect(snapshot.conversations.every((record) => record.evidenceSource === "transcript")).toBe(true);
});

test("the hydration deadline stops the pass and leaves the remaining rows on the projection (#860)", async () => {
  const dir = sandbox();
  const corpus = productionShapedCorpus(dir);
  const generation = publishedGeneration(corpus.files);
  let clock = NOW;

  const snapshot = await agentLivenessSnapshot(
    { project: PROJECT, limit: 10, evidenceDeadlineMs: 1_000, evidenceConcurrency: 1 },
    corpusSources(generation, {
      now: () => clock,
      transcriptEvidence: async () => {
        /* Four hundred milliseconds a tail: the budget buys three. */
        clock += 400;
        return { turn: "busy" as const, lastRecordTs: clock - 1_000 };
      },
    }),
  );

  expect(snapshot.selection).toMatchObject({ hydrated: 3, unreadable: 0, projected: 7, budget: "deadline" });
  expect(snapshot.conversations.filter((record) => record.evidenceSource === "transcript")).toHaveLength(3);
  expect(snapshot.conversations.filter((record) => record.evidenceSource === "projection")).toHaveLength(7);
});

test("a tail that was read and could not be used is unreadable, not unattempted (#860)", async () => {
  const dir = sandbox();
  const corpus = productionShapedCorpus(dir);
  const generation = publishedGeneration(corpus.files);
  const torn = corpus.livePaths[0]!;

  const snapshot = await agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 10 },
    corpusSources(generation, {
      /* `readLivenessTranscriptEvidence` answers null for a torn or racing
         tail. That is a read that failed, and the report must not present it as
         a read that never happened. */
      transcriptEvidence: async (_engine, transcriptPath) => transcriptPath === torn
        ? null
        : { turn: "busy" as const, lastRecordTs: NOW - 10_000 },
    }),
  );

  expect(snapshot.selection).toMatchObject({ hydrated: 6, unreadable: 1, projected: 0, budget: "complete" });
  const labels = snapshot.conversations.map((record) => record.evidenceSource);
  expect(labels.filter((label) => label === "unreadable")).toHaveLength(1);
  expect(labels.filter((label) => label === "transcript")).toHaveLength(5);
  /* The two halves of the report agree by construction. */
  expect(labels.filter((label) => label === "projection")).toHaveLength(snapshot.selection.projected);
  expect(snapshot.selection.hydrated).toBe(snapshot.count - snapshot.selection.projected);
  /* An unusable tail is no evidence at all, so it is not journaled either. */
  expect(projectLivenessEvents(snapshot.conversations.filter((record) => record.evidenceSource === "unreadable"))).toEqual([]);
});

/** One transcript described the way `describeTranscriptPath` describes it, with
    no scan projection to carry — the shape identity recovery works from. */
function describedTranscript(transcriptPath: string, project: string, mtimeMs: number): LivenessTranscript {
  return {
    path: transcriptPath,
    project,
    title: "just spawned",
    engine: "claude",
    mtimeMs,
    sizeBytes: fs.statSync(transcriptPath).size,
    conversationId: null,
    activity: null,
    activityReason: null,
  };
}

test("a launch newer than the completed generation is recovered by identity, not missed (#860)", async () => {
  const dir = sandbox();
  /* The orchestrator spawned this a moment ago and is polling to confirm it
     started. The generation predates the file, so no filter widening can reach
     it — only the registry knows it exists. */
  const spawned = path.join(dir, "just-spawned.jsonl");
  fs.writeFileSync(spawned, liveTranscriptText(NOW - 1_000), "utf8");
  const older = path.join(dir, "older.jsonl");
  const generation = publishedGeneration([fileEntry({
    path: older,
    project: PROJECT,
    engine: "claude",
    conversationId: "conversation_older",
    activity: "idle",
    activityReason: "mtime_old",
    mtime: Math.floor((NOW - 7_200_000) / 1000),
  })]);
  const described: string[] = [];

  const snapshot = await agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 10 },
    corpusSources(generation, {
      registrySnapshot: () => ({
        entries: { "claude:just-spawned": structuredEntry(spawned, 4242) },
        conversations: {},
      }) as unknown as RegistryFile,
      describeTranscript: async (transcriptPath) => {
        described.push(transcriptPath);
        return describedTranscript(transcriptPath, PROJECT, NOW - 1_000);
      },
    }),
  );

  expect(snapshot.conversations.map((record) => record.transcriptPath)).toEqual([spawned]);
  expect(snapshot.conversations[0]!.lifecycle).toBe("running");
  expect(snapshot.conversations[0]!.evidenceSource).toBe("transcript");
  /* One stat per unseen active host, and the report says the catalog was behind
     rather than presenting a clean empty answer. */
  expect(described).toEqual([spawned]);
  expect(snapshot.selection).toMatchObject({ recovered: 1, matched: 1, selected: 1, hydrated: 1 });
});

test("identity recovery honours the project filter and the row limit (#860)", async () => {
  const dir = sandbox();
  const mine = path.join(dir, "mine.jsonl");
  const theirs = path.join(dir, "theirs.jsonl");
  for (const target of [mine, theirs]) fs.writeFileSync(target, liveTranscriptText(NOW - 1_000), "utf8");
  const stale = path.join(dir, "stale-live.jsonl");
  fs.writeFileSync(stale, liveTranscriptText(NOW - 600_000), "utf8");
  const generation = publishedGeneration([fileEntry({
    path: stale,
    project: PROJECT,
    engine: "claude",
    conversationId: "conversation_stale",
    activity: "live",
    activityReason: "jsonl_turn_open",
    mtime: Math.floor((NOW - 600_000) / 1000),
  })]);

  const snapshot = await agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 1 },
    corpusSources(generation, {
      registrySnapshot: () => ({
        entries: {
          "claude:mine": structuredEntry(mine, 4242),
          "claude:theirs": structuredEntry(theirs, 4243),
        },
        conversations: {},
      }) as unknown as RegistryFile,
      describeTranscript: async (transcriptPath) => describedTranscript(
        transcriptPath,
        transcriptPath === theirs ? "another-project" : PROJECT,
        NOW - 1_000,
      ),
    }),
  );

  /* The other project's host is described and dropped; the recovered row is
     newer than the generation's, so it takes the single slot. */
  expect(snapshot.conversations.map((record) => record.transcriptPath)).toEqual([mine]);
  expect(snapshot.selection).toMatchObject({ recovered: 1, selected: 1 });
});

test("a catalogued hosted transcript refreshes identity without counting as recovery (#860)", async () => {
  const dir = sandbox();
  const hosted = path.join(dir, "hosted.jsonl");
  fs.writeFileSync(hosted, liveTranscriptText(NOW - 1_000), "utf8");
  const generation = publishedGeneration([fileEntry({
    path: hosted,
    project: PROJECT,
    engine: "claude",
    conversationId: "conversation_hosted",
    activity: "idle",
    activityReason: "mtime_old",
  })]);
  let describes = 0;

  const snapshot = await agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 10 },
    corpusSources(generation, {
      registrySnapshot: () => ({
        entries: { "claude:hosted": structuredEntry(hosted, 4242) },
        conversations: {},
      }) as unknown as RegistryFile,
      describeTranscript: async (transcriptPath) => {
        describes += 1;
        return describedTranscript(transcriptPath, PROJECT, NOW - 1_000);
      },
    }),
  );

  expect(snapshot.conversations.map((record) => record.transcriptPath)).toEqual([hosted]);
  expect(describes).toBe(1);
  expect(snapshot.selection.recovered).toBe(0);
});

test("a non-finite evidence concurrency falls back to the default instead of hydrating nothing (#860)", async () => {
  const dir = sandbox();
  const corpus = productionShapedCorpus(dir);
  const generation = publishedGeneration(corpus.files);

  const snapshot = await agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 10, evidenceConcurrency: Number.NaN },
    corpusSources(generation),
  );

  /* Zero workers would read nothing while still reporting `complete`: the one
     way the report's two halves could disagree. */
  expect(snapshot.selection).toMatchObject({ hydrated: 6, projected: 0, budget: "complete" });
  expect(snapshot.conversations.every((record) => record.evidenceSource === "transcript")).toBe(true);
});

test("the projection timing covers the per-row host and lineage resolution (#860)", async () => {
  const dir = sandbox();
  const paths = ["a.jsonl", "b.jsonl", "c.jsonl"].map((name) => path.join(dir, name));
  for (const target of paths) fs.writeFileSync(target, liveTranscriptText(NOW - 1_000), "utf8");
  const generation = publishedGeneration(paths.map((target, index) => fileEntry({
    path: target,
    project: PROJECT,
    engine: "claude",
    conversationId: `conversation_timing_${index}`,
    activity: "live",
    activityReason: "jsonl_turn_open",
  })));

  /* On a stepped phase clock the phases are exact: host resolution is the only
     thing that moves it, five milliseconds per call, so whichever phase owns
     that resolution owns exactly those milliseconds and no other phase owns any. */
  let clock = 0;
  let resolutions = 0;
  const snapshot = await agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 10 },
    corpusSources(generation, {
      phaseClock: () => clock,
      registrySnapshot: () => ({
        entries: Object.fromEntries(paths.map((target, index) => [`claude:timing-${index}`, structuredEntry(target, 4242 + index)])),
        conversations: {},
      }) as unknown as RegistryFile,
      probe: {
        now: () => NOW,
        pidAlive: () => {
          resolutions += 1;
          clock += 5;
          return true;
        },
        processIdentity: () => "start-token-of-a-dead-host",
      },
    }),
  );

  expect(snapshot.count).toBe(3);
  /* Three rows, five milliseconds of host resolution each: the projection
     phase owns it, not serialization. */
  expect(snapshot.timings.journalProjectionMs).toBe(5 * resolutions);
  expect(resolutions).toBeGreaterThanOrEqual(3);
  expect(snapshot.timings.serializationMs).toBe(0);
});

test("the default byte budget covers the default row limit (#860)", async () => {
  const dir = sandbox();
  /* A hundred rows whose transcripts are far bigger than one tail, so every row
     charges the full 128 KiB. A fixed 8 MiB budget stopped at row 64 on every
     call, deterministically, and the journal then never recorded those rows. */
  const rows = Array.from({ length: 100 }, (_, index) => fileEntry({
    path: path.join(dir, `big-${index}.jsonl`),
    project: PROJECT,
    engine: "claude",
    conversationId: `conversation_big_${index}`,
    activity: "live",
    activityReason: "jsonl_turn_open",
    mtime: Math.floor((NOW - index * 1_000) / 1000),
    size: 4 * 1024 * 1024,
  }));
  const generation = publishedGeneration(rows);

  const snapshot = await agentLivenessSnapshot(
    { project: PROJECT },
    corpusSources(generation, {
      transcriptEvidence: async () => ({ turn: "busy" as const, lastRecordTs: NOW - 1_000 }),
    }),
  );

  expect(snapshot.count).toBe(100);
  expect(snapshot.selection).toMatchObject({ hydrated: 100, projected: 0, budget: "complete" });
  expect(snapshot.selection.evidenceBytes).toBe(100 * 131_072);
});

test("an over-cap identity recovery keeps the newest hosts and says it was truncated (#860)", async () => {
  const dir = sandbox();
  /* Registry entries iterate oldest-first. The rot at the front — active
     statuses whose transcripts no longer exist — would fill every cap slot on
     every call and crowd out the launch recovery exists for. */
  const hosted = Array.from({ length: HOSTED_RECOVERY_MAX + 2 }, (_, index) => path.join(dir, `host-${index}.jsonl`));
  for (const target of hosted) fs.writeFileSync(target, liveTranscriptText(NOW - 1_000), "utf8");
  const generation = publishedGeneration([]);
  const described: string[] = [];

  const snapshot = await agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 200 },
    corpusSources(generation, {
      registrySnapshot: () => ({
        entries: Object.fromEntries(hosted.map((target, index) => [`claude:host-${index}`, structuredEntry(target, 4242 + index)])),
        conversations: {},
      }) as unknown as RegistryFile,
      describeTranscript: async (transcriptPath) => {
        described.push(transcriptPath);
        return describedTranscript(transcriptPath, PROJECT, NOW - 1_000);
      },
      transcriptEvidence: async () => ({ turn: "busy" as const, lastRecordTs: NOW - 1_000 }),
    }),
  );

  expect(described).toHaveLength(HOSTED_RECOVERY_MAX);
  expect(described).toContain(hosted.at(-1)!);
  expect(described).not.toContain(hosted[0]!);
  expect(snapshot.selection).toMatchObject({ recovered: HOSTED_RECOVERY_MAX, recoveryTruncated: true });
});

test("a transcript read that throws costs one row, not the whole snapshot (#860)", async () => {
  const dir = sandbox();
  const corpus = productionShapedCorpus(dir);
  const generation = publishedGeneration(corpus.files);
  const broken = corpus.livePaths[0]!;

  const snapshot = await agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 10 },
    corpusSources(generation, {
      transcriptEvidence: async (_engine, transcriptPath) => {
        if (transcriptPath === broken) throw new Error("EIO reading the tail");
        return { turn: "busy" as const, lastRecordTs: NOW - 10_000 };
      },
    }),
  );

  expect(snapshot.count).toBe(6);
  expect(snapshot.selection).toMatchObject({ hydrated: 6, unreadable: 1, projected: 0 });
  expect(snapshot.conversations.find((record) => record.transcriptPath === broken)!.evidenceSource).toBe("unreadable");
});

test("a cancelled caller still stops the pass when a read throws (#860)", async () => {
  const dir = sandbox();
  const corpus = productionShapedCorpus(dir);
  const generation = publishedGeneration(corpus.files);
  const controller = new AbortController();

  await expect(agentLivenessSnapshot(
    { project: PROJECT, liveOnly: true, limit: 10, signal: controller.signal },
    corpusSources(generation, {
      transcriptEvidence: async () => {
        controller.abort();
        /* The per-row catch must not swallow the caller going away. */
        throw new DOMException("cancelled", "AbortError");
      },
    }),
  )).rejects.toMatchObject({ name: "AbortError" });
});

test("a transcript recorded by a dead row and a live row reports the live host (docs/design/update-drain-liveness.md, finding 3)", async () => {
  const transcript = "/sessions/shared.jsonl";
  const dead = { ...structuredEntry(transcript, 4242), key: { engine: "codex", sessionId: "first" } } as AgentRegistryEntry;
  const live = { ...structuredEntry(transcript, 4243), key: { engine: "codex", sessionId: "second" }, status: "idle" } as AgentRegistryEntry;
  const registry = {
    entries: { "codex:first": dead, "codex:second": live },
    conversations: { conversation_shared: { id: "conversation_shared", engine: "codex", generations: [{ id: "first", path: transcript }] } },
  } as unknown as RegistryFile;
  const read = await agentLivenessSnapshot({ transcriptPath: transcript }, sources({
    listFiles: async () => { throw new Error("a targeted query must not run the inventory sweep"); },
    describeTranscript: async (requested) => ({ path: requested, project: "viewer", title: "agent", engine: "codex",
      mtimeMs: FROZEN_AT, conversationId: null, activity: null, activityReason: null }),
    registrySnapshot: () => registry,
    pipelines: () => [],
    transcriptEvidence: async () => ({ turn: "idle", lastRecordTs: FROZEN_AT }),
    probe: { now: () => NOW, pidAlive: (pid) => pid === 4243, processIdentity: () => "start-token-of-a-dead-host" },
  }));
  expect(read.conversations).toMatchObject([{ host: { state: "alive", pid: 4243 }, reason: "host_alive_turn_idle" }]);
});

const RECOVERED_WRITER_IDENTITY = `4242:${(NOW - 4 * 60_000) / 1_000}:0`;

/** A current writer has closed the turn whose native tool result stayed open. */
function recoveredIdleWriter(oversizedResult = false) {
  const dir = sandbox();
  const transcript = path.join(dir, "recovered-seat.jsonl");
  const sessionId = path.basename(dir);
  const at = new Date(NOW - 5 * 60_000).toISOString();
  fs.writeFileSync(transcript, [
    { type: "assistant", uuid: "tool-call", timestamp: at, message: { role: "assistant", content: [{ type: "tool_use", id: "tool-one", name: "create_pipeline", input: {} }] } },
    { type: "user", uuid: "tool-result", timestamp: at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-one", content: oversizedResult ? "x".repeat(150 * 1024) : "created" }] } },
    // The predecessor stopped journaling; native frames continued before recovery.
    { type: "attachment", uuid: "gap-attachment", parentUuid: "tool-result", timestamp: new Date(Date.parse(at) + 1).toISOString(), attachment: { type: "total_tokens_reminder" } },
    { type: "assistant", uuid: "gap-thinking", parentUuid: "gap-attachment", timestamp: new Date(Date.parse(at) + 2_000).toISOString(), message: { role: "assistant", content: [{ type: "thinking", thinking: "continue" }] } },
    { type: "assistant", uuid: "gap-call", parentUuid: "gap-thinking", timestamp: new Date(Date.parse(at) + 19_000).toISOString(), message: { role: "assistant", content: [{ type: "tool_use", id: "tool-two", name: "create_pipeline", input: {} }] } },
    { type: "user", uuid: "gap-result", parentUuid: "gap-call", timestamp: new Date(Date.parse(at) + 20_000).toISOString(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-two", content: "created" }] } },
  ].map(record => JSON.stringify(record)).join("\n") + "\n");
  const entry: AgentRegistryEntry = {
    ...structuredEntry(transcript, 4242), status: "idle",
    key: { engine: "claude", sessionId },
    claimEpoch: 3,
    claimOwner: `structured-host:${JSON.stringify({ pid: 4242, startIdentity: RECOVERED_WRITER_IDENTITY })}`,
    structuredHost: { ...structuredEntry(transcript, 4242).structuredHost!, kind: "claude-broker",
      process: { pid: 4242, startIdentity: RECOVERED_WRITER_IDENTITY }, writerClaimEpoch: 3, eventCursor: 5 },
  };
  const registry = { entries: { seat: entry }, conversations: {
    conversation_seat: { id: "conversation_seat", engine: "claude", generations: [{ id: sessionId, path: transcript }], turn: { state: "busy" } },
  } } as unknown as RegistryFile;
  const ledger = new FileRuntimeEventStore(statePath("structured-host-events"));
  ledger.append(sessionId, { kind: "turn-started", turnId: "old-turn", seq: 1 });
  ledger.append(sessionId, { kind: "item", turnId: "old-turn", phase: "completed", item: { type: "assistant", uuid: "tool-call", timestamp: at }, seq: 2 });
  ledger.append(sessionId, { kind: "item", turnId: "old-turn", phase: "completed", item: { type: "user", uuid: "tool-result", timestamp: at }, seq: 3 });
  ledger.append(sessionId, { kind: "turn-ended", turnId: "old-turn", status: "error", seq: 4 });
  ledger.append(sessionId, { kind: "session-status", status: "idle", seq: 5 });
  const injected = sources({
    probe: { now: () => NOW, pidAlive: () => true, processIdentity: () => RECOVERED_WRITER_IDENTITY },
    listFiles: async () => [], registrySnapshot: () => registry, pipelines: () => [],
    describeTranscript: async () => ({ path: transcript, engine: "claude", project: "viewer", title: "seat", mtimeMs: NOW - 5 * 60_000,
      conversationId: "conversation_seat", activity: "live", activityReason: null }),
    transcriptEvidence: readLivenessTranscriptEvidence,
  });
  return { entry, registry, ledger, sessionId, transcript, injected,
    read: () => agentLivenessSnapshot({ reconcileStructuredIdle: true, conversationId: "conversation_seat", stallAfterMs: 40 * 60_000 }, injected) };
}

test.each([{ label: "retained anchor", oversized: false }, { label: "clipped anchor", oversized: true }])("current structured writer closure settles an open native tool result before the seat timeout: $label", async ({ oversized }) => {
  const f = recoveredIdleWriter(oversized);
  const native = (await readLivenessTranscriptEvidence("claude", f.transcript))!;
  expect(native.turn).toBe("busy");
  if (oversized) {
    expect(native.nativeTail?.integrity === "complete" && native.nativeTail.prefixTruncated).toBe(true);
    expect(native.nativeTail!.integrity === "complete" && native.nativeTail!.records.some(row => row.uuid === "tool-result")).toBe(false);
  }
  expect((await f.read()).conversations[0]).toMatchObject({
    turnState: "idle", lifecycle: "waiting", reason: "host_alive_turn_idle", host: { state: "alive" }, evidenceSource: "transcript",
  });
});


test.each([
  "gap-prompt", "gap-notification", "gap-queued-notification", "gap-native-queue", "gap-meta-prompt", "gap-unknown-parent", "gap-duplicate-frame", "gap-sidechain", "gap-missing-time", "gap-reversed-time", "gap-writer-boundary", "gap-unknown-birth", "gap-missing-anchor",
  "newer-turn", "newer-ledger-delta", "newer-native-queue", "newer-provider-work", "newer-native-prompt", "newer-unrecorded-frame", "owner-mismatch", "owner-unknown", "process-unknown", "owner-probe-unknown", "process-probe-unknown", "process-mismatch", "epoch-mismatch",
  "claim-unknown", "cursor-ahead", "cursor-behind", "sequence-gap", "idle-before-close", "missing-ledger", "torn-ledger", "unreadable-ledger",
  "session-mismatch", "pending-resume", "active-turn", "unknown-transcript", "unreadable-transcript",
] as const)("current writer idle evidence preserves conservative progression for %s", async control => {
  const f = recoveredIdleWriter();
  const host = f.entry.structuredHost!;
  const filename = statePath("structured-host-events", `${encodeURIComponent(f.sessionId)}.jsonl`);
  if (control.startsWith("gap-")) {
    const rows = fs.readFileSync(f.transcript, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const call = rows.find(row => row.uuid === "gap-call")!;
    const result = rows.find(row => row.uuid === "gap-result")!;
    if (control === "gap-prompt" || control === "gap-meta-prompt") {
      result.message.content = [{ type: "text", text: "new prompt before recovery" }];
      if (control === "gap-meta-prompt") result.isMeta = true;
    }
    if (control === "gap-notification") result.message.content = [{ type: "text", text: "<task-notification>finished</task-notification>" }];
    if (control === "gap-queued-notification") rows.push({ type: "attachment", uuid: "notification", parentUuid: "gap-result", attachment: { type: "queued_command", prompt: "<task-notification>finished</task-notification>" } });
    if (control === "gap-native-queue") rows.push({ type: "queue-operation", operation: "enqueue", timestamp: result.timestamp });
    if (control === "gap-unknown-parent") call.parentUuid = "unrelated-turn";
    if (control === "gap-duplicate-frame") { call.uuid = "gap-thinking"; result.parentUuid = "gap-thinking"; }
    if (control === "gap-sidechain") call.isSidechain = true;
    if (control === "gap-missing-time") delete call.timestamp;
    if (control === "gap-reversed-time") result.timestamp = new Date(NOW - 6 * 60_000).toISOString();
    if (control === "gap-writer-boundary") result.timestamp = new Date(NOW - 4 * 60_000).toISOString();
    if (control === "gap-unknown-birth") {
      host.process!.startIdentity = "opaque-writer";
      f.entry.claimOwner = `structured-host:${JSON.stringify({ pid: 4242, startIdentity: "opaque-writer" })}`;
      f.injected.probe.processIdentity = () => "opaque-writer";
    }
    if (control === "gap-missing-anchor") rows.splice(0, 2);
    fs.writeFileSync(f.transcript, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  }
  if (control === "newer-turn") {
    f.ledger.append(f.sessionId, { kind: "turn-started", turnId: "new-turn", seq: 6 });
    host.eventCursor = 6;
  }
  if (control === "newer-ledger-delta" || control === "newer-native-queue") {
    f.ledger.append(f.sessionId, control === "newer-ledger-delta"
      ? { kind: "delta", turnId: "old-turn", text: "new work", seq: 6 }
      : { kind: "native-queue-changed", threadId: f.sessionId, seq: 6 });
    host.eventCursor = 6;
  }
  if (control === "newer-provider-work" || control === "newer-native-prompt") fs.appendFileSync(f.transcript,
    JSON.stringify({ type: control === "newer-provider-work" ? "assistant" : "user", uuid: "new-native-work", timestamp: new Date(NOW - 1000).toISOString(),
      message: { role: control === "newer-provider-work" ? "assistant" : "user", content: [{ type: "text", text: "continue" }] } }) + "\n");
  if (control === "newer-unrecorded-frame") {
    f.ledger.append(f.sessionId, { kind: "item", turnId: null, phase: "completed", item: { type: "assistant", uuid: "not-yet-in-transcript" }, seq: 6 });
    host.eventCursor = 6;
  }
  if (control === "owner-probe-unknown" || control === "process-probe-unknown") {
    f.entry.claimOwner = `structured-host:${JSON.stringify({ pid: 4243, startIdentity: RECOVERED_WRITER_IDENTITY })}`;
    f.injected.probe.processIdentity = pid => pid === (control === "owner-probe-unknown" ? 4243 : 4242) ? null : RECOVERED_WRITER_IDENTITY;
  }
  if (control === "process-mismatch") host.process!.startIdentity = "old-process";
  if (control === "owner-mismatch") f.entry.claimOwner = `structured-host:${JSON.stringify({ pid: 4242, startIdentity: "previous-writer" })}`;
  if (control === "owner-unknown") f.entry.claimOwner = `structured-host:${JSON.stringify({ pid: 4242, startIdentity: null })}`;
  if (control === "process-unknown") host.process!.startIdentity = null;
  if (control === "epoch-mismatch") host.writerClaimEpoch = 2;
  if (control === "claim-unknown") f.entry.claimEpoch = host.writerClaimEpoch = 0;
  if (control === "cursor-ahead") host.eventCursor = 6;
  if (control === "cursor-behind") host.eventCursor = 4;
  if (control === "sequence-gap") fs.writeFileSync(filename, fs.readFileSync(filename, "utf8").replace('"seq":3', '"seq":9'));
  if (control === "idle-before-close") {
    const rows = fs.readFileSync(filename, "utf8").trim().split("\n").map(line => JSON.parse(line));
    [rows[3], rows[4]] = [rows[4], rows[3]];
    rows.forEach((row, i) => row.seq = i + 1);
    fs.writeFileSync(filename, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  }
  if (control === "missing-ledger") fs.unlinkSync(filename);
  if (control === "torn-ledger") fs.appendFileSync(filename, '{"kind":"turn-started"');
  if (control === "unreadable-ledger") fs.appendFileSync(filename, "not-json\n");
  if (control === "session-mismatch") f.registry.conversations.conversation_seat!.generations.at(-1)!.id = "other-session";
  if (control === "pending-resume") f.entry.pendingAction = "resume";
  if (control === "active-turn") host.activeTurnRef = "new-turn";
  if (control === "unknown-transcript") f.injected.transcriptEvidence = async () => ({ turn: "unknown", lastRecordTs: NOW - 1000 });
  if (control === "unreadable-transcript") f.injected.transcriptEvidence = async () => null;
  const row = (await f.read()).conversations[0]!;
  expect(row.turnState).not.toBe("idle");
  expect(row.reason).not.toBe("host_alive_turn_idle");
});

test.each(["registry-owner", "registry-epoch", "registry-session", "ledger-append", "transcript-append"] as const)(
  "current writer reconciliation refuses %s changing during the source read", async change => {
    const f = recoveredIdleWriter();
    const { readHostTurnRecord } = await import("@/lib/runtime/eventStore");
    f.injected.readHostTurnRecord = sessionId => {
      const record = readHostTurnRecord(sessionId);
      if (change === "registry-owner") f.entry.claimOwner = `structured-host:${JSON.stringify({ pid: 4242, startIdentity: "replacement" })}`;
      if (change === "registry-epoch") { f.entry.claimEpoch += 1; f.entry.structuredHost!.writerClaimEpoch += 1; }
      if (change === "registry-session") f.registry.conversations.conversation_seat!.generations.at(-1)!.id = "replacement-session";
      if (change === "ledger-append") f.ledger.append(sessionId, { kind: "turn-started", turnId: "replacement-turn", seq: 6 });
      if (change === "transcript-append") fs.appendFileSync(f.transcript, JSON.stringify({ type: "assistant", uuid: "new", message: { content: "working" } }) + "\n");
      return record;
    };
    expect((await f.read()).conversations[0]!.turnState).toBe("busy");
  },
);


test.each(["missing-clock", "missing-link", "unknown-link"] as const)("a clipped recovery anchor retains busy when its %s cannot be proven", async control => {
  const f = recoveredIdleWriter(true);
  if (control === "missing-clock") {
    const filename = statePath("structured-host-events", `${encodeURIComponent(f.sessionId)}.jsonl`);
    const rows = fs.readFileSync(filename, "utf8").trim().split("\n").map(line => JSON.parse(line));
    delete rows[2].item.timestamp;
    fs.writeFileSync(filename, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  } else {
    const rows = fs.readFileSync(f.transcript, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const attachment = rows.find(row => row.uuid === "gap-attachment")!;
    if (control === "missing-link") rows.splice(rows.indexOf(attachment), 1);
    else attachment.parentUuid = "other-turn";
    fs.writeFileSync(f.transcript, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  }
  expect((await f.read()).conversations[0]!.turnState).toBe("busy");
});

test("recovery ignores the native synthetic no-response written after the recording gap", async () => {
  const f = recoveredIdleWriter();
  fs.appendFileSync(f.transcript, JSON.stringify({ type: "assistant", uuid: "recovery-no-response", parentUuid: "gap-result",
    timestamp: new Date(NOW - 3 * 60_000).toISOString(), isApiErrorMessage: false,
    message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "No response requested." }] } }) + "\n");
  expect((await f.read()).conversations[0]).toMatchObject({ turnState: "idle", reason: "host_alive_turn_idle" });
});

test("general liveness keeps the orphan native turn for drain readers without seat reconciliation", async () => {
  const f = recoveredIdleWriter();
  const general = await agentLivenessSnapshot({ conversationId: "conversation_seat", stallAfterMs: 40 * 60_000 }, f.injected);
  expect(general.conversations[0]).toMatchObject({ turnState: "busy", lifecycle: "running", reason: "host_alive_turn_active" });
});

test("seat reconciliation reads the current structured owner when a live predecessor shares its transcript", async () => {
  const f = recoveredIdleWriter();
  const predecessor = structuredClone(f.entry);
  predecessor.key.sessionId = "previous-session";
  predecessor.status = "live";
  predecessor.structuredHost!.activeTurnRef = "previous-turn";
  predecessor.structuredHost!.process!.pid = 4243;
  f.registry.entries = { predecessor, seat: f.entry };
  f.registry.conversations.conversation_seat!.generations.unshift({ id: "previous-session", path: f.transcript } as never);
  expect((await f.read()).conversations[0]).toMatchObject({ turnState: "idle", reason: "host_alive_turn_idle" });
  const general = await agentLivenessSnapshot({ conversationId: "conversation_seat" }, f.injected);
  expect(general.conversations[0]!.turnState).toBe("busy");
});

test("strict transcript evidence keeps I/O errors visible while verifying the native tail identity", async () => {
  const dir = sandbox();
  const transcript = path.join(dir, "loop.jsonl");
  fs.symlinkSync(transcript, transcript);
  expect(await readLivenessTranscriptEvidence("claude", transcript)).toBeNull();
  await expect(readLivenessTranscriptEvidence("claude", transcript, { strict: true })).rejects.toMatchObject({ code: "ELOOP" });
  expect(await readLivenessTranscriptEvidence("claude", path.join(dir, "missing.jsonl"), { strict: true })).toBeNull();
});

test("full activity evidence retains the exit and stop source of a gone structured host", async () => {
  const transcript = path.join(sandbox(), "exit-evidence.jsonl");
  const entry = structuredEntry(transcript, 2147482998);
  entry.structuredHost!.process!.startIdentity = "fixture-activity-host-exit";
  entry.hostExitProcess = entry.structuredHost!.process!;
  withHostStopOrigin({ path: "idle-retirement-sweep", operationId: "sweep-fixture-operation" }, () => recordHostStop(entry.hostExitProcess, "SIGTERM", "fallback"));
  recordHostExit(entry.hostExitProcess, null, "SIGTERM");
  entry.previousHostExit = { process: { pid: 2147482997, startIdentity: "fixture-previous-activity-exit", bootEpoch: "fixture-boot" },
    stop: null, exit: { code: 137, signal: null, at: new Date(FROZEN_AT).toISOString() } };
  const snapshot = await agentLivenessSnapshot({}, sources({
    listFiles: async () => [fileEntry({ path: transcript })],
    registrySnapshot: () => ({ entries: { host: entry }, conversations: {} }),
    pipelines: () => [],
    transcriptEvidence: async () => ({ lastRecordTs: FROZEN_AT, turn: "busy" }),
  }));
  expect(snapshot.conversations[0]!.hostExit).toEqual(readHostExit(entry.hostExitProcess));
  expect(snapshot.conversations[0]!.hostExit).toMatchObject({ stop: { path: "idle-retirement-sweep", operationId: "sweep-fixture-operation" }, exit: { code: null, signal: "SIGTERM" } });
  expect(snapshot.conversations[0]!.previousHostExit).toEqual(entry.previousHostExit);
});

async function observeExternalTurn(registry: RegistryFile, row: import("./liveness").AgentLivenessRecord) {
  const { observeSpawnedTurn } = await import("@/lib/agent/autonomousConversation");
  return observeSpawnedTurn({ clientAttemptId: "fixture", claimedAt: new Date(NOW - 5000).toISOString() }, {
    now: () => NOW, liveness: async () => [row],
    registry: () => ({ spawnReceiptForClientAttempt: () => registry.receipts.launch }) as never,
  }, () => ({ text: "done", error: null }));
}

test("process and exit evidence outrank bare rows in either order and a verified replacement wins", async () => {
  const transcript = path.join(sandbox(), "replaced.jsonl");
  const bare = structuredEntry(transcript, 1);
  bare.status = "unhosted";
  bare.structuredHost = null;
  const dead = structuredEntry(transcript, 2);
  dead.key.sessionId = "dead";
  dead.updatedAt = new Date(NOW - 1000).toISOString();
  const replacement = structuredEntry(transcript, 3);
  replacement.key.sessionId = "replacement";
  const exit = { ...dead, structuredHost: null, hostExitProcess: dead.structuredHost!.process!, status: "dead" as const };
  fs.writeFileSync(transcript, ["task_started", "function_call"].map(type => JSON.stringify({
    type: type === "task_started" ? "event_msg" : "response_item", timestamp: new Date(NOW - 604).toISOString(),
    payload: { type, call_id: "one", name: "check" },
  })).join("\n") + "\n");
  for (const owner of [dead, exit]) for (const entries of [{ bare, owner }, { owner, bare }]) {
    const registry = { entries, conversations: {}, receipts: {}, conversationAliases: {} } as unknown as RegistryFile;
    const inputs = sources({
      registrySnapshot: () => registry, pipelines: () => [],
      listFiles: async () => [fileEntry({ path: transcript })],
      probe: { now: () => NOW, pidAlive: pid => pid === 3, processIdentity: () => replacement.structuredHost!.process!.startIdentity },
      transcriptEvidence: readLivenessTranscriptEvidence,
    });
    const snapshot = await agentLivenessSnapshot({}, inputs);
    expect(snapshot.stalledConfirmedCount).toBe(1);
    const row = snapshot.conversations[0]!;
    expect(row.reason).toBe("host_gone_turn_open");
    expect(projectLivenessEvents([row], new Map([[row.conversationId!, "stalled"]])).map(event => event.type)).toEqual(["agent_stalled"]);
    registry.entries.replacement = replacement;
    expect((await agentLivenessSnapshot({}, inputs)).conversations[0]).toMatchObject({ host: { state: "alive", pid: 3 } });
  }
});

test("unhosted native work survives a torn tail without granting process liveness", async () => {
  const transcript = path.join(sandbox(), "external.jsonl");
  const entry = structuredEntry(transcript, 4242);
  const managed = entry.structuredHost;
  entry.structuredHost = null;
  entry.status = "unhosted";
  const registry = { entries: { worker: entry }, conversations: {}, receipts: {}, conversationAliases: {} } as unknown as RegistryFile;
  const { assignmentClosure } = await import("@/lib/boardMaintenance/closure");
  let age = 604;
  const read = async (...records: string[]) => {
    fs.writeFileSync(transcript, records.join("\n") + "\n");
    fs.utimesSync(transcript, NOW / 1000, (NOW - age) / 1000);
    const inputs = sources({
      listFiles: async () => [fileEntry({ path: transcript, mtime: (NOW - age) / 1000 })],
      registrySnapshot: () => registry,
      pipelines: () => [],
      transcriptEvidence: readLivenessTranscriptEvidence,
    });
    const snapshot = await agentLivenessSnapshot({}, inputs);
    const row = snapshot.conversations[0]!;
    expect(livenessRecordIsLive(row)).toBe(false);
    if (row.lifecycle === "running") {
      expect(snapshot).toMatchObject({ stalledCount: 0, stalledConfirmedCount: 0 });
      expect(projectLivenessEvents([row])).toEqual([]);
      expect(assignmentClosure({ path: transcript, panePid: null, state: "linked", error: null, at: new Date(NOW).toISOString() },
        row, registry, inputs.probe, true).unresolved).toBeDefined();
    }
    return row;
  };
  const record = (type: string, ms = age) => JSON.stringify({
    type: type.startsWith("function_") ? "response_item" : "event_msg",
    timestamp: new Date(NOW - ms).toISOString(), payload: { type, call_id: "check", name: "check" },
  });
  const start = record("task_started", 900_000);
  const call = record("function_call");
  const progress = { lifecycle: "running", reason: "unhosted_transcript_progress", verified: true,
    host: { state: "gone", kind: "none", pid: null }, stalledForMs: null };
  expect(await read(start, record("agent_message"))).toMatchObject(progress);
  const active = await read(start, call);
  expect(active).toMatchObject({ ...progress, silentForMs: 604 });
  const { taskWorkEvidence, workEvidenceLines } = await import("@/lib/boardMaintenance/evidence");
  const work = taskWorkEvidence({ id: "fixture", status: "assigned" }, [{
    conversationId: active.conversationId!, via: "assignment", lifecycle: active.lifecycle, lastRecordAt: active.lastRecordAt,
  }], [], NOW);
  expect(work.verdict).toBe("working");
  expect(workEvidenceLines([work], NOW)[0]).toContain("running, transcript 0 min ago");
  for (const tail of ["{", JSON.stringify({ output: "x".repeat(150_000) })]) {
    expect(await read(start, call, tail)).toMatchObject({ lifecycle: "running", reason: "unhosted_transcript_unverified",
      verified: false, silentForMs: null, stalledForMs: null });
  }
  const clipped = JSON.stringify({ ...JSON.parse(record("function_call_output")), output: "x".repeat(300_000) });
  registry.receipts.launch = { launchId: "launch", state: "completed", conversationId: "conversation_zombie",
    artifactPath: transcript } as unknown as SpawnReceipt;
  expect(await observeExternalTurn(registry, await read(start, call))).toMatchObject({ state: "running" });
  const undated = (timestamp?: string) => JSON.stringify({ ...JSON.parse(call), timestamp });
  for (const records of [[clipped, record("token_count", 1000)], [record("session_meta"), record("token_count")],
    [start, undated()], [clipped, undated("invalid"), record("token_count")]]) {
    const uncertain = await read(...records);
    expect(uncertain).toMatchObject({ reason: "unhosted_transcript_unverified", verified: false, silentForMs: null });
    expect(projectLivenessEvents([uncertain], new Map([[uncertain.conversationId!, "stalled"]]))).toEqual([]);
    expect((await observeExternalTurn(registry, uncertain)).state).toBe("running");
    age = 600_000;
    expect(await read(...records)).toMatchObject({ lifecycle: "gone", verified: false });
    age = 604;
  }
  const expired = await read(record("agent_message", 900_000), record("token_count"));
  expect(expired).toMatchObject({ lifecycle: "gone", verified: false });
  expect(projectLivenessEvents([expired], new Map([[expired.conversationId!, "stalled"]]))).toEqual([]);
  const terminal = await read(clipped, record("task_complete"));
  expect(terminal).toMatchObject({ reason: "host_gone_turn_settled", verified: true });
  expect((await observeExternalTurn(registry, terminal)).state).toBe("ended");
  const closed = registry.receipts.launch!;
  registry.receipts.launch = { ...closed, hostExit: { process: managed!.process!, stop: null,
    exit: { at: new Date(NOW - 604).toISOString(), code: 1, signal: null } } };
  expect(await read(start, call)).toMatchObject({ reason: "host_gone_turn_open" });
  registry.receipts.launch = { ...closed, verifiedHost: { agent: managed!.process } } as unknown as SpawnReceipt;
  const missing = await read(clipped, record("token_count"));
  expect(missing).toMatchObject({ host: { state: "gone" }, turnState: "unknown", verified: false,
    lifecycle: "gone", reason: "host_gone_turn_unverified" });
  expect((await observeExternalTurn(registry, missing)).state).toBe("running");
  expect((await observeExternalTurn(registry, await read(clipped, record("task_complete")))).state).toBe("ended");
  for (const work of [call, undated()]) {
    const dead = await read(start, work);
    expect(dead).toMatchObject({ lifecycle: "stalled", reason: "host_gone_turn_open" });
    expect((await observeExternalTurn(registry, dead)).state).toBe("failed");
    expect(projectLivenessEvents([dead])[0]?.summary).toContain("host is gone");
  }
  delete registry.receipts.launch;
  expect(await read(record("function_call_output"))).toMatchObject(progress);
  expect(await read(start, record("function_call_output"), record("function_call", -1000))).toMatchObject({ ...progress, silentForMs: 604 });
  expect(await read(start, call, record("task_complete"))).toMatchObject({ lifecycle: "gone", reason: "host_gone_turn_settled" });
  for (const records of [[start, record("token_count")], [start, record("function_call", -1)],
    [start, call, record("task_complete"), record("task_started")]]) {
    expect(await read(...records)).toMatchObject({ lifecycle: "stalled", reason: "host_gone_turn_open" });
  }
  entry.structuredHost = managed;
  expect(await read(start, call)).toMatchObject({ lifecycle: "stalled", host: { kind: "structured" } });
  entry.structuredHost = null;
  age = 600_000;
  expect(await read(clipped, record("token_count"))).toMatchObject({ lifecycle: "gone", verified: false });
  expect(await read(start, record("function_call"))).toMatchObject({ lifecycle: "stalled", verified: true });
  expect(await read("{")).toMatchObject({ lifecycle: "gone", reason: "host_gone_turn_unverified", verified: false });
});

test("external work written during a poll is counted without extending launch grace", async () => {
  const transcript = path.join(sandbox(), "active.jsonl");
  const conversationId = "conversation_external";
  const registry = { entries: {}, conversations: { [conversationId]: { id: conversationId, generations: [{ path: transcript }] } },
    receipts: {}, conversationAliases: {} } as unknown as RegistryFile;
  let clock = NOW;
  let age = -25;
  const inputs = sources({
    now: () => clock, registrySnapshot: () => registry, pipelines: () => [],
    listFiles: async () => [fileEntry({ path: transcript, conversationId, activity: "live" })],
    describeTranscript: async () => ({ path: transcript, conversationId, project: "viewer", title: "external",
      engine: "codex", mtimeMs: NOW, activity: null, activityReason: null }),
    transcriptEvidence: async (engine, file, options) => {
      fs.writeFileSync(file, JSON.stringify({ type: "response_item", timestamp: new Date(NOW - age).toISOString(),
        payload: { type: "function_call", name: "check", call_id: "one" } }) + "\n");
      clock = NOW + 50;
      return readLivenessTranscriptEvidence(engine, file, options);
    },
  });
  for (age of [-25, 360_000]) for (const request of [{ conversationId }, {}]) {
    clock = NOW;
    const snapshot = await agentLivenessSnapshot(request, inputs);
    expect(snapshot.stalledConfirmedCount).toBe(0);
    const row = snapshot.conversations[0]!;
    expect(row).toMatchObject({ host: { state: "unknown" }, reason: "unhosted_transcript_progress", silentForMs: age + 50 });
    expect(livenessRecordIsLive(row)).toBe(false);
    expect(projectLivenessEvents([row])).toEqual([]);
  }
  age = 360_000;
  registry.receipts.launch = { launchId: "launch", conversationId, state: "starting", artifactPath: transcript } as unknown as SpawnReceipt;
  expect((await agentLivenessSnapshot({}, inputs)).conversations[0]?.reason).toBe("launch_unproven_expired");
  age = 90_000;
  const launching = (await agentLivenessSnapshot({}, inputs)).conversations[0]!;
  expect(launching.reason).toBe("launch_unproven");
  expect(livenessRecordIsLive(launching)).toBe(true);
  delete registry.receipts.launch;
  age = 660_000;
  expect((await agentLivenessSnapshot({}, inputs)).conversations[0]?.lifecycle).toBe("gone");
});

test("Claude tool blocks with a message-level stop reason keep the current work window", async () => {
  const transcript = path.join(sandbox(), "claude.jsonl");
  const entry = structuredEntry(transcript, 4242);
  entry.status = "unhosted";
  entry.structuredHost = null;
  const registry = { entries: { worker: entry }, conversations: {}, conversationAliases: {}, receipts: {
    launch: { launchId: "launch", conversationId: "conversation_zombie", state: "completed", artifactPath: transcript },
  } } as unknown as RegistryFile;
  const inputs = sources({
    registrySnapshot: () => registry, pipelines: () => [],
    listFiles: async () => [fileEntry({ path: transcript, engine: "claude" })],
    transcriptEvidence: readLivenessTranscriptEvidence,
  });
  const read = async (...records: object[]) => {
    fs.writeFileSync(transcript, records.map(record => JSON.stringify(record)).join("\n") + "\n");
    return (await agentLivenessSnapshot({}, inputs)).conversations[0]!;
  };
  const stamp = (ms: number) => new Date(NOW - ms).toISOString();
  const prompt = { type: "user", timestamp: stamp(9000), message: { content: "check" } };
  const call = { type: "assistant", timestamp: stamp(604), message: { stop_reason: "end_turn",
    content: [{ type: "tool_use", id: "one", name: "check", input: {} }] } };
  const result = { type: "user", timestamp: stamp(400), message: { content: [{ type: "tool_result", tool_use_id: "one" }] } };
  const end = { type: "assistant", timestamp: stamp(200), message: { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } };
  const { assignmentClosure } = await import("@/lib/boardMaintenance/closure");
  const text = { ...end, timestamp: call.timestamp, message: { ...end.message, id: "split" } };
  const tool = { ...call, message: { ...call.message, id: "split" } };
  const largeTool = { ...tool, apiBlockIndex: 0, message: { ...tool.message,
    content: [{ ...tool.message.content[0], input: { padding: "x".repeat(300_000) } }] } };
  const sibling = { ...text, apiBlockIndex: 1 };
  const clipped = await read(prompt, largeTool, sibling);
  expect(clipped.turnState).toBe("busy");
  expect((await observeExternalTurn(registry, clipped)).state).toBe("running");
  expect(assignmentClosure({ path: transcript, panePid: null, state: "linked", error: null, at: stamp(0) },
    clipped, registry, inputs.probe, true).unresolved).toBeDefined();
  const final = { ...end, apiBlockIndex: 0, message: { ...end.message, id: "final" } };
  expect((await observeExternalTurn(registry, await read(prompt, largeTool, sibling, final))).state).toBe("ended");
  for (const authoritative of [true, false]) {
    for (const parts of [[tool, text], [text, tool], [sibling]]) {
      expect(turnStateFromRecords(parts, "claude", authoritative).state).toBe("busy");
      expect(turnStateFromRecords([...parts, final], "claude", authoritative).state).toBe("terminal");
    }
  }
  for (const prefix of [prompt, { type: "progress", padding: "x".repeat(300_000) }]) {
    for (const blocks of [[call], [tool, text], [text, tool]]) {
      const parts = blocks.map((block, apiBlockIndex) => ({ ...block, apiBlockIndex }));
      for (const tail of [parts, [...parts, result]]) {
        const row = await read(prefix, ...tail);
        expect(row).toMatchObject({ reason: "unhosted_transcript_progress", turnState: "busy", host: { state: "gone" } });
        expect((await observeExternalTurn(registry, row)).state).toBe("running");
        expect(assignmentClosure({ path: transcript, panePid: null, state: "linked", error: null, at: stamp(0) },
          row, registry, inputs.probe, true).unresolved).toBeDefined();
      }
      const settled = await read(prefix, ...parts, result, end);
      expect(settled.reason).toBe("host_gone_turn_settled");
      expect((await observeExternalTurn(registry, settled)).state).toBe("ended");
    }
  }
  for (const timestamp of [end.timestamp, stamp(500), stamp(100)]) {
    const next = { ...prompt, timestamp };
    const row = await read(prompt, end, next);
    expect(row.reason).toBe("host_gone_turn_open");
    expect(projectLivenessEvents([row], new Map([[row.conversationId!, "stalled"]])).map(event => event.type)).toEqual(["agent_stalled"]);
    expect((await read(prompt, end, next, call)).reason).toBe("unhosted_transcript_progress");
  }
});

test("an older generation owns only its own exit and its live host still owns the conversation", async () => {
  const directory = sandbox();
  const first = path.join(directory, "first.jsonl");
  const latest = path.join(directory, "latest.jsonl");
  const conversationId = "conversation_generations";
  const owner = structuredEntry(first, 4242);
  const bare = structuredEntry(latest, 4243);
  bare.key.sessionId = "latest";
  bare.status = "unhosted";
  bare.structuredHost = null;
  const registry = { entries: {}, receipts: {}, conversationAliases: {}, conversations: {
    [conversationId]: { id: conversationId, generations: [{ path: first }, { path: latest }] },
  } } as unknown as RegistryFile;
  const event = (type: string, age: number) => JSON.stringify({ timestamp: new Date(NOW - age).toISOString(),
    type: type === "function_call" ? "response_item" : "event_msg", payload: { type } });
  fs.writeFileSync(first, event("task_complete", 5000) + "\n");
  fs.writeFileSync(latest, [event("task_started", 900), event("function_call", 604), ""].join("\n"));
  let alive = false;
  const inputs = sources({
    registrySnapshot: () => registry, pipelines: () => [],
    probe: { now: () => NOW, pidAlive: pid => alive && pid === 4242, processIdentity: () => "start-token-of-a-dead-host" },
    listFiles: async () => [first, latest].map(file => fileEntry({ path: file, activity: "live", conversationId })),
    describeTranscript: async file => ({ path: file, engine: "codex", conversationId, title: "fixture", project: "viewer",
      activity: null, activityReason: null, mtimeMs: NOW - (file === first ? 5000 : 604) }),
    transcriptEvidence: readLivenessTranscriptEvidence,
  });
  const receipt = { launchId: "prior", conversationId, state: "completed", key: owner.key, artifactPath: first,
    hostExit: { process: owner.structuredHost!.process, stop: null,
      exit: { at: new Date(NOW - 4000).toISOString(), code: 1, signal: null } } } as unknown as SpawnReceipt;
  for (const request of [{ conversationId }, { liveOnly: true }]) {
    alive = false;
    registry.entries = {};
    for (const old of [false, true]) {
      registry.receipts = old ? { prior: receipt } : {};
      const snapshot = await agentLivenessSnapshot(request, inputs);
      expect(snapshot.stalledConfirmedCount).toBe(0);
      expect(snapshot.conversations).toMatchObject([{ transcriptPath: latest, reason: "unhosted_transcript_progress" }]);
    }
    registry.receipts = { prior: { ...receipt, key: bare.key, artifactPath: latest } };
    expect((await agentLivenessSnapshot(request, inputs)).conversations[0]?.reason).toBe("host_gone_turn_open");
    registry.receipts = {};
    alive = true;
    for (const withBare of [false, true]) for (const viaReceipt of [false, true]) {
      registry.entries = withBare ? { bare } : {};
      if (viaReceipt) {
        registry.receipts = { current: { launchId: "current", conversationId, state: "completed", artifactPath: first,
          verifiedHost: { agent: owner.structuredHost!.process } } as unknown as SpawnReceipt };
      } else {
        registry.receipts = {};
        registry.entries.owner = owner;
      }
      const snapshot = await agentLivenessSnapshot(request, inputs);
      expect(snapshot.conversations).toMatchObject([{ transcriptPath: latest, turnState: "busy", host: { state: "alive", pid: 4242 } }]);
      expect(livenessRecordIsLive(snapshot.conversations[0]!)).toBe(true);
    }
  }
});

test("external stall and settlement events describe transcript evidence only", async () => {
  const file = path.join(sandbox(), "external.jsonl");
  const inputs = sources({ registrySnapshot: () => ({ entries: {}, conversations: {} }), pipelines: () => [],
    listFiles: async () => [fileEntry({ path: file })], transcriptEvidence: readLivenessTranscriptEvidence });
  const read = async (type: string) => {
    fs.writeFileSync(file, JSON.stringify({ type: "event_msg", timestamp: new Date(NOW - 604).toISOString(), payload: { type } }) + "\n");
    return (await agentLivenessSnapshot({}, inputs)).conversations[0]!;
  };
  const open = await read("task_started");
  expect(projectLivenessEvents([open])).toMatchObject([{ type: "agent_stalled",
    summary: "transcript turn remains open without verified progress or a known host" }]);
  expect(projectLivenessEvents([await read("task_complete")], new Map([[open.conversationId!, "stalled"]])))
    .toMatchObject([{ type: "agent_gone", summary: "transcript turn ended with host ownership unknown" }]);
});
