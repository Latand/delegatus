import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { recordNativeHook, nativeTranscriptCallProof } from "@/lib/attention/nativeCallProof";
import { nativeCallerRefusal } from "@/lib/attention/nativeCaller";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { Database } from "bun:sqlite";
import { taskListIndex, taskListIndexes, taskListSeekSql } from "@/lib/state/taskListIndexes";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AgentRegistry, type RegistryConversation, type RegistryFile } from "@/lib/agent/registry";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { projectAliasStore } from "@/lib/projects/persistence";
import { archiveSettledPipelines, buildPipeline, loadArchivedPipelines, loadPipelinesForProjection, PIPELINES_SCHEMA_VERSION, savePipelines } from "@/lib/pipelines/store";
import { filterPipelinesForFileScan } from "@/lib/pipelines/visibility";
import { stampAttentionRoutes } from "@/lib/attention/routing";
import { seatAgendaAsks } from "@/lib/attention/seatAgenda";
import { seatTickDecision } from "@/lib/monitor/seatTick";
import { defaultSeatTickSources } from "@/lib/monitor/seatTickSources";
import { input as tickInput } from "@/lib/boardMaintenance/testFixture";
import { triageStuckLanes } from "@/lib/boardMaintenance/triage";
import { projectWorkerCounts } from "@/lib/orchestrator/workerCount";
import { loadTasks, saveTasks } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import { teamStore, resetTeamStoreForTests, type TeamStore } from "@/lib/team/store";
import { createWorkspace, placeProject } from "@/lib/team/workspaces";
import type { Member } from "@/lib/team/contract";
import { viewerMcpBindings, viewerReadTools, productionDomainDependencies, type ViewerMcpDomainDependencies } from "./bindings";
import { createViewerMcpServer, createMcpToolService, SqliteMcpReceiptStore, requestDigest, McpToolRefusal,
  type McpToolArgs, type McpToolService, type McpToolResult, type McpReceiptStore } from "./server";
import { withWorkspaceMcpFence } from "./workspaceFence";
import { McpPageCursorStore } from "./pageCursors";
import { readHistoryProjection } from "@/lib/state/historyProjection";
import { BoardSelection, boardSelection } from "./boardSelection";
import { LIST_ANSWER_BYTES } from "./listAnswers";
import { deferredTaskPage, indexedTaskPage } from "./taskListPage";

const AT = "2026-11-06T12:00:00.000Z";
const OWN = "repo-11111111111111111111111111111111", FOREIGN = "repo-22222222222222222222222222222222";
const CALLER = "conversation_board_reader";
const W1 = `w_${"a".repeat(32)}`, W2 = `w_${"b".repeat(32)}`;
const TOOLS = ["list_tasks", "list_pipelines"] as const;
type Tool = typeof TOOLS[number];
function retainedFile(project: string, projectName: string): FileEntry {
  return { project, projectName, path: path.join(root, `${project}.jsonl`), root: "codex-sessions",
    name: `${project}.jsonl`, title: "Retained conversation", engine: "codex", kind: "session", fmt: "codex",
    parent: null, mtime: Date.parse(AT) / 1000, size: 0, activity: "idle", proc: null, pid: null,
    model: null, pendingQuestion: null, waitingInput: null };
}

let root: string;
let previousState: string | undefined;
const cursorStoreKey = Symbol.for("delegatus.mcp.pageCursors");
const cursorStores = globalThis as typeof globalThis & { [cursorStoreKey]?: McpPageCursorStore };
let previousCursorStore: McpPageCursorStore | undefined;
const close: Array<() => void | Promise<void>> = [];
beforeEach(() => {
  setSystemTime(new Date(AT));
  previousCursorStore = cursorStores[cursorStoreKey];
  cursorStores[cursorStoreKey] = new McpPageCursorStore();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "board-project-"));
  previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  resetTeamStoreForTests();
});
afterEach(async () => {
  for (const release of close.splice(0).reverse()) await release();
  resetTeamStoreForTests();
  if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
  cursorStores[cursorStoreKey] = previousCursorStore;
  setSystemTime();
  fs.rmSync(root, { recursive: true, force: true });
});

async function harness(workspace = false) {
  const folder = path.join(root, "WidgetsRepo"); fs.mkdirSync(folder);
  expect(persistProjectAliases([{ source: "legacy-board", target: OWN, displayName: "Example Board" },
    { source: "foreign-old", target: FOREIGN, displayName: "Foreign Canary Board" }])).toBe(true);
  const tasks: BoardTask[] = [OWN, FOREIGN].map((project, index) => ({ id: `task_${index}`, project,
    text: index ? "FOREIGN_PAYLOAD_CANARY" : "Own task", status: "inbox", placement: "unplaced", assignments: [], createdAt: AT, updatedAt: AT }));
  saveTasks(tasks);
  const pipelines = [OWN, FOREIGN].map((project, index) => buildPipeline({ id: `pipeline_${index}`, project,
    task: index ? "FOREIGN_PAYLOAD_CANARY" : "Own lane", repoDir: folder, stages: [], state: "draft", srcPath: null, srcConversationId: null, now: AT }));
  const registry = new AgentRegistry(path.join(root, "registry.json")); close.push(() => registry.close());
  const seed = registry.ensureConversation("codex", path.join(root, "caller.jsonl"), null);
  const reader: RegistryConversation = { ...seed, id: CALLER, projectOwnership: { project: OWN, source: "operator", setAt: AT, operationId: "fixture-project" },
    generations: seed.generations.map(row => ({ ...row, id: "board-generation", launchProfile: { ...row.launchProfile, project: OWN } })) };
  const snapshot: RegistryFile = { ...registry.readOnlySnapshot(), conversations: { [CALLER]: reader } };
  let mode: "manager" | "agent" | "gateway" = workspace ? "agent" : "manager";
  let seatProject: string | null = OWN, callerId: string = CALLER;
  let rows = pipelines;
  let onRows = () => {};
  let rowReads = 0;
  const domain: ViewerMcpDomainDependencies = { ...productionDomainDependencies,
    callerAttribution: () => ({ kind: mode, conversationId: callerId, role: "orchestrator" }),
    attentionAuthority: () => ({ kind: "worker", conversationId: callerId, role: "orchestrator" }),
    registrySnapshot: () => snapshot,
    workspaceConversation: undefined, workspaceProject: undefined,
    authorizedSeats: () => seatProject ? [{ conversationId: CALLER, path: null, project: seatProject }] : [],
    callerProject: () => OWN,
    lastCompletedCatalog: () => ({ files: [], projectCatalog: [
      { project: OWN, displayName: "Example Board", projectRoot: folder, smt: 1, conversations: 1 },
      { project: FOREIGN, displayName: "Foreign Canary Board", projectRoot: path.join(root, "OtherRepo"), smt: 1, conversations: 1 },
    ] }),
    completedFileScan: () => { throw new Error("unexpected scanner call"); },
    loadTasks, taskSelectionSource: undefined, pipelineSelectionSource: undefined,
    listTaskRecords: () => { rowReads++; onRows(); return loadTasks(); },
    listPipelineRecords: () => { rowReads++; onRows(); return rows; }, getPipelines: () => ({ pipelines: rows }),
  };
  let store: TeamStore | undefined, owner: Member | undefined;
  if (workspace) {
    store = teamStore();
    const person = (id: string, role: Member["role"]): Member => ({ id, name: id, role, status: "active", color: "teal", telegram: null,
      createdAt: AT, createdBy: "claim", revokedAt: null });
    owner = person("m_owner", "owner"); const member = person("m_reader", "member");
    store.insertMember(owner); store.insertMember(member);
    createWorkspace(store, owner, { id: W1, name: "First", projects: [OWN] });
    createWorkspace(store, owner, { id: W2, name: "Second", projects: [FOREIGN] });
    store.putWorkspaceMember(W1, member.id, "member", owner.id, AT);
    reader.generations[0]!.launchProfile.workspace = { memberId: member.id, workspaceId: W1 };
  }
  const filename = path.join(root, "receipts.sqlite");
  let receipts = new SqliteMcpReceiptStore(filename);
  close.push(() => receipts.close());
  const bindings = viewerMcpBindings(undefined, {
    post: async () => { throw new Error("unexpected control write"); }, get: async () => { throw new Error("unexpected control read"); },
  }, domain);
  const makeService = (storage: McpReceiptStore = receipts) => {
    const core = createMcpToolService(bindings, storage);
    return workspace ? withWorkspaceMcpFence(core, domain) : core;
  };
  let service = makeService();
  let atSdkReturn = () => {};
  const server = createViewerMcpServer({ async callTool(...args) {
    const result = await service.callTool(...args); atSdkReturn(); return result;
  } });
  const client = new Client({ name: "board-project-test", version: "1" });
  const [c, s] = InMemoryTransport.createLinkedPair(); await Promise.all([server.connect(s), client.connect(c)]);
  close.push(async () => { await client.close(); await server.close(); });
  let wire = "";
  const call = async (tool: Tool, args: McpToolArgs = {}) => {
    const result = await client.callTool({ name: tool, arguments: { full: true, ...args } });
    wire = JSON.stringify(result);
    const answer = result.structuredContent as McpToolResult;
    expect(result.content).toBeDefined();
    return answer;
  };
  return { call, client, domain, bindings, reader, snapshot, folder, filename, receipts, wire: () => wire,
    useStore: (storage: McpReceiptStore) => { service = makeService(storage); },
    service: () => service, rowReads: () => rowReads,
    mode: (value: typeof mode) => { mode = value; }, seat: (value: string | null) => { seatProject = value; },
    caller: (value: string) => { callerId = value; },
    indexed: () => { savePipelines(rows); domain.taskSelectionSource = productionDomainDependencies.taskSelectionSource; domain.pipelineSelectionSource = productionDomainDependencies.pipelineSelectionSource; },
    many: () => { rows = Array.from({ length: 251 }, (_, index) => ({ ...pipelines[0]!, id: `pipeline_${String(index).padStart(3, "0")}` })); },
    onRows: (fn: () => void) => { onRows = fn; }, atSdkReturn: (fn: () => void) => { atSdkReturn = fn; },
    replaceService: (fn: (original: McpToolService) => McpToolService) => { service = fn(service); },
    reopen: () => { receipts.close(); receipts = new SqliteMcpReceiptStore(filename); service = makeService(); },
    moveWorkspace: () => { if (!store || !owner) throw new Error("workspace required"); placeProject(store, owner, OWN, W2); },
    revokeMember: () => { if (!store) throw new Error("workspace required"); store.removeWorkspaceMember(W1, "m_reader"); },
  };
}

function refused(result: McpToolResult, code: string) {
  expect(result).toMatchObject({ ok: false, code, retryable: false });
  expect(JSON.stringify(result)).not.toContain("FOREIGN_PAYLOAD_CANARY");
  expect(result).not.toHaveProperty("tasks"); expect(result).not.toHaveProperty("pipelines"); expect(result).not.toHaveProperty("nextCursor");
  if (!result.ok && result.details) expect(result.details.retryable).toBe(false);
}

test("a large retained board returns an authorized page while projection rebuild is slow", async () => {
  const h = await harness();
  h.indexed();
  saveTasks(Array.from({ length: 3500 }, (_, index): BoardTask => ({
    id: `task_${String(index).padStart(4, "0")}`, project: index % 2 ? OWN : FOREIGN,
    text: index % 2 ? "Own matching task" : "FOREIGN_PAYLOAD_CANARY",
    status: index % 4 === 1 ? "blocked" : "inbox", placement: "unplaced",
    assignments: [], createdAt: AT, updatedAt: AT,
  })));
  const rebuild = spyOn(BoardSelection.prototype, "sync").mockImplementation(() => {
    Bun.sleepSync(300);
    throw Error("slow projection did not complete");
  });
  try {
    const result = await h.call("list_tasks", { openOnly: true, statuses: ["blocked"], query: "matching", limit: 5 });
    expect(result).toMatchObject({ ok: true, count: 5, partial: true,
      omissions: ["total", "remainingCount", "omittedCount"], hasMore: true, nextCursor: expect.any(String),
      tasks: [3497, 3493, 3489, 3485, 3481].map(index => expect.objectContaining({ id: `task_${index}`, project: OWN })),
    });
    expect(h.wire()).not.toContain("FOREIGN_PAYLOAD_CANARY");
    expect(rebuild).not.toHaveBeenCalled();
  } finally { rebuild.mockRestore(); }
});

for (const filter of ["open", "status", "statuses", "fourStatuses", "query", "updatedSince"] as const) {
  test(`list_tasks walks a board with 40 aliases using the ${filter} filter`, async () => {
    const h = await harness();
    h.indexed();
    const aliases = Array.from({ length: 39 }, (_, index) => `prior-board-${index}`);
    const keys = [OWN, "legacy-board", ...aliases];
    const earlier = "2026-11-06T11:00:00.000Z";
    const cutoff = "2026-11-06T11:30:00.000Z";
    const statuses = ["inbox", "assigned", "blocked", "done"] as const;
    const tasks = Array.from({ length: keys.length * 2 }, (_, index): BoardTask => ({
      id: `task_${String(index).padStart(3, "0")}`, project: keys[index % keys.length]!,
      text: index % 2 ? "Collect field notes" : "Check fixture",
      status: statuses[index % statuses.length]!, placement: "unplaced", assignments: [],
      createdAt: earlier, updatedAt: index < keys.length ? earlier : index < keys.length + 20 ? cutoff : AT,
    }));
    const noise = filter === "query" ? Array.from({ length: 250 }, (_, index): BoardTask => ({
      ...tasks[0]!, id: `z_noise_${String(index).padStart(3, "0")}`, project: keys[index % 2 ? 2 : 0]!, updatedAt: AT,
    })) : [];
    const foreign: BoardTask = { ...tasks[1]!, id: "unrelated_task", project: FOREIGN, updatedAt: AT };
    // Register aliases after writing so the index still contains the old keys.
    saveTasks([...tasks, ...noise, foreign]);
    expect(persistProjectAliases(aliases.map(source => ({ source, target: OWN, displayName: "Example Board" })))).toBe(true);

    const filters = {
      open: { args: { openOnly: true }, matches: (task: BoardTask) => task.status !== "done" },
      status: { args: { status: "blocked" }, matches: (task: BoardTask) => task.status === "blocked" },
      statuses: { args: { statuses: ["blocked", "assigned", "inbox"] }, matches: (task: BoardTask) => task.status !== "done" },
      fourStatuses: { args: { statuses: ["blocked", "assigned", "inbox", "done"] }, matches: () => true },
      query: { args: { query: "FIELD NOTES" }, matches: (task: BoardTask) => task.text === "Collect field notes" },
      updatedSince: { args: { updatedSince: cutoff }, matches: (task: BoardTask) => task.updatedAt >= cutoff },
    };
    const expected = tasks.filter(filters[filter].matches)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
      .map(task => task.id);
    const limit = 13;
    const args = { project: OWN, limit, ...filters[filter].args };
    expect(expected.length).toBeGreaterThan(limit);
    const seen: string[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < Math.ceil(expected.length / limit) + 2; page++) {
      const result = await h.call("list_tasks", { ...args, cursor });
      if (!result.ok || !Array.isArray(result.tasks)) throw Error("expected a task page");
      const rows = result.tasks as Pick<BoardTask, "id" | "project">[];
      expect(result).toMatchObject({ count: rows.length, cursorReset: false });
      expect(result.omissions ?? []).not.toContain("taskPage");
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every(row => row.project === OWN)).toBe(true);
      seen.push(...rows.map(row => row.id));
      const hasMore = seen.length < expected.length;
      expect(result.hasMore).toBe(hasMore);
      if (!hasMore) {
        expect(result.nextCursor).toBeNull();
        break;
      }
      if (typeof result.nextCursor !== "string") throw Error("expected a continuation cursor");
      expect(cursors.has(result.nextCursor)).toBe(false);
      cursor = result.nextCursor;
      cursors.add(cursor);
    }
    expect(seen).toEqual(expected);
  });
}

test("task page deadline returns a retryable refusal and the same cursor can be retried", async () => {
  const h = await harness(); h.indexed();
  saveTasks(Array.from({ length: 12 }, (_, index): BoardTask => ({
    id: `deadline_${String(index).padStart(2, "0")}`, project: OWN, text: "Deadline task", status: "inbox", placement: "unplaced",
    assignments: [], createdAt: AT, updatedAt: AT,
  })));
  let shortBudget = false;
  h.replaceService(service => ({ ...service, callTool: (tool, args, context) => service.callTool(tool, args,
    shortBudget ? { ...context, deadlineAt: Date.now() + 500 } : context) }));
  const args = { project: OWN, status: "inbox", limit: 1 };
  const first = await h.call("list_tasks", args);
  if (!first.ok || typeof first.nextCursor !== "string") throw Error("expected a continuation cursor");
  shortBudget = true;
  for (const cursor of [undefined, first.nextCursor]) {
    const result = await h.call("list_tasks", { ...args, cursor });
    expect(result).toMatchObject({ ok: false, code: "task_page_budget_exhausted", retryable: true,
      error: expect.stringContaining("time budget") });
    expect(result).not.toHaveProperty("tasks");
  }
  shortBudget = false;
  expect(await h.call("list_tasks", { ...args, cursor: first.nextCursor })).toMatchObject({ ok: true,
    cursorReset: false, tasks: [{ id: "deadline_10" }] });
});

test("task page deadline before the first candidate refuses even after reading all partition heads", async () => {
  const h = await harness(); h.indexed();
  saveTasks(Array.from({ length: 12 }, (_, index): BoardTask => ({
    id: `deadline_${String(index).padStart(2, "0")}`, project: OWN, text: "Deadline task", status: "inbox", placement: "unplaced",
    assignments: [], createdAt: AT, updatedAt: AT,
  })));
  const source = h.domain.taskSelectionSource!()!;
  const scope = { project: "", statuses: ["inbox"], ids: [], query: "", updatedSince: "" };
  const first = await indexedTaskPage(source, scope, null, 1, task => task, { checkpoint() {}, deadline: 100, now: () => 0 });
  const cursor = first.nextCursor;
  expect(cursor).toEqual(expect.any(String));

  const expireAfterScan = () => {
    let tick = 0;
    return () => ++tick >= 5 ? 100 : 0;
  };
  for (const after of [null, cursor]) {
    await expect(indexedTaskPage(source, scope, after, 1, task => task,
      { checkpoint() {}, deadline: 50, now: expireAfterScan() })).rejects.toMatchObject({
      details: { code: "task_page_budget_exhausted", retryable: true },
    });
  }
});

test("task page keeps rows and safe cursor progress when the first alias refill hits the deadline", async () => {
  const h = await harness(); h.indexed();
  const ids = Array.from({ length: 9 }, (_, index) => `refill_0${index}`);
  saveTasks(ids.map((id, index): BoardTask => ({ id, project: OWN,
    text: index === 0 || index === 8 ? "target" : "noise", status: "blocked", placement: "unplaced",
    assignments: [], createdAt: AT, updatedAt: AT })));
  expect(persistProjectAliases(Array.from({ length: 39 }, (_, index) => ({ source: `refill-board-${index}`, target: OWN,
    displayName: "Example Board" })))).toBe(true);
  const source = h.domain.taskSelectionSource!()!;
  for (const query of ["", "target"]) {
    const scope = { project: OWN, statuses: ["blocked"], ids: [], query, updatedSince: "" };
    const limit = query ? 1 : ids.length;
    // The deadline follows 41 initial seeks and eight inspected candidates.
    let tick = 0;
    const first = await indexedTaskPage(source, scope, null, limit, task => task,
      { checkpoint() {}, deadline: 1, now: () => ++tick >= 2 + 41 * 3 + 8 * 2 ? 1 : 0 });
    const cursor = first.nextCursor;
    if (typeof cursor !== "string") throw Error("expected a continuation cursor");
    expect(first).toMatchObject({ partial: true, hasMore: true, retryHint: expect.stringContaining("time budget") });
    expect(first.rows.map(row => row.id)).toEqual(query ? [ids[8]!] : ids.slice(1).reverse());
    expect(JSON.parse(Buffer.from(cursor, "base64url").toString()).id).toBe(ids[1]!);
    const second = await indexedTaskPage(source, scope, cursor, limit, task => task,
      { checkpoint() {}, deadline: 1, now: () => 0 });
    expect(second).toMatchObject({ rows: [{ id: ids[0] }], cursorReset: false, hasMore: false, nextCursor: null });
  }
});

test("task page deadline during keyed IDs names the time budget separately from a missing index", async () => {
  const h = await harness(); h.indexed();
  saveTasks([{ id: "task_0", project: OWN, text: "Keyed", status: "inbox", placement: "unplaced", assignments: [], createdAt: AT, updatedAt: AT }]);
  const source = h.domain.taskSelectionSource!()!;
  let tick = 0;
  const result = await indexedTaskPage(source, { project: "", ids: ["task_0", "task_1"], query: "", updatedSince: "" }, null, 2,
    task => task, { checkpoint() {}, deadline: 3, now: () => ++tick });
  expect(result.retryHint).not.toBe(deferredTaskPage().retryHint);
  expect(result).toMatchObject({ rows: [], hasMore: null, nextCursor: null, omissions: ["taskPage", "total", "remainingCount", "omittedCount"],
    retryHint: expect.stringContaining("time budget") });
});

test("task page deadline during row building returns a resumable cursor without duplicates", async () => {
  const h = await harness(); h.indexed();
  saveTasks(Array.from({ length: 12 }, (_, index): BoardTask => ({
    id: `deadline_${String(index).padStart(2, "0")}`, project: OWN, text: "Deadline task", status: "inbox", placement: "unplaced",
    assignments: [], createdAt: AT, updatedAt: AT,
  })));
  const source = h.domain.taskSelectionSource!()!;
  let time = 0;
  const options = { checkpoint() {}, deadline: 1, now: () => time };
  const first = await indexedTaskPage(source, { project: "", ids: [], query: "", updatedSince: "" }, null, 12, task => {
    time = 1;
    return task;
  }, options);
  const cursor = first.nextCursor;
  expect(typeof cursor).toBe("string");
  expect(JSON.parse(Buffer.from(cursor as string, "base64url").toString()).id).toBe(first.rows[0]!.id);
  expect(first).toMatchObject({ count: 1, partial: true, omissions: expect.arrayContaining(["taskPage", "total", "remainingCount"]),
    hasMore: true, nextCursor: expect.any(String), retryHint: expect.stringContaining("time budget") });
  time = 0;
  const second = await indexedTaskPage(source, { project: "", ids: [], query: "", updatedSince: "" }, cursor, 12, task => task,
    { checkpoint() {}, deadline: 100, now: () => time });
  const firstIds = first.rows.map(row => row.id);
  expect(second.cursorReset).toBe(false);
  expect(second.rows.map(row => row.id).filter(id => firstIds.includes(id))).toEqual([]);
});

test("task page deadline during count preserves its page cursor and names deferred counts", async () => {
  const h = await harness(); h.indexed();
  saveTasks(Array.from({ length: 12 }, (_, index): BoardTask => ({
    id: `deadline_${String(index).padStart(2, "0")}`, project: OWN, text: "Deadline task", status: "inbox", placement: "unplaced",
    assignments: [], createdAt: AT, updatedAt: AT,
  })));
  const source = h.domain.taskSelectionSource!()!;
  let time = 0, reads = 0;
  const result = await indexedTaskPage(source, { project: "", ids: [], query: "", updatedSince: "" }, null, 2, task => {
    if (++reads === 2) time = 1;
    return task;
  }, { checkpoint() {}, deadline: 1, now: () => time });
  expect(result).toMatchObject({ count: 2, partial: true, omissions: ["total", "remainingCount", "omittedCount"],
    hasMore: true, nextCursor: expect.any(String), retryHint: expect.stringContaining("time budget") });
});

test("task page preserves exact counts when one partition spills into a second batch", async () => {
  const h = await harness(); h.indexed();
  const ids = Array.from({ length: 44 }, (_, index) => `task_${String(index).padStart(2, "0")}`);
  saveTasks(ids.map((id): BoardTask => ({ id, project: OWN, text: "Inbox task", status: "inbox", placement: "unplaced",
    assignments: [], createdAt: AT, updatedAt: AT })));
  const args = { project: OWN, openOnly: true, limit: 10 };
  const first = await h.call("list_tasks", args);
  if (!first.ok || typeof first.nextCursor !== "string") throw Error("expected a continuation cursor");
  expect(first).toMatchObject({ total: 44, count: 10, remainingCount: 34, omittedCount: 34,
    tasks: ids.slice(34).reverse().map(id => ({ id })) });
  const second = await h.call("list_tasks", { ...args, cursor: first.nextCursor });
  expect(second).toMatchObject({ ok: true, total: 44, count: 10, remainingCount: 24, omittedCount: 34,
    tasks: ids.slice(24, 34).reverse().map(id => ({ id })) });
});

for (const laterMatch of [false, true]) {
  test(`a 40-alias text query reaches the end of a scan-capped tail ${laterMatch ? "with a later match" : "of confirmed misses"}`, async () => {
    const h = await harness(); h.indexed();
    const aliases = Array.from({ length: 39 }, (_, index) => `filter-board-${index}`);
    saveTasks(Array.from({ length: 257 }, (_, index): BoardTask => ({
      id: `tail_${String(index).padStart(3, "0")}`, project: index < aliases.length ? aliases[index]! : OWN,
      text: index === 256 || index === 0 && laterMatch ? "target" : "noise", status: "blocked", placement: "unplaced",
      assignments: [], createdAt: AT, updatedAt: AT,
    })));
    expect(persistProjectAliases(aliases.map(source => ({ source, target: OWN, displayName: "Example Board" })))).toBe(true);

    const args = { project: OWN, query: "target", status: "blocked", limit: 1 };
    const first = await h.call("list_tasks", args);
    if (!first.ok || typeof first.nextCursor !== "string") throw Error("expected a continuation cursor");
    expect(first).toMatchObject({ count: 1, tasks: [{ id: "tail_256" }], hasMore: true });
    const second = await h.call("list_tasks", { ...args, cursor: first.nextCursor });
    expect(second).toMatchObject({ ok: true, cursorReset: false, remainingCount: 0, hasMore: false, nextCursor: null,
      tasks: laterMatch ? [{ id: "tail_000" }] : [], omissions: ["total", "omittedCount"] });
    if (!laterMatch) expect(second).not.toHaveProperty("partial");
    expect(second).not.toHaveProperty("total");
  });
}

test("sparse filters advance across tied timestamps and skip terminal and foreign history", async () => {
  const h = await harness();
  h.indexed();
  const tasks = Array.from({ length: 2300 }, (_, index): BoardTask => ({
    id: `task_${String(index).padStart(4, "0")}`, project: index % 2 ? OWN : FOREIGN,
    text: index < 6 || index % 2 === 0 || index > 1100 ? "ГОЛКА" : "noise",
    status: index > 1100 ? "done" : "blocked", placement: "unplaced", assignments: [], createdAt: AT, updatedAt: AT,
  }));
  saveTasks(tasks);
  const db = new Database(h.domain.taskSelectionSource!()!.filename, { readonly: true });
  try {
    for (const scoped of [false, true]) for (const phase of ["head", "tied", "older"] as const) {
      const values = phase === "tied" ? [AT, "task_0777"] : phase === "older" ? [AT, ""] : [""];
      const plan = db.query<{ detail: string }, Array<string | number>>("EXPLAIN QUERY PLAN " + taskListSeekSql(scoped, phase))
        .all(...(scoped ? [OWN, "blocked"] : ["blocked"]), ...values, 257).map(row => row.detail);
      expect(plan).toEqual([expect.stringMatching(/^SEARCH state_rows USING (?:COVERING )?INDEX state_rows_task_list/)]);
    }
  } finally { db.close(); }
  const args = { openOnly: true, query: "голка", limit: 2 };
  const first = await h.call("list_tasks", args);
  if (!first.ok) throw Error(first.error);
  const firstCursor = first.nextCursor;
  expect(typeof firstCursor).toBe("string");
  expect(first).toMatchObject({ ok: true, tasks: [], hasMore: true, cursorReset: false });
  const second = await h.call("list_tasks", { ...args, cursor: firstCursor });
  if (!second.ok) throw Error(second.error);
  const secondCursor = second.nextCursor;
  expect(typeof secondCursor).toBe("string");
  expect(secondCursor).not.toBe(firstCursor);
  expect(second).toMatchObject({ ok: true, tasks: [], hasMore: true, cursorReset: false });
  const third = await h.call("list_tasks", { ...args, cursor: secondCursor });
  if (!third.ok) throw Error(third.error);
  const thirdCursor = third.nextCursor;
  expect(third).toMatchObject({ ok: true, tasks: [{ id: "task_0005" }, { id: "task_0003" }], hasMore: true, remainingCount: 1,
    cursorReset: false, partial: true, omissions: ["total", "omittedCount"] });
  const fourth = await h.call("list_tasks", { ...args, cursor: thirdCursor });
  expect(fourth).toMatchObject({ ok: true, tasks: [{ id: "task_0001" }], hasMore: false, nextCursor: null, remainingCount: 0 });
  expect(fourth).not.toHaveProperty("total");
});

test("a missing board index defers the page and leaves explicit ID reads available", async () => {
  const h = await harness();
  h.indexed();
  const source = h.domain.taskSelectionSource!()!;
  const db = new Database(source.filename);
  try {
    db.exec(`DROP INDEX ${taskListIndex.project}`);
    expect(await h.call("list_tasks", { limit: 1 })).toMatchObject({ ok: true, tasks: [], hasMore: null,
      omissions: ["taskPage", "total", "remainingCount", "omittedCount"], retryHint: "Retry the same filters without a cursor after the task index is available." });
    expect(await h.call("list_tasks", { ids: ["task_0", "task_1"] })).toMatchObject({ ok: true, total: 1,
      tasks: [{ id: "task_0", project: OWN }], nextCursor: null, remainingCount: 0 });
  } finally {
    for (const sql of taskListIndexes) db.exec(sql);
    db.close();
  }
});

for (const tool of TOOLS) {
  test(`${tool}: SDK key/name/folder/alias and direct reads select identical own rows`, async () => {
    const h = await harness();
    const schema = (await h.client.listTools()).tools.find(row => row.name === tool)!;
    expect(schema.inputSchema.properties?.project).toMatchObject({ type: "string" });
    expect(schema.inputSchema.required ?? []).not.toContain("project");
    for (const mode of ["manager", "agent", "gateway"] as const) {
      h.mode(mode);
      const expected = await h.call(tool, { project: OWN });
      expect(expected).toMatchObject({ ok: true, total: 1 });
      for (const project of ["  eXaMpLe BoArD ", "wIDGETSrEPO", h.folder, "legacy-board", OWN.toUpperCase()]) {
        expect(await h.call(tool, { project })).toEqual(expected);
      }
      const direct = await viewerReadTools(h.domain)[tool]({ project: "Example Board", full: true });
      expect(direct.total).toBe(1);
    }
    h.mode("manager");
    expect(await h.call(tool)).toMatchObject({ ok: true, total: 1 });
    expect(await h.call(tool, { project: "  " })).toMatchObject({ ok: true, total: 1 });
    h.mode("agent"); h.seat(null);
    expect(await h.call(tool)).toMatchObject({ ok: true, total: 2 });
    // Prove the foreign canary is populated and reachable under existing worker policy.
    expect(JSON.stringify(await h.call(tool, { project: FOREIGN }))).toContain("FOREIGN_PAYLOAD_CANARY");
  });

  for (const scenario of ["unknown", "ambiguous", "collision", "foreign", "missing-designation"] as const) {
    test(`${tool}: keyed and unkeyed ${scenario} refusal before row access`, async () => {
      const h = await harness();
      let project = OWN, code = "project_scope_refused";
      if (scenario === "unknown") { project = "Missing Board"; code = "unknown_project"; }
      if (scenario === "foreign") { project = FOREIGN; code = "cross_project_refused"; }
      if (scenario === "ambiguous") {
        expect(persistProjectAliases([{ source: "ambiguous-old", target: FOREIGN, displayName: "Example Board" }])).toBe(true);
        h.domain.authorizedSeats = () => [{ conversationId: CALLER, project: OWN, path: null }, { conversationId: "conversation_other", project: FOREIGN, path: null }];
        project = "Example Board"; code = "ambiguous_project";
      }
      if (scenario === "collision") {
        expect(persistProjectAliases([{ source: "ambiguous-old", target: FOREIGN, displayName: OWN }])).toBe(true);
        h.domain.authorizedSeats = () => []; code = "ambiguous_project";
      }
      if (scenario === "missing-designation") h.seat(null);
      for (const keyed of [false, true]) refused(await h.call(tool, { project, ...(keyed ? { clientRequestId: "refused" } : {}) }), code);
      expect(h.rowReads()).toBe(0);
    });
  }

  test(`${tool}: ordinary reader refuses unknown input instead of an empty success`, async () => {
    const h = await harness(); h.mode("agent"); h.seat(null);
    refused(await h.call(tool, { project: "Missing Board" }), "unknown_project");
    expect(h.rowReads()).toBe(0);
  });

  test(`${tool}: retained evidence resolves without a catalog and unavailable directory refuses`, async () => {
    const h = await harness(); h.domain.lastCompletedCatalog = () => null;
    expect(await h.call(tool, { project: "Example Board" })).toMatchObject({ ok: true, total: 1 });
    h.domain.lastCompletedCatalog = () => { throw new Error("catalog unavailable"); };
    expect(await h.call(tool, { project: "Example Board" })).toMatchObject({ ok: false, retryable: true });
  });

  test(`${tool}: canonical replay rechecks designation, keeps past success and UNKNOWN bytes across reopen`, async () => {
    const h = await harness();
    const args = { project: OWN, full: true, clientRequestId: "same-read" };
    const digest = requestDigest(tool, args);
    const legacy = `${tool}:same-read`, unknown = `${tool}:unknown-read`;
    h.receipts.claim(legacy, digest, "bounded");
    h.receipts.complete(legacy, digest, { ok: true, toolName: tool, clientRequestId: "same-read", replayed: false, canary: "OLD_PAYLOAD_CANARY" }, "bounded");
    h.receipts.claim(unknown, requestDigest(tool, { ...args, clientRequestId: "unknown-read" }), "bounded");
    const db = new Database(h.filename);
    const bytes = () => JSON.stringify(db.query("SELECT * FROM mcp_receipts WHERE receipt_key IN (?, ?) ORDER BY receipt_key").all(legacy, unknown));
    const before = bytes();
    try {
      expect(await h.call(tool, args)).toMatchObject({ ok: true, total: 1, replayed: false });
      expect(await h.call(tool, { ...args, project: "Example Board" })).toMatchObject({ ok: true, total: 1, replayed: true });
      expect(await h.call(tool, { ...args, limit: 1 })).toMatchObject({ ok: false, code: "idempotency_conflict" });
      h.seat(FOREIGN);
      for (let reopen = 0; reopen < 2; reopen++) {
        for (const clientRequestId of ["same-read", "unknown-read"]) refused(await h.call(tool, { ...args, clientRequestId }), "cross_project_refused");
        expect(bytes()).toBe(before); h.reopen();
      }
      h.seat(OWN); expect(await h.call(tool, args)).toMatchObject({ ok: true, total: 1, replayed: true });
      expect(bytes()).toBe(before);
    } finally { db.close(); }
  });

  test(`${tool}: caller assertions and forged hints cannot widen the selected board`, async () => {
    const h = await harness();
    refused(await h.call(tool, { project: FOREIGN, conversationId: "conversation_foreign", workspaceId: W2, generation: "foreign", caller: { kind: "root" } }), "cross_project_refused");
    expect(await h.client.callTool({ name: tool, arguments: { project: OWN, nativeCallerProof: "invalid" } })).toMatchObject({ isError: true });
    expect(await h.service().callTool(tool, { project: OWN, nativeCallerProof: "invalid" })).toMatchObject({ ok: false, code: "invalid_request" });
    let checked = 0;
    const result = await h.service().callTool(tool, { project: OWN }, { assertCaller() { checked++; throw new McpToolRefusal("caller replaced", { code: "caller_changed", retryable: false }); } });
    refused(result, "caller_changed"); expect(checked).toBeGreaterThan(0); expect(h.rowReads()).toBe(0);
  });

  for (const change of ["caller", "generation", "designation", "alias", "unchanged"] as const) test(`${tool}: final SDK await checks ${change} on keyed, replayed and fresh responses`, async () => {
    const h = await harness();
    const original = structuredClone(h.reader.generations);
    const mutate = () => {
      if (change === "caller") h.caller("conversation_replacement");
      if (change === "generation") h.reader.generations[0]!.id = "replacement";
      if (change === "designation") h.seat(null);
      if (change === "alias") projectAliasStore.mutate(path.join(process.env.LLV_STATE_DIR!, "project-aliases.json"), current => ({ next: { ...current, aliases: { ...current.aliases, "legacy-board": FOREIGN } }, result: undefined }));
    };
    for (const form of ["fresh", "keyed", "replayed"] as const) {
      const args = { project: "legacy-board", ...(form !== "fresh" ? { clientRequestId: form } : {}) };
      if (form === "replayed") expect(await h.call(tool, args)).toMatchObject({ ok: true });
      h.atSdkReturn(mutate);
      const result = await h.call(tool, args);
      if (change === "unchanged") expect(result).toMatchObject({ ok: true, total: 1 });
      else { expect(result.ok).toBe(false); expect(result).not.toHaveProperty(tool === "list_tasks" ? "tasks" : "pipelines"); }
      h.atSdkReturn(() => {}); h.caller(CALLER); h.seat(OWN); h.reader.generations = structuredClone(original);
      projectAliasStore.mutate(path.join(process.env.LLV_STATE_DIR!, "project-aliases.json"), current => ({ next: { ...current, aliases: { ...current.aliases, "legacy-board": OWN } }, result: undefined }));
    }
  });

  test(`${tool}: workspace resolution, hidden candidates and final membership/project/principal changes`, async () => {
    const h = await harness(true);
    for (const project of [OWN, "Example Board", "WidgetsRepo", h.folder, "legacy-board", ""]) expect(await h.call(tool, { project })).toMatchObject({ ok: true, total: 1 });
    refused(await h.call(tool, { project: FOREIGN }), "workspace_forbidden");
    const unknown = await h.call(tool, { project: "Foreign Canary Boar" });
    refused(unknown, "unknown_project"); expect(JSON.stringify(unknown)).not.toContain("Foreign Canary Board"); expect(JSON.stringify(unknown)).not.toContain(FOREIGN);
    persistProjectAliases([{ source: "collision", target: FOREIGN, displayName: "Example Board" }]);
    h.domain.authorizedSeats = () => [];
    const ambiguous = await h.call(tool, { project: "Example Board" }); refused(ambiguous, "workspace_forbidden");
    expect(JSON.stringify(ambiguous)).not.toContain(FOREIGN);
    persistProjectAliases([{ source: "collision", target: FOREIGN, displayName: "Foreign Canary Board" }]);
    for (const change of ["project", "principal", "membership"] as const) {
      h.atSdkReturn(() => {
        if (change === "project") h.reader.projectOwnership = { project: FOREIGN, source: "operator", setAt: AT, operationId: "fixture-project" };
        if (change === "principal") h.reader.generations[0]!.launchProfile.workspace = { memberId: "m_reader", workspaceId: W2 };
        if (change === "membership") h.moveWorkspace();
      });
      refused(await h.call(tool, { project: OWN }), "workspace_forbidden");
      h.atSdkReturn(() => {}); h.reader.projectOwnership = { project: OWN, source: "operator", setAt: AT, operationId: "fixture-project" };
      h.reader.generations[0]!.launchProfile.workspace = { memberId: "m_reader", workspaceId: W1 };
    }
  });
}

test("pipeline async page yield refuses a designation switch and preserves unchanged pagination", async () => {
  const h = await harness(); h.many();
  const first = await h.call("list_pipelines", { project: OWN, limit: 1 });
  expect(first).toMatchObject({ ok: true, total: 251, hasMore: true });
  if (!first.ok) throw new Error(first.error);
  expect(await h.call("list_pipelines", { project: OWN, limit: 1, cursor: first.nextCursor })).toMatchObject({ ok: true, total: 251 });
  h.onRows(() => { queueMicrotask(() => h.seat(FOREIGN)); });
  refused(await h.call("list_pipelines", { project: OWN, limit: 1 }), "cross_project_refused");
});

function barrier() {
  let entered!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  return { reached, release, async wait() { entered(); await held; } };
}

function setBoardAliases(aliases: Record<string, string>) {
  projectAliasStore.mutate(path.join(process.env.LLV_STATE_DIR!, "project-aliases.json"), current => ({
    next: { ...current, aliases: { ...current.aliases, ...aliases } }, result: undefined,
  }));
}

const SHORT_ALIAS_SOURCE = "repo-33333333333333333333333333333333";
function setBoardDisplayNames(displayNames: Record<string, string>) {
  projectAliasStore.mutate(path.join(process.env.LLV_STATE_DIR!, "project-aliases.json"), current => ({
    next: { ...current, displayNames: { ...current.displayNames, ...displayNames } }, result: undefined,
  }));
}

for (const tool of TOOLS) for (const workspace of [false, true]) {
  test(`${tool}: alias-chain proof allows unrelated alias changes workspace=${workspace}`, async () => {
    const h = await harness(workspace);
    setBoardAliases({ "outer-alias": "middle-alias", "middle-alias": OWN });
    h.atSdkReturn(() => setBoardAliases({ "unrelated-alias": FOREIGN }));
    expect(await h.call(tool, { project: "outer-alias" })).toMatchObject({ ok: true, total: 1 });
  });
  for (const spelling of ["outer-alias", "legacy_board", "repo-33333333", "Historic Board"]) {
    for (const form of ["fresh", "keyed", "replay"] as const) {
      for (const change of ["unchanged", "redirect", "revoke", "rewire"] as const) {
        test(`${tool}: alias-chain SDK return ${spelling} ${form} ${change} workspace=${workspace}`, async () => {
          const h = await harness(workspace);
          setBoardAliases({ "outer-alias": "middle-alias", "middle-alias": OWN, "legacy-board": "middle-alias",
            [SHORT_ALIAS_SOURCE]: "middle-alias", "other-middle": OWN });
          setBoardDisplayNames({ [SHORT_ALIAS_SOURCE]: "Historic Board" });
          const args = { project: spelling, ...(form === "fresh" ? {} : { clientRequestId: `chain-${form}` }) };
          if (form === "replay") expect(await h.call(tool, args)).toMatchObject({ ok: true, total: 1 });
          const db = new Database(h.filename);
          try {
            const receiptBytes = () => JSON.stringify(db.query("SELECT * FROM mcp_receipts ORDER BY receipt_key").all());
            const before = receiptBytes(), reads = h.rowReads();
            h.atSdkReturn(() => {
              if (change === "redirect") setBoardAliases({ "middle-alias": FOREIGN });
              if (change === "rewire") setBoardAliases({ "middle-alias": "other-middle" });
              if (change === "revoke") projectAliasStore.mutate(path.join(process.env.LLV_STATE_DIR!, "project-aliases.json"), current => {
                const aliases = { ...current.aliases }; delete aliases["middle-alias"];
                return { next: { ...current, aliases }, result: undefined };
              });
            });
            const result = await h.call(tool, args);
            if (change === "unchanged") expect(result).toMatchObject({ ok: true, total: 1, replayed: form === "replay" });
            else {
              refused(result, workspace ? "workspace_forbidden" : "project_scope_refused");
              expect(h.wire()).not.toContain("Own task"); expect(h.wire()).not.toContain("Own lane");
            }
            if (form === "replay") { expect(receiptBytes()).toBe(before); expect(h.rowReads()).toBe(reads); }
            h.atSdkReturn(() => {});
            setBoardAliases({ "middle-alias": OWN });
            h.reopen();
            expect(await h.call(tool, args)).toMatchObject({ ok: true, total: 1, replayed: form !== "fresh" });
          } finally { db.close(); }
        });
      }
    }
  }
}

test("a fresh production SDK reader resolves and reads an archive-only project by exact key", async () => {
  const lane = buildPipeline({ id: "archive-only-lane", project: OWN, task: "Archived board lane", repoDir: root,
    stages: [], state: "draft", srcPath: null, srcConversationId: null, now: AT });
  lane.state = "closed";
  lane.closedAt = AT;
  savePipelines([lane]);
  expect(await archiveSettledPipelines(Date.parse(AT) + 4 * 24 * 60 * 60 * 1000)).toBe(1);
  expect(loadArchivedPipelines().map(row => row.id)).toEqual([lane.id]);
  const child = String.raw`
    import path from "node:path";
    import { Client } from "@modelcontextprotocol/sdk/client/index.js";
    import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
    import { productionDomainDependencies, viewerMcpBindings } from "./src/lib/mcp/bindings.ts";
    import { createMcpToolService, createViewerMcpServer, SqliteMcpReceiptStore } from "./src/lib/mcp/server.ts";
    const own = ${JSON.stringify(OWN)}, foreign = ${JSON.stringify(FOREIGN)}, laneId = ${JSON.stringify(lane.id)};
    const conversationId = "conversation_archive_reader";
    let manager = false;
    let authorizedProject = null;
    const domain = { ...productionDomainDependencies,
      callerAttribution: () => manager
        ? ({ kind: "manager", conversationId, role: "orchestrator" })
        : ({ kind: "unidentified", conversationId: null, role: null }),
      attentionAuthority: undefined,
      authorizedSeats: () => authorizedProject ? [{ conversationId, path: null, project: authorizedProject }] : [],
      callerProject: () => null,
      registrySnapshot: () => null, workspaceConversation: () => null,
      lastCompletedCatalog: () => ({ files: [], projectCatalog: [
        { project: foreign, displayName: "Shared Archive Board", smt: 1, conversations: 1 },
        { project: "repo-33333333333333333333333333333333", displayName: "Shared Archive Board", smt: 1, conversations: 1 },
      ] }),
    };
    const bindings = viewerMcpBindings(undefined, {
      post: async () => { throw new Error("unexpected control write"); },
      get: async () => { throw new Error("unexpected control read"); },
    }, domain);
    const receipts = new SqliteMcpReceiptStore(path.join(process.env.LLV_STATE_DIR, "sdk-receipts.sqlite"));
    const service = createMcpToolService(bindings, receipts);
    const server = createViewerMcpServer({ callTool: (...args) => service.callTool(...args) });
    const client = new Client({ name: "archive-board-reader", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const read = async (project, filters = {}) => {
      const result = await client.callTool({ name: "list_pipelines", arguments: {
        project, limit: 1, full: true, ...filters,
      } });
      return result.structuredContent ?? result.content;
    };
    const outcomes = {
      own: await read(own, { includeClosed: true }),
      byId: await read(own, { ids: [laneId] }),
      byIdWithoutClosed: await read(own, { ids: [laneId], includeClosed: false }),
      active: await read(own),
    };
    manager = true; authorizedProject = own;
    outcomes.foreign = await read(foreign, { includeClosed: true });
    manager = false; authorizedProject = null;
    outcomes.unknown = await read("Unknown Archive Board");
    outcomes.ambiguous = await read("Shared Archive Board");
    await client.close(); await server.close(); receipts.close();
    process.stdout.write(JSON.stringify(outcomes));
  `;
  const home = path.join(root, "child-home"), config = path.join(root, "child-config"), tmp = path.join(root, "child-tmp");
  for (const dir of [home, config, tmp]) fs.mkdirSync(dir, { recursive: true });
  const run = Bun.spawnSync(["bun", "-e", child], { cwd: process.cwd(), timeout: 30_000,
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: config, TMPDIR: tmp, LLV_STATE_DIR: path.join(root, "state"), NODE_ENV: "test" },
    stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
  const outcomes = JSON.parse(new TextDecoder().decode(run.stdout)) as Record<string, unknown>;
  expect(outcomes.byId).toMatchObject({ ok: true, total: 1, pipelines: [{ id: lane.id }] });
  expect(outcomes.byIdWithoutClosed).toMatchObject({ ok: true, total: 0, pipelines: [] });
  expect(outcomes.active).toMatchObject({ ok: true, total: 0, count: 0, hasMore: false, nextCursor: null, pipelines: [] });
  expect(outcomes.own).toMatchObject({ ok: true, total: 1, count: 1, remainingCount: 0, hasMore: false, nextCursor: null,
    cursorReset: false, pipelines: [{ id: lane.id, project: OWN, state: "closed" }] });
  expect(outcomes.foreign).toMatchObject({ ok: false, code: "cross_project_refused", retryable: false });
  expect(outcomes.unknown).toMatchObject({ ok: false, code: "unknown_project", retryable: false });
  expect(outcomes.ambiguous).toMatchObject({ ok: false, code: "ambiguous_project", retryable: false });
});

test("workspace checks resolve archived pipeline IDs and retain project isolation", async () => {
  const h = await harness(true);
  h.indexed();
  const lanes = [OWN, FOREIGN].map((project, index) => {
    const lane = buildPipeline({ id: `workspace-archive-${index}`, project, task: "Retained lane",
      repoDir: h.folder, stages: [], state: "draft", srcPath: null, srcConversationId: null, now: AT });
    return { ...lane, state: "closed" as const, closedAt: AT };
  });
  const [own, foreign] = lanes;
  savePipelines(lanes);
  expect(await archiveSettledPipelines(Date.parse(AT) + 4 * 24 * 60 * 60_000)).toBe(2);
  expect(await h.service().callTool("get_pipeline", { pipelineId: own!.id })).toMatchObject({ ok: true, pipelineId: own!.id, state: "closed" });
  expect(await h.service().callTool("pipeline_action", { pipelineId: own!.id, action: "close", clientRequestId: "workspace-own-close" }))
    .toMatchObject({ ok: false, code: "PIPELINE_ARCHIVED", retryable: false });
  expect(await h.service().callTool("pipeline_action", { pipelineId: own!.id, action: "dismiss", clientRequestId: "workspace-own-dismiss" }))
    .toMatchObject({ ok: true, dismissal: { alreadyClear: true } });
  expect(await h.service().callTool("pipeline_action", { pipelineId: foreign!.id, action: "close", clientRequestId: "workspace-foreign-close" }))
    .toMatchObject({ ok: false, code: "workspace_forbidden", retryable: false });
});

test("list_pipelines pages through active and archived lanes with one order and byte budget", async () => {
  const h = await harness(); h.indexed();
  const lane = (id: string, now: string, project = OWN, task = `Lane ${id}`) => buildPipeline({ id, project, task, repoDir: h.folder,
    stages: [{ id: "build", kind: "run", prompt: "Build", next: null,
      effectiveRole: { roleId: null, engine: "codex", model: "gpt-6.1-sol", effort: "high", access: "read-write", promptScaffold: null } }],
    state: "draft", srcPath: null, srcConversationId: null, now, spec: "é".repeat(6500) });
  const newer = lane("z-newer", "2026-11-05T12:00:00.000Z");
  const older = lane("older", "2026-11-02T12:00:00.000Z");
  const archived = lane("a-archived", newer.createdAt, "archived-board", "Archived lane PR #2800");
  const foreign = lane("foreign-archive", AT, FOREIGN, "Foreign archive PR #2800");
  for (const record of [archived, foreign]) {
    record.state = "completed";
    record.closedAt = AT;
    record.cursor = null;
  }
  savePipelines([older, foreign, archived, newer]);
  const archiveAt = Date.parse(AT) + 4 * 24 * 60 * 60 * 1000;
  expect(await archiveSettledPipelines(archiveAt)).toBe(2);
  expect(loadArchivedPipelines().map(row => row.id).sort()).toEqual([archived.id, foreign.id].sort());
  expect(persistProjectAliases([{ source: archived.project, target: OWN, displayName: "Example Board" }])).toBe(true);

  const filters = { project: archived.project, includeClosed: true };
  const first = await h.call("list_pipelines", { ...filters, full: false, limit: 2 });
  expect(first).toMatchObject({ ok: true, total: 3, count: 2, remainingCount: 1, hasMore: true,
    cursorReset: false, pipelines: [{ id: newer.id }, { id: archived.id, state: "completed" }] });
  if (!first.ok) throw new Error(first.error);
  expect(typeof first.nextCursor).toBe("string");
  expect(await h.call("list_pipelines", { ...filters, full: false, limit: 2, cursor: first.nextCursor })).toMatchObject({
    ok: true, total: 3, count: 1, remainingCount: 0, hasMore: false, nextCursor: null, cursorReset: false, pipelines: [{ id: older.id }],
  });
  expect(await h.call("list_pipelines", { project: OWN, full: false, limit: 2, cursor: first.nextCursor })).toMatchObject({
    ok: true, total: 2, count: 2, hasMore: false, nextCursor: null, cursorReset: true,
    pipelines: [{ id: newer.id }, { id: older.id }],
  });
  expect(await h.call("list_pipelines", { ...filters, full: false, query: "PR 2800" })).toMatchObject({
    ok: true, total: 1, count: 1, hasMore: false, nextCursor: null, pipelines: [{ id: archived.id }],
  });

  let cursor: unknown;
  for (const [index, record] of [newer, archived, older].entries()) {
    const page = await h.call("list_pipelines", { ...filters, limit: 3, cursor });
    const remainingCount = 2 - index;
    expect(page).toMatchObject({ ok: true, total: 3, count: 1, remainingCount, hasMore: remainingCount > 0,
      cursorReset: false, pipelines: [{ id: record.id, spec: record.spec }] });
    if (!page.ok) throw new Error(page.error);
    if (remainingCount) expect(typeof page.nextCursor).toBe("string");
    else expect(page.nextCursor).toBeNull();
    expect(Buffer.byteLength(JSON.stringify(page.pipelines))).toBeLessThanOrEqual(LIST_ANSWER_BYTES);
    cursor = page.nextCursor;
  }

  newer.state = "closed";
  newer.closedAt = AT;
  newer.cursor = null;
  savePipelines([older, newer]);
  expect(await archiveSettledPipelines(archiveAt)).toBe(1);
  expect(await h.call("list_pipelines", { ...filters, full: false, limit: 3 })).toMatchObject({
    ok: true, total: 3, count: 3, hasMore: false, nextCursor: null,
    pipelines: [{ id: newer.id, state: "closed" }, { id: archived.id }, { id: older.id }],
  });
  expect(await h.call("list_pipelines", { project: OWN, full: false })).toMatchObject({
    ok: true, total: 1, count: 1, hasMore: false, nextCursor: null, pipelines: [{ id: older.id }],
  });
});

function activeBoardLane(repoDir: string, input: {
  id: string; project: string; offset: number; task?: string; taskIds?: string[];
}) {
  const { offset, task = `Lane ${input.id}`, ...fields } = input;
  const record = buildPipeline({ ...fields, task, repoDir,
    stages: [{ id: "build", kind: "run", prompt: "Build", next: null,
      effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } }],
    srcPath: null, srcConversationId: null, now: new Date(Date.parse(AT) + offset * 1000).toISOString() });
  record.state = "running";
  return record;
}

test.each([
  { view: "another project's open lanes", args: { project: FOREIGN, state: "open" }, ids: ["lane-paused", "lane-running"] },
  { view: "another project's explicit states", args: { project: FOREIGN, state: ["running", "paused"] }, ids: ["lane-paused", "lane-running"] },
  { view: "another project without a state filter", args: { project: FOREIGN }, ids: ["lane-completed", "lane-paused", "lane-running"] },
  { view: "an unscoped read", args: { state: "open" }, ids: ["lane-paused", "lane-running", "lane-own"] },
])("list_pipelines hot projection covers $view after a scoped read", async ({ args, ids }) => {
  const h = await harness(); h.indexed();
  const lane = (id: string, project: string, state: "running" | "paused" | "completed", offset: number) => {
    const record = activeBoardLane(h.folder, { id, project, offset });
    record.state = state;
    if (state === "completed") {
      record.closedAt = record.createdAt;
      record.cursor = null;
    }
    return record;
  };
  savePipelines([
    lane("lane-own", OWN, "running", 0),
    lane("lane-completed", FOREIGN, "completed", 3),
    lane("lane-paused", "foreign-old", "paused", 2),
    lane("lane-running", FOREIGN, "running", 1),
  ]);
  h.mode("agent"); h.seat(null);
  const source = h.domain.pipelineSelectionSource!()!;
  const index = boardSelection(source.filename, "pipelines");
  const ownArgs = { project: OWN, state: "open", full: false };
  const own = await h.call("list_pipelines", ownArgs);
  expect(own).toMatchObject({ ok: true, count: 1, total: 1, pipelines: [{ id: "lane-own" }] });

  const { rebuilds, metadataRows } = index.work;
  expect(rebuilds).toBe(1);
  expect(await h.call("list_pipelines", ownArgs)).toEqual(own);
  expect(index.work).toMatchObject({ rebuilds, metadataRows });

  const expected = {
    ok: true, total: ids.length, count: ids.length, hasMore: false, nextCursor: null,
    pipelines: ids.map(id => ({ id })),
  };
  expect(await h.call("list_pipelines", { ...args, full: false })).toMatchObject(expected);
  if (args.project) {
    expect(await h.call("list_pipelines", { ...args, project: "foreign-old", full: false })).toMatchObject(expected);
  }
  expect(index.work).toMatchObject({ rebuilds, metadataRows });
});

test.each(["bootstrap", "journal replay"] as const)(
  "list_pipelines keeps project lanes readable when another retained row has malformed taskIds during %s",
  async phase => {
    const h = await harness();
    const own = activeBoardLane(h.folder, { id: "healthy-own", project: OWN, offset: 0 });
    const foreign = activeBoardLane(h.folder, { id: "foreign-retained", project: FOREIGN, offset: 1, taskIds: ["task_1"] });
    const healthy = activeBoardLane(h.folder, { id: "foreign-healthy", project: FOREIGN, offset: 2, taskIds: ["task_1"] });
    const malformed = { ...foreign, taskIds: {} };
    if (phase === "bootstrap") {
      fs.writeFileSync(path.join(root, "state", "pipelines.json"), JSON.stringify({
        schemaVersion: PIPELINES_SCHEMA_VERSION, pipelines: [own, malformed, healthy],
      }));
    } else {
      savePipelines([own, foreign, healthy]);
    }

    h.mode("agent"); h.seat(null);
    h.domain.pipelineSelectionSource = productionDomainDependencies.pipelineSelectionSource;
    const source = h.domain.pipelineSelectionSource!()!;
    const index = boardSelection(source.filename, "pipelines");
    const filters = { state: "open", full: false };
    if (phase === "journal replay") {
      expect(await h.call("list_pipelines", filters)).toMatchObject({ ok: true, total: 3, count: 3 });
      expect(index.links("task_1")).toEqual([healthy.id, foreign.id]);
      const writer = new Database(source.filename);
      try {
        // Model a retained upsert, including the row and journal revisions.
        writer.transaction(() => {
          const revision = writer.query<{ revision: number }, []>(
            "SELECT revision FROM state_collections WHERE collection='pipelines'",
          ).get()!.revision + 1;
          writer.query("UPDATE state_rows SET value_json=?,row_revision=? WHERE collection='pipelines' AND row_key=?")
            .run(JSON.stringify(malformed), revision, malformed.id);
          writer.query("UPDATE state_collections SET revision=? WHERE collection='pipelines'").run(revision);
          writer.query("INSERT INTO state_changes(collection,revision,row_key,operation) VALUES ('pipelines',?,?, 'upsert')")
            .run(revision, malformed.id);
        })();
      } finally { writer.close(); }
    }

    expect(await h.call("list_pipelines", { ...filters, project: OWN }))
      .toMatchObject({ ok: true, total: 1, count: 1, hasMore: false, pipelines: [{ id: own.id }] });
    expect(index.work).toMatchObject({ rebuilds: 1, metadataRows: phase === "bootstrap" ? 3 : 4 });
    expect(await h.call("list_pipelines", { ...filters, project: FOREIGN }))
      .toMatchObject({ ok: true, total: 1, count: 1, hasMore: false, pipelines: [{ id: healthy.id }] });
    expect(index.links("task_1")).toEqual([healthy.id]);
  },
);

/** Model a retained upsert of one pipeline row, with its row and
 * journal revisions, the way an older writer left it on disk. */
function writeRetainedRow<T extends { id: string }>(filename: string, record: T, collection: "pipelines" | "pipelines_archive" = "pipelines") {
  const writer = new Database(filename);
  try {
    writer.transaction(() => {
      const revision = writer.query<{ revision: number }, [string]>(
        "SELECT revision FROM state_collections WHERE collection=?",
      ).get(collection)!.revision + 1;
      const order = writer.query<{ next: number }, [string]>(
        "SELECT COALESCE(MAX(row_order),-1)+1 AS next FROM state_rows WHERE collection=?",
      ).get(collection)!.next;
      writer.query(`INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active)
        VALUES (?,?,?,?,?,0) ON CONFLICT(collection,row_key) DO UPDATE SET value_json=excluded.value_json,row_revision=excluded.row_revision`)
        .run(collection, record.id, JSON.stringify(record), order, revision);
      writer.query("UPDATE state_collections SET revision=? WHERE collection=?").run(revision, collection);
      writer.query("INSERT INTO state_changes(collection,revision,row_key,operation) VALUES (?,?,?,'upsert')")
        .run(collection, revision, record.id);
    })();
  } finally { writer.close(); }
}

function waitingLane(folder: string, id: string, offset = 0, task?: string) {
  return { ...activeBoardLane(folder, { id, project: OWN, offset, task }), state: "needs_decision" as const };
}

test("an unreadable newer archive row consumes neither a page slot nor the open total", async () => {
  const h = await harness(); h.indexed();
  savePipelines([waitingLane(h.folder, "healthy")]);
  const source = h.domain.pipelineSelectionSource!(true)!;
  writeRetainedRow(source.filename, { ...waitingLane(h.folder, "broken", 1), runs: [] }, "pipelines_archive");
  expect(source.read("broken")).toBeNull();
  await readHistoryProjection(() => {}, { filename: source.filename });
  expect(await h.call("list_pipelines", { project: OWN, state: "open", limit: 1 }))
    .toMatchObject({ ok: true, total: 1, count: 1, remainingCount: 0, hasMore: false, nextCursor: null,
      pipelines: [{ id: "healthy" }] });
});

test.each(["bootstrap", "journal replay"])("a closed hot copy with a cursor leaves the archived decision visible during %s", async phase => {
  const h = await harness(); h.indexed();
  savePipelines([]);
  const source = h.domain.pipelineSelectionSource!(true)!;
  const lane = waitingLane(h.folder, "waiting");
  writeRetainedRow(source.filename, lane, "pipelines_archive");
  const list = (state: string) => h.call("list_pipelines", { project: OWN, state });
  const expected = { ok: true, total: 1, pipelines: [{ id: lane.id, state: lane.state }] };
  if (phase === "journal replay") expect(await list("open")).toMatchObject(expected);
  writeRetainedRow(source.filename, { ...lane, state: "closed", closedAt: AT });
  expect(source.read(lane.id)?.state).toBe(lane.state);
  for (const state of ["open", lane.state]) expect(await list(state)).toMatchObject(expected);
  expect(boardSelection(source.filename, "pipelines").work.rebuilds).toBe(1);
});

test("empty titles are readable in both stores for open and needs_decision", async () => {
  const h = await harness(); h.indexed();
  savePipelines([waitingLane(h.folder, "hot", 1, "")]);
  const source = h.domain.pipelineSelectionSource!(true)!;
  writeRetainedRow(source.filename, waitingLane(h.folder, "archived", 0, ""), "pipelines_archive");
  for (const state of ["open", "needs_decision"]) {
    expect(await h.call("list_pipelines", { project: OWN, state }))
      .toMatchObject({ ok: true, total: 2, pipelines: [{ id: "hot" }, { id: "archived" }] });
  }
});

test("PR matching follows the archived decision until a readable hot copy replaces it", async () => {
  const h = await harness(); h.indexed();
  savePipelines([]);
  const source = h.domain.pipelineSelectionSource!(true)!;
  const lane = waitingLane(h.folder, "waiting", 0, "Lane PR #2800");
  writeRetainedRow(source.filename, lane, "pipelines_archive");
  const replacement = waitingLane(h.folder, lane.id, 0, "Lane PR #2801");
  writeRetainedRow(source.filename, { ...replacement, taskIds: ["task_0", "task_0"] });
  const list = (query: string) => h.call("list_pipelines", { project: OWN, state: "open", query });
  const match = { ok: true, total: 1, pipelines: [{ id: lane.id }] };
  const empty = { ok: true, total: 0, pipelines: [] };
  expect(await list("PR 2800")).toMatchObject(match);
  expect(await list("PR 2801")).toMatchObject(empty);
  writeRetainedRow(source.filename, replacement);
  expect(await list("PR 2800")).toMatchObject(empty);
  expect(await list("PR 2801")).toMatchObject(match);
});

test("open lists, seat waiting rows and maintenance agree on one unchanged hot and archive snapshot", async () => {
  const h = await harness(); h.indexed();
  const lane = (id: string, project = OWN) => ({
    ...activeBoardLane(h.folder, { id, project, offset: -86400 }), state: "needs_decision" as const,
  });
  savePipelines([lane("hot"), { ...lane("hidden"), hiddenAt: AT }]);
  const source = h.domain.pipelineSelectionSource!(true)!;
  for (const row of [lane("archived"), lane("other", FOREIGN), { ...lane("hidden-archive"), hiddenAt: AT },
    { ...lane("finished"), state: "completed", closedAt: AT, cursor: null }, { ...lane("closed"), state: "closed", closedAt: AT, cursor: null }]) {
    writeRetainedRow(source.filename, row, "pipelines_archive");
  }
  expect(source.read("archived")?.state).toBe("needs_decision");
  const now = Date.parse(AT);
  const pipelines = filterPipelinesForFileScan(loadPipelinesForProjection(), []);
  stampAttentionRoutes([], pipelines, now / 1000, {
    canonicalProject: key => key, seatFor: key => key === OWN ? CALLER : null,
    isSeatConversation: id => id === CALLER, escalation: () => null, formWaiting: () => false,
  });
  const workerAsks = seatAgendaAsks({ files: [], pipelines }, now / 1000, OWN);
  const { verdict } = seatTickDecision({ ...tickInput(), project: OWN, now, workerAsks });
  const { pipelines: readLanes } = defaultSeatTickSources();
  const triage = await triageStuckLanes(OWN, {
    sources: { now: () => now, pipelines: readLanes, tasks: () => [], liveness: async () => [] },
    exists: () => false, save: () => {}, closeLane: async () => { throw new Error("unexpected close"); },
  });
  const open = await h.call("list_pipelines", { project: OWN, state: "open", full: false });
  if (!open.ok) throw new Error(open.error);
  const expected = ["archived", "hot"];
  expect({
    listed: (open.pipelines as { id: string }[]).map(row => row.id).sort(), total: open.total,
    waiting: verdict.kind === "wake" ? verdict.seatOwnedLanes?.map(row => row.id).sort() : verdict.kind,
    maintenance: triage.seat.map(row => row.pipelineId).sort(), omitted: triage.seatOmitted,
  }).toEqual({ listed: expected, total: 2, waiting: expected, maintenance: expected, omitted: 0 });
});

test("each unfinished state pages across both stores and only active workers count", async () => {
  const h = await harness(); h.indexed();
  const states = ["draft", "provisioning", "running", "paused", "needs_decision", "needs_review"] as const;
  const lanes = (prefix: string) => states.map((state, offset) => ({
    ...activeBoardLane(h.folder, { id: prefix + state, project: OWN, offset, task: `Lane ${state} PR #2800` }), state,
  }));
  savePipelines(lanes(""));
  const filename = h.domain.pipelineSelectionSource!()!.filename;
  const list = (state: string, cursor?: string) => h.call("list_pipelines", { project: OWN, state, full: false, limit: 1, cursor });
  expect(await list("open")).toMatchObject({ total: states.length });
  const archived = lanes("archive-");
  for (const lane of archived) writeRetainedRow(filename, lane, "pipelines_archive");
  expect(await list("open")).toMatchObject({ total: states.length * 2 });
  for (const state of states) {
    const first = await list(state);
    expect(first).toMatchObject({ total: 2, pipelines: [{ id: state }], hasMore: true });
    if (!first.ok) throw new Error(first.error);
    expect(await list(state, first.nextCursor as string)).toMatchObject({
      total: 2, pipelines: [{ id: "archive-" + state }], hasMore: false,
    });
  }
  const workers = () => projectWorkerCounts({ children: () => [] }).byProject.get(OWN);
  expect(workers()).toBe(4);
  const running = archived.find(lane => lane.state === "running")!;
  const byPr = () => h.call("list_pipelines", { project: OWN, state: "running", query: "PR 2800", full: false });
  expect(await byPr()).toMatchObject({ total: 2 });
  writeRetainedRow(filename, { ...running, state: "completed", closedAt: AT, cursor: null }, "pipelines_archive");
  expect(await byPr()).toMatchObject({ total: 1, pipelines: [{ id: "running" }] });
  expect(workers()).toBe(3);
  // A hot copy takes precedence even if its archive predecessor is still open.
  writeRetainedRow(filename, { ...archived.find(lane => lane.state === "provisioning")!, state: "paused" });
  expect(await list("provisioning")).toMatchObject({ total: 1 });
  expect(workers()).toBe(2);
});

test.each(["bootstrap", "journal replay"] as const)(
  "includeClosed lists keep an archived lane whose same-id active row has duplicate taskIds during %s",
  async phase => {
    const h = await harness();
    h.mode("agent"); h.seat(null);
    const healthy = activeBoardLane(h.folder, { id: "shadow-healthy", project: OWN, offset: 0 });
    const shadowed = activeBoardLane(h.folder, { id: "shadow-archived", project: OWN, offset: 1, taskIds: ["task_0"] });
    const orphan = activeBoardLane(h.folder, { id: "shadow-orphan", project: OWN, offset: 2, taskIds: ["task_0"] });
    shadowed.state = "completed"; shadowed.closedAt = AT; shadowed.cursor = null;
    savePipelines([healthy, shadowed]);
    expect(await archiveSettledPipelines(Date.parse(AT) + 4 * 24 * 60 * 60 * 1000)).toBe(1);
    // An identical retained active row the record reader rejects, beside one
    // with no archived fallback at all.
    const rejected = { ...shadowed, taskIds: ["task_0", "task_0"] };
    const rejectedOrphan = { ...orphan, taskIds: ["task_0", "task_0"] };
    h.domain.pipelineSelectionSource = productionDomainDependencies.pipelineSelectionSource;
    const source = h.domain.pipelineSelectionSource!(true)!;
    const index = boardSelection(source.filename, "pipelines", true);
    const listed = { project: OWN, includeClosed: true, full: false };
    if (phase === "bootstrap") {
      writeRetainedRow(source.filename, rejected);
      writeRetainedRow(source.filename, rejectedOrphan);
    } else {
      expect(await h.call("list_pipelines", listed)).toMatchObject({ ok: true, total: 2,
        pipelines: [{ id: shadowed.id, state: "completed" }, { id: healthy.id }] });
      writeRetainedRow(source.filename, rejected);
      writeRetainedRow(source.filename, rejectedOrphan);
    }
    // The by-id reader falls back to the archive for the rejected active row.
    expect(source.read(shadowed.id)).toMatchObject({ id: shadowed.id, state: "completed" });
    expect(source.read(orphan.id)).toBeNull();

    const expected = { ok: true, total: 2, count: 2, remainingCount: 0, hasMore: false, nextCursor: null,
      pipelines: [{ id: shadowed.id, state: "completed" }, { id: healthy.id, state: "running" }] };
    expect(await h.call("list_pipelines", listed)).toMatchObject(expected);
    // Replay resolves the changed ids without rebuilding the index.
    expect(index.work.rebuilds).toBe(1);
    expect(await h.call("list_pipelines", { project: OWN, ids: [shadowed.id, orphan.id], full: false }))
      .toMatchObject({ ok: true, total: 1, count: 1, pipelines: [{ id: shadowed.id, state: "completed" }] });
    expect(await h.call("list_pipelines", { project: OWN, full: false }))
      .toMatchObject({ ok: true, total: 1, count: 1, pipelines: [{ id: healthy.id }] });
    // An unscoped read rebuilds the archive index and admits the same rows.
    expect(await h.call("list_pipelines", { includeClosed: true, full: false })).toMatchObject(expected);
    expect(index.work.rebuilds).toBe(2);

    // A repaired active row takes precedence again through the journal.
    expect(await h.call("list_pipelines", listed)).toMatchObject(expected);
    const rebuilds = index.work.rebuilds;
    const repaired = { ...shadowed, state: "running" as const, closedAt: null };
    writeRetainedRow(source.filename, repaired);
    expect(await h.call("list_pipelines", listed)).toMatchObject({ ok: true, total: 2, count: 2,
      pipelines: [{ id: shadowed.id, state: "running" }, { id: healthy.id }] });
    expect(index.work.rebuilds).toBe(rebuilds);
  },
);

test("warmed same-project pipeline reads report filtered and unfiltered latency on a multi-project board", async () => {
  const h = await harness(); h.indexed();
  const projectLaneCount = 20, foreignLaneCount = 1200, matchingProjectLanes = 10;
  savePipelines(Array.from({ length: projectLaneCount + foreignLaneCount }, (_, offset) => activeBoardLane(h.folder, {
    id: `latency-lane-${String(offset).padStart(4, "0")}`, project: offset < projectLaneCount ? OWN : FOREIGN, offset,
    task: offset >= matchingProjectLanes && offset < projectLaneCount ? `Other title lane ${offset}` : `Common title phrase lane ${offset}`,
  })));
  h.mode("agent"); h.seat(null);
  const index = boardSelection(h.domain.pipelineSelectionSource!()!.filename, "pipelines");
  const limit = 5, warmups = 8, repetitions = 32;
  const args = { project: OWN, state: "open", full: false, limit };
  const shapes = [
    { args, total: projectLaneCount, ms: [] as number[] },
    { args: { ...args, query: "Common title phrase" }, total: matchingProjectLanes, ms: [] as number[] },
  ];
  const read = async (shape: typeof shapes[number]) => {
    const start = process.hrtime.bigint();
    const answer = await h.call("list_pipelines", shape.args);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    expect(answer).toMatchObject({ ok: true, total: shape.total, count: limit });
    return ms;
  };
  for (let pair = 0; pair < warmups; pair++) {
    for (const shape of shapes) await read(shape);
  }
  const warm = { ...index.work };
  for (let pair = 0; pair < repetitions; pair++) {
    for (const shape of pair % 2 === 0 ? shapes : [...shapes].reverse()) shape.ms.push(await read(shape));
  }
  const stats = (samples: number[]) => {
    const sorted = [...samples].sort((a, b) => a - b);
    const median = (sorted[repetitions / 2 - 1]! + sorted[repetitions / 2]!) / 2;
    return { median: Number(median.toFixed(3)), p90: Number(sorted[Math.ceil(repetitions * 0.9) - 1]!.toFixed(3)) };
  };
  console.info("warm pipeline list latency ms", JSON.stringify({
    projectLaneCount, foreignLaneCount, matchingProjectLanes, limit, warmups, repetitions,
    unfiltered: stats(shapes[0]!.ms), filtered: stats(shapes[1]!.ms),
  }));
  expect(warm.rebuilds).toBe(1);
  expect(index.work).toEqual({ ...warm, recordReads: warm.recordReads + repetitions * shapes.length * limit });
}, 30_000);

test("includeClosed project index bootstrap reads only that project's archive metadata", async () => {
  const h = await harness(); h.indexed();
  const lanes = Array.from({ length: 40 }, (_, index) => {
    const project = index === 0 ? OWN : FOREIGN;
    const row = buildPipeline({ id: `bounded-archive-${String(index).padStart(2, "0")}`, project,
      task: `Archived ${index}`, repoDir: h.folder, stages: [], state: "draft", srcPath: null, srcConversationId: null,
      now: new Date(Date.parse(AT) + index * 1000).toISOString() });
    row.state = "closed";
    row.closedAt = AT; row.cursor = null;
    return row;
  });
  savePipelines(lanes);
  expect(await archiveSettledPipelines(Date.parse(AT) + 4 * 24 * 60 * 60 * 1000)).toBe(40);
  const source = h.domain.pipelineSelectionSource!(true)!;
  const index = boardSelection(source.filename, "pipelines", true);
  const before = index.work.metadataRows;
  const result = await h.call("list_pipelines", { project: OWN, includeClosed: true, limit: 1, full: false });
  expect(result).toMatchObject({ ok: true, total: 1, pipelines: [{ id: "bounded-archive-00" }] });
  expect(index.work.metadataRows - before).toBeLessThanOrEqual(3);
});

test("PR reference projection is reused across page lookups and invalidated by a collection write", async () => {
  const h = await harness();
  const first = buildPipeline({ id: "pr-cache-first", project: OWN, task: "PR #2800", repoDir: h.folder,
    stages: [], state: "draft", srcPath: null, srcConversationId: null, now: AT });
  savePipelines([first]);
  const source = productionDomainDependencies.pipelineSelectionSource!(true)!;
  const index = boardSelection(source.filename, "pipelines", true);
  const warm = index.referenceRecords(source, OWN);
  expect(index.referenceRecords(source, OWN)).toBe(warm);

  const second = buildPipeline({ id: "pr-cache-second", project: OWN, task: "PR #2801", repoDir: h.folder,
    stages: [], state: "draft", srcPath: null, srcConversationId: null, now: AT });
  savePipelines([first, second]);
  expect(index.referenceRecords(source, OWN).map(row => (row as { id: string }).id).sort()).toEqual([first.id, second.id]);
});

for (const workspace of [false, true]) for (const spelling of ["outer-alias", "legacy_board", "repo-33333333", "Historic Board"]) {
  for (const changed of [false, true]) test(`list_pipelines: alias-chain page await ${spelling} changed=${changed} workspace=${workspace}`, async () => {
    const h = await harness(workspace); h.many();
    setBoardAliases({ "outer-alias": "middle-alias", "middle-alias": OWN, "legacy-board": "middle-alias",
      [SHORT_ALIAS_SOURCE]: "middle-alias" });
    setBoardDisplayNames({ [SHORT_ALIAS_SOURCE]: "Historic Board" });
    const first = await h.call("list_pipelines", { project: spelling, limit: 1 });
    expect(first).toMatchObject({ ok: true, total: 251, hasMore: true });
    h.onRows(() => { queueMicrotask(() => { if (changed) setBoardAliases({ "middle-alias": FOREIGN }); }); });
    const result = await h.call("list_pipelines", { project: spelling, limit: 1 });
    if (changed) refused(result, workspace ? "workspace_forbidden" : "project_scope_refused");
    else expect(result).toMatchObject({ ok: true, total: 251, hasMore: true });
  });
}

for (const tool of TOOLS) for (const workspace of [false, true]) for (const spelling of ["Catalog Widgets", "WidgetsRepo"])
  for (const form of ["fresh", "keyed", "replay"] as const) {
  test(`${tool}: catalog alias source is pinned for ${spelling} ${form} workspace=${workspace}`, async () => {
    const h = await harness(workspace);
    setBoardAliases({ "catalog-repo": "middle-alias", "middle-alias": OWN });
    h.domain.lastCompletedCatalog = () => ({ files: [], projectCatalog: [
      { project: "catalog-repo", displayName: "Catalog Widgets", projectRoot: h.folder, smt: 1, conversations: 1 },
      { project: FOREIGN, displayName: "Foreign Canary Board", projectRoot: path.join(root, "OtherRepo"), smt: 1, conversations: 1 },
    ] });
    const args = { project: spelling, limit: 1, ...(form === "fresh" ? {} : { clientRequestId: `catalog-${form}` }) };
    if (form === "replay") expect(await h.call(tool, args)).toMatchObject({ ok: true, total: 1 });
    const db = new Database(h.filename);
    try {
      const receipts = () => JSON.stringify(db.query("SELECT * FROM mcp_receipts ORDER BY receipt_key").all());
      const before = receipts(), reads = h.rowReads();
      const first = await h.call(tool, args);
      expect(first).toMatchObject({ ok: true, total: 1, replayed: form === "replay" });
      if (form === "replay") expect(h.rowReads()).toBe(reads);
      h.atSdkReturn(() => setBoardAliases({ "middle-alias": FOREIGN }));
      refused(await h.call(tool, args), workspace ? "workspace_forbidden" : "project_scope_refused");
      if (form === "replay") expect(receipts()).toBe(before);
    } finally { db.close(); }
  });
}

for (const tool of TOOLS) for (const workspace of [false, true]) for (const form of ["fresh", "keyed", "replay"] as const) {
  test(`${tool}: retained file projectName alias source stays pinned ${form} workspace=${workspace}`, async () => {
    const h = await harness(workspace);
    setBoardAliases({ "retained-file-alias": "middle-alias", "middle-alias": OWN });
    h.domain.lastCompletedCatalog = () => ({ projectCatalog: [], files: [
      retainedFile("retained-file-alias", "Retained Widgets"),
      retainedFile(FOREIGN, "Foreign Canary Board"),
    ] });
    const args = { project: "Retained Widgets", limit: 1, ...(form === "fresh" ? {} : { clientRequestId: `retained-file-${form}` }) };
    if (form === "replay") expect(await h.call(tool, args)).toMatchObject({ ok: true, total: 1 });
    const db = new Database(h.filename);
    try {
      const receipts = () => JSON.stringify(db.query("SELECT * FROM mcp_receipts ORDER BY receipt_key").all());
      const reads = h.rowReads();
      expect(await h.call(tool, args)).toMatchObject({ ok: true, total: 1, replayed: form === "replay" });
      if (form === "replay") expect(h.rowReads()).toBe(reads);
      const before = receipts();
      h.atSdkReturn(() => setBoardAliases({ "middle-alias": FOREIGN }));
      refused(await h.call(tool, args), workspace ? "workspace_forbidden" : "project_scope_refused");
      expect(receipts()).toBe(before);
    } finally { db.close(); }
  });
}

for (const workspace of [false, true]) for (const changed of [false, true]) {
  test(`list_pipelines: retained file alias remains pinned after page await changed=${changed} workspace=${workspace}`, async () => {
    const h = await harness(workspace); h.many();
    setBoardAliases({ "retained-file-alias": "middle-alias", "middle-alias": OWN });
    h.domain.lastCompletedCatalog = () => ({ projectCatalog: [], files: [
      retainedFile("retained-file-alias", "Retained Widgets"),
      retainedFile(FOREIGN, "Foreign Canary Board"),
    ] });
    expect(await h.call("list_pipelines", { project: "Retained Widgets", limit: 1 })).toMatchObject({ ok: true, total: 251, hasMore: true });
    h.onRows(() => queueMicrotask(() => { if (changed) setBoardAliases({ "middle-alias": FOREIGN }); }));
    const result = await h.call("list_pipelines", { project: "Retained Widgets", limit: 1 });
    if (changed) refused(result, workspace ? "workspace_forbidden" : "project_scope_refused");
    else expect(result).toMatchObject({ ok: true, total: 251, hasMore: true });
  });
}

for (const workspace of [false, true]) for (const spelling of ["Catalog Widgets", "WidgetsRepo"]) {
  test(`list_pipelines: catalog alias source remains pinned after page await for ${spelling} workspace=${workspace}`, async () => {
    const h = await harness(workspace); h.many();
    setBoardAliases({ "catalog-repo": "middle-alias", "middle-alias": OWN });
    h.domain.lastCompletedCatalog = () => ({ files: [], projectCatalog: [
      { project: "catalog-repo", displayName: "Catalog Widgets", projectRoot: h.folder, smt: 1, conversations: 1 },
      { project: FOREIGN, displayName: "Foreign Canary Board", projectRoot: path.join(root, "OtherRepo"), smt: 1, conversations: 1 },
    ] });
    const first = await h.call("list_pipelines", { project: spelling, limit: 1 });
    expect(first).toMatchObject({ ok: true, total: 251, hasMore: true });
    h.onRows(() => queueMicrotask(() => setBoardAliases({ "middle-alias": FOREIGN })));
    refused(await h.call("list_pipelines", { project: spelling, limit: 1 }), workspace ? "workspace_forbidden" : "project_scope_refused");
  });
}

/* A project registered through the production manual-project builder is a
   resolver source of its own: its display name, root and root folder name all
   select it. Its key S sits two alias edges away from the selected board. */
const MANUAL_SPELLINGS = ["display name", "root", "folder"] as const;
async function manualProjectSource(spelling: typeof MANUAL_SPELLINGS[number]) {
  const { createManualProject } = await import("@/lib/projects/curation");
  const manualRoot = path.join(root, "ManualWidgetsRoot"); fs.mkdirSync(manualRoot);
  const created = createManualProject("Manual Widgets", manualRoot);
  if (!created.ok) throw new Error(created.code);
  setBoardAliases({ [created.entry.project]: "middle-alias", "middle-alias": OWN });
  return spelling === "display name" ? "Manual Widgets" : spelling === "root" ? manualRoot : "ManualWidgetsRoot";
}
function changeMiddleAlias(change: "unchanged" | "redirect" | "revoke") {
  if (change === "redirect") setBoardAliases({ "middle-alias": FOREIGN });
  if (change === "revoke") projectAliasStore.mutate(path.join(process.env.LLV_STATE_DIR!, "project-aliases.json"), current => {
    const aliases = { ...current.aliases }; delete aliases["middle-alias"];
    return { next: { ...current, aliases }, result: undefined };
  });
}

for (const tool of TOOLS) for (const workspace of [false, true]) for (const spelling of MANUAL_SPELLINGS)
  for (const form of ["fresh", "keyed", "replay"] as const) for (const change of ["unchanged", "redirect", "revoke"] as const) {
  test(`${tool}: manual project ${spelling} alias source is pinned ${form} ${change} workspace=${workspace}`, async () => {
    const h = await harness(workspace);
    const project = await manualProjectSource(spelling);
    const args = { project, limit: 1, ...(form === "fresh" ? {} : { clientRequestId: `manual-${form}` }) };
    if (form === "replay") expect(await h.call(tool, args)).toMatchObject({ ok: true, total: 1, replayed: false });
    const db = new Database(h.filename);
    try {
      const receipts = () => JSON.stringify(db.query("SELECT * FROM mcp_receipts ORDER BY receipt_key").all());
      const before = receipts(), reads = h.rowReads();
      h.atSdkReturn(() => changeMiddleAlias(change));
      const result = await h.call(tool, args);
      if (change === "unchanged") expect(result).toMatchObject({ ok: true, total: 1, replayed: form === "replay" });
      else {
        refused(result, workspace ? "workspace_forbidden" : "project_scope_refused");
        expect(h.wire()).not.toContain("Own task"); expect(h.wire()).not.toContain("Own lane");
      }
      if (form === "replay") { expect(receipts()).toBe(before); expect(h.rowReads()).toBe(reads); }
      h.atSdkReturn(() => {});
      setBoardAliases({ "middle-alias": OWN });
      h.reopen();
      expect(await h.call(tool, args)).toMatchObject({ ok: true, total: 1, replayed: form !== "fresh" });
    } finally { db.close(); }
  });
}

for (const workspace of [false, true]) for (const spelling of MANUAL_SPELLINGS) for (const change of ["unchanged", "redirect", "revoke"] as const) {
  test(`list_pipelines: manual project ${spelling} alias source stays pinned after page await ${change} workspace=${workspace}`, async () => {
    const h = await harness(workspace); h.many();
    const project = await manualProjectSource(spelling);
    expect(await h.call("list_pipelines", { project, limit: 1 })).toMatchObject({ ok: true, total: 251, hasMore: true });
    h.onRows(() => queueMicrotask(() => changeMiddleAlias(change)));
    const result = await h.call("list_pipelines", { project, limit: 1 });
    if (change === "unchanged") expect(result).toMatchObject({ ok: true, total: 251, hasMore: true });
    else refused(result, workspace ? "workspace_forbidden" : "project_scope_refused");
  });
}

for (const tool of TOOLS) {
  for (const seam of ["authorization", "claim-before", "claim-after", "binding", "completion"] as const) {
    for (const changed of [false, true]) test(`${tool}: ${seam} await ${changed ? "refuses replaced authority" : "allows unchanged authority"}`, async () => {
      const h = await harness(); const gate = barrier();
      if (seam === "authorization") h.bindings[tool].authorizeReceipt = () => gate.wait();
      if (seam === "binding") {
        const read = h.bindings[tool];
        h.bindings[tool] = Object.assign(async (...args: Parameters<typeof read>) => {
          const payload = await read(...args); await gate.wait(); return payload;
        }, read);
      }
      h.useStore({
        async claim(...args) {
          if (seam === "claim-before") await gate.wait();
          const result = h.receipts.claim(...args);
          if (seam === "claim-after") await gate.wait();
          return result;
        },
        async complete(...args) { h.receipts.complete(...args); if (seam === "completion") await gate.wait(); },
      });
      const pending = h.call(tool, { project: OWN, clientRequestId: "held-read" });
      await gate.reached;
      if (changed) h.caller("conversation_replacement");
      gate.release();
      const result = await pending;
      if (changed) refused(result, "project_scope_refused"); else expect(result).toMatchObject({ ok: true, total: 1 });
      if (changed && ["authorization", "claim-before", "claim-after"].includes(seam)) expect(h.rowReads()).toBe(0);
      if (changed && seam === "claim-before") {
        const db = new Database(h.filename);
        try { expect(db.query("SELECT count(*) AS n FROM mcp_receipts").get()).toEqual({ n: 0 }); } finally { db.close(); }
      }
    });
  }

  test(`${tool}: an in-flight duplicate rechecks its own caller after joining`, async () => {
    const h = await harness(); const gate = barrier(), joined = barrier();
    const read = h.bindings[tool]; let authorizations = 0;
    h.bindings[tool] = Object.assign(async (...args: Parameters<typeof read>) => {
      const payload = await read(...args); await gate.wait(); return payload;
    }, read, { authorizeReceipt: async () => { if (++authorizations === 2) await joined.wait(); } });
    const args = { project: OWN, clientRequestId: "joined-read" };
    const first = h.call(tool, args); await gate.reached; const firstReads = h.rowReads();
    const second = h.call(tool, args); await joined.reached; joined.release();
    // Drain admitted microtasks so the duplicate joins the still-held binding.
    await new Promise<void>(resolve => setImmediate(resolve));
    h.caller("conversation_replacement"); gate.release();
    const results = await Promise.all([first, second]);
    for (const result of results) refused(result, "project_scope_refused");
    expect(h.rowReads()).toBe(firstReads);
  });

  test(`${tool}: captures scope before short-id normalization yields`, async () => {
    const h = await harness(); let queued = false;
    const bindings = h.bindings[tool];
    const capture = bindings.captureBoardRead;
    expect(capture).toBeFunction();
    bindings.captureBoardRead = (args, context) => {
      const read = capture!(args, context);
      queueMicrotask(() => { queued = true; h.seat(FOREIGN); });
      return read;
    };
    refused(await h.call(tool, { project: OWN.slice(0, 12) }), "cross_project_refused");
    expect(queued).toBe(true); expect(h.rowReads()).toBe(0);
  });

  for (const workspace of [false, true]) test(`${tool}: actual native hook proof survives SDK await and rejects an ended generation, workspace=${workspace}`, async () => {
    const h = await harness(workspace);
    const transcript = path.join(root, "native-board.jsonl");
    fs.writeFileSync(transcript, "");
    h.domain.attentionAuthority = () => {
      const proof = nativeTranscriptCallProof(process.pid, transcript);
      return proof ? { kind: "worker", conversationId: CALLER, role: "orchestrator", evidence: "native-session", nativeProof: proof }
        : { kind: "unidentified", admission: nativeCallerRefusal("capability-unresolved") };
    };
    for (const ended of [false, true]) {
      recordNativeHook(process.pid, "native-board", transcript, "SessionStart");
      const args = { project: OWN, full: true };
      const { token } = recordNativeHook(process.pid, "native-board", transcript, "PreToolUse", tool, args);
      h.atSdkReturn(() => { if (ended) recordNativeHook(process.pid, "native-board", transcript, "SessionEnd"); });
      const result = await h.call(tool, { ...args, nativeCallerProof: token });
      if (ended) refused(result, workspace ? "workspace_forbidden" : "caller_unidentified"); else expect(result).toMatchObject({ ok: true, total: 1 });
    }
  });

  test(`${tool}: durable seat replacement refuses the predecessor's cached read`, async () => {
    const h = await harness();
    beginOrchestratorSeatIntent({ project: OWN, mandate: "Read board", clientRequestId: "seat-first", mode: "existing", conversationId: CALLER });
    completeOrchestratorSeatIntent({ project: OWN, clientRequestId: "seat-first", conversationId: CALLER, path: null });
    const args = { project: OWN, clientRequestId: "before-revocation" };
    expect(await h.call(tool, args)).toMatchObject({ ok: true, total: 1 });
    beginOrchestratorSeatIntent({ project: OWN, mandate: "Read board", clientRequestId: "seat-second", mode: "existing", conversationId: "conversation_successor" });
    completeOrchestratorSeatIntent({ project: OWN, clientRequestId: "seat-second", conversationId: "conversation_successor", path: null });
    refused(await h.call(tool, args), "orchestrator_seat_revoked");
  });

  test(`${tool}: revoked workspace membership refuses cached results after reopening`, async () => {
    const h = await harness(true); const args = { project: OWN, clientRequestId: "member-read" };
    expect(await h.call(tool, args)).toMatchObject({ ok: true, total: 1 });
    h.revokeMember();
    refused(await h.call(tool, args), "workspace_forbidden");
    h.reopen(); refused(await h.call(tool, args), "workspace_forbidden");
  });
}

for (const tool of TOOLS) test(`${tool}: direct service rechecks after its page wrapper yields`, async () => {
  const h = await harness();
  const result = await h.service().callTool(tool, { project: OWN, full: true }, {
    assertResult(answer) { if (answer.ok) queueMicrotask(() => h.caller("conversation_replacement")); },
  });
  refused(result, "project_scope_refused");
});

test("direct pipeline reader checks authority after its real page await", async () => {
  const h = await harness(); h.many();
  h.onRows(() => { queueMicrotask(() => h.seat(FOREIGN)); });
  await expect(viewerReadTools(h.domain).list_pipelines({ project: OWN, limit: 1 })).rejects.toMatchObject({ details: { code: "cross_project_refused" } });
});

for (const tool of TOOLS) test(`${tool}: retained selection reads agree cold and warm for key/name/folder`, async () => {
  const h = await harness(); h.indexed();
  const expected = await h.call(tool, { project: OWN });
  expect(expected).toMatchObject({ ok: true, total: 1 });
  for (const project of ["Example Board", "WidgetsRepo", OWN]) expect(await h.call(tool, { project })).toEqual(expected);
});

for (const tool of TOOLS) {
  for (const source of ["admitted", "inherited", "owner-demotion"] as const) {
    for (const form of ["fresh", "keyed", "replay"] as const) test(`${tool}: final workspace ${source} change refuses ${form} disclosure`, async () => {
      const h = await harness(true), store = teamStore();
      delete h.reader.generations[0]!.launchProfile.workspace;
      const parent = "conversation_board_parent";
      if (source === "inherited") {
        h.snapshot.conversations[parent] = { ...structuredClone(h.reader), id: parent };
        h.reader.generations[0]!.launchProfile.parentConversationId = parent;
      }
      if (source === "owner-demotion") store.admitConversationMember(CALLER, "m_owner");
      const mutate = () => {
        if (source === "owner-demotion") {
          const owner = store.member("m_owner");
          if (!owner) throw new Error("owner required");
          store.updateMember({ ...owner, role: "member" });
        } else store.admitConversationMember(source === "inherited" ? parent : CALLER, "m_reader");
      };
      const args = { project: "Foreign Canary Board", ...(form === "fresh" ? {} : { clientRequestId: "principal-read" }) };
      // The unchanged caller can reach the populated foreign board and replay it.
      expect(JSON.stringify(await h.call(tool, form === "keyed" ? { project: args.project } : args))).toContain("FOREIGN_PAYLOAD_CANARY");
      if (form === "replay") expect(await h.call(tool, args)).toMatchObject({ ok: true, replayed: true });
      const db = new Database(h.filename);
      try {
        const receipts = () => db.query("SELECT * FROM mcp_receipts ORDER BY receipt_key").all();
        const before = receipts();
        h.atSdkReturn(mutate);
        refused(await h.call(tool, args), "workspace_forbidden");
        expect(h.wire()).not.toContain("FOREIGN_PAYLOAD_CANARY");
        expect(h.wire()).not.toContain(FOREIGN);
        if (form !== "keyed") expect(receipts()).toEqual(before);
        h.atSdkReturn(() => {});
        h.reopen();
        refused(await h.call(tool, args), "workspace_forbidden");
        if (form !== "keyed") expect(receipts()).toEqual(before);
      } finally { db.close(); }
    });
  }

  for (const resolution of ["unknown", "ambiguous"] as const) {
    for (const change of ["unchanged", "membership", "candidate-project", "caller", "principal", "principal-in-place", "admission"] as const) {
      test(`${tool}: early ${resolution} response checks ${change} at the SDK boundary`, async () => {
        const h = await harness(true), store = teamStore();
        const owner = store.member("m_owner");
        if (!owner) throw new Error("owner required");
        if (change === "admission") delete h.reader.generations[0]!.launchProfile.workspace;
        if (change === "principal-in-place") {
          const reader = store.member("m_reader");
          if (!reader) throw new Error("reader required");
          store.insertMember({ ...reader, id: "m_replacement" });
          store.putWorkspaceMember(W1, "m_replacement", "member", owner.id, AT);
        }
        if (resolution === "ambiguous") {
          placeProject(store, owner, FOREIGN, W1);
          expect(persistProjectAliases([{ source: "same-name", target: FOREIGN, displayName: "Example Board" }])).toBe(true);
          h.domain.authorizedSeats = () => [];
        }
        const args = { project: resolution === "unknown" ? "Example Boar" : "Example Board" };
        const before = await h.call(tool, args);
        refused(before, `${resolution}_project`);
        expect(h.wire()).toContain("Example Board");
        expect(h.wire()).toContain(OWN);
        h.atSdkReturn(() => {
          if (change === "membership") h.revokeMember();
          if (change === "candidate-project") placeProject(store, owner, resolution === "ambiguous" ? FOREIGN : OWN, W2);
          if (change === "caller") h.caller("conversation_replacement");
          if (change === "principal") h.reader.generations[0]!.launchProfile.workspace = { memberId: "m_reader", workspaceId: W2 };
          if (change === "principal-in-place") h.reader.generations[0]!.launchProfile.workspace!.memberId = "m_replacement";
          if (change === "admission") store.admitConversationMember(CALLER, "m_reader");
        });
        const answer = await h.call(tool, args);
        if (change === "unchanged") expect(answer).toEqual(before);
        else {
          refused(answer, "workspace_forbidden");
          for (const privateValue of ["Example Board", OWN, FOREIGN]) expect(h.wire()).not.toContain(privateValue);
          expect(answer).not.toHaveProperty("closeMatches");
          expect(answer).not.toHaveProperty("candidateNames");
        }
        expect(h.rowReads()).toBe(0);
      });
    }
  }
}

test("direct pipeline reader checks an inherited effective principal after the real page await", async () => {
  const h = await harness(true); h.many();
  delete h.reader.generations[0]!.launchProfile.workspace;
  const parent = "conversation_board_parent";
  h.snapshot.conversations[parent] = { ...structuredClone(h.reader), id: parent };
  h.reader.generations[0]!.launchProfile.parentConversationId = parent;
  expect(await viewerReadTools(h.domain).list_pipelines({ project: OWN, limit: 1 })).toMatchObject({ total: 251 });
  h.onRows(() => { queueMicrotask(() => teamStore().admitConversationMember(parent, "m_reader")); });
  await expect(viewerReadTools(h.domain).list_pipelines({ project: OWN, limit: 1 })).rejects.toMatchObject({ details: { code: "project_scope_refused" } });
});

for (const tool of TOOLS) for (const fence of ["direct", "unrestricted", "workspace"] as const) {
  for (const keyed of [false, true]) for (const change of ["unchanged", "revoked", "generation", "epoch"] as const) {
    test(`${tool}: early suggestions retain caller authority fence=${fence} keyed=${keyed} change=${change}`, async () => {
      const h = await harness(fence !== "direct");
      h.mode("manager");
      if (fence === "unrestricted") delete h.reader.generations[0]!.launchProfile.workspace;
      const designate = (key: string, conversationId: string) => {
        beginOrchestratorSeatIntent({ project: OWN, mandate: "Read board", clientRequestId: key, mode: "existing", conversationId });
        completeOrchestratorSeatIntent({ project: OWN, clientRequestId: key, conversationId, path: null });
      };
      designate("first", CALLER);
      h.atSdkReturn(() => {
        if (change === "revoked") designate("second", "conversation_successor");
        if (change === "epoch") designate("second", CALLER);
        if (change === "generation") h.reader.generations[0]!.id = "replacement";
      });
      const answer = await h.call(tool, { project: "Example Boar", ...(keyed ? { clientRequestId: "unknown-read" } : {}) });
      expect(answer.ok).toBe(false);
      if (change === "unchanged") {
        refused(answer, "unknown_project");
        expect(h.wire()).toContain("Example Board");
      } else {
        expect(answer).toMatchObject({ retryable: false });
        for (const value of [OWN, "Example Board"]) expect(h.wire()).not.toContain(value);
        for (const field of ["tasks", "pipelines", "nextCursor"]) expect(answer).not.toHaveProperty(field);
      }
      expect(h.rowReads()).toBe(0);
    });
  }
}

for (const tool of TOOLS) for (const workspace of [false, true]) {
  for (const spelling of ["unchanged", "key", "folder", "root", "alias"] as const) {
    test(`${tool}: equivalent continuation workspace=${workspace} spelling=${spelling}`, async () => {
      const h = await harness(workspace); h.many();
      const own = loadTasks().find(row => row.project === OWN);
      if (!own) throw new Error("own task required");
      saveTasks([...loadTasks(), { ...own, id: "task_another", text: "Second task" }]);
      const first = await h.call(tool, { project: "Example Board", limit: 1 });
      expect(first).toMatchObject({ ok: true, hasMore: true });
      if (!first.ok) throw new Error(first.error);
      const project = { unchanged: "Example Board", key: OWN, folder: "WidgetsRepo", root: h.folder, alias: "legacy-board" }[spelling];
      const second = await h.call(tool, { project, limit: 1, cursor: first.nextCursor });
      expect(second).toMatchObject({ ok: true });
      if (!second.ok) throw new Error(second.error);
      expect(second.cursorReset).not.toBe(true);
      const field = tool === "list_tasks" ? "tasks" : "pipelines";
      expect(second[field]).not.toEqual(first[field]);
      const foreign = await h.call(tool, { project: FOREIGN, limit: 1, cursor: first.nextCursor });
      refused(foreign, workspace ? "workspace_forbidden" : "cross_project_refused");
      setSystemTime(new Date(Date.parse(AT) + 300_001));
      expect(await h.call(tool, { project, limit: 1, cursor: first.nextCursor })).toMatchObject({ ok: true, cursorReset: true, [field]: first[field] });
    });
  }
}

for (const tool of TOOLS) test(`${tool}: serialized operator context cannot bypass native admission or name ambiguity`, async () => {
  const h = await harness();
  h.domain.attentionAuthority = () => ({ kind: "unidentified", admission: nativeCallerRefusal("capability-unresolved") });
  h.domain.callerAttribution = () => ({ kind: "gateway", conversationId: null, role: null });
  refused(await h.call(tool, { project: OWN, operatorBoardProject: OWN }), "caller_unidentified");
  h.domain.attentionAuthority = () => ({ kind: "worker", conversationId: CALLER, role: "orchestrator" });
  persistProjectAliases([{ source: "collision", target: FOREIGN, displayName: OWN }]);
  h.domain.authorizedSeats = () => [];
  refused(await h.call(tool, { project: OWN, operatorBoardProject: OWN }), "ambiguous_project");
});

for (const tool of TOOLS) test(`${tool}: a caller that presented no identity reads as unidentified; a failed presented identity refuses`, async () => {
  const h = await harness();
  h.domain.callerAttribution = () => ({ kind: "unidentified", conversationId: null, role: null });
  let reason: Parameters<typeof nativeCallerRefusal>[0] = "no-claude-ancestor";
  h.domain.attentionAuthority = () => ({ kind: "unidentified", admission: nativeCallerRefusal(reason) });
  for (const absent of ["no-claude-ancestor", "platform-unverified"] as const) {
    reason = absent;
    expect(await h.call(tool, { project: OWN })).toMatchObject({ ok: true, total: 1 });
  }
  for (const failed of ["approval-waiting", "generation-not-current", "session-changed", "capability-unresolved"] as const) {
    reason = failed; const reads = h.rowReads();
    refused(await h.call(tool, { project: OWN }), "caller_unidentified");
    expect(h.rowReads()).toBe(reads);
  }
  // A failed native session that appears during the await still refuses the answer.
  reason = "no-claude-ancestor";
  h.atSdkReturn(() => { reason = "session-changed"; });
  refused(await h.call(tool, { project: OWN }), "caller_unidentified");
});

for (const tool of TOOLS) {
  for (const keyed of [false, true]) test(`${tool}: workspace preserves resolved selection through a canonical-key name collision keyed=${keyed}`, async () => {
    const h = await harness(true); h.domain.authorizedSeats = () => [];
    expect(persistProjectAliases([{ source: "foreign-key-label", target: FOREIGN, displayName: OWN }])).toBe(true);
    const args = keyed ? { clientRequestId: "resolved-board" } : {};
    for (const project of ["Example Board", "WidgetsRepo", h.folder, "legacy-board"]) {
      const answer = await h.call(tool, { ...args, project });
      expect(h.wire()).not.toContain(FOREIGN);
      expect(h.wire()).not.toContain(FOREIGN.slice(0, 13));
      expect(answer).toMatchObject({ ok: true, total: 1 });
    }
    // A genuinely ambiguous wire argument still uses the complete directory.
    refused(await h.call(tool, { ...args, project: OWN, resolvedBoardProject: OWN }), "workspace_forbidden");
    expect(h.wire()).not.toContain(FOREIGN);
  });

  for (const workspace of [false, true]) test(`${tool}: early revoked caller stays terminal before replay workspace=${workspace}`, async () => {
    const h = await harness(true);
    if (!workspace) delete h.reader.generations[0]!.launchProfile.workspace;
    const designate = (key: string, conversationId: string) => {
      beginOrchestratorSeatIntent({ project: OWN, mandate: "Read board", clientRequestId: key, mode: "existing", conversationId });
      completeOrchestratorSeatIntent({ project: OWN, clientRequestId: key, conversationId, path: null });
    };
    designate("first", CALLER);
    const args = { project: OWN, clientRequestId: "read-before-revoke" };
    expect(await h.call(tool, args)).toMatchObject({ ok: true, total: 1 });
    const unknown = `${tool}:unknown-read`;
    h.receipts.claim(unknown, requestDigest(tool, { project: OWN, clientRequestId: "unknown-read" }), "bounded");
    const db = new Database(h.filename);
    try {
      const bytes = () => JSON.stringify(db.query("SELECT * FROM mcp_receipts ORDER BY receipt_key").all());
      const before = bytes(), reads = h.rowReads();
      designate("second", "conversation_successor"); h.mode("agent");
      for (let reopen = 0; reopen < 2; reopen++) {
        for (const clientRequestId of [undefined, "read-before-revoke", "unknown-read"]) {
          refused(await h.call(tool, { project: OWN, ...(clientRequestId ? { clientRequestId } : {}) }), "orchestrator_seat_revoked");
          expect(h.wire()).not.toContain("Own task"); expect(h.wire()).not.toContain("Own lane");
        }
        expect(h.rowReads()).toBe(reads); expect(bytes()).toBe(before); h.reopen();
      }
    } finally { db.close(); }
  });

  test(`${tool}: unavailable workspace authority remains transient`, async () => {
    const h = await harness(true);
    h.domain.attentionAuthority = () => { throw new Error("AUTHORITY_STORE_CANARY"); };
    for (const args of [{}, { clientRequestId: "unavailable-board" }]) {
      expect(await h.call(tool, { ...args, project: OWN })).toMatchObject({ ok: false, code: "workspace_unavailable", retryable: true });
      expect(h.wire()).not.toContain("AUTHORITY_STORE_CANARY");
    }
    expect(h.rowReads()).toBe(0);
  });

  test(`${tool}: unreadable durable revocations retain a retryable authority refusal`, async () => {
    const h = await harness(true);
    expect(await h.call(tool, { project: OWN })).toMatchObject({ ok: true, total: 1 });
    const reads = h.rowReads();
    fs.writeFileSync(path.join(process.env.LLV_STATE_DIR!, "orchestrator-seats.json"), "{");
    for (const args of [{}, { clientRequestId: "unreadable-revocations" }]) {
      expect(await h.call(tool, { ...args, project: OWN })).toMatchObject({ ok: false,
        code: "orchestrator_seat_authority_unavailable", retryable: true,
        details: { code: "orchestrator_seat_authority_unavailable", retryable: true } });
      expect(h.wire()).not.toContain("Own task"); expect(h.wire()).not.toContain("Own lane");
    }
    expect(h.rowReads()).toBe(reads);
  });

  for (const code of ["unknown_project", "ambiguous_project"]) {
    for (const foreign of [false, true]) test(`${tool}: downstream ${code} filters workspace candidates foreign=${foreign}`, async () => {
      const h = await harness(true);
      const names = [{ project: OWN, name: "Example Board" }, ...(foreign ? [{ project: FOREIGN, name: "FOREIGN_LABEL_CANARY" }] : [])];
      const read = h.bindings[tool];
      h.bindings[tool] = Object.assign(async () => {
        throw new McpToolRefusal(names.map(row => `${row.project}: ${row.name}`).join(", "), {
          code, retryable: false, ...(code === "unknown_project" ? { closeMatches: names } : { candidates: names.map(row => row.project), candidateNames: names }),
        });
      }, read);
      for (const full of [false, true]) for (const keyed of [false, true]) {
        const result = await h.call(tool, { project: "Example Board", full, ...(keyed ? { clientRequestId: `downstream-refusal-${full}` } : {}) });
        refused(result, code === "ambiguous_project" && foreign ? "workspace_forbidden" : code);
        for (const value of [FOREIGN, FOREIGN.slice(0, 13), "FOREIGN_LABEL_CANARY"]) expect(h.wire()).not.toContain(value);
        if (!foreign || code === "unknown_project") expect(h.wire()).toContain("Example Board");
      }
    });
  }
}
