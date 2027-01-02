/* #5490, #1509: a seat whose revocation is recorded writes nothing. The real
   policy and service run over the real seat store; only the bindings are spies,
   so a call that reaches one is a write the policy let through. */
import { withTaskDue } from "@/lib/tasks/taskDue.fixture";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, expect, test } from "bun:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-revoked-seat-mcp-"));
const original = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(root, "state");
const { AgentRegistry } = await import("@/lib/agent/registry");
const { createMcpToolService, MemoryMcpReceiptStore, MCP_TOOL_NAMES, MUTATING_MCP_TOOL_NAMES } = await import("./server");
const { viewerMcpBindings, viewerMcpToolPolicy } = await import("./bindings");
const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, failOrchestratorSeatIntent, revokedOrchestratorSeatConversationsOrUnknown } = await import("@/lib/orchestrator/seats");
const { addStoredSeatRows, damageStoredRevocation } = await import("@/lib/orchestrator/seatStoreFixture");
const { readSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
const { memoryProblemSignals } = await import("@/lib/memory/roleProblems");
const { leaveLessons, recordLessonRequest } = await import("@/lib/memory/roleStore");
const { loadTasks } = await import("@/lib/tasks/store");
type McpToolBindings = import("./server").McpToolBindings;
type McpToolName = import("./server").McpToolName;

const PROJECT = "fixture-revoked-board";
const OTHER = "fixture-other-board";
const RETIRED = "conversation_retired-seat";
const RETIRED_ALIAS = "conversation_retired-seat-migrated";
const SUCCESSOR = "conversation_successor-seat";
const WORKER = "conversation_fixture-worker";
const RETURNED = "conversation_returned-seat";
const NOW = "2026-12-23T12:00:00.000Z";
const SUCCESSOR_PATH = path.join(root, "successor.jsonl");
const WORKER_PATH = path.join(root, "worker.jsonl");

const snapshot = structuredClone(new AgentRegistry(path.join(root, "fixture-registry.json")).readOnlySnapshot());
const conversation = (id: string, transcript: string) => ({ id, engine: "claude", agentRole: "orchestrator", projectOwnership: { project: PROJECT },
  generations: [{ id: `${id}-generation`, path: transcript }], continuityPaths: [], abandonedContinuityPaths: [], migration: null }) as never;
for (const [id, transcript] of [[RETIRED, path.join(root, "retired.jsonl")], [SUCCESSOR, SUCCESSOR_PATH], [WORKER, WORKER_PATH], [RETURNED, path.join(root, "returned.jsonl")]] as const)
  snapshot.conversations[id as `conversation_${string}`] = conversation(id, transcript);
(snapshot.conversationAliases as Record<string, string>)[RETIRED_ALIAS] = RETIRED;

function seat(project: string, conversationId: string, key: string): void {
  beginOrchestratorSeatIntent({ project, mandate: "Own the fixture board.", clientRequestId: key, mode: "existing", conversationId, now: NOW });
  completeOrchestratorSeatIntent({ project, clientRequestId: key, conversationId, path: null, now: NOW });
}

/* Every case reads its own record: some of them designate a seat again, and
   the order they run in must not decide what the others see. */
let records = 0;
beforeEach(() => {
  process.env.LLV_STATE_DIR = path.join(root, `state-${++records}`);
  seat(PROJECT, RETURNED, "seat-returned");
  seat(PROJECT, RETIRED, "seat-retired");
  seat(PROJECT, SUCCESSOR, "rotation-that-replaced");
  seat(OTHER, WORKER + "-elsewhere", "seat-elsewhere");
});
afterAll(() => {
  if (original === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = original;
  fs.rmSync(root, { recursive: true, force: true });
});

function domainFor(caller: string | null) {
  return {
    attentionAuthority: () => caller ? { kind: "worker", conversationId: caller, role: "orchestrator" } : { kind: "root", conversationId: null },
    callerAttribution: () => caller ? { kind: "agent", conversationId: caller, role: "orchestrator" } : { kind: "gateway", conversationId: null, role: null },
    authorizedSeats: () => [{ conversationId: SUCCESSOR, project: PROJECT, path: SUCCESSOR_PATH }],
    registrySnapshot: () => snapshot, listPipelineRecords: () => [], operatorLocale: () => "uk",
  } as never;
}
function service(caller: string | null) {
  const calls: McpToolName[] = [];
  const bindings = Object.fromEntries(MCP_TOOL_NAMES.map(name => [name, async () => { calls.push(name); return { ran: name }; }])) as unknown as McpToolBindings;
  const tools = createMcpToolService(bindings, new MemoryMcpReceiptStore(), viewerMcpToolPolicy(domainFor(caller)));
  let sequence = 0;
  return { calls, call: (tool: McpToolName, args: Record<string, unknown> = {}) => tools.callTool(tool, { clientRequestId: `revoked-${++sequence}`, ...args }) };
}

/* A write-shaped argument for the tools that also read. */
const WRITE_ARGS: Partial<Record<McpToolName, Record<string, unknown>>> = {
  seat_tick_settings: { project: PROJECT, reason: "A late note." },
  role_presets: { workerLimit: { value: 2, reason: "late" } },
  auto_updates: { enabled: false },
  account_project_binding: { action: "add", project: PROJECT },
  codex_cloud_environment: { action: "set", project: PROJECT },
  claude_cloud_task: { action: "prepare", project: PROJECT },
  relay_clones: { action: "create" },
  voice_tools: { action: "propose", proposal: { name: "fixture", title: "Fixture", capability: "Search fixtures",
    transport: { type: "http", url: "https://example.invalid/mcp" } } },
  backfill_worktree_projects: { dryRun: false },
  recorded_check: { action: "start" },
  issue_report: { action: "preview" },
  curate_rules: { action: "apply" },
  send_message: { conversationId: WORKER, text: "Carry on." },
  send_message_to_orchestrator: { project: OTHER, text: "Carry on." },
};
/* What changes no board: its lessons, its own stage report, cursor reads. */
const OPEN = new Set<McpToolName>(["leave_lesson", "stage_report", "agent_activity", "lifecycle_events"]);
/* Refused by their own bindings, which the real-binding case below covers. */
const OWN_REFUSAL = new Set<McpToolName>(["create_pipeline", "pipeline_action", "pipeline_checks"]);

test("every mutating tool refuses a revoked seat, names the successor and never reaches its binding", async () => {
  const retired = service(RETIRED);
  const writers = [...MUTATING_MCP_TOOL_NAMES].filter(tool => !OPEN.has(tool) && !OWN_REFUSAL.has(tool));
  expect(writers).toEqual(expect.arrayContaining(["create_task", "update_task", "bridge_report", "spawn_agent", "conversation_action",
    "publish_prototype_review", "send_message", "rotate_orchestrator", "link_task_to_pipeline"]));
  for (const tool of writers) {
    const result = await retired.call(tool, WRITE_ARGS[tool] ?? { project: PROJECT, taskId: "task-fixture" });
    expect({ tool, result }).toMatchObject({ tool, result: { ok: false, code: "orchestrator_seat_revoked", retryable: false } });
    expect(result.ok ? "" : result.error).toContain(`current successor: ${SUCCESSOR}`);
  }
  expect(retired.calls).toEqual([]);
});

test("an identity the registry migrated is the same revoked seat", async () => {
  const retired = service(RETIRED_ALIAS);
  expect(await retired.call("create_task", { project: PROJECT })).toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
  expect(retired.calls).toEqual([]);
});

test("the handoff to the successor still goes out", async () => {
  const retired = service(RETIRED);
  expect(await retired.call("send_message", { conversationId: SUCCESSOR, text: "Handoff." })).toMatchObject({ ok: true });
  expect(await retired.call("send_message", { transcriptPath: SUCCESSOR_PATH, text: "Handoff." })).toMatchObject({ ok: true });
  expect(await retired.call("send_message_to_orchestrator", { project: PROJECT, text: "Handoff." })).toMatchObject({ ok: true });
  expect(retired.calls).toEqual(["send_message", "send_message", "send_message_to_orchestrator"]);
});

test.each([
  ["a worker named beside the successor", "send_message", { conversationId: SUCCESSOR, transcriptPath: WORKER_PATH }],
  ["a path nobody holds", "send_message", { path: path.join(os.tmpdir(), "nobody.jsonl") }],
  ["no recipient at all", "send_message", {}],
  ["another project's seat", "send_message_to_orchestrator", { project: OTHER }],
  ["a linked machine's seat", "send_message_to_orchestrator", { project: PROJECT, machine: "fixture-machine" }],
] as const)("%s is no handoff", async (_name, tool, args) => {
  const retired = service(RETIRED);
  expect(await retired.call(tool, { ...args, text: "Carry on." })).toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
  expect(retired.calls).toEqual([]);
});

test("the replaced seat may repeat the rotation that replaced it, and order no other", async () => {
  const retired = service(RETIRED);
  expect(await retired.call("rotate_orchestrator", { clientRequestId: "rotation-that-replaced", project: PROJECT })).toMatchObject({ ok: true });
  expect(await retired.call("rotate_orchestrator", { clientRequestId: "another-rotation", project: PROJECT })).toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
  expect(await retired.call("rotate_orchestrator", { clientRequestId: "rotation-that-replaced", project: OTHER })).toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
  expect(await retired.call("rotate_orchestrator", { clientRequestId: "rotation-that-replaced", project: PROJECT, closeStuckIntent: { seatEpoch: 1 } }))
    .toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
  expect(retired.calls).toEqual(["rotate_orchestrator"]);
});

test("a revoked seat keeps its reads and the lookup of what it already sent", async () => {
  const retired = service(RETIRED);
  const reads: [McpToolName, Record<string, unknown>][] = [
    ["get_task", { taskId: "task-fixture" }],
    ["seat_tick_settings", { project: PROJECT, verbose: true }],
    ["role_presets", { project: PROJECT }],
    ["role_presets", { project: PROJECT, detail: true }],
    ["auto_updates", {}],
    ["account_project_binding", { action: "list", project: PROJECT }],
    ["voice_tools", { action: "list" }],
    ["voice_tools", { action: "status" }],
    ["codex_cloud_environment", { action: "read", project: PROJECT }],
    ["backfill_worktree_projects", {}],
    ["recorded_check", { action: "read" }],
    ["send_message", { conversationId: WORKER, text: "Carry on.", recoveryOnly: true }],
  ];
  for (const [tool, args] of reads) expect({ tool, ok: (await retired.call(tool, args)).ok }).toEqual({ tool, ok: true });
  expect(retired.calls).toContain("get_task");
  // Asking for the detailed answer opens no write.
  expect(await retired.call("role_presets", { detail: true, workerLimit: { value: 2, reason: "late" } })).toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
  expect(await retired.call("role_presets", { detail: true, overrides: {} })).toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
  // `recoveryOnly` opens only the tools that never dispatch under it.
  expect(await retired.call("create_task", { project: PROJECT, recoveryOnly: true })).toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
});

test.each([["the designated seat", SUCCESSOR], ["an ordinary worker", WORKER], ["the operator", null]] as const)("%s writes as before", async (_name, caller) => {
  const tools = service(caller);
  for (const tool of ["create_task", "update_task", "bridge_report", "spawn_agent", "conversation_action", "publish_prototype_review"] as const) {
    expect({ tool, result: await tools.call(tool, { project: PROJECT }) }).toMatchObject({ tool, result: { ok: true } });
  }
});

test("a seat designated again writes again", async () => {
  const returned = service(RETURNED);
  expect(await returned.call("create_task", { project: PROJECT })).toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
  seat(PROJECT, RETURNED, "seat-returned-again");
  expect(await returned.call("create_task", { project: PROJECT })).toMatchObject({ ok: true });
  // And the seat it took over from is the one refused now.
  const displaced = await service(SUCCESSOR).call("create_task", { project: PROJECT });
  expect(displaced.ok ? "" : displaced.error).toContain(`current successor: ${RETURNED}`);
});

test("the real task tool writes nothing for a revoked seat and writes for its successor", async () => {
  const tools = (caller: string) => createMcpToolService(viewerMcpBindings(undefined, undefined, domainFor(caller)),
    new MemoryMcpReceiptStore(), viewerMcpToolPolicy(domainFor(caller)));
  const task = withTaskDue({ project: PROJECT, text: "Перевірка дошки", details: "fixture task", icon: "brush-cleaning", color: "slate" });
  const before = loadTasks().length;
  expect(await tools(RETIRED).callTool("create_task", { clientRequestId: "real-retired", ...task })).toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
  expect(loadTasks()).toHaveLength(before);
  expect(await tools(SUCCESSOR).callTool("create_task", { clientRequestId: "real-successor", ...task })).toMatchObject({ ok: true });
  expect(loadTasks()).toHaveLength(before + 1);
});

test.each([WORKER, RETIRED, RETIRED_ALIAS])("pipeline checks verify the deputy behind a current manager: %s", async deputy => {
  const domain = { ...domainFor(deputy) as object,
    callerAttribution: () => ({ kind: "manager", conversationId: SUCCESSOR, role: "orchestrator", via: { deputy } }),
  } as never;
  const posts: string[] = [];
  const tools = createMcpToolService(viewerMcpBindings(undefined, {
    post: async route => { posts.push(route); return { ok: true }; },
  }, domain), new MemoryMcpReceiptStore(), viewerMcpToolPolicy(domain));
  const result = await tools.callTool("pipeline_checks", { clientRequestId: "deputy-check", pipelineId: "pipeline-fixture" });
  expect(posts).toEqual(deputy === WORKER ? ["/api/pipelines/pipeline-fixture/checks"] : []);
  if (deputy === WORKER) expect(result.ok).toBe(true);
  else expect(result.ok ? "" : result.error).toContain("is revoked");
});

test.each([
  ["create_pipeline", { task: "Late lane", repoDir: root }],
  ["pipeline_action", { pipelineId: "pipeline-fixture", action: "close" }],
  ["pipeline_checks", { pipelineId: "pipeline-fixture" }],
] as const)("the real %s binding refuses a revoked seat and names the successor", async (tool, args) => {
  const tools = createMcpToolService(viewerMcpBindings(undefined, undefined, domainFor(RETIRED)),
    new MemoryMcpReceiptStore(), viewerMcpToolPolicy(domainFor(RETIRED)));
  const result = await tools.callTool(tool, { clientRequestId: `real-${tool}`, ...args });
  expect(result.ok ? "" : result.error).toContain(`orchestrator seat ${RETIRED} is revoked; current successor: ${SUCCESSOR}`);
});

/* A record that cannot be read establishes no authority: every agent's write
   waits for it, the operator's does not, and correct decisions resume (#5490). */
test("an unreadable seat record holds every agent's writes as retryable and stops neither the operator nor a stage report", async () => {
  const unreadable = path.join(root, "unreadable-state");
  fs.mkdirSync(unreadable, { recursive: true });
  const record = path.join(unreadable, "orchestrator-seats.json");
  fs.writeFileSync(record, "{");
  const standing = process.env.LLV_STATE_DIR;
  const agents = [RETIRED, SUCCESSOR, WORKER].map(service);
  process.env.LLV_STATE_DIR = unreadable;
  try {
    for (const agent of agents) {
      for (const [tool, args] of [["create_task", { project: PROJECT }], ["conversation_action", { conversationId: WORKER }], ["send_message", { conversationId: SUCCESSOR, text: "Handoff." }],
        ["rotate_orchestrator", { project: PROJECT, clientRequestId: "rotation-that-replaced" }]] as [McpToolName, Record<string, unknown>][]) {
        expect({ tool, result: await agent.call(tool, args) }).toMatchObject({ tool, result: { ok: false, code: "orchestrator_seat_authority_unavailable", retryable: true } });
      }
      expect(agent.calls).toEqual([]);
      expect(await agent.call("stage_report", {})).toMatchObject({ ok: true });
      expect(await agent.call("leave_lesson", {})).toMatchObject({ ok: true });
    }
    expect(await service(null).call("create_task", { project: PROJECT })).toMatchObject({ ok: true });
  } finally { process.env.LLV_STATE_DIR = standing; }
  const [retired, successor, worker] = agents;
  // The refusal burned no key: the same request is decided afresh.
  expect(await worker!.call("create_task", { project: PROJECT, clientRequestId: "revoked-1" })).toMatchObject({ ok: true });
  expect(await successor!.call("create_task", { project: PROJECT })).toMatchObject({ ok: true });
  expect(await retired!.call("create_task", { project: PROJECT })).toMatchObject({ ok: false, code: "orchestrator_seat_revoked", retryable: false });
});

test("an unreadable registry leaves an agent's identity unproven, so its write waits", async () => {
  const calls: string[] = [];
  const bindings = Object.fromEntries(MCP_TOOL_NAMES.map(name => [name, async () => { calls.push(name); return {}; }])) as unknown as McpToolBindings;
  const domain = { ...domainFor(RETIRED_ALIAS) as object, registrySnapshot: () => { throw new Error("fixture registry is unreadable"); } } as never;
  const tools = createMcpToolService(bindings, new MemoryMcpReceiptStore(), viewerMcpToolPolicy(domain));
  expect(await tools.callTool("create_task", { clientRequestId: "unproven", project: PROJECT })).toMatchObject({ ok: false, code: "orchestrator_seat_authority_unavailable", retryable: true });
  expect(calls).toEqual([]);
});

/* A pending designation protects the host it is about to seat, and gives it no
   authority: only the commit does (#5490). */
test("a replaced seat stays fenced while its own redesignation is pending, through a failure and until the commit", async () => {
  const returned = service(RETURNED);
  const refused = async (key: string) => expect({ key, result: await returned.call("create_task", { project: PROJECT }) })
    .toMatchObject({ key, result: { ok: false, code: "orchestrator_seat_revoked" } });
  const begin = (key: string) => beginOrchestratorSeatIntent({ project: PROJECT, mandate: "Own the fixture board.", clientRequestId: key, mode: "existing", conversationId: RETURNED, now: NOW });
  begin("redesignation-that-fails");
  await refused("pending");
  expect(revokedOrchestratorSeatConversationsOrUnknown()!.has(RETURNED)).toBe(false); // Its host is still kept.
  failOrchestratorSeatIntent(PROJECT, "redesignation-that-fails", "fixture delivery failed", NOW);
  await refused("failed");
  begin("redesignation-that-commits");
  await refused("pending again");
  completeOrchestratorSeatIntent({ project: PROJECT, clientRequestId: "redesignation-that-commits", conversationId: RETURNED, path: null, now: NOW });
  expect(await returned.call("create_task", { project: PROJECT })).toMatchObject({ ok: true });
});

/* The document still parses without the row, so the read answered, and what it
   answered was that nobody had replaced this seat (#5490). */
test.each([
  ["no revokedAt", (value: Record<string, unknown>) => { delete value.revokedAt; return value; }],
  ["invalid epoch", (value: Record<string, unknown>) => ({ ...value, seatEpoch: 0 })],
  ["empty identity", (value: Record<string, unknown>) => ({ ...value, conversationId: " " })],
  ["no conversation", (value: Record<string, unknown>) => ({ ...value, conversationId: 7 })],
  ["nothing at all", () => null],
] as const)("a dropped revocation row defers writes until repaired: %s", async (_name, damage) => {
  const agents = { retired: service(RETIRED), incumbent: service(SUCCESSOR), worker: service(WORKER) };
  const repair = damageStoredRevocation(RETIRED, damage);
  const create = (agent: ReturnType<typeof service>) => agent.call("create_task", { project: PROJECT, clientRequestId: "one-key" });
  const deferred = { ok: false, code: "orchestrator_seat_authority_unavailable", retryable: true };
  for (const phase of ["before", "after"]) {
    if (phase === "after") seat(OTHER, WORKER + "-second", "seat-elsewhere-again");
    expect(await create(agents.retired)).toMatchObject(deferred);
    expect(agents.retired.calls).toEqual([]);
    expect(await create(agents.incumbent)).toMatchObject({ ok: true });
    expect(await create(agents.worker)).toMatchObject({ ok: true });
    expect(await service(WORKER + "-elsewhere").call("create_task", { project: OTHER })).toMatchObject(
      phase === "before" ? { ok: true } : { ok: false, code: "orchestrator_seat_revoked" });
  }
  expect(await service(null).call("create_task", { project: PROJECT })).toMatchObject({ ok: true });
  repair();
  expect(await create(agents.retired)).toMatchObject({ ok: false, code: "orchestrator_seat_revoked", retryable: false });
  expect(await create(agents.incumbent)).toMatchObject({ ok: true });
  expect(await create(agents.worker)).toMatchObject({ ok: true });
});

test.each(["id", "lineage"])("replacing a damaged seat revokes its holder by %s and preserves handoff", async evidence => {
  addStoredSeatRows([{ key: `seat:${PROJECT}`, value: evidence === "id" ? { conversationId: SUCCESSOR } : null }]);
  const old = service(SUCCESSOR);
  expect(await old.call("create_task", { project: OTHER })).toMatchObject({ code: "orchestrator_seat_authority_unavailable" });
  seat(PROJECT, RETURNED, "repair-designation");
  expect(await old.call("create_task", { project: OTHER })).toMatchObject({ code: "orchestrator_seat_revoked" });
  expect(await old.call("send_message", { conversationId: WORKER, text: "Wrong target." })).toMatchObject({ code: "orchestrator_seat_revoked" });
  expect(await old.call("send_message", { conversationId: RETURNED, text: "Handoff." })).toMatchObject({ ok: true });
  expect(old.calls).toEqual(["send_message"]);
  expect(await service(RETURNED).call("create_task", { project: PROJECT })).toMatchObject({ ok: true });
});

test("a newer seat clears its own older damaged revocation through either alias", async () => {
  seat(PROJECT, RETIRED_ALIAS, "returned-under-alias");
  damageStoredRevocation(RETIRED, row => ({ ...row, revokedAt: null }));
  for (const id of [RETIRED, RETIRED_ALIAS]) {
    expect(await service(id).call("create_task", { project: PROJECT })).toMatchObject({ ok: true });
  }
});

test("a dropped seat row cannot stop a different project or release its retired seat", async () => {
  addStoredSeatRows([{ key: `seat:${OTHER}`, value: { project: OTHER, state: "active" } }]);
  expect(await service(SUCCESSOR).call("create_task", { project: PROJECT })).toMatchObject({ ok: true });
  expect(await service(RETIRED).call("create_task", { project: PROJECT })).toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
  seat(OTHER, `${WORKER}-second`, "seat-elsewhere-again");
  expect(await service(SUCCESSOR).call("create_task", { project: PROJECT })).toMatchObject({ ok: true });
  expect(await service(RETIRED).call("create_task", { project: PROJECT })).toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
});

/* The operator's session can name a conversation too, and an outage is when it
   is needed most. Whatever the call is attributed to beside it is still asked. */
test("a verified root conversation can create a task during a seat-store outage", async () => {
  const ROOT = "conversation_operator-root";
  const as = (authority: object, attribution: object) => {
    const domain = { ...domainFor(null) as object, attentionAuthority: () => authority, callerAttribution: () => attribution } as never;
    const calls: string[] = [];
    const bindings = { ...viewerMcpBindings(undefined, undefined, domain), create_task: async () => { calls.push("create_task"); return {}; } } as unknown as McpToolBindings;
    return { calls, create: (key: string) => createMcpToolService(bindings, new MemoryMcpReceiptStore(), viewerMcpToolPolicy(domain)).callTool("create_task", { clientRequestId: key, project: PROJECT }) };
  };
  const root = { kind: "root", conversationId: ROOT };
  const operator = as(root, { kind: "gateway", conversationId: ROOT, role: null });
  const worker = as({ kind: "worker", conversationId: WORKER, role: "builder" }, { kind: "agent", conversationId: WORKER, role: "builder" });
  const behalf = as(root, { kind: "agent", conversationId: RETIRED, role: "orchestrator" });
  const deputy = as(root, { kind: "manager", conversationId: SUCCESSOR, role: null, via: { deputy: RETIRED } });
  expect(await behalf.create("readable-behalf")).toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
  expect(await deputy.create("readable-deputy")).toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
  damageStoredRevocation(RETIRED, () => null);
  expect(await operator.create("outage-root")).toMatchObject({ ok: true });
  expect(await worker.create("outage-worker")).toMatchObject({ ok: true });
  for (const agent of [behalf, deputy]) {
    expect(await agent.create("outage-agent")).toMatchObject({ ok: false, code: "orchestrator_seat_authority_unavailable", retryable: true });
    expect(agent.calls).toEqual([]);
  }
  expect(operator.calls).toEqual(["create_task"]);
});

test("a former seat can read a wake problem but cannot edit the monitor note", async () => {
  const problem = { statement: "The locale list in the instructions disagrees with the locale gate.", evidence: "The gate lists six languages; the instructions list four." };
  const source = { project: PROJECT, pipelineId: "problem-lane", stageId: "fix", attempt: 1, roleId: "builder", conversationId: WORKER, fixRound: true };
  recordLessonRequest({ ...source, taskId: "problem-task", at: NOW });
  leaveLessons({ request: source, source, lessons: [], none: null, problem });
  const [signal] = memoryProblemSignals(PROJECT, []);
  const tools = createMcpToolService(viewerMcpBindings(undefined, undefined, domainFor(RETIRED)), new MemoryMcpReceiptStore(), viewerMcpToolPolicy(domainFor(RETIRED)));
  const before = JSON.stringify(readSeatTickSettings(PROJECT));
  expect(await tools.callTool("seat_tick_settings", { clientRequestId: "problem-read", project: PROJECT, verbose: true, problemId: signal!.id })).toMatchObject({ ok: true, problem });
  expect(await tools.callTool("seat_tick_settings", { clientRequestId: "problem-note", project: PROJECT, problemId: signal!.id, appendLine: "A late note." }))
    .toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
  // The selector belongs to this tool alone.
  expect(await service(RETIRED).call("role_presets", { problemId: signal!.id })).toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
  expect(JSON.stringify(readSeatTickSettings(PROJECT))).toBe(before);
});

test.each(["revocation", "seat"])("a damaged %s holds its identity and lets another project write", async kind => {
  if (kind === "revocation") damageStoredRevocation(RETIRED, row => ({ ...row, revokedAt: null }));
  else addStoredSeatRows([{ key: `seat:${PROJECT}`, value: { project: PROJECT, conversationId: RETIRED, state: "active" } }]);
  for (const id of [RETIRED, RETIRED_ALIAS]) {
    const caller = service(id);
    expect(await caller.call("create_task", { project: OTHER })).toMatchObject({ ok: false, code: "orchestrator_seat_authority_unavailable", retryable: true });
    expect(caller.calls).toEqual([]);
  }
  expect(await service(WORKER + "-elsewhere").call("create_task", { project: OTHER })).toMatchObject({ ok: true });
});
