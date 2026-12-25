import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AttentionCallerAuthority } from "@/lib/attention/callerAuthority";
import { AgentRegistry } from "@/lib/agent/registry";
import { readAttentionDismissals, type DismissalPorts } from "@/lib/attention/dismissals";
import type { DismissedBy } from "@/lib/attention/dismissalTypes";
import { resetLegacyDocumentStoresForTests } from "@/lib/state/legacyDocumentStore";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import { legatusProjectKey } from "@/lib/projects/serviceProject";

import { callerAttributionFrom, targetedConversationAtPath, viewerMcpBindings, type TargetedConversationDependencies } from "./bindings";
import { createMcpToolService, MemoryMcpReceiptStore, MCP_TOOL_NAMES, TOOL_INPUT_SCHEMAS, type McpToolResult } from "./server";

/*
 * `dismiss_attention` (docs/design/needs-attention.md §5): an agent clears a
 * needs-you flag through the same service a card's click uses. Who may is
 * `request_attention`'s gate: the operator's own root session, or the target
 * project's designated seat. A worker is refused with nothing written, so a
 * stage agent cannot clear its own question off the operator's board. The
 * real store writes into a sandboxed state directory; the registry, the task
 * store and the engine are stood in for.
 */

let sandbox = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  previousStateDir = process.env.LLV_STATE_DIR;
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-mcp-dismiss-"));
  process.env.LLV_STATE_DIR = sandbox;
});
afterEach(() => {
  resetLegacyDocumentStoresForTests();
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const PROJECT = "viewer";
const SEAT = "conversation_seat";
const MANAGER: AttentionCallerAuthority = { kind: "worker", conversationId: SEAT, role: "orchestrator" };
const WORKER: AttentionCallerAuthority = { kind: "worker", conversationId: "conversation_worker", role: "builder" };
const ROOT: AttentionCallerAuthority = { kind: "root", conversationId: "conversation_root" };
const OTHER_SEAT: AttentionCallerAuthority = { kind: "worker", conversationId: "conversation_other_seat", role: "orchestrator" };
const SEATS = [
  { conversationId: SEAT, path: "/seat.jsonl", project: PROJECT },
  { conversationId: "conversation_other_seat", path: "/other-seat.jsonl", project: "elsewhere" },
];

const TASK = { id: "task-1", project: PROJECT, assignments: [{ path: "/t/asker.jsonl", conversationId: "conversation_asker", state: "delivered" }] } as unknown as BoardTask;
const ASKER = { path: "/t/asker.jsonl", conversationId: "conversation_asker", project: PROJECT, title: "Asker", engine: "claude" } as unknown as FileEntry;

interface World {
  lanes: Map<string, Pipeline>;
  writes: Array<{ pipelineId: string; dismiss: boolean; by: DismissedBy }>;
}

function world(): World {
  const parked = {
    id: "lane-1",
    project: PROJECT,
    state: "needs_decision",
    taskIds: ["task-1"],
    runs: [{ stageId: "build", attempts: [{ n: 1, state: "failed", startedAt: "2026-09-24T09:00:00.000Z", completedAt: "2026-09-24T09:30:00.000Z" }] }],
  } as unknown as Pipeline;
  const running = { ...parked, id: "lane-running", state: "running" } as Pipeline;
  return { lanes: new Map([[parked.id, parked], [running.id, running]]), writes: [] };
}

function ports(state: World): DismissalPorts {
  return {
    now: () => new Date("2026-09-24T10:00:00.000Z"),
    resolveConversation: (ref) => (ref.conversationId === "conversation_asker" || ref.path === ASKER.path ? { conversationId: "conversation_asker", path: ASKER.path } : null),
    task: (taskId) => (taskId === TASK.id ? TASK : null),
    releaseRound: () => { throw new Error("an agent releases no form"); },
    pipelines: () => [...state.lanes.values()],
    pipeline: (pipelineId) => state.lanes.get(pipelineId) ?? null,
    setPipelineDismissal: async (pipelineId, dismiss, by) => {
      state.writes.push({ pipelineId, dismiss, by });
      const next = { ...state.lanes.get(pipelineId)!, dismissedAt: dismiss ? "2026-09-24T10:00:00.000Z" : null, dismissedBy: dismiss ? by : undefined } as Pipeline;
      state.lanes.set(pipelineId, next);
      return { pipeline: next };
    },
    resolveReports: () => ({ resolved: [], alreadyClear: [], unknown: [] }),
  };
}

function serviceAs(authority: AttentionCallerAuthority, state: World = world(), receipts = new MemoryMcpReceiptStore(), overrides: object = {}, control?: import("./bindings").ViewerControlDependencies) {
  return createMcpToolService(
    viewerMcpBindings(undefined, control, {
      attentionAuthority: () => authority,
      authorizedSeats: () => SEATS,
      callerAttribution: () => callerAttributionFrom(authority, (conversationId) => SEATS.some((seat) => seat.conversationId === conversationId)),
      getPipelines: () => ({ pipelines: [...state.lanes.values()] }),
      readPipelineRecord: (pipelineId: string) => state.lanes.get(pipelineId) ?? null,
      loadTasks: () => [TASK],
      completedFileScan: async () => ({ snapshot: { files: [], projectCatalog: [], complete: true } }),
      listFiles: async () => [ASKER],
      registrySnapshot: () => ({ conversations: {}, conversationAliases: {}, lineageEdges: {}, memberships: {}, receipts: {} }),
      dismissalPorts: ports(state),
      ...overrides,
    } as never),
    receipts,
  );
}

type Answer = McpToolResult & { dismissed?: unknown[]; alreadyClear?: unknown[]; by?: DismissedBy; details?: { code?: string; refusedAs?: string } };

test("the tool is on the published surface and takes the three target kinds", () => {
  expect(MCP_TOOL_NAMES).toContain("dismiss_attention");
  const schema = TOOL_INPUT_SCHEMAS.dismiss_attention;
  expect(schema.safeParse({ clientRequestId: "d", target: { kind: "conversation", conversationId: "conversation_asker" } }).success).toBe(true);
  expect(schema.safeParse({ clientRequestId: "d", target: { kind: "pipeline", pipelineId: "lane-1" }, undo: true }).success).toBe(true);
  expect(schema.safeParse({ clientRequestId: "d", target: { kind: "task", taskId: "task-1" } }).success).toBe(true);
  expect(schema.safeParse({ clientRequestId: "d", target: { kind: "region" } }).success).toBe(false);
  expect(schema.safeParse({ target: { kind: "task", taskId: "task-1" } }).success).toBe(false);
});

test("the designated seat clears its project's lane, attributed on the server", async () => {
  const state = world();
  const result = await serviceAs(MANAGER, state).callTool("dismiss_attention", { clientRequestId: "d-seat", target: { kind: "pipeline", pipelineId: "lane-1" } }) as Answer;
  expect(result.ok).toBe(true);
  expect(result.dismissed).toEqual([{ kind: "pipeline", pipelineId: "lane-1" }]);
  expect(state.writes).toEqual([{ pipelineId: "lane-1", dismiss: true, by: { kind: "manager", conversationId: SEAT, role: "orchestrator" } }]);
});

test("the operator's root session clears a conversation, and the record says so", async () => {
  const result = await serviceAs(ROOT).callTool("dismiss_attention", { clientRequestId: "d-root", target: { kind: "conversation", path: ASKER.path } }) as Answer;
  expect(result.ok).toBe(true);
  expect(result.dismissed).toEqual([{ kind: "conversation", conversationId: "conversation_asker" }]);
  expect(readAttentionDismissals().records).toMatchObject([
    { subject: "conversation_asker", by: { kind: "gateway", conversationId: "conversation_root", role: null } },
  ]);
});

test("a worker is refused, and nothing is written", async () => {
  const state = world();
  const result = await serviceAs(WORKER, state).callTool("dismiss_attention", { clientRequestId: "d-worker", target: { kind: "task", taskId: "task-1" } }) as Answer;
  expect(result.ok).toBe(false);
  expect(result.details).toMatchObject({ code: "DISMISS_NOT_PERMITTED", refusedAs: "worker" });
  expect(readAttentionDismissals().records).toEqual([]);
  expect(state.writes).toEqual([]);
});

test("a seat of another project is refused for this project's target", async () => {
  const state = world();
  const result = await serviceAs(OTHER_SEAT, state).callTool("dismiss_attention", { clientRequestId: "d-cross", target: { kind: "pipeline", pipelineId: "lane-1" } }) as Answer;
  expect(result.ok).toBe(false);
  expect(result.details).toMatchObject({ code: "DISMISS_NOT_PERMITTED", refusedAs: "cross-project" });
  expect(state.writes).toEqual([]);
});

test.each(["off", "sqlite"] as const)("only the owner and the recipient Legatus seat acknowledge delivery uncertainty (%s)", async mode => {
  const at = "2026-12-05T09:10:00.000Z";
  const filename = path.join(sandbox, "registry.json");
  let registry = new AgentRegistry(filename, () => false, undefined, { sqliteMode: mode, now: () => Date.parse(at) });
  try {
    const recipient = registry.ensureConversation("claude", path.join(sandbox, "recipient.jsonl"), null);
    const foreign = registry.ensureConversation("claude", path.join(sandbox, "foreign.jsonl"), null);
    const pending = registry.holdDelivery(recipient.id, "Pending proof", "pending-proof", "text", [], null,
      { operationId: "a".repeat(64) });
    const terminal = registry.holdDelivery(recipient.id, "Missing proof", "missing-proof", "text", [], null,
      { operationId: "missing-proof" });
    registry.recordDeliveryOutcome(pending.id, "delivery-uncertain");
    registry.recordDeliveryOutcome(terminal.id, "failed", "confirmation timed out", "unverified");
    const legatus: AttentionCallerAuthority = { kind: "worker", conversationId: recipient.id, role: "legatus" };
    const seats = [
      { conversationId: recipient.id, project: legatusProjectKey("fixture"), path: null },
      { conversationId: foreign.id, project: "foreign", path: null },
    ];
    const service = (caller: AttentionCallerAuthority, authorizedSeats = () => seats) => serviceAs(caller, world(), new MemoryMcpReceiptStore(),
      { authorizedSeats, unconfirmedDeliveryRegistry: () => registry });
    const read = { clientRequestId: "review", target: { kind: "unconfirmed-delivery", conversationId: recipient.id } };
    const acknowledge = { clientRequestId: "acknowledge", target: { ...read.target, operationId: pending.command.operationId } };
    expect(TOOL_INPUT_SCHEMAS.dismiss_attention.safeParse(acknowledge).success).toBe(true);
    const before = registry.unconfirmedDeliveryOwners(recipient.id);
    const other = service({ kind: "worker", conversationId: foreign.id, role: "orchestrator" });
    for (const args of [read, acknowledge]) {
      expect(await other.callTool("dismiss_attention", args)).toMatchObject({ ok: false, code: "DISMISS_NOT_PERMITTED" });
    }
    expect(registry.unconfirmedDeliveryOwners(recipient.id)).toEqual(before);
    expect(registry.incomingDeliveryHealth(recipient.id)?.uncertain).toBe(2);
    const own = service(legatus);
    expect(await own.callTool("dismiss_attention", read)).toMatchObject({ ok: true, total: 2,
      rows: [{ operationId: pending.command.operationId }, { operationId: terminal.command.operationId }] });
    expect(await own.callTool("dismiss_attention", acknowledge)).toMatchObject({ ok: true, changed: true,
      acknowledgement: { at, by: { kind: "seat", conversationId: recipient.id } } });

    registry.close();
    registry = new AgentRegistry(filename, () => false, undefined, { sqliteMode: mode, now: () => Date.parse(at) });
    registry.recordDeliveryOutcome(pending.id, "failed", "confirmation timed out", "unverified");
    expect(registry.incomingDeliveryHealth(recipient.id)?.uncertain).toBe(1);
    expect(await service(legatus).callTool("dismiss_attention", acknowledge)).toMatchObject({ ok: true, changed: false,
      acknowledgement: { at, by: { kind: "seat", conversationId: recipient.id } } });
    expect(await service(legatus, () => []).callTool("dismiss_attention", acknowledge)).toMatchObject({ ok: false, code: "DISMISS_NOT_PERMITTED" });
    const owner = service(ROOT);
    expect(await owner.callTool("dismiss_attention", { ...acknowledge, target: { ...read.target, operationId: terminal.command.operationId } }))
      .toMatchObject({ ok: true, changed: true, acknowledgement: { at, by: { kind: "operator", conversationId: ROOT.conversationId } } });
    expect(await own.callTool("dismiss_attention", read)).toMatchObject({ ok: true, rows: [], total: 0 });
    expect(registry.heldDeliveryById(terminal.id)?.state).toBe("failed");
  } finally { registry.close(); }
});

test.each(["off", "sqlite"] as const)("the seat a rotation designated acknowledges its predecessor's unconfirmed deliveries; nobody else does (%s)", async mode => {
  const at = "2026-12-16T21:43:00.000Z";
  const filename = path.join(sandbox, "registry.json");
  const registry = new AgentRegistry(filename, () => false, undefined, { sqliteMode: mode, now: () => Date.parse(at) });
  try {
    const predecessor = registry.ensureConversation("codex", path.join(sandbox, "predecessor.jsonl"), null);
    const middle = registry.ensureConversation("claude", path.join(sandbox, "middle.jsonl"), null);
    const successor = registry.ensureConversation("claude", path.join(sandbox, "successor.jsonl"), null);
    const stranger = registry.ensureConversation("claude", path.join(sandbox, "stranger.jsonl"), null);
    const foreignSeat = registry.ensureConversation("claude", path.join(sandbox, "foreign-seat.jsonl"), null);
    const held = registry.holdDelivery(predecessor.id, "Handled on 15.12", "stale-card", "text", [], null, { operationId: "stale-card" });
    registry.recordDeliveryOutcome(held.id, "failed", "confirmation timed out", "unverified");
    const legatus = legatusProjectKey("fixture");
    const revocations = [
      { project: legatus, conversationId: predecessor.id, seatEpoch: 863, revokedAt: "2026-12-14T20:42:43.601Z", successorConversationId: middle.id },
      { project: legatus, conversationId: middle.id, seatEpoch: 866, revokedAt: "2026-12-15T10:00:00.000Z", successorConversationId: successor.id },
    ];
    const rotationRecord = () => ({ revocations, revoked: new Set([predecessor.id, middle.id] as string[]),
      activeSeat: (project: string) => project === legatus ? { conversationId: successor.id } : project === "foreign" ? { conversationId: foreignSeat.id } : null });
    const seats = [
      { conversationId: successor.id, project: legatus, path: null },
      { conversationId: foreignSeat.id, project: "foreign", path: null },
    ];
    const service = (conversationId: string, authorizedSeats = () => seats) => serviceAs({ kind: "worker", conversationId, role: "orchestrator" },
      world(), new MemoryMcpReceiptStore(), { authorizedSeats, rotationRecord, unconfirmedDeliveryRegistry: () => registry });
    const read = { clientRequestId: "review-predecessor", target: { kind: "unconfirmed-delivery", conversationId: predecessor.id } };
    const acknowledge = { clientRequestId: "acknowledge-predecessor", target: { ...read.target, operationId: "stale-card" } };
    const before = registry.unconfirmedDeliveryOwners(predecessor.id);
    // A seat of another project, a conversation that holds no seat, and the
    // designated successor stripped of its seat are all refused, with nothing written.
    for (const refused of [service(foreignSeat.id), service(stranger.id), service(successor.id, () => [seats[1]!])]) {
      for (const args of [read, acknowledge]) {
        expect(await refused.callTool("dismiss_attention", args)).toMatchObject({ ok: false, code: "DISMISS_NOT_PERMITTED" });
      }
    }
    expect(registry.unconfirmedDeliveryOwners(predecessor.id)).toEqual(before);
    // A chain recorded under another project gives the successor nothing either.
    const crossProject = serviceAs({ kind: "worker", conversationId: successor.id, role: "orchestrator" }, world(), new MemoryMcpReceiptStore(),
      { authorizedSeats: () => seats, unconfirmedDeliveryRegistry: () => registry,
        rotationRecord: () => ({ ...rotationRecord(), revocations: revocations.map(entry => ({ ...entry, project: "foreign" })) }) });
    expect(await crossProject.callTool("dismiss_attention", acknowledge)).toMatchObject({ ok: false, code: "DISMISS_NOT_PERMITTED" });
    expect(registry.incomingDeliveryHealth(predecessor.id)?.uncertain).toBe(1);

    const heir = service(successor.id);
    expect(await heir.callTool("dismiss_attention", read)).toMatchObject({ ok: true, total: 1, rows: [{ operationId: "stale-card" }] });
    expect(await heir.callTool("dismiss_attention", acknowledge)).toMatchObject({ ok: true, changed: true,
      acknowledgement: { at, by: { kind: "seat", conversationId: successor.id } } });
    expect(registry.incomingDeliveryHealth(predecessor.id)?.uncertain).toBe(0);
    expect(registry.heldDeliveryById(held.id)?.state).toBe("failed");
  } finally { registry.close(); }
});

test("a replay of the same clientRequestId answers the first result and writes one record", async () => {
  const state = world();
  const receipts = new MemoryMcpReceiptStore();
  const service = serviceAs(MANAGER, state, receipts);
  const first = await service.callTool("dismiss_attention", { clientRequestId: "d-replay", target: { kind: "task", taskId: "task-1" } }) as Answer;
  const revision = readAttentionDismissals().revision;
  const second = await service.callTool("dismiss_attention", { clientRequestId: "d-replay", target: { kind: "task", taskId: "task-1" } }) as Answer;
  expect(second.ok).toBe(true);
  expect(second.replayed).toBe(true);
  expect(second.dismissed).toEqual(first.dismissed);
  expect(readAttentionDismissals().records).toHaveLength(1);
  expect(readAttentionDismissals().revision).toBe(revision);
  expect(state.writes).toHaveLength(1);
});

test("a lane that asks nothing is already clear, not an error", async () => {
  const state = world();
  const result = await serviceAs(ROOT, state).callTool("dismiss_attention", { clientRequestId: "d-clear", target: { kind: "pipeline", pipelineId: "lane-running" } }) as Answer;
  expect(result.ok).toBe(true);
  expect(result.dismissed).toEqual([]);
  expect(result.alreadyClear).toEqual([{ kind: "pipeline", pipelineId: "lane-running" }]);
  expect(state.writes).toEqual([]);
});

test("pipeline_action dismiss is the same write, behind the same gate", async () => {
  const state = world();
  const refused = await serviceAs(WORKER, state).callTool("pipeline_action", { clientRequestId: "p-worker", pipelineId: "lane-1", action: "dismiss" }) as Answer;
  expect(refused.ok).toBe(false);
  expect(refused.details).toMatchObject({ code: "DISMISS_NOT_PERMITTED" });
  expect(state.writes).toEqual([]);

  const done = await serviceAs(MANAGER, state).callTool("pipeline_action", { clientRequestId: "p-seat", pipelineId: "lane-1", action: "dismiss" }) as McpToolResult & { dismissal?: { dismissed: boolean; by: DismissedBy }; changedFields?: string[] };
  expect(done.ok).toBe(true);
  expect(done.dismissal).toMatchObject({ dismissed: true, by: { kind: "manager", conversationId: SEAT } });
  expect(done.changedFields).toContain("dismissedAt");
  expect(state.writes).toEqual([{ pipelineId: "lane-1", dismiss: true, by: { kind: "manager", conversationId: SEAT, role: "orchestrator" } }]);
});


test("read without target accepts the schema; change fields still require a target", async () => {
  expect(TOOL_INPUT_SCHEMAS.dismiss_attention.safeParse({ clientRequestId: "read", project: PROJECT }).success).toBe(true);
  for (const field of [{ undo: false }, { reason: "Done" }]) {
    const result = await serviceAs(ROOT).callTool("dismiss_attention", { clientRequestId: `read-${Object.keys(field)[0]}`, project: PROJECT, ...field });
    expect(result.ok).toBe(false);
    expect(result.details).toMatchObject({ code: "INVALID_TARGET" });
  }
});

test("each prototype target clears only its round, and read returns the reason and server attribution", async () => {
  const task = { ...TASK, text: "Layout", assignments: [], prototypeReview: { latestReviewId: "round-a", waitingReviewId: "round-a", title: "Layout", rounds: 1, createdAt: "2026-09-24T09:00:00Z" } } as BoardTask;
  const { withPrototypeReviewSummaries } = await import("@/lib/prototypeReview/read");
  const { needsYouAnswer } = await import("@/lib/attention/needsYouRead");
  const state = world();
  const dismissalPorts = { ...ports(state), task: (id: string) => id === task.id ? task : null };
  const service = createMcpToolService(viewerMcpBindings(undefined, { post: async (path, body) => {
    expect(path).toBe("/api/attention/needs-you");
    expect(body).toMatchObject({ project: PROJECT });
    const files = { files: [], pipelines: [], tasks: withPrototypeReviewSummaries([task]) };
    return needsYouAnswer(files, null, Date.parse("2026-09-24T10:00:00Z") / 1000, PROJECT, { tasks: [task], pipelines: [], dismissals: readAttentionDismissals().records, admissions: [], reports: null, unavailable: [] }) as unknown as Record<string, unknown>;
  } }, {
    attentionAuthority: () => MANAGER, authorizedSeats: () => SEATS,
    callerAttribution: () => callerAttributionFrom(MANAGER, () => true), loadTasks: () => [task],
    registrySnapshot: () => ({ conversations: {}, conversationAliases: {}, memberships: {}, receipts: {}, lineageEdges: {} }), dismissalPorts,
  } as never), new MemoryMcpReceiptStore());
  const call = (id: string, extra: object = {}) => service.callTool("dismiss_attention", { clientRequestId: id, ...extra });
  expect(await call("before")).toMatchObject({ ok: true, count: 1 });
  const target = { kind: "prototype", taskId: task.id, reviewId: "round-a" };
  expect(await call("clear", { target, reason: "The publishing lane moved on" })).toMatchObject({ ok: true, dismissed: [target] });
  const cleared = await call("after");
  expect(cleared).toMatchObject({ count: 0, cleared: [{ cleared: { note: "The publishing lane moved on", by: { kind: "manager", conversationId: SEAT } } }] });
  expect(await call("undo", { target, undo: true })).toMatchObject({ ok: true });
  expect(await call("restored")).toMatchObject({ count: 1, cleared: [] });
  expect(await call("task-clear", { target: { kind: "task", taskId: task.id }, reason: "Done" })).toMatchObject({ ok: true, dismissed: expect.arrayContaining([target]) });
  task.prototypeReview = { ...task.prototypeReview!, latestReviewId: "round-b", waitingReviewId: "round-b" };
  expect(await call("newer")).toMatchObject({ count: 1 });
});

test("reasons reject multiple lines before any record is written", async () => {
  const result = await serviceAs(ROOT).callTool("dismiss_attention", { clientRequestId: "bad-reason", target: { kind: "conversation", path: ASKER.path }, reason: "Done\nwith work" });
  expect(result).toMatchObject({ ok: false, details: { code: "INVALID_REASON" } });
  expect(readAttentionDismissals().records).toEqual([]);
});


test("a failed launch absent from the scanner resolves its project from the receipt and is clearable", async () => {
  const state = world();
  const path = "spawn:launch-failed";
  const service = serviceAs(ROOT, state, new MemoryMcpReceiptStore(), {
    listFiles: async () => [],
    registrySnapshot: () => ({ conversations: {}, conversationAliases: {}, lineageEdges: {}, memberships: {}, receipts: { "launch-failed": { cwd: "/fixture/launch-project", launchProfile: { cwd: "/fixture/launch-project" } } } }),
    dismissalPorts: { ...ports(state), resolveConversation: () => ({ conversationId: null, path }) },
  });
  expect(await service.callTool("dismiss_attention", { clientRequestId: "launch-clear", target: { kind: "conversation", path, reasonId: `${path}:launch-failed` }, reason: "A later launch succeeded" })).toMatchObject({ ok: true });
  expect(readAttentionDismissals().records).toMatchObject([{ path, reasonId: `${path}:launch-failed`, note: "A later launch succeeded" }]);
});

test("an unresolved conversation refusal names launch placeholders and cannot invite a retry", async () => {
  const service = serviceAs(ROOT);
  const args = { clientRequestId: "unknown-launch", target: { kind: "conversation", conversationId: "conversation_missing", reasonId: "spawn:launch_missing:launch-failed" } };
  const result = await service.callTool("dismiss_attention", args);
  expect(result).toMatchObject({ ok: false, code: "CONVERSATION_NOT_FOUND", retryable: false });
  expect((result as { error: string }).error).toContain("spawn:<launchId>");
  expect((result as { error: string }).error).toContain("spawn:launch_missing");
  expect(await service.callTool("dismiss_attention", args)).toMatchObject({ ok: false, retryable: false, replayed: true });
  expect(readAttentionDismissals().records).toEqual([]);
});

test.each(["spawn:launch_missing", "/t/missing.jsonl"])("an unresolved path %s is refused with usable target forms", async (path) => {
  const result = await serviceAs(ROOT).callTool("dismiss_attention", { clientRequestId: "unknown-path", target: { kind: "conversation", path } });
  expect(result).toMatchObject({ ok: false, code: "CONVERSATION_NOT_FOUND", retryable: false });
  expect((result as { error: string }).error).toContain("spawn:<launchId>");
  expect(readAttentionDismissals().records).toEqual([]);
});

test("a catalogued transcript that is temporarily empty remains retryable", async () => {
  const root = path.join(sandbox, "transcripts");
  fs.mkdirSync(root);
  const transcriptPath = path.join(root, "empty.jsonl");
  fs.writeFileSync(transcriptPath, "");
  const pathAllowed = (candidate: string) => {
    try { return fs.realpathSync(candidate).startsWith(fs.realpathSync(root) + path.sep); } catch { return false; }
  };
  const catalogued = { ...ASKER, path: transcriptPath, root: "codex-sessions" } as FileEntry;
  const targetedDependencies: TargetedConversationDependencies = { roots: [["codex-sessions", root]], pathAllowed };
  const service = serviceAs(ROOT, world(), new MemoryMcpReceiptStore(), {
    completedFileScan: async () => ({ snapshot: { files: [catalogued], projectCatalog: [], complete: true } }),
    targetedFileEntry: (pathname: string, options?: { signal?: AbortSignal; deadlineAt?: number; tailLines?: number }) => targetedConversationAtPath(pathname, options, targetedDependencies),
  });
  const result = await service.callTool("dismiss_attention", {
    clientRequestId: "empty-known-transcript",
    target: { kind: "conversation", path: transcriptPath },
  });
  expect(result).toMatchObject({ ok: false, retryable: true });
  expect((result as { error: string }).error).toContain("temporarily unavailable");
  expect(readAttentionDismissals().records).toEqual([]);
});

test("a registry-known temporarily empty transcript stays retryable when the catalog omits it", async () => {
  const root = path.join(sandbox, "registry-transcripts");
  fs.mkdirSync(root);
  const transcriptPath = path.join(root, "empty.jsonl");
  fs.writeFileSync(transcriptPath, "");
  const pathAllowed = (candidate: string) => {
    try { return fs.realpathSync(candidate).startsWith(fs.realpathSync(root) + path.sep); } catch { return false; }
  };
  const targetedDependencies: TargetedConversationDependencies = { roots: [["codex-sessions", root]], pathAllowed };
  const conversationId = "conversation_registry_known";
  const service = serviceAs(ROOT, world(), new MemoryMcpReceiptStore(), {
    completedFileScan: async () => ({ snapshot: { files: [], projectCatalog: [], complete: true } }),
    registrySnapshot: () => ({ conversations: { [conversationId]: { id: conversationId, generations: [{ path: transcriptPath }], continuityPaths: [] } }, conversationAliases: {}, lineageEdges: {}, memberships: {}, receipts: {} }),
    targetedFileEntry: (pathname: string, options?: { signal?: AbortSignal; deadlineAt?: number; tailLines?: number }) => targetedConversationAtPath(pathname, options, targetedDependencies),
  });
  const result = await service.callTool("dismiss_attention", {
    clientRequestId: "empty-registry-known-omitted",
    target: { kind: "conversation", conversationId },
  });
  expect(result).toMatchObject({ ok: false, retryable: true, details: { code: "CONVERSATION_READ_UNAVAILABLE", retryable: true } });
  expect((result as { error: string }).error).toContain("temporarily unavailable");
  expect(readAttentionDismissals().records).toEqual([]);
});

test("a registry-known temporarily empty transcript stays retryable when the catalog budget expires", async () => {
  const root = path.join(sandbox, "registry-transcripts");
  fs.mkdirSync(root);
  const transcriptPath = path.join(root, "empty.jsonl");
  fs.writeFileSync(transcriptPath, "");
  const pathAllowed = (candidate: string) => {
    try { return fs.realpathSync(candidate).startsWith(fs.realpathSync(root) + path.sep); } catch { return false; }
  };
  const targetedDependencies: TargetedConversationDependencies = { roots: [["codex-sessions", root]], pathAllowed };
  const conversationId = "conversation_registry_known";
  const service = serviceAs(ROOT, world(), new MemoryMcpReceiptStore(), {
    completedFileScan: ({ signal }: { signal?: AbortSignal } = {}) => new Promise((_resolve, reject) => {
      if (signal?.aborted) reject(signal.reason);
      else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
    registrySnapshot: () => ({ conversations: { [conversationId]: { id: conversationId, generations: [{ path: transcriptPath }], continuityPaths: [] } }, conversationAliases: {}, lineageEdges: {}, memberships: {}, receipts: {} }),
    targetedFileEntry: (pathname: string, options?: { signal?: AbortSignal; deadlineAt?: number; tailLines?: number }) => targetedConversationAtPath(pathname, options, targetedDependencies),
  });
  const result = await service.callTool("dismiss_attention", {
    clientRequestId: "empty-registry-known-budget-expired",
    target: { kind: "conversation", conversationId },
  });
  expect(result).toMatchObject({ ok: false, retryable: true, details: { code: "CONVERSATION_READ_UNAVAILABLE", retryable: true } });
  expect((result as { error: string }).error).toContain("temporarily unavailable");
  expect(readAttentionDismissals().records).toEqual([]);
});

test("a failed launch's projected target belongs to its explicit project when the cwd names another project", async () => {
  const { AgentRegistry } = await import("@/lib/agent/registry");
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const { projectLaunchConversations } = await import("@/lib/agent/spawnProjection");
  const { projectForCwd } = await import("@/lib/scanner/describe");
  const { needsYouAnswer } = await import("@/lib/attention/needsYouRead");
  const cwd = path.join(sandbox, "launch-project");
  fs.mkdirSync(cwd);
  const cwdProject = projectForCwd(cwd)!;
  expect(cwdProject).not.toBe(PROJECT);
  const registry = new AgentRegistry(path.join(sandbox, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const begun = registry.beginSpawnRequest({ engine: "codex", cwd, transport: "structured", explicitProject: PROJECT, launchProfile: emptyLaunchProfile({ cwd, title: "Failed launch" }) });
  if (begun.kind !== "created") throw new Error("fixture launch was not admitted");
  registry.failSpawn(begun.receipt.launchId, "Fixture launch failed");
  const snapshot = registry.readOnlySnapshot();
  const files = projectLaunchConversations([], snapshot).cards;
  const answer = needsYouAnswer({ files, tasks: [], pipelines: [] }, null, Date.now() / 1000, PROJECT, { tasks: [], pipelines: [], dismissals: [], reports: null, admissions: [], unavailable: [] });
  expect(answer.rows).toHaveLength(1);
  const target = answer.rows[0]!.target;
  expect(target).toMatchObject({ kind: "conversation", conversationId: begun.receipt.conversationId, path: `spawn:${begun.receipt.launchId}` });
  let writes = 0;
  const state = world();
  const overrides = {
    registrySnapshot: () => snapshot,
    authorizedSeats: () => [...SEATS.filter(seat => seat.conversationId !== OTHER_SEAT.conversationId), { conversationId: OTHER_SEAT.conversationId, path: "/cwd-seat.jsonl", project: cwdProject }],
    listFiles: async () => [],
    dismissalPorts: { ...ports(state), resolveConversation: (ref: { path?: string }) => { writes++; return { conversationId: null, path: ref.path! }; } },
  };
  const foreign = await serviceAs(OTHER_SEAT, state, new MemoryMcpReceiptStore(), overrides).callTool("dismiss_attention", { clientRequestId: "launch-cwd-seat", target });
  expect(foreign).toMatchObject({ ok: false, details: { code: "DISMISS_NOT_PERMITTED" } });
  expect(writes).toBe(0);
  expect(readAttentionDismissals().records).toEqual([]);
  const owner = serviceAs(MANAGER, state, new MemoryMcpReceiptStore(), overrides);
  const idTarget = { kind: "conversation", conversationId: begun.receipt.conversationId, reasonId: `spawn:${begun.receipt.launchId}:launch-failed` };
  expect(await serviceAs(OTHER_SEAT, state, new MemoryMcpReceiptStore(), overrides).callTool("dismiss_attention", { clientRequestId: "launch-foreign-id", target: idTarget })).toMatchObject({ ok: false, details: { code: "DISMISS_NOT_PERMITTED" } });
  expect(writes).toBe(0);
  expect(await owner.callTool("dismiss_attention", { clientRequestId: "launch-owner-id", target: idTarget })).toMatchObject({ ok: true });
  expect(readAttentionDismissals().records).toMatchObject([{ path: `spawn:${begun.receipt.launchId}`, reasonId: idTarget.reasonId }]);
  expect(await owner.callTool("dismiss_attention", { clientRequestId: "launch-owner-id-undo", target: idTarget, undo: true })).toMatchObject({ ok: true });
  expect(readAttentionDismissals().records).toEqual([]);
  writes = 0;
  expect(await owner.callTool("dismiss_attention", { clientRequestId: "launch-owner-seat", target })).toMatchObject({ ok: true });
  expect(writes).toBe(1);
  expect(readAttentionDismissals().records).toMatchObject([{ path: `spawn:${begun.receipt.launchId}`, by: { kind: "manager", conversationId: SEAT } }]);
  expect(await owner.callTool("dismiss_attention", { clientRequestId: "launch-owner-undo", target, undo: true })).toMatchObject({ ok: true });
  expect(readAttentionDismissals().records).toEqual([]);
});

test("clearing one report resolves it in the log and leaves the seat's other question readable; undo restores it", async () => {
  const { appendBridgeReports, readBridgeReportLog, resolveBridgeAsks } = await import("@/lib/bridge/store");
  const { openBridgeAsks } = await import("@/lib/bridge/asks");
  const { needsYouAnswer } = await import("@/lib/attention/needsYouRead");
  appendBridgeReports([1,2].map(n => ({ key: `question-${n}`, class: "question" as const, at: "2026-09-24T09:45:00Z", body: `Choose ${n}`, project: PROJECT, targetSeatConversationId: SEAT })));
  const state = world();
  const service = serviceAs(MANAGER, state, new MemoryMcpReceiptStore(), {
    attentionReportProject: (seq: number) => readBridgeReportLog().reports.find(r => r.seq === seq)?.project ?? null,
    dismissalPorts: { ...ports(state), resolveReports: (seqs: number[], resolve: boolean, by: DismissedBy, at: string, project: string, note?: string) => resolveBridgeAsks(seqs, { by, at, undo: !resolve, note, inProject: p => p === project }) },
  }, { post: async () => {
    const log = readBridgeReportLog();
    const asks = openBridgeAsks(log, { now: new Date("2026-09-24T10:00:00Z") }).get(SEAT) ?? [];
    const file = { ...ASKER, path: "/seat.jsonl", conversationId: SEAT, mtime: Date.parse("2026-09-24T09:45:00Z") / 1000, bridgeAsks: asks, bridgeAsk: asks.at(-1) };
    return needsYouAnswer({ files: [file], pipelines: [], tasks: [] }, null, Date.parse("2026-09-24T10:00:00Z") / 1000, PROJECT, { tasks: [], pipelines: [], reports: log, dismissals: [], admissions: [], unavailable: [] }) as unknown as Record<string, unknown>;
  } });
  const first = readBridgeReportLog().reports[0]!.seq;
  expect(await service.callTool("dismiss_attention", { clientRequestId: "reports-before" })).toMatchObject({ count: 0, rowCount: 2 });
  expect(await service.callTool("dismiss_attention", { clientRequestId: "report-clear", target: { kind: "report", seq: first }, reason: "The later turn answered this" })).toMatchObject({ ok: true });
  expect(await service.callTool("dismiss_attention", { clientRequestId: "reports-after" })).toMatchObject({ count: 0, rowCount: 1, cleared: [{ undo: { kind: "report", seq: first }, cleared: { note: "The later turn answered this" } }] });
  expect(readBridgeReportLog().resolvedAsks).toMatchObject([{ seq: first }]);
  expect(await service.callTool("dismiss_attention", { clientRequestId: "report-undo", target: { kind: "report", seq: first }, undo: true })).toMatchObject({ ok: true });
  expect(await service.callTool("dismiss_attention", { clientRequestId: "reports-restored" })).toMatchObject({ count: 0, rowCount: 2, cleared: [] });
});

test("a worker, another project's seat and an unidentified maintainer cannot read or dismiss this project's rows", async () => {
  for (const authority of [WORKER, OTHER_SEAT, { kind: "worker", conversationId: "conversation_maintainer", role: "maintainer" } as AttentionCallerAuthority]) {
    let posts = 0;
    const service = serviceAs(authority, world(), new MemoryMcpReceiptStore(), {}, { post: async () => { posts++; return {}; } });
    expect(await service.callTool("dismiss_attention", { clientRequestId: "forbidden-read", project: PROJECT })).toMatchObject({ ok: false, details: { code: "NEEDS_YOU_READ_NOT_PERMITTED" } });
    expect(await service.callTool("dismiss_attention", { clientRequestId: "forbidden-write", target: { kind: "task", taskId: TASK.id } })).toMatchObject({ ok: false, details: { code: "DISMISS_NOT_PERMITTED" } });
    expect(posts).toBe(0);
    expect(readAttentionDismissals().records).toEqual([]);
  }
});


test("update decisions stay answer-only, and a one-line reason on a conversation round-trips redacted", async () => {
  const update = await serviceAs(ROOT).callTool("dismiss_attention", { clientRequestId: "update-refused", target: { kind: "update", decisionId: "decision-a" } });
  expect(update).toMatchObject({ ok: false, details: { code: "UPDATE_NEEDS_ANSWER" } });
  const credentialShape = ["sk", "abcdefghijklmnop0123456789"].join("-");
  const result = await serviceAs(ROOT).callTool("dismiss_attention", { clientRequestId: "redacted-reason", target: { kind: "conversation", path: ASKER.path }, reason: `Later answer; credential ${credentialShape}` });
  expect(result.ok).toBe(true);
  const record = readAttentionDismissals().records[0]!;
  expect(record.note).not.toContain(credentialShape);
  expect(record.note).toContain("Later answer");
});


test("a conversation id from another project cannot borrow this project's path for admission", async () => {
  const foreign = { ...ASKER, path: "/other/foreign.jsonl", conversationId: "conversation_foreign", project: "elsewhere" };
  let writes = 0;
  const state = world();
  const service = serviceAs(MANAGER, state, new MemoryMcpReceiptStore(), {
    listFiles: async () => [ASKER, foreign],
    registrySnapshot: () => ({ conversations: { conversation_foreign: { id: "conversation_foreign", continuityPaths: [], generations: [{ path: foreign.path }] } }, conversationAliases: {}, lineageEdges: {}, memberships: {}, receipts: {} }),
    dismissalPorts: { ...ports(state), resolveConversation: () => { writes++; return { conversationId: foreign.conversationId, path: foreign.path }; } },
  });
  expect(await service.callTool("dismiss_attention", { clientRequestId: "mixed-ref", target: { kind: "conversation", conversationId: foreign.conversationId, path: ASKER.path } })).toMatchObject({ ok: false, details: { code: "DISMISS_NOT_PERMITTED" } });
  expect(writes).toBe(0);
});


test("the scoped maintainer reads through the binding with its capability, and still cannot clear", async () => {
  const id = "conversation_maintainer";
  const authority: AttentionCallerAuthority = { kind: "worker", conversationId: id, role: "maintainer" };
  const oldCapability = process.env.LLV_SPAWN_CAPABILITY;
  const capability = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  process.env.LLV_SPAWN_CAPABILITY = capability;
  try {
    let posts = 0;
    const service = serviceAs(authority, world(), new MemoryMcpReceiptStore(), {
      registrySnapshot: () => ({ conversations: { [id]: { id, agentRole: "maintainer", continuityPaths: [], generations: [], projectOwnership: { project: PROJECT } } }, conversationAliases: {}, lineageEdges: {}, memberships: {}, receipts: {} }),
    }, { post: async (path, body, headers) => {
      posts++;
      expect(path).toBe("/api/attention/needs-you");
      expect(body).toMatchObject({ project: PROJECT });
      expect(headers?.["x-llv-spawn-capability"]).toBe(capability);
      return { project: PROJECT, count: 0, rows: [] };
    } });
    expect(await service.callTool("dismiss_attention", { clientRequestId: "maint-read" })).toMatchObject({ ok: true, count: 0 });
    expect(await service.callTool("dismiss_attention", { clientRequestId: "maint-write", target: { kind: "task", taskId: TASK.id } })).toMatchObject({ ok: false, details: { code: "DISMISS_NOT_PERMITTED" } });
    expect(await service.callTool("dismiss_attention", { clientRequestId: "maint-foreign", project: "elsewhere" })).toMatchObject({ ok: false, details: { code: "NEEDS_YOU_READ_NOT_PERMITTED" } });
    expect(posts).toBe(1);
  } finally {
    if (oldCapability === undefined) delete process.env.LLV_SPAWN_CAPABILITY;
    else process.env.LLV_SPAWN_CAPABILITY = oldCapability;
  }
});

/* docs/design/attention-auto-resolve.md: a seat hands a wait routed to it to
   the operator through a decision form, a prototype-review round it already
   published, behind the same gate as a dismissal. The escalation holds the
   round and no question of its own (docs/design/operator-decision-forms.md §4). */
test("the seat escalates a routed wait to a waiting decision round; a worker, another project's seat or a settled round cannot", async () => {
  const state = world();
  const round = (id: string, decided: boolean) => ({ id, title: id, createdAt: "2026-09-24T09:40:00.000Z", variants: [],
    questions: [{ id: "q1", text: "Retry the build on the bigger runner, or close the lane?", options: [{ label: "Retry", recommended: true }, { label: "Close" }] }],
    ...(decided ? { decision: { chosen: [], comment: "", at: "2026-09-24T09:45:00.000Z", delivery: { state: "sent" } } } : {}) });
  const tasks = [
    { ...TASK, prototypeReviews: [round("round-old", false), round("round-1", false)] },
    { ...TASK, id: "task-decided", prototypeReviews: [round("round-decided", true)] },
    { ...TASK, id: "task-elsewhere", project: "elsewhere", prototypeReviews: [round("round-elsewhere", false)] },
  ] as unknown as BoardTask[];
  const as = (authority: AttentionCallerAuthority) => serviceAs(authority, state, undefined, { loadTasks: () => tasks });
  const lane = await as(MANAGER).callTool("dismiss_attention", { clientRequestId: "e-lane", target: { kind: "pipeline", pipelineId: "lane-1" }, escalate: { reviewId: "round-1" } }) as Answer & { escalated?: { key: string; seat: string | null } };
  expect(lane.ok).toBe(true);
  expect(lane.escalated).toMatchObject({ taskId: "task-1", reviewId: "round-1", seat: SEAT });
  expect(Object.keys(lane.escalated!).sort()).toEqual(["at", "key", "reviewId", "seat", "taskId"]);
  expect(lane.escalated!.key).toMatch(/^lane:lane-1:lane-decision:/);
  expect(state.writes).toEqual([]);
  expect(readAttentionDismissals().records).toMatchObject([{ kind: "escalation", subject: `escalation:${lane.escalated!.key}`, by: { kind: "manager", conversationId: SEAT } }]);

  for (const [authority, refusedAs] of [[WORKER, "worker"], [OTHER_SEAT, "cross-project"]] as const) {
    const refused = await as(authority).callTool("dismiss_attention", { clientRequestId: `e-${refusedAs}`, target: { kind: "pipeline", pipelineId: "lane-1" }, escalate: { reviewId: "round-1" } }) as Answer;
    expect(refused.ok).toBe(false);
    expect(refused.details).toMatchObject({ code: "DISMISS_NOT_PERMITTED", refusedAs });
  }
  /* A conversation's wait is named by its reason; a question of the seat's
     own, a round of another project, a missing, retired or decided round are
     refused before anything is written. */
  const unnamed = await as(MANAGER).callTool("dismiss_attention", { clientRequestId: "e-no-reason", target: { kind: "conversation", conversationId: "conversation_asker" }, escalate: { reviewId: "round-1" } }) as Answer;
  expect(unnamed.details).toMatchObject({ code: "INVALID_TARGET" });
  for (const [escalate, code] of [
    [{ question: "Which?", options: ["One", "Two"] }, "INVALID_ESCALATION"],
    [{ reviewId: "round-elsewhere" }, "ROUND_NOT_FOUND"],
    [{ reviewId: "round-missing" }, "ROUND_NOT_FOUND"],
    [{ reviewId: "round-old" }, "ROUND_NOT_WAITING"],
    [{ reviewId: "round-decided" }, "ROUND_NOT_WAITING"],
  ] as const) {
    const refused = await as(MANAGER).callTool("dismiss_attention", { clientRequestId: `e-${code}-${JSON.stringify(escalate)}`, target: { kind: "pipeline", pipelineId: "lane-1" }, escalate }) as Answer;
    expect(refused.ok).toBe(false);
    expect(refused.details).toMatchObject({ code });
  }
  expect(readAttentionDismissals().records).toHaveLength(1);

  const withdrawn = await as(MANAGER).callTool("dismiss_attention", { clientRequestId: "e-undo", target: { kind: "pipeline", pipelineId: "lane-1" }, escalate: {}, undo: true }) as Answer & { changed?: boolean };
  expect(withdrawn).toMatchObject({ ok: true, changed: true });
  expect(readAttentionDismissals().records).toEqual([]);
});

/* A dismissed round is off the operator's board, so it is no form to hand a
   wait to: the escalation is refused as the board reads it, with nothing
   written, and the same round once restored can take it. */
test("escalation refuses a round the operator dismissed, and takes it again once restored", async () => {
  const state = world();
  const round = { id: "round-a", title: "round-a", createdAt: "2026-09-24T09:40:00.000Z", variants: [],
    questions: [{ id: "q1", text: "Retry the build on the bigger runner, or close the lane?", options: [{ label: "Retry", recommended: true }, { label: "Close" }] }] };
  const task = { ...TASK, prototypeReviews: [round] } as unknown as BoardTask;
  const as = serviceAs(MANAGER, state, undefined, { loadTasks: () => [task], dismissalPorts: { ...ports(state), task: (id: string) => id === task.id ? task : null } });
  const target = { kind: "prototype", taskId: task.id, reviewId: "round-a" };
  expect(await as.callTool("dismiss_attention", { clientRequestId: "p-clear", target })).toMatchObject({ ok: true, dismissed: [target] });
  const { withPrototypeReviewSummaries } = await import("@/lib/prototypeReview/read");
  expect(withPrototypeReviewSummaries([task])[0]!.prototypeReview).toMatchObject({ waitingReviewId: "round-a", waitingDismissal: { by: { kind: "manager" } } });

  const refused = await as.callTool("dismiss_attention", { clientRequestId: "e-dismissed", target: { kind: "pipeline", pipelineId: "lane-1" }, escalate: { reviewId: "round-a" } }) as Answer;
  expect(refused).toMatchObject({ ok: false, details: { code: "ROUND_NOT_WAITING" } });
  expect(readAttentionDismissals().records.filter((record) => record.kind === "escalation")).toEqual([]);

  expect(await as.callTool("dismiss_attention", { clientRequestId: "p-undo", target, undo: true })).toMatchObject({ ok: true });
  expect(await as.callTool("dismiss_attention", { clientRequestId: "e-restored", target: { kind: "pipeline", pipelineId: "lane-1" }, escalate: { reviewId: "round-a" } })).toMatchObject({ ok: true, changed: true });
});

test("a taskless seat form persists its escalation and returns the wait after its answer, even while delivery is uncertain", async () => {
  const { publishPrototype } = await import("@/lib/prototypeReview/store");
  const { mutateSeatRound } = await import("@/lib/prototypeReview/seatRounds");
  const { overlayAttentionRoutes, storedWaitingRoundIds } = await import("@/lib/attention/routeOverlay");
  const { attentionEscalationIndex } = await import("@/lib/attention/dismissals");
  const round = await publishPrototype({ clientRequestId: "seat-escalation", title: "Which runner?", questions: [
    { id: "runner", text: "Retry the build?", options: [{ label: "Retry", recommended: true }, { label: "Close" }] },
  ] }, null, { conversationId: SEAT }, PROJECT);
  const state = world();
  const as = serviceAs(MANAGER, state, undefined, { loadTasks: () => [] });
  const target = { kind: "pipeline", pipelineId: "lane-1" };
  const elsewhere = await publishPrototype({ clientRequestId: "seat-escalation-other", title: "Another project", questions: round.questions },
    null, { conversationId: SEAT }, "elsewhere");
  expect(await as.callTool("dismiss_attention", { clientRequestId: "seat-escalation-refused", target, escalate: { reviewId: elsewhere.id } }))
    .toMatchObject({ ok: false, details: { code: "ROUND_NOT_FOUND" } });
  expect(readAttentionDismissals().records).toHaveLength(0);
  const escalated = await as.callTool("dismiss_attention", { clientRequestId: "seat-escalation-write", full: true, target, escalate: { reviewId: round.id } });
  expect(escalated).toMatchObject({ ok: true, changed: true, escalated: { taskId: null, reviewId: round.id, seat: SEAT } });
  const persisted = [...attentionEscalationIndex(readAttentionDismissals()).values()];
  expect(persisted).toHaveLength(1);
  expect(persisted[0]!.taskId).toBeNull();
  expect(storedWaitingRoundIds([]).has(round.id)).toBe(true);
  const lane = state.lanes.get("lane-1")!;
  const sources = { seats: () => null, tickEnabled: () => false, escalations: () => attentionEscalationIndex(readAttentionDismissals()), canonicalConversationId: (id: string) => id };
  overlayAttentionRoutes([], [lane], storedWaitingRoundIds([]), Date.now() / 1000, sources);
  expect(lane.attentionRoute).toMatchObject({ owner: "form", form: { taskId: null, reviewId: round.id } });
  mutateSeatRound(round.id, held => {
    held.decision = { chosen: [], answers: [{ questionId: "runner", options: [0] }], comment: "", at: new Date().toISOString(),
      delivery: { state: "uncertain", conversationId: SEAT, clientMessageId: "seat-escalation-answer", text: "Retry the build." } };
  });
  expect(storedWaitingRoundIds([]).has(round.id)).toBe(false);
  overlayAttentionRoutes([], [lane], storedWaitingRoundIds([]), Date.now() / 1000, sources);
  expect(lane.attentionRoute).toBeUndefined();
  expect(await as.callTool("dismiss_attention", { clientRequestId: "seat-escalation-settled", target, escalate: { reviewId: round.id } }))
    .toMatchObject({ ok: false, details: { code: "ROUND_NOT_WAITING" } });
});
