import { expect, test } from "bun:test";

import type { RegistryConversation, RegistryFile } from "@/lib/agent/registry";
import type { readOrchestratorSeatFileOrNull } from "@/lib/orchestrator/seats";
import type { Pipeline } from "@/lib/pipelines/types";
import type { FileEntry } from "@/lib/types";
import type { BoardTask } from "@/lib/tasks/types";
import { failUnstartedLaunchMembership } from "@/lib/tasks/membership";

import { attentionSystemClears, retiredSeatConversations, type ReconcileFacts } from "./reconcile";
import { currentMemoryWorker, pipelineOwnershipIds, reconcileAttentionOnce, type AttentionReconcilePorts } from "./reconcileController";

/*
 * docs/design/attention-auto-resolve.md, acceptance 2: a wait clears itself
 * only on evidence about that exact wait. The 11:18Z panel had three asks
 * from ended seats that had been replaced; those clear. Hints that prove
 * nothing about the ask (a done task, an ended direct session, elapsed time,
 * a message to someone else) clear nothing.
 */

type OrchestratorSeatFile = NonNullable<ReturnType<typeof readOrchestratorSeatFileOrNull>>;
const now = Date.parse("2026-10-11T12:00:00Z") / 1000;
const at = new Date((now - 3600) * 1000).toISOString();

const file = (name: string, extra: Partial<FileEntry> = {}): FileEntry => ({
  root: "claude-projects", name, path: `/t/${name}.jsonl`, project: "project-a", title: name, kind: "session", engine: "claude", fmt: "claude",
  parent: null, mtime: now - 3600, size: 1, activity: "idle", proc: null, pid: null, model: null, pendingQuestion: null, waitingInput: null,
  conversationId: `conversation_${name}`, ...extra,
}) as FileEntry;
const ask = (id: string) => ({ id, messageAt: (now - 3600) * 1000, gist: "Shall I merge?", state: "open" }) as FileEntry["operatorAsk"];

function facts(extra: Partial<ReconcileFacts> = {}): ReconcileFacts {
  return { canonicalConversationId: (id) => id, retiredSeats: new Set(), operatorWroteAt: new Map(), pipeline: () => null, ...extra };
}

test("a replaced seat whose conversation ended clears every reason it raised", () => {
  const prose = file("old-seat-a", { proc: "done", operatorAsk: ask("ask-a") });
  const report = file("old-seat-b", { bridgeAsks: [{ id: "report-1", at, seq: 1, body: "Pick a release day" }, { id: "report-2", at, seq: 2, body: "Merge now?" }] as FileEntry["bridgeAsks"] });
  const live = file("old-seat-c", { proc: "running", activity: "live", operatorAsk: ask("ask-c") });
  const clears = attentionSystemClears([prose, report, live], now, facts({ retiredSeats: new Set(["conversation_old-seat-a", "conversation_old-seat-b", "conversation_old-seat-c"]) }));
  expect(clears).toEqual([
    { conversationId: "conversation_old-seat-a", path: "/t/old-seat-a.jsonl", reason: "ask", raisedAt: now - 3600, reasonId: null, rule: "retired-seat", title: "old-seat-a", project: "project-a" },
    { conversationId: "conversation_old-seat-b", path: "/t/old-seat-b.jsonl", reason: "decision", raisedAt: now - 3600, reasonId: null, rule: "retired-seat", title: "Merge now?", project: "project-a" },
  ]);
});

test("the seat that holds the project now, and a revoked seat that holds another, are not retired", () => {
  const seats = {
    seats: { "project-a": { conversationId: "conversation_current" }, "project-b": { conversationId: "conversation_moved" } },
    pending: {},
    revocations: [{ conversationId: "conversation_gone" }, { conversationId: "conversation_moved" }, { conversationId: "conversation_current" }],
  } as unknown as OrchestratorSeatFile;
  expect([...retiredSeatConversations(seats, (id) => id)]).toEqual(["conversation_gone"]);
  expect(retiredSeatConversations(null, (id) => id).size).toBe(0);
});

test("an operator message after a prose ask clears that ask; one before it, or to another conversation, does not", () => {
  const answered = file("answered", { operatorAsk: ask("ask-1") });
  const earlier = file("earlier", { operatorAsk: ask("ask-2") });
  const wrote = new Map([["conversation_answered", (now - 60) * 1000], ["conversation_earlier", (now - 7200) * 1000]]);
  expect(attentionSystemClears([answered, earlier], now, facts({ operatorWroteAt: wrote }))).toEqual([
    { conversationId: "conversation_answered", path: "/t/answered.jsonl", reason: "ask", raisedAt: now - 3600, reasonId: "ask-1", rule: "operator-replied", title: "answered", project: "project-a" },
  ]);
});

test("a turn after the memory kill clears the kill; an ended session with no turn since keeps it", () => {
  const memoryKill = { at, limit: "agent", limitBytes: 4 * 2 ** 30, fatal: true } as FileEntry["memoryKill"];
  const resumed = file("resumed", { memoryKill, proc: "running", activity: "live", lastTurn: { startedAt: (now - 60) * 1000, endedAt: null } as FileEntry["lastTurn"] });
  const idle = file("idle", { memoryKill, proc: "done", lastTurn: { startedAt: (now - 7200) * 1000, endedAt: (now - 7100) * 1000 } as FileEntry["lastTurn"] });
  expect(attentionSystemClears([resumed, idle], now, facts())).toEqual([]);
  expect(attentionSystemClears([resumed, idle], now, facts({ currentMemoryWorker: () => true }))).toEqual([
    { conversationId: "conversation_resumed", path: "/t/resumed.jsonl", reason: "memory", raisedAt: now - 3600, reasonId: `/t/resumed.jsonl:memory:${at}`, rule: "resumed", afterFatalExit: true, title: "resumed", project: "project-a" },
  ]);
});

test("a stage's wait clears once the attempt that asked settles; a running attempt keeps it", () => {
  const membership = { kind: "pipeline", containerId: "lane", role: "builder", slot: "s", stageId: "build", stageOrder: 0, round: null, parentConversationId: null };
  const stage = file("stage", { durableLineage: { kind: "spawn", role: "builder", depth: 0, parentConversationId: null, reviewsConversationId: null, memberships: [membership] } as FileEntry["durableLineage"],
    pendingPermission: { id: "perm-1", since: at, tool: "Bash", command: "make" } as FileEntry["pendingPermission"] });
  const settledAt = new Date((now - 600) * 1000).toISOString();
  const pipeline = (state: string, completedAt: string | null = state === "running" ? null : settledAt) => ({ id: "lane", runs: [{ stageId: "build", attempts: [{ n: 1, state, conversationId: "conversation_stage", agentPath: null, completedAt }] }] }) as unknown as Pipeline;
  expect(attentionSystemClears([stage], now, facts({ pipeline: () => pipeline("running") }))).toEqual([]);
  expect(attentionSystemClears([stage], now, facts({ pipeline: () => pipeline("needs_decision") }))).toEqual([
    { conversationId: "conversation_stage", path: "/t/stage.jsonl", reason: "permission", raisedAt: now - 3600, reasonId: "/t/stage.jsonl:permission:perm-1", rule: "stage-settled", title: "stage", project: "project-a" },
  ]);
  /* An unreadable lane proves nothing, and neither does a settled attempt
     whose settlement time is not recorded. */
  expect(attentionSystemClears([stage], now, facts())).toEqual([]);
  expect(attentionSystemClears([stage], now, facts({ pipeline: () => pipeline("passed", null) }))).toEqual([]);
});

test("a request raised after the stage attempt settled is newer than the settlement and stays; the attempt's own request still clears", () => {
  const membership = { kind: "pipeline", containerId: "lane", role: "builder", slot: "s", stageId: "build", stageOrder: 0, round: null, parentConversationId: null };
  const lineage = { kind: "spawn", role: "builder", depth: 0, parentConversationId: null, reviewsConversationId: null, memberships: [membership] } as FileEntry["durableLineage"];
  /* The attempt passed at 11:00; the same conversation was resumed and asked
     again at 11:50, in each of the forms a stage asks in. */
  const lane = { id: "lane", runs: [{ stageId: "build", attempts: [{ n: 1, state: "passed", conversationId: "conversation_stage", agentPath: null,
    startedAt: "2026-10-11T10:30:00.000Z", completedAt: "2026-10-11T11:00:00.000Z" }] }] } as unknown as Pipeline;
  const later = "2026-10-11T11:50:00.000Z";
  const newer = [
    file("stage", { durableLineage: lineage, pendingPermission: { id: "perm-2", since: later, tool: "Bash", command: "make" } as FileEntry["pendingPermission"] }),
    file("stage", { durableLineage: lineage, pendingQuestion: { kind: "question", toolUseId: "toolu_late", askedAt: later, questions: [] } as unknown as FileEntry["pendingQuestion"] }),
    file("stage", { durableLineage: lineage, operatorAsk: { id: "ask-late", messageAt: Date.parse(later), gist: "Merge it?", state: "open" } as FileEntry["operatorAsk"] }),
  ];
  for (const entry of newer) expect(attentionSystemClears([entry], now, facts({ pipeline: () => lane }))).toEqual([]);
  /* A reason whose time is only the transcript's mtime proves nothing either. */
  const unclocked = file("stage", { durableLineage: lineage, pendingPermission: { id: "perm-0", since: "", tool: "Bash", command: "make" } as FileEntry["pendingPermission"] });
  expect(attentionSystemClears([unclocked], now, facts({ pipeline: () => lane }))).toEqual([]);

  const obsolete = file("stage", { durableLineage: lineage, pendingPermission: { id: "perm-1", since: "2026-10-11T10:45:00.000Z", tool: "Bash", command: "make" } as FileEntry["pendingPermission"] });
  expect(attentionSystemClears([obsolete], now, facts({ pipeline: () => lane }))).toEqual([
    { conversationId: "conversation_stage", path: "/t/stage.jsonl", reason: "permission", raisedAt: Date.parse("2026-10-11T10:45:00.000Z") / 1000, reasonId: "/t/stage.jsonl:permission:perm-1", rule: "stage-settled", title: "stage", project: "project-a" },
  ]);
});

test("hints clear nothing: an ended direct session, a dismissed reason, an owed delivery and a failed launch stay", () => {
  const ended = file("ended", { proc: "done", operatorAsk: ask("ask-ended") });
  const dismissed = file("dismissed", { proc: "done", operatorAsk: ask("ask-dismissed"), attentionDismissal: { at, by: { kind: "operator" }, reasonId: "ask-dismissed" } });
  const delivery = file("delivery", { proc: "done", stuckDelivery: { state: "delivery-uncertain", since: at } as FileEntry["stuckDelivery"] });
  const retired = new Set(["conversation_delivery"]);
  expect(attentionSystemClears([ended, dismissed, delivery], now, facts({ retiredSeats: retired }))).toEqual([]);
});

test("one pass reads the board, writes what the rules prove and tells the board; a pass with nothing proven writes nothing", async () => {
  const writes: unknown[] = [];
  let announced = 0;
  const board = { files: [file("old-seat", { proc: "done", operatorAsk: ask("ask-a") })], pipelines: [] };
  const ports = (retired: string[]): AttentionReconcilePorts => ({
    now: () => new Date(now * 1000),
    board: async () => board,
    facts: () => facts({ retiredSeats: new Set(retired) }),
    write: (clears) => { writes.push(...clears); return [...clears]; },
    announce: async () => { announced += 1; },
  });
  expect(await reconcileAttentionOnce(ports([]))).toEqual([]);
  expect(writes).toEqual([]);
  expect(announced).toBe(0);
  expect(await reconcileAttentionOnce(ports(["conversation_old-seat"]))).toHaveLength(1);
  expect(announced).toBe(1);
});

test("failed launches clear only when their task is done or a different assignment superseded them", () => {
  const launch = file("launch", { path: "spawn:launch-a", spawn: { state: "failed", admittedAt: (now - 3600) * 1000 } as FileEntry["spawn"] });
  const assignment = { launchId: "launch-a", conversationId: launch.conversationId, path: launch.path, at, panePid: null, state: "failed" as const, error: null };
  const task = { id: "task-a", project: launch.project, status: "assigned", assignments: [assignment] } as unknown as BoardTask;
  const evaluate = (tasks?: BoardTask[]) => attentionSystemClears([launch], now, facts({ tasks }));
  expect(evaluate()).toEqual([]);
  expect(evaluate([task])).toEqual([]);
  const later = new Date((now - 60) * 1000).toISOString();
  // Updating this assignment in place does not create a later assignment.
  expect(evaluate([{ ...task, assignments: [{ ...assignment, at: later }] }])).toEqual([]);
  const laterAssignment = { ...assignment, launchId: "launch-b", conversationId: "conversation_later", path: "/t/later.jsonl", at };
  expect(evaluate([{ ...task, assignments: [assignment, laterAssignment] }])).toMatchObject([
    { path: launch.path, reason: "launch", rule: "launch-relaunched" },
  ]);
  expect(evaluate([{ ...task, assignments: [assignment, { ...assignment, launchId: "launch-b", conversationId: "conversation_later", path: "/t/later.jsonl", at: later }] }])).toMatchObject([
    { path: launch.path, reason: "launch", reasonId: "spawn:launch-a:launch-failed", rule: "launch-relaunched" },
  ]);
  expect(evaluate([{ ...task, status: "done" }])).toMatchObject([
    { path: launch.path, reason: "launch", reasonId: "spawn:launch-a:launch-failed", rule: "launch-task-done" },
  ]);
  expect(evaluate([{ ...task, status: "done", assignments: [{ ...assignment, launchId: "unrelated", conversationId: "conversation_other", path: "/t/other.jsonl" }] }])).toEqual([]);
});

test("a late failure timestamp cannot make the newest failed launch look superseded", () => {
  const admittedA = new Date((now - 3600) * 1000).toISOString();
  const admittedB = new Date((now - 3590) * 1000).toISOString();
  const launchA = file("failed-a", { path: "spawn:launch-a", conversationId: "conversation_a", spawn: { state: "failed", admittedAt: Date.parse(admittedA) } as FileEntry["spawn"] });
  const launchB = file("failed-b", { path: "spawn:launch-b", conversationId: "conversation_b", spawn: { state: "failed", admittedAt: Date.parse(admittedB) } as FileEntry["spawn"] });
  let task = { id: "task-race", project: "project-a", status: "assigned", assignments: [
    { launchId: "launch-a", conversationId: "conversation_a", path: launchA.path, at: admittedA, state: "linked", panePid: null, error: null },
    { launchId: "launch-b", conversationId: "conversation_b", path: launchB.path, at: admittedB, state: "linked", panePid: null, error: null },
  ] } as unknown as BoardTask;
  task = failUnstartedLaunchMembership([task], { launchId: "launch-a", clientAttemptId: null, conversationId: "conversation_a", error: "launch failed" }, new Date((now - 3570) * 1000).toISOString()).tasks[0]!;
  task = failUnstartedLaunchMembership([task], { launchId: "launch-b", clientAttemptId: null, conversationId: "conversation_b", error: "launch failed" }, new Date((now - 3560) * 1000).toISOString()).tasks[0]!;

  const clears = attentionSystemClears([launchA, launchB], now, facts({ tasks: [task] }));
  expect(clears.map(clear => [clear.path, clear.rule])).toEqual([[launchA.path, "launch-relaunched"]]);
});


test("a cached running board requires the current live writer before a same-turn memory clear", async () => {
  const memoryKill = { at, limit: "agent" as const, limitBytes: 4 * 2 ** 30, fatal: false };
  const member = { kind: "pipeline", containerId: "lane", stageId: "build", slot: "build:1", round: 1 };
  const worker = file("builder", { memoryKill, generation: 1, proc: "running", activity: "live",
    durableLineage: { memberships: [member] } as unknown as FileEntry["durableLineage"],
    agentActivity: { lastRecordAt: now * 1000, lastToolCallAt: now * 1000 - 1000 } });
  const lane = { id: "lane", state: "running", cursor: { stageId: "build" }, runs: [{ stageId: "build", attempts: [
    { n: 1, conversationId: worker.conversationId, agentPath: worker.path, state: "running", startedAt: at },
  ] }] } as unknown as Pipeline;
  for (const change of ["dead", "missing", "generation", "claim", "membership", "fatal", "round", "live"]) {
    lane.runs[0]!.attempts[0]!.n = change === "round" ? 2 : 1;
    const conversation = { id: worker.conversationId, engine: worker.engine,
      generations: [{ id: "native", path: worker.path }] } as unknown as RegistryConversation;
    const entry = { key: { engine: worker.engine, sessionId: "native" }, status: "live", artifactPath: worker.path,
      claimOwner: "writer", claimEpoch: 1, structuredHost: { writerClaimEpoch: 1, memory: { lastKill: { ...memoryKill } } } };
    const snapshot = { entries: { "claude:native": entry }, memberships: { conversation_builder: [{ ...member }] } } as unknown as RegistryFile;
    const writes: unknown[] = [];
    await reconcileAttentionOnce({
      now: () => new Date(now * 1000),
      board: async () => ({ files: [worker], pipelines: [lane] }),
      facts: () => {
        if (change === "dead") entry.status = "dead";
        if (change === "missing") delete snapshot.entries["claude:native"];
        if (change === "generation") conversation.generations.push({ ...conversation.generations[0]! });
        if (change === "claim") entry.claimEpoch++;
        if (change === "membership") snapshot.memberships.conversation_builder![0]!.stageId = "other";
        if (change === "fatal") entry.structuredHost.memory.lastKill.fatal = true;
        return facts({ pipeline: () => lane, currentMemoryWorker: f => currentMemoryWorker(f, conversation, snapshot) });
      },
      current: () => true, admit: async write => write(),
      write: clears => { writes.push(...clears); return [...clears]; }, announce: async () => {},
    });
    expect(writes).toHaveLength(change === "live" ? 1 : 0);
    if (change === "live") expect(writes).toMatchObject([{ rule: "resumed" }]);
  }
});

test("admission rechecks a resumed host, reopened task and replaced lane before clearing", async () => {
  for (const changed of ["host", "task", "lane"] as const) {
    let release!: () => void, ready!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { ready = resolve; });
    const observed = { host: {}, task: {}, lane: {} };
    const current = { ...observed };
    const writes: unknown[] = [];
    const ports: AttentionReconcilePorts = {
      now: () => new Date(now * 1000),
      board: async () => ({ files: [file("retired", { proc: "done", operatorAsk: ask("ask-race") })], pipelines: [] }),
      facts: () => facts({ retiredSeats: new Set(["conversation_retired"]) }),
      admit: async write => { ready(); await held; return write(); },
      current: () => Object.keys(observed).every(key => observed[key as keyof typeof observed] === current[key as keyof typeof current]),
      write: clears => { writes.push(...clears); return [...clears]; }, announce: async () => {},
    };
    const running = reconcileAttentionOnce(ports);
    await entered; current[changed] = {}; release();
    expect(await running).toEqual([]); expect(writes).toEqual([]);
  }
});

test("losing release authority during admission rejects without clearing", async () => {
  let release!: () => void, ready!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { ready = resolve; });
  let active = true, writes = 0;
  const running = reconcileAttentionOnce({
    now: () => new Date(now * 1000),
    board: async () => ({ files: [file("retired", { proc: "done", operatorAsk: ask("ask-race") })], pipelines: [] }),
    facts: () => facts({ retiredSeats: new Set(["conversation_retired"]) }),
    admit: async write => { ready(); await held; return write(); },
    current: () => { if (!active) throw new Error("release retired"); return true; },
    write: clears => { writes++; return [...clears]; }, announce: async () => {},
  });
  await entered; active = false; release();
  await expect(running).rejects.toThrow("release retired"); expect(writes).toBe(0);
});


test("reconciliation requests archived owners named by current file and registry memberships", () => {
  const fileOwner = { kind: "pipeline" as const, containerId: "archived-file-owner", stageId: "build", stageOrder: 0, role: "builder", slot: "build", round: null, parentConversationId: null };
  const registryOwner = { ...fileOwner, containerId: "archived-registry-owner" };
  const fileWithLineage = file("archived", { durableLineage: { kind: "spawn", role: "builder", depth: 0, parentConversationId: null, reviewsConversationId: null, memberships: [fileOwner] } as FileEntry["durableLineage"] });
  expect(pipelineOwnershipIds([fileWithLineage], { "conversation_archived": [registryOwner] }, new Set(["active-owner"]))).toEqual([
    "archived-file-owner", "archived-registry-owner",
  ]);
});
