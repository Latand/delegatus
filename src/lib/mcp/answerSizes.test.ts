import { withTaskDue } from "@/lib/tasks/taskDue.fixture";
import { afterAll, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Set roots before importing the service: even a refused call must be isolated.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-sizes-"));
const fixtureEnvironment: Record<string, string> = {
  LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
  LLV_RUNTIME_HOST_SOCKET: path.join(sandbox, "absent.sock"),
  LLV_RUNTIME_HOST_CONTROL_SOCKET: path.join(sandbox, "absent-control.sock"),
};
for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_STATE_DIR", "LLV_CODEX_HOME", "LLV_CLAUDE_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "TMPDIR"]) {
  const directory = path.join(sandbox, key);
  fs.mkdirSync(directory, { recursive: true });
  fixtureEnvironment[key] = directory;
}
const previousEnvironment = Object.fromEntries(Object.keys(fixtureEnvironment).map(key => [key, process.env[key]]));
Object.assign(process.env, fixtureEnvironment);
const { AgentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
// Receipt authorization reads the process registry even with a memory receipt store.
const registry = new AgentRegistry();
setAgentRegistryForTests(registry);
afterAll(() => {
  setAgentRegistryForTests(null);
  registry.close();
  for (const [key, value] of Object.entries(previousEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const bindingModule = process.env.MCP_SIZE_BINDINGS ?? "./bindings";
const { persistProjectAliases } = await import("@/lib/projects/aliases");
expect(persistProjectAliases([
  { source: "size-board-fixture-old", target: "size-board", displayName: "size-board" },
  { source: "created-board-fixture-old", target: "created-board", displayName: "created-board" },
])).toBe(true);
const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
for (const project of ["size-board", "created-board"]) {
  const clientRequestId = `size-seat-${project}`;
  const conversationId = `conversation-${project}`;
  beginOrchestratorSeatIntent({ project, mandate: "own the board", clientRequestId, mode: "existing", conversationId });
  completeOrchestratorSeatIntent({ project, clientRequestId, conversationId, path: null });
}
const { productionDomainDependencies, viewerMcpBindings } = await import(bindingModule);
const { createMcpToolService, MemoryMcpReceiptStore, MCP_TOOL_NAMES } = await import("./server");
const { saveTasks, loadTasks, loadTasksForList, taskSelectionSource, mutateTasks } = await import("@/lib/tasks/store");
const { savePipelines, pipelineSelectionSource } = await import("@/lib/pipelines/store");
const { pipelineCorpus } = await import("@/lib/pipelines/fixtures/corpus");
const { defaultSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
const { saveFlows, loadFlows, flowSelectionSource } = await import("@/lib/flows/store");
type Args = Record<string, unknown>;

function flowCorpus(count: number, now: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `size-flow-${i}`, template: "implement-review-loop" as const, project: "size-board",
    cwd: "/repo", implementerPath: `sessions/implementer-${i}.jsonl`,
    roles: { implementer: { engine: "codex" as const, model: null, effort: null }, reviewer: { engine: "claude" as const, model: null, effort: null } },
    baseRef: "base", baseMode: "head" as const, mode: "auto" as const, reviewerMode: "headless" as const,
    roundLimit: 5, state: "waiting_ready" as const, stateDetail: null, rounds: [],
    spec: `Flow work ${i}\n${"s".repeat(6000)}`, createdAt: new Date(now + i * 1000).toISOString(), closedAt: null,
  }));
}

// The census builds and pages 240-row corpora through every MCP tool. Its
// serialized byte budgets are the contract; allow the setup to finish on a
// runner sharing CPU with the other runtime verdict checks.
test("measure every tool through the MCP service and budget common board answers", async () => {
  const now = Date.parse("2026-09-20T09:00:00.000Z");
  const pipelines = pipelineCorpus(240, 2);
  saveFlows(flowCorpus(240, now));
  for (const [i, pipeline] of pipelines.entries()) {
    pipeline.project = "size-board";
    pipeline.createdAt = new Date(now + i * 1000).toISOString();
    pipeline.state = i % 3 === 0 ? "running" : "completed";
    pipeline.taskIds = [`task-${i}`];
    pipeline.srcConversationId = `conversation-${i}`;
  }
  savePipelines(pipelines.map(pipeline => pipeline.state === "completed" ? { ...pipeline, cursor: null } : pipeline));
  saveTasks(Array.from({ length: 240 }, (_, i) => ({
    id: `task-${i}`, project: "size-board", text: `Board work ${i}\n${"Outcome and acceptance. ".repeat(25)}`,
    details: "Implementation context. ".repeat(300), status: i % 3 === 0 ? "assigned" : "done",
    placement: "unplaced", board: "hidden", createdAt: new Date(now + i * 1000).toISOString(),
    updatedAt: new Date(now + i * 1000).toISOString(),
    assignments: Array.from({ length: 8 }, (_, j) => ({ path: `sessions/agent-${i}-${j}.jsonl`, conversationId: `conversation-${i}-${j}`, panePid: null, state: "linked", error: null, at: new Date(now).toISOString() })),
  })) as never);
  const files = Array.from({ length: 100 }, (_, i) => ({
    path: path.join(sandbox, `agent-${i}.jsonl`), conversationId: `conversation-${i}`, project: "size-board",
    engine: "codex", title: `Board worker ${i}`, kind: "session", root: "codex", name: `agent-${i}`,
    fmt: "jsonl", parent: null, mtime: (now - i * 86400000) / 1000, size: 1024,
    activity: "live", proc: null, pid: null,
  }));
  let settings = { ...defaultSeatTickSettings("size-board"), autoRotate: { enabled: true, thresholdPercent: 60, updatedAt: new Date(now).toISOString(),
    setBy: { kind: "gateway" as const, conversationId: null, project: null, seatEpoch: null }, why: null }, monitorPrompt: "Monitor open work. ".repeat(200) };
  const domain = {
    registrySnapshot: () => ({ conversations: {} }),
    completedFileScan: async () => ({ snapshot: { files, projectCatalog: [{ project: "size-board", displayName: "Example board", smt: 1, conversations: files.length }], complete: true } }),
    taskSelectionSource, pipelineSelectionSource, flowSelectionSource,
    loadTasks, listTaskRecords: loadTasksForList, getPipelines: () => ({ pipelines }), listPipelineRecords: () => pipelines,
    getFlowsWithPresets: () => ({ flows: loadFlows(), presets: [] }),
    callerAttribution: () => ({ kind: "unidentified", conversationId: null }),
    authorizedSeats: () => [], callerProject: () => null,
    readTickSettings: () => settings, writeTickSettings: (_project: string, value: typeof settings) => { settings = value; },
    patchPipeline: async () => ({ pipeline: pipelines[0] }),
    refreshLifecycleJournal: () => ({ appended: 0 }),
    livenessSources: () => ({
      now: () => now, probe: { now: () => now, pidAlive: () => false, processIdentity: () => null },
      registrySnapshot: () => ({ entries: {}, conversations: {} }), pipelines: () => [],
      listFiles: async () => files, describeTranscript: async () => null,
      transcriptEvidence: async () => ({ turn: "idle", lastRecordTs: now - 86400000, providerProgressAt: null }),
    }),
  };
  const bindings = viewerMcpBindings({ getPipelines: () => ({ pipelines }), mutateTasks, isoNow: () => new Date(now).toISOString() }, {
    get: async (url: string) => {
      if (!url.startsWith("/api/conversations?")) throw new Error("No external control fixture for this read");
      const params = new URL(url, "http://fixture").searchParams;
      return { items: files.slice(0, Number(params.get("limit") ?? 50)), total: files.length, nextCursor: "fixture-next" };
    },
    post: async () => { throw new Error("External control actions are unavailable in the isolated census"); },
  } as never, domain as never);
  const service = createMcpToolService(bindings, new MemoryMcpReceiptStore());
  const cases: Array<[typeof MCP_TOOL_NAMES[number], string, Args]> = [
    ["list_tasks", "default", { project: "size-board" }],
    ["list_tasks", "limit=200", { project: "size-board", limit: 200 }],
    ["list_tasks", "openOnly", { project: "size-board", openOnly: true }],
    ["list_pipelines", "default", { project: "size-board" }],
    ["list_pipelines", "completed,limit=200", { project: "size-board", state: "completed", limit: 200 }],
    ["list_pipelines", "open,compact", { project: "size-board", state: "open", compact: true }],
    ["agent_activity", "liveOnly,compact", { project: "size-board", liveOnly: true, compact: true }],
    ["agent_activity", "default", { project: "size-board" }],
    ["create_task", "details", withTaskDue({ project: "size-board", text: "New board work", details: "Context. ".repeat(600), board: "hidden" })],
    ["update_task", "status", { taskId: "task-0", status: "blocked" }],
    ["get_task", "default", { taskId: "task-0" }],
    ["get_pipeline", "default", { pipelineId: pipelines[0]!.id }],
    ["get_pipeline", "stageId", { pipelineId: pipelines[0]!.id, stageId: "build" }],
    ["get_pipeline", "compact", { pipelineId: pipelines[0]!.id, compact: true }],
    ["pipeline_action", "link-task", { pipelineId: pipelines[0]!.id, action: "link-task", taskId: "task-0" }],
    ["pipeline_action", "unlink-task", { pipelineId: pipelines[0]!.id, action: "unlink-task", taskId: "task-0" }],
    ["seat_tick_settings", "write-note", { project: "size-board", monitorPrompt: settings.monitorPrompt }],
    ["seat_tick_settings", "read", { project: "size-board" }],
    ["list_conversations", "default", { project: "size-board" }],
    ["link_task_to_pipeline", "assignment", { taskId: "task-1", pipelineId: pipelines[0]!.id }],
  ];
  const covered = new Set(cases.map(([tool]) => tool));
  for (const tool of MCP_TOOL_NAMES) if (!covered.has(tool)) cases.push([tool, "unconfigured census", {}]);
  const rows = [];
  const frequencySample = JSON.parse(fs.readFileSync(new URL("./answerSizes.frequency.json", import.meta.url), "utf8")) as { counts: Record<string, number>; scenarioCounts: Record<string, number> };
  const frequencies = frequencySample.counts;
  const budgets: Record<string, number> = { list_tasks: 26000, list_pipelines: 26000, agent_activity: 24000, create_task: 2000, update_task: 1200, get_task: 10000, get_pipeline: 150000, link_task_to_pipeline: 1800, pipeline_action: 1500, seat_tick_settings: 1800, list_conversations: 12000 };
  for (const [tool, scenario, args] of cases) {
    const result = await service.callTool(tool, { clientRequestId: `size-${rows.length}`, ...args });
    const bytes = Buffer.byteLength(JSON.stringify(result));
    const scenarioCalls = frequencySample.scenarioCounts[`${tool}|${scenario}`] ?? 0;
    rows.push({ tool, scenario, outcome: result.ok ? "success" : "refusal", bytes, observedCalls: frequencies[tool] ?? 0, observedScenarioCalls: scenarioCalls, weightedBytes: result.ok ? bytes * scenarioCalls : null });
    if (!process.env.MCP_SIZE_BASELINE && scenario === "unconfigured census") expect(bytes, `${tool} census response budget`).toBeLessThan(3000);
    if (scenario !== "unconfigured census") {
      expect(result.ok, `${tool}: ${JSON.stringify(result)}`).toBe(true);
      if (!process.env.MCP_SIZE_BASELINE) expect(bytes, `${tool} ${scenario} exceeded its default answer budget`).toBeLessThanOrEqual(budgets[tool]!);
    }
  }
  // Frequencies come from a bounded manager transcript sample; each scenario has its own matched call count.
  console.log(rows.map(row => `${row.tool} [${row.scenario}]: ${row.bytes} bytes (${row.outcome})`).join("\n"));
  if (process.env.MCP_SIZE_OUTPUT) fs.writeFileSync(process.env.MCP_SIZE_OUTPUT, "[\n" + rows.map(row => "  " + JSON.stringify(row)).join(",\n") + "\n]\n");
  expect(new Set(rows.map(row => row.tool)).size).toBe(MCP_TOOL_NAMES.length);

  if (process.env.MCP_SIZE_BASELINE) return;
  let sequence = 0;
  const call = (tool: typeof MCP_TOOL_NAMES[number], args: Args = {}) => service.callTool(tool, { clientRequestId: `behavior-${++sequence}`, ...args }) as Promise<any>;
  const first = await call("list_tasks", { project: "size-board", limit: 200 });
  expect(first.hasMore).toBe(true);
  // Updating task-0 above makes it the newest old task, regardless of creation order.
  expect(first.tasks.slice(0, 2).map((task: any) => task.id)).toContain("task-0");
  expect(first.tasks[0]).not.toHaveProperty("assignments");
  expect(first.tasks[0]).not.toHaveProperty("details");
  const ids = first.tasks.map((task: any) => task.id);
  let cursor = first.nextCursor;
  for (let page = 0; cursor && page < 30; page++) {
    const next = await call("list_tasks", { project: "size-board", cursor, limit: 200 });
    ids.push(...next.tasks.map((task: any) => task.id));
    cursor = next.nextCursor;
  }
  expect(cursor).toBeNull();
  expect(new Set(ids).size).toBe(241);
  expect(ids.length).toBe(241);
  const filtered = await call("list_tasks", { project: "size-board", status: ["done", "unknown"], ids: ["task-239", "task-238", "task-0"], query: "board work", updatedSince: new Date(now + 238000).toISOString() });
  expect(filtered.tasks.map((task: any) => task.id)).toEqual(["task-239", "task-238"]);
  const wrongCursor = await call("list_tasks", { project: "size-board", cursor: first.nextCursor, openOnly: true });
  expect(wrongCursor.cursorReset).toBe(true);
  expect(wrongCursor.tasks.every((task: any) => task.status !== "done")).toBe(true);
  const unclamped = await call("list_tasks", { project: "size-board", status: "unknown", placement: "unknown", limit: "999999", updatedSince: "nonsense" });
  expect(unclamped.ok).toBe(true);
  expect(unclamped.tasks.length).toBe(first.tasks.length);
  const detail = await call("get_task", { taskId: "task-0" });
  expect(detail.task.assignments.length).toBe(8);
  expect(detail.task.details.length).toBeGreaterThan(6000);
  const fullList = await call("list_tasks", { ids: ["task-0"], full: true });
  expect({ ...fullList.tasks[0], revision: fullList.tasks[0].revision.slice(0, 16) }).toEqual(detail.task);
  const fullWrite = await call("update_task", { taskId: "task-0", status: "assigned", full: true });
  expect(fullWrite.task.assignments.length).toBe(8);
  expect(fullWrite.revision).not.toBe(detail.task.revision);
  const latest = await call("list_tasks", { ids: ["task-0"] });
  expect(latest.tasks[0].status).toBe("assigned");
  expect(latest.tasks[0].revision).toBe(fullWrite.revision.slice(0, 16));
  const live = await call("agent_activity", { liveOnly: true, compact: true });
  expect(live.count).toBe(0);
  expect(live.excludedGoneCount).toBe(100);
  const gone = await call("agent_activity", { liveOnly: true, includeGone: true, full: true });
  expect(gone.count).toBe(100);
  expect(gone.conversations[0].lifecycle).toBe("gone");
  const note = await call("seat_tick_settings", { project: "size-board", verbose: true });
  expect(note.monitorPrompt).toBe(settings.monitorPrompt);
  const pipelinePage = await call("list_pipelines", { project: "size-board", state: "completed", limit: 200 });
  expect(pipelinePage.pipelines[0].id).toBe(pipelines[239]!.id);
  expect(pipelinePage.hasMore).toBe(true);
  const pipelineIds = pipelinePage.pipelines.map((pipeline: any) => pipeline.id);
  cursor = pipelinePage.nextCursor;
  while (cursor) {
    const page = await call("list_pipelines", { project: "size-board", state: "completed", limit: 200, cursor });
    pipelineIds.push(...page.pipelines.map((pipeline: any) => pipeline.id));
    cursor = page.nextCursor;
  }
  expect(new Set(pipelineIds).size).toBe(160);
  expect(pipelineIds.length).toBe(160);
  const fullPipeline = await call("list_pipelines", { ids: [pipelines[0]!.id], full: true });
  expect(fullPipeline.pipelines[0].spec).toBe(pipelines[0]!.spec);
  domain.patchPipeline = async (_id?: string, args?: any) => {
    if (args?.action === "set-position") pipelines[0]!.pos = args.pos;
    if (args?.action === "link-task") pipelines[0]!.taskIds.push(args.taskId);
    return { pipeline: pipelines[0] };
  };
  const position = await call("pipeline_action", { pipelineId: pipelines[0]!.id, action: "set-position", pos: { x: 1, y: 2 } });
  expect(position.changedFields).toEqual(["pos"]);
  const linked = await call("pipeline_action", { pipelineId: pipelines[0]!.id, action: "link-task", taskId: "task-0" });
  expect(linked.changedFields).toEqual(["taskIds"]);
  expect(linked.taskIds).toContain("task-0");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { createViewerMcpServer } = await import("./server");
  const server = createViewerMcpServer(service);
  const client = new Client({ name: "answer-budget", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  try {
    const protocol = await client.callTool({ name: "list_tasks", arguments: { clientRequestId: "schema-additive", project: "size-board", status: ["blocked", "unknown"], limit: "999", full: true } });
    expect(protocol.isError).not.toBe(true);
  } finally { await client.close(); await server.close(); }
  const { persistProjectAliases } = await import("@/lib/projects/aliases");
  persistProjectAliases([{ source: "size-board", target: "size-board-successor", displayName: "Size board" }]);
  const successor = await call("list_tasks", { project: "size-board-successor", ids: ["task-0"] });
  expect(successor.count).toBe(1);
  expect(successor.tasks[0].project).toBe("size-board-successor");
}, 60_000);

test("liveOnly keeps live and starting hosts, excludes stale hosts, and includeGone restores idle history", async () => {
  const now = Date.now();
  const files = Array.from({ length: 101 }, (_, i) => ({
    path: `/fixtures/agent-${i}.jsonl`, conversationId: `conversation-${i}`, project: "activity-board",
    engine: "codex", title: `Worker ${i}`, kind: "session", root: "codex", name: `agent-${i}`,
    fmt: "jsonl", parent: null, mtime: now / 1000, size: 100, activity: "live", proc: null, pid: null,
  }));
  const entries = Object.fromEntries(files.map((file, i) => [`entry-${i}`, {
    key: { engine: "codex", accountId: null, sessionId: `session-${i}` }, artifactPath: file.path,
    status: i === 100 ? "starting" : "live", host: null, accountId: null,
    structuredHost: i === 100 ? null : { process: { pid: 1000 + i, startIdentity: `identity-${i}` } },
    updatedAt: new Date(now).toISOString(),
  }]));
  const bindings = viewerMcpBindings(undefined, undefined, {
    ...productionDomainDependencies,
    attentionAuthority: () => ({ kind: "unidentified" }),
    callerAttribution: () => ({ kind: "unidentified", conversationId: null, role: null }),
    livenessSources: () => ({
      now: () => now,
      probe: { now: () => now, pidAlive: (pid: number) => pid < 1010, processIdentity: (pid: number) => `identity-${pid - 1000}` },
      registrySnapshot: () => ({ entries, conversations: {} }), pipelines: () => [],
      listFiles: async () => files, describeTranscript: async () => null,
      transcriptEvidence: async () => ({ turn: "idle", lastRecordTs: now, providerProgressAt: null }),
    }), refreshLifecycleJournal: () => ({ appended: 0, skipped: 0, throttled: false }),
  } as never);
  const service = createMcpToolService(bindings, new MemoryMcpReceiptStore());
  const live = await service.callTool("agent_activity", { clientRequestId: "mixed-live", liveOnly: true, limit: 200 }) as any;
  expect(live.ok === true, live.error).toBe(true);
  expect(live.count).toBe(11);
  expect(live.excludedGoneCount).toBe(90);
  expect(live.conversations.some((row: any) => row.lifecycle === "starting")).toBe(true);
  files[20]!.activity = "idle";
  const all = await service.callTool("agent_activity", { clientRequestId: "mixed-history", liveOnly: true, includeGone: true, limit: 200, full: true }) as any;
  expect(all.ok === true, all.error).toBe(true);
  expect(all.count).toBe(101);
  expect(all.conversations.some((row: any) => row.conversationId === "conversation-20")).toBe(true);
});

test("keyset pages survive insertions and deletions, cache warm filters, and yield to cancellation", async () => {
  const { listPage, listPageAsync } = await import("./listAnswers");
  const records = Array.from({ length: 600 }, (_, i) => ({ id: `row-${String(i).padStart(4, "0")}`, time: "same-time" }));
  let matched = 0;
  let projected = 0;
  const options = {
    scope: { query: "same" }, cursor: null as unknown, limit: 2, identity: (row: typeof records[number]) => row,
    matches: () => { matched++; return true; }, project: (row: typeof records[number]) => { projected++; return row; },
  };
  const first = listPage(records, options);
  expect(first.rows.map(row => row.id)).toEqual(["row-0599", "row-0598"]);
  const next = listPage(records, { ...options, cursor: first.nextCursor });
  expect(matched).toBe(600);
  expect(projected).toBe(4);
  expect(next.rows.map(row => row.id)).toEqual(["row-0597", "row-0596"]);
  const changed = [{ id: "newer", time: "z" }, ...records.filter(row => row.id !== "row-0598")];
  expect(listPage(changed, { ...options, cursor: first.nextCursor }).rows).toEqual(next.rows);
  let cancelled = false;
  const cancellation = setTimeout(() => { cancelled = true; }, 0);
  try {
    await expect(listPageAsync(records.slice(), options, () => { if (cancelled) throw new Error("cancelled"); })).rejects.toThrow("cancelled");
  } finally { clearTimeout(cancellation); }
});

test("acknowledgements name created and refined fields; a missing keyed pipeline never scans the store", async () => {
  const bindings = viewerMcpBindings(undefined, undefined, {
    callerAttribution: () => ({ kind: "agent", conversationId: "conversation-refiner" }),
    readPipelineRecord: () => null,
    getPipelines: () => { throw new Error("unexpected whole-store read"); },
    patchPipeline: async () => ({ error: "pipeline not found", status: 404 }),
  } as never);
  await expect(bindings.pipeline_action({ clientRequestId: "missing-keyed", pipelineId: "absent", action: "set-position", pos: { x: 1, y: 2 } })).rejects.toThrow("pipeline not found");
  const created = await bindings.create_task(withTaskDue({ clientRequestId: "created-fields", project: "created-board", text: "Created fields", dueTz: "UTC" })) as any;
  expect(created.changedFields).toContain("dueAt");
  expect(created.changedFields).toContain("dueTz");
  const tasks = loadTasks();
  tasks.push({
    id: "task-refine", project: "created-board", text: "Placeholder", status: "assigned", placement: "unplaced",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    origin: { kind: "conversation", key: "conversation-refiner", refinement: "pending" },
    assignments: [{ conversationId: "conversation-refiner", path: null, panePid: null, state: "linked", error: null, at: new Date().toISOString() }],
  });
  saveTasks(tasks);
  const refined = await bindings.update_task({ clientRequestId: "refine-once", taskId: "task-refine", refine: { text: "Name the owned task" } }) as any;
  expect(refined.changedFields).toContain("text");
  expect(refined.tasks[0].revision).toBeDefined();
  const repeated = await bindings.update_task({ clientRequestId: "refine-again", taskId: "task-refine", refine: { text: "Name the owned task" } }) as any;
  expect(repeated.changedFields).toEqual([]);
});


test("expired unhosted busy transcripts leave liveOnly while starting launches stay", async () => {
  const now = Date.now();
  const files = Array.from({ length: 102 }, (_, i) => ({
    path: `/fixtures/orphan-${i}.jsonl`, conversationId: `orphan-${i}`, project: "orphan-board",
    engine: "codex", title: `Worker ${i}`, kind: "session", root: "codex", name: `orphan-${i}`,
    fmt: "jsonl", parent: null, mtime: (i < 100 ? now - 86400000 : now) / 1000,
    size: 100, activity: "live", proc: null, pid: null,
  }));
  const service = createMcpToolService(viewerMcpBindings(undefined, undefined, {
    ...productionDomainDependencies,
    attentionAuthority: () => ({ kind: "unidentified" }),
    callerAttribution: () => ({ kind: "unidentified", conversationId: null, role: null }),
    livenessSources: () => ({
      now: () => now,
      probe: { now: () => now, pidAlive: () => true, processIdentity: () => "live-identity" },
      registrySnapshot: () => ({ entries: { starting: {
        key: { engine: "codex", accountId: null, sessionId: "starting-session" }, artifactPath: files[100]!.path,
        status: "starting", host: null, accountId: null, structuredHost: null, updatedAt: new Date(now).toISOString(),
      }, live: {
        key: { engine: "codex", accountId: null, sessionId: "live-session" }, artifactPath: files[101]!.path,
        status: "live", host: null, accountId: null,
        structuredHost: { process: { pid: 1234, startIdentity: "live-identity" } }, updatedAt: new Date(now).toISOString(),
      } }, conversations: {} }), pipelines: () => [],
      listFiles: async () => files, describeTranscript: async () => null,
      transcriptEvidence: async (_engine: string, file: string) => ({ turn: "busy", lastRecordTs: file.includes("orphan-10") && /orphan-10[01]/.test(file) ? now : now - 86400000, providerProgressAt: null }),
    }), refreshLifecycleJournal: () => ({ appended: 0, skipped: 0, throttled: false }),
  } as never), new MemoryMcpReceiptStore());
  const live = await service.callTool("agent_activity", { clientRequestId: "orphans-live", liveOnly: true, limit: 200, full: true }) as any;
  expect(live.ok === true, live.error).toBe(true);
  expect(live.count).toBe(2);
  expect(live.excludedGoneCount).toBe(100);
  expect(live.conversations.some((row: any) => row.host.state === "alive")).toBe(true);
  const all = await service.callTool("agent_activity", { clientRequestId: "orphans-all", liveOnly: true, includeGone: true, limit: 200, full: true }) as any;
  expect(all.ok === true, all.error).toBe(true);
  expect(all.count).toBe(102);
});

test("multibyte titles and paths obey service byte budgets and paginate without loss", async () => {
  const now = Date.now();
  const files = Array.from({ length: 100 }, (_, i) => ({
    path: `/fixtures/${"довгий-шлях/".repeat(10)}worker-${i}.jsonl`, conversationId: `unicode-${i}`, project: "unicode-board",
    engine: "codex", title: `Перевірити відновлення розмови та продовження роботи після оновлення ${i} `.repeat(4), kind: "session", root: "codex", name: `worker-${i}`,
    fmt: "jsonl", parent: null, mtime: now / 1000, size: 100, activity: "live", proc: null, pid: null,
  }));
  const service = createMcpToolService(viewerMcpBindings(undefined, {
    get: async (url: string) => {
      const params = new URL(url, "http://fixture").searchParams;
      const offset = Number(params.get("cursor") || 0), limit = Number(params.get("limit") || 50);
      return { items: files.slice(offset, offset + limit), total: files.length, nextCursor: offset + limit < files.length ? String(offset + limit) : null };
    },
  } as never, {
    ...productionDomainDependencies,
    attentionAuthority: () => ({ kind: "unidentified" }),
    callerAttribution: () => ({ kind: "unidentified", conversationId: null, role: null }),
    livenessSources: () => ({
      now: () => now, probe: { now: () => now, pidAlive: () => false, processIdentity: () => null },
      registrySnapshot: () => ({ entries: {}, conversations: {} }), pipelines: () => [],
      listFiles: async () => files, describeTranscript: async () => null,
      transcriptEvidence: async () => ({ turn: "busy", lastRecordTs: now, providerProgressAt: null }),
    }), refreshLifecycleJournal: () => ({ appended: 0, skipped: 0, throttled: false }),
  } as never), new MemoryMcpReceiptStore());
  for (const [tool, budget] of [["list_conversations", 12000], ["agent_activity", 24000]] as const) {
    let cursor: string | null = null;
    const ids: string[] = [];
    for (let page = 0; page < 20; page++) {
      const answer = await service.callTool(tool, { clientRequestId: `unicode-${tool}-${page}`, ...(cursor ? { cursor } : {}) }) as any;
      expect(answer.ok === true, answer.error).toBe(true);
      console.log(`${tool} multibyte page ${page}: ${Buffer.byteLength(JSON.stringify(answer))} bytes`);
      if (process.env.MCP_SIZE_BASELINE) break;
      expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThanOrEqual(budget);
      ids.push(...answer.conversations.map((row: any) => row.conversationId));
      cursor = answer.nextCursor;
      if (!cursor) break;
    }
    if (process.env.MCP_SIZE_BASELINE) continue;
    expect(cursor).toBeNull();
    expect(ids.length).toBe(100);
    expect(new Set(ids).size).toBe(100);
    const full = await service.callTool(tool, { clientRequestId: `unicode-full-${tool}`, full: true }) as any;
    expect(full.conversations[0].title).toBe(files[0]!.title);
  }
});


// Seeding both 10,000-row stores shares CPU with publication checks. The
// assertions below measure keyed reads and replay work directly.
test("real service uses keyed reads and replays only changed selection rows on a 10000-card board", async () => {
  const { taskSelectionSource } = await import("@/lib/tasks/store");
  const { pipelineSelectionSource, buildPipeline, pipelineIdentity, withDeliveryMutation } = await import("@/lib/pipelines/store");
  const { BoardSelection, boardSelection } = await import("./boardSelection");
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(sandbox, "indexed-state");
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
  const taskFile = path.join(process.env.LLV_STATE_DIR, "tasks.json");
  const originalPage = BoardSelection.prototype.page;
  try {
  const count = 10_000;
  const tasks = Array.from({ length: count }, (_, i) => ({
    id: `indexed-task-${i}`, project: "indexed-board", text: `Work item ${i}`,
    details: "Stored context", status: "inbox", placement: "unplaced", board: "hidden", assignments: [],
    createdAt: new Date(1700000000000 + i * 1000).toISOString(), updatedAt: new Date(1700000000000 + i * 1000).toISOString(),
  }));
  const pipelines = tasks.map((task, i) => buildPipeline({
    id: `indexed-pipeline-${i}`, project: task.project, task: task.text, repoDir: "/repo", stages: [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Build", next: null, effectiveRole: { roleId: "builder", engine: "codex", model: "gpt-5.6-sol", effort: "medium", access: "read-write", promptScaffold: "Build work" } }],
    srcPath: null, srcConversationId: null, now: task.createdAt,
  }));
  for (const [i, pipeline] of pipelines.entries()) pipeline.taskIds = [tasks[i]!.id];
  tasks[60]!.placement = "pinned"; // Supported legacy row without a usable position.
  tasks[60]!.text = "Legacy placement regression";
  saveTasks(tasks as never, taskFile); savePipelines(pipelines);
  const taskSource = taskSelectionSource(taskFile)!, pipelineSource = pipelineSelectionSource();
  let taskReads = 0, pipelineReads = 0;
  const service = createMcpToolService(viewerMcpBindings(undefined, undefined, {
    taskSelectionSource: () => ({ ...taskSource, read: (id: string) => { taskReads++; return taskSource.read(id); } }),
    pipelineSelectionSource: () => ({ ...pipelineSource, read: (id: string) => { pipelineReads++; return pipelineSource.read(id); } }),
    listTaskRecords: () => { throw new Error("whole task collection read"); },
    loadTasks: () => { throw new Error("whole task collection read"); },
    listPipelineRecords: () => { throw new Error("whole pipeline collection read"); },
    getPipelines: () => { throw new Error("whole pipeline collection read"); },
  } as never), new MemoryMcpReceiptStore());
  let sequence = 0;
  const call = (tool: "list_tasks" | "list_pipelines" | "get_task", args: Args) => service.callTool(tool, { clientRequestId: `indexed-${++sequence}`, ...args }) as Promise<any>;
  let taskSelectionPageCalls = 0;
  BoardSelection.prototype.page = function (this: InstanceType<typeof BoardSelection>, ...args: Parameters<typeof originalPage>) {
    if ((this as unknown as { collection: string }).collection === "tasks") taskSelectionPageCalls++;
    return originalPage.apply(this, args);
  } as unknown as typeof originalPage;
  const pipelineIndex = boardSelection(pipelineSource.filename, "pipelines");
  const cold = await call("list_pipelines", { ids: [pipelines[10]!.id], limit: 1 });
  expect(cold.ok).toBe(true); expect(cold.count).toBe(1);
  expect(pipelineIndex.work.metadataRows).toBe(0);
  expect(pipelineReads).toBe(1);
  const first = await call("list_tasks", { ids: [tasks[10]!.id], limit: 1 });
  expect(first.ok).toBe(true); expect(first.count).toBe(1);
  expect(taskReads).toBe(1);
  expect(first.tasks[0].pipelineIds).toEqual([pipelines[10]!.id]);
  const pipelineMetadata = pipelineIndex.work.metadataRows;
  await call("list_tasks", { ids: [tasks[20]!.id], limit: 1 });
  await call("list_pipelines", { ids: [pipelines[20]!.id], limit: 1 });
  expect(taskReads).toBe(2); expect(pipelineReads).toBe(2);
  expect(pipelineIndex.work.metadataRows).toBe(pipelineMetadata);
  await call("list_pipelines", { project: "indexed-board", limit: 1 });
  expect(pipelineIndex.work.metadataRows).toBe(count);
  const warmedPipelineMetadata = pipelineIndex.work.metadataRows;
  const newest = await call("list_tasks", { project: "indexed-board", limit: 1 });
  expect(newest.tasks[0].id).toBe(tasks[count - 1]!.id);
  expect(newest.omissions).toEqual(["total", "remainingCount", "omittedCount"]);
  const legacyPlacement = await call("list_tasks", { project: "indexed-board", placement: "unplaced", query: "Legacy placement regression", limit: 200 });
  expect(legacyPlacement).toMatchObject({ tasks: [], partial: true, hasMore: true,
    omissions: ["total", "remainingCount", "omittedCount"] });
  const pinned = await call("list_tasks", { project: "indexed-board", placement: "pinned", limit: 1 });
  expect(pinned.count).toBe(0);
  expect(pinned.omissions).toEqual(["total", "remainingCount", "omittedCount"]);
  const beforePipelines = warmedPipelineMetadata;
  tasks[50]!.text = "Updated unrelated record";
  pipelines[50]!.task = "Updated unrelated pipeline";
  Object.assign(pipelines[50]!, pipelineIdentity(pipelines[50]!.id, pipelines[50]!.task, "/repo"));
  pipelines[50]!.taskIds = [tasks[20]!.id];
  mutateTasks(current => {
    current.find(task => task.id === tasks[50]!.id)!.text = tasks[50]!.text;
    return { tasks: current, result: undefined };
  }, taskFile);
  // Write only the changed pipeline so fixture costs track the intended journal replay.
  withDeliveryMutation(tx => tx.put(pipelines[50]!));
  const changed = await call("list_tasks", { ids: [tasks[50]!.id], limit: 1 });
  expect(changed.tasks[0]).toMatchObject({ id: tasks[50]!.id, text: "Updated unrelated record" });
  const changedPipeline = await call("list_pipelines", { project: "indexed-board", query: "unrelated", limit: 1 });
  expect(changedPipeline.pipelines[0].id).toBe(pipelines[50]!.id);
  expect(pipelineIndex.work.metadataRows - beforePipelines).toBe(1);
  const linked = await call("get_task", { taskId: tasks[20]!.id });
  expect(new Set(linked.task.pipelineIds)).toEqual(new Set([pipelines[20]!.id, pipelines[50]!.id]));
  const keyedReads = taskReads;
  await call("list_tasks", { ids: [tasks[30]!.id], limit: 1 });
  expect(taskReads - keyedReads).toBe(1);
  const linkPage = await call("list_tasks", { ids: [tasks[20]!.id, tasks[50]!.id], limit: 50 });
  expect(linkPage.tasks.find((task: { id: string }) => task.id === tasks[20]!.id).pipelineIds).toEqual([pipelines[20]!.id, pipelines[50]!.id]);
  expect(linkPage.tasks.find((task: { id: string }) => task.id === tasks[50]!.id).pipelineIds).toEqual([]);
  pipelines[50]!.taskIds = [tasks[50]!.id];
  withDeliveryMutation(tx => {
    tx.put(pipelines[50]!);
    tx.delete(pipelines[20]!.id);
  });
  const nextLinkPage = await call("list_tasks", { ids: [tasks[20]!.id, tasks[50]!.id], limit: 50 });
  expect(nextLinkPage.tasks.find((task: { id: string }) => task.id === tasks[20]!.id).pipelineIds).toEqual([]);
  expect(nextLinkPage.tasks.find((task: { id: string }) => task.id === tasks[50]!.id).pipelineIds).toEqual([pipelines[50]!.id]);
  expect(pipelineIndex.work.metadataRows - beforePipelines).toBe(1);
  expect(taskSelectionPageCalls).toBe(0);
  console.log(`Indexed 10000-card service: keyed task reads remain one per requested ID; list_tasks skips task BoardSelection`);
  } finally { BoardSelection.prototype.page = originalPage; process.env.LLV_STATE_DIR = previousState; }
}, 90_000);

test("agent_activity accounts separately for unhosted progress, unreadable tails and abandoned turns", async () => {
  const now = Date.parse("2026-01-02T00:00:00Z");
  const files = ["active", "torn", "stale", "managed"].map(name => ({
    name, path: path.join(sandbox, `${name}.jsonl`), conversationId: `conversation_${name}`, project: "activity-board",
    engine: "codex", title: name, kind: "session", mtime: now / 1000, size: 100,
    activity: name === "active" ? "stalled" : "live", lastAgentWorkAt: name === "active" ? now - 240_000 : null,
  }));
  const entries = Object.fromEntries(files.map(file => [file.name, {
    key: { engine: "codex", sessionId: file.name }, artifactPath: file.path,
    status: file.name === "managed" ? "live" : "unhosted", host: null,
    structuredHost: file.name === "managed" ? { process: { pid: 100, startIdentity: "fixture" } } : null,
  }]));
  const active = files[0]!;
  const torn = files[1]!;
  fs.writeFileSync(torn.path, "{");
  fs.utimesSync(torn.path, now / 1000, (now - 604) / 1000);
  torn.mtime = (now - 900_000) / 1000;
  const conversations = { [active.conversationId]: { id: active.conversationId, generations: [{ path: active.path }] } };
  const bindings = viewerMcpBindings(undefined, undefined, {
    ...productionDomainDependencies,
    livenessSources: () => ({
      now: () => now, probe: { now: () => now, pidAlive: () => true, processIdentity: () => "fixture" },
      registrySnapshot: () => ({ entries, conversations }), pipelines: () => [],
      listFiles: async () => files,
      describeTranscript: async (file: string) => file === active.path ? { ...active, mtimeMs: now } : null,
      transcriptEvidence: async (_engine: string, file: string) => {
        if (file.endsWith("/torn.jsonl")) return null;
        const lastRecordTs = now - (file.endsWith("/stale.jsonl") ? 600_000 : 240_000);
        return { turn: "busy", lastRecordTs, activityFacts: { lastRecordAt: lastRecordTs, lastAgentWorkAt: lastRecordTs } };
      },
    }), refreshLifecycleJournal: () => ({ appended: 0, skipped: 0, throttled: false }),
  } as never);
  for (const full of [true, false]) {
    const targeted = await bindings.agent_activity({ conversationId: active.conversationId, liveOnly: true, full });
    expect(targeted).toMatchObject({ count: 0, excludedGoneCount: 0, excludedProgressCount: 1, excludedUnverifiedCount: 0 });
    const live = await bindings.agent_activity({ liveOnly: true, full });
    expect(live).toMatchObject({ count: 1, excludedGoneCount: 1, excludedProgressCount: 1, excludedUnverifiedCount: 1,
      stalledCount: 0, stalledConfirmedCount: 0, conversations: [{ conversationId: "conversation_managed" }] });
    const all = await bindings.agent_activity({ liveOnly: true, includeGone: true, full });
    expect(all).toMatchObject({ count: 4, excludedGoneCount: 0, excludedProgressCount: 0, excludedUnverifiedCount: 0,
      stalledCount: 1, stalledConfirmedCount: 1, conversations: expect.arrayContaining([
        expect.objectContaining({ reason: "unhosted_transcript_progress", verified: true, lifecycle: "running" }),
        expect.objectContaining({ reason: "unhosted_transcript_unverified", verified: false, lifecycle: "running" }),
      ]) });
  }
});

test("scanner candidates reach compact and full activity counts and the maintenance project query", async () => {
  const { activityVerdict } = await import("@/lib/scanner/activity");
  const { lastAgentWorkAtFor } = await import("@/lib/scanner/turnDuration");
  const { readLivenessTranscriptEvidence } = await import("@/lib/lifecycle/transcript");
  const { agentLivenessSnapshot } = await import("@/lib/lifecycle/liveness");
  const { maintenanceWorkEvidence } = await import("@/lib/boardMaintenance/run");
  const { workEvidenceLines } = await import("@/lib/boardMaintenance/evidence");
  const now = Date.parse("2026-12-01T00:00:00Z");
  const project = "repo-0123456789abcdef0123456789abcdef";
  const file = path.join(sandbox, "scanner.jsonl");
  const conversationId = "conversation_scanner";
  const record = (type: string, age: number, output = "") => JSON.stringify({
    type: type.startsWith("function_") ? "response_item" : "event_msg", timestamp: new Date(now - age).toISOString(),
    payload: { type, call_id: "one", name: "check", output },
  });
  let engine: "codex" | "copilot" = "codex";
  function scan(age: number, ...records: string[]) {
    const mtime = (now - age) / 1000;
    fs.writeFileSync(file, records.join("\n") + "\n");
    fs.utimesSync(file, mtime, mtime);
    const size = fs.statSync(file).size;
    const clock = spyOn(Date, "now").mockReturnValue(now);
    try {
      const root = engine === "codex" ? "codex-sessions" : "copilot-sessions";
      const verdict = activityVerdict(root, file, mtime, size);
      const row = { path: file, title: "fixture", project, conversationId, root, engine,
        activity: verdict.state, activityReason: verdict.reason, mtime, size } as import("@/lib/types").FileEntry;
      row.lastAgentWorkAt = lastAgentWorkAtFor(row);
      return row;
    } finally { clock.mockRestore(); }
  }
  const clipped = record("function_call_output", 30_000, "x".repeat(300_000));
  let row = scan(30_000, clipped);
  expect(row.activityReason).toBe("mtime_recent");
  expect(row.lastAgentWorkAt == null).toBe(true);
  const inputs: import("@/lib/lifecycle/liveness").AgentLivenessSources = {
    now: () => now, probe: { now: () => now, pidAlive: () => false, processIdentity: () => null },
    registrySnapshot: () => ({ entries: {}, conversations: {
      [conversationId]: { id: conversationId, generations: [{ path: file }] },
    } }) as never,
    pipelines: () => [], listFiles: async () => [row], transcriptEvidence: readLivenessTranscriptEvidence,
    describeTranscript: async () => ({ path: file, engine, project, title: "fixture", conversationId,
      mtimeMs: fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0, activity: null, activityReason: null }),
  };
  const bindings = viewerMcpBindings(undefined, undefined, { ...productionDomainDependencies,
    livenessSources: () => inputs, refreshLifecycleJournal: () => ({ appended: 0, skipped: 0, throttled: false }),
  } as never);
  const counts = async (progress: number, unverified: number, gone: number) => {
    for (const full of [true, false]) for (const target of [{}, { conversationId }]) {
      expect(await bindings.agent_activity({ liveOnly: true, full, ...target })).toMatchObject({
        count: 0, stalledConfirmedCount: 0, excludedGoneCount: gone, excludedProgressCount: progress, excludedUnverifiedCount: unverified,
      });
    }
  };
  await counts(0, 1, 0);
  row = scan(900_000, record("function_call", 900_000));
  row.activity = "live"; // The prior generation still lists this path as live.
  fs.appendFileSync(file, "{");
  fs.utimesSync(file, now / 1000, (now - 604) / 1000);
  await counts(0, 1, 0);
  fs.utimesSync(file, now / 1000, (now - 900_000) / 1000);
  await counts(0, 0, 1);
  fs.unlinkSync(file);
  expect((await agentLivenessSnapshot({}, inputs)).conversations[0]?.lifecycle).toBe("gone");

  row = scan(900_000, record("task_complete", 900_000));
  expect(row.activityReason).toBe("jsonl_turn_completed");
  const checkBoundary = async (lifecycle: string, turnState: string, verified: boolean, stalledConfirmedCount = 0) => {
    for (const full of [false, true]) for (const target of [{ project }, { conversationId }]) {
      expect(await bindings.agent_activity({ ...target, full })).toMatchObject({ count: 1, stalledConfirmedCount,
        conversations: [{ lifecycle, turnState, verified }] });
    }
  };
  await checkBoundary("gone", "idle", true);
  fs.appendFileSync(file, record("task_started", 700) + "\n{");
  fs.utimesSync(file, now / 1000, (now - 604) / 1000);
  await checkBoundary("running", "unknown", false);
  fs.utimesSync(file, now / 1000, (now - 900_000) / 1000);
  await checkBoundary("gone", "unknown", false);
  fs.unlinkSync(file);
  await checkBoundary("gone", "unknown", false);

  const maintenance = () => maintenanceWorkEvidence(project, now, {
    tasks: () => [{ id: "fixture", status: "assigned", project, assignments: [{ conversationId }] }], pipelines: () => [],
    liveness: async (query: import("@/lib/lifecycle/liveness").AgentLivenessRequest) =>
      (await agentLivenessSnapshot({ ...query, liveOnly: true }, inputs)).conversations,
  } as never, null);
  for (const minutes of [14, 16, 31]) {
    const age = minutes * 60_000;
    row = scan(age, record("function_call_output", age, "x".repeat(300_000)), record("token_count", age));
    expect(row.activityReason).toBe(minutes < 15 ? "mtime_recent" : "mtime_old");
    for (const full of [true, false]) for (const target of [{}, { conversationId }]) {
      expect(await bindings.agent_activity({ liveOnly: true, full, stallAfterMs: 30 * 60_000, ...target })).toMatchObject({
        count: 0, excludedProgressCount: 0, excludedUnverifiedCount: minutes < 30 ? 1 : 0,
        excludedGoneCount: minutes > 30 && "conversationId" in target ? 1 : 0,
      });
    }
    const evidence = await maintenance();
    if (minutes > 30) expect(evidence).toEqual([]);
    else {
      expect(evidence).toMatchObject([{ verdict: "quiet", lastWorkAt: null }]);
      expect(workEvidenceLines(evidence, now)[0]).toContain(`unverified), transcript ${minutes} min ago`);
    }
  }
  const start = record("task_started", 2_000_000);
  const undated = JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "one" } });
  row = scan(240_000, start, undated);
  expect(row.activityReason).toBe("jsonl_turn_stalled");
  await counts(0, 1, 0);
  expect(await maintenance()).toMatchObject([{ verdict: "quiet", lastWorkAt: null }]);
  row = scan(1_900_000, start, undated);
  expect(await maintenance()).toEqual([]);
  expect(await bindings.agent_activity({ project, liveOnly: true })).toMatchObject({
    count: 0, excludedProgressCount: 0, excludedUnverifiedCount: 0, excludedGoneCount: 0,
  });
  for (const { records, stallAfterMs, uncertain, futureOnly } of [
    { records: [record("function_call", 90_000)], stallAfterMs: 60_000 },
    { records: [start, record("function_call", 900_000), record("token_count", 604)] },
    { records: [start, record("task_complete", 604)] },
    { records: [record("function_call", -1000)], uncertain: true, futureOnly: true },
    { records: [record("token_count", 604)], uncertain: true },
  ]) {
    row = scan(604, ...records);
    // A stale generation can still select the path after the turn has ended.
    row.activity = "live";
    for (const full of [true, false]) for (const target of [{}, { conversationId }]) {
      expect(await bindings.agent_activity({ liveOnly: true, full, ...target, stallAfterMs })).toMatchObject({
        count: 0, excludedProgressCount: 0, excludedGoneCount: uncertain ? 0 : 1, excludedUnverifiedCount: uncertain ? 1 : 0,
      });
    }
    if (futureOnly) {
      expect((await agentLivenessSnapshot({}, inputs)).conversations[0]).toMatchObject({ lastRecordAt: null, silentForMs: null });
    }
  }
  row = scan(604, record("task_started", 3_000_000), record("function_call", 2_400_000), record("token_count", 604));
  const stalled = await maintenance();
  expect(stalled).toMatchObject([{ verdict: "quiet", lastWorkAt: null }]);
  expect(workEvidenceLines(stalled, now)[0]).toContain("stalled, transcript 0 min ago");
  row = scan(240_000, start, record("function_call_output", 240_000));
  expect(row.activityReason).toBe("jsonl_turn_stalled");
  await counts(1, 0, 0);
  const proof = await maintenance();
  expect(proof[0]?.verdict).toBe("working");
  expect(workEvidenceLines(proof, now)[0]).toContain("running, transcript 4 min ago");
  row = scan(1_900_000, start, record("function_call_output", 1_900_000));
  expect(await maintenance()).toEqual([]);
  row = scan(604, start, record("function_call", 700), record("task_complete", 604));
  expect(await maintenance()).toEqual([]);
  row = scan(30_000, clipped, record("token_count", 1000));
  expect(await maintenance()).toMatchObject([{ verdict: "quiet", lastWorkAt: null }]);
  for (const age of [604, 660_000]) {
    row = age === 604 ? scan(age, start, record("task_complete", age)) : scan(age, clipped);
    expect(await bindings.agent_activity({ liveOnly: true })).toMatchObject({ count: 0, excludedUnverifiedCount: 0, excludedProgressCount: 0 });
  }

  engine = "copilot";
  const native = (type: string, age: number, data = {}) => JSON.stringify({ type, data, timestamp: new Date(now - age).toISOString() });
  const prompt = native("user.message", 800_000);
  for (const age of [604, 240_000, 660_000]) {
    row = scan(age, prompt, native("tool.execution_start", age));
    expect(row.activityReason).toBe(age < 180_000 ? "jsonl_turn_open" : "jsonl_turn_stalled");
    for (const full of [true, false]) for (const target of [{ project }, { conversationId }]) {
      expect(await bindings.agent_activity({ ...target, liveOnly: true, full })).toMatchObject({
        count: 0, stalledConfirmedCount: 0, excludedProgressCount: age < 600_000 ? 1 : 0,
        excludedUnverifiedCount: 0, excludedGoneCount: age >= 600_000 && "conversationId" in target ? 1 : 0,
      });
    }
    await checkBoundary(age < 600_000 ? "running" : "stalled", "busy", true, age < 600_000 ? 0 : 1);
  }
  row = scan(604, prompt, native("assistant.message", 800, { toolRequests: [{}] }), native("assistant.turn_end", 604));
  await counts(1, 0, 0);
  // Work before the latest prompt belongs to the previous turn.
  row = scan(604, prompt, native("tool.execution_complete", 900), native("assistant.turn_end", 800), native("user.message", 604));
  await checkBoundary("stalled", "busy", true, 1);
  for (const terminal of ["abort", "assistant.turn_end"]) {
    row = scan(604, prompt, native("tool.execution_complete", 900), native("assistant.message", 800), native(terminal, 604));
    await checkBoundary("gone", "idle", true);
  }
});
