import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import * as board from "@/app/api/files/operatorProjection";
import { GET as doneGET, POST as donePOST } from "@/app/api/attention/done/route";
import { POST as needsYouPOST } from "@/app/api/attention/needs-you/route";
import { GET as attachGET } from "@/app/api/attach-command/route";
import { POST as migrationPOST } from "@/app/api/conversations/[conversationId]/migration/route";
import { GET as imageGET } from "@/app/api/image/route";
import * as incumbent from "@/app/api/orchestrator/seat/status/incumbent";
import { GET as cloudTasksGET } from "@/app/api/projects/claude-cloud-tasks/route";
import { GET as cloudEnvironmentsGET } from "@/app/api/projects/cloud-environments/route";
import { GET as settingsGET } from "@/app/api/projects/settings/route";
import { GET as pipelineGET, PATCH as pipelinePATCH } from "@/app/api/pipelines/[id]/route";
import { GET as pipelinesGET } from "@/app/api/pipelines/route";
import { GET as seatStatusGET } from "@/app/api/orchestrator/seat/status/route";
import { GET as seatGET, POST as seatPOST } from "@/app/api/orchestrator/seat/route";
import { GET as streamGET } from "@/app/api/runtime/stream/route";
import { PATCH as taskPATCH } from "@/app/api/tasks/[id]/route";
import { GET as tasksGET } from "@/app/api/tasks/route";
import * as migrationCommand from "@/lib/accounts/migration/conversationCommand";
import { bindAccountToProject } from "@/lib/accounts/projectBindings";
import * as attachCommand from "@/lib/agent/attachCommand";
import { AgentRegistry, agentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { resetDoneCollectionsForTests, writeDoneProjection } from "@/lib/done/store";
import type { DoneItemV1 } from "@/lib/done/types";
import * as lifecycle from "@/lib/lifecycle/journal";
import { observerPrincipal, productionObserverSources } from "@/lib/mcp/observer/sources";
import { callObserverTool, type ObserverToolName } from "@/lib/mcp/observer/tools";
import * as seatCommand from "@/lib/orchestrator/seatCommand";
import { readOrchestratorSeatStore } from "@/lib/orchestrator/seatStore";
import { writeStoredSeatRecord } from "@/lib/orchestrator/seatStoreFixture";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { buildPipeline, savePipelines } from "@/lib/pipelines/store";
import type { Pipeline } from "@/lib/pipelines/types";
import * as cloudTasks from "@/lib/projects/claudeCloudTasks";
import * as cloudEnvironments from "@/lib/projects/codexCloudEnvironments";
import * as runtimeClient from "@/lib/runtime/client";
import { runtimeScope, type RuntimeEvent, type RuntimeSnapshot } from "@/lib/runtime/contracts";
import { conversationCatalogSnapshot, replaceConversationCatalog } from "@/lib/scanner/conversationCatalog";
import { readableAlbumDeps } from "@/lib/taskAlbum/world";
import type { BoardTask } from "@/lib/tasks/types";
import { saveTasks } from "@/lib/tasks/store";
import type { FileEntry, FilesResponse } from "@/lib/types";

import type { Member } from "./contract";
import { MEMBER_COOKIE, mintSession } from "./sessions";
import { resetTeamStoreForTests, teamStore, type TeamStore } from "./store";
import { workspaceScope } from "./workspaceAccess";
import { workspaceFiles, workspaceRuntime } from "./workspaceProjection";
import { workspaceRecordsFor } from "./workspaceRecords";
import { createWorkspace } from "./workspaces";

/*
 * What a member's answer may say beside the rows it is filtered to: a lane or
 * a task of another project joined into it, and an account the project's list
 * does not hold. The member reads repo-alpha; repo-beta belongs elsewhere, and
 * its lane carries the alpha task too.
 */

const SHARED = `w_${"a".repeat(32)}`, OTHER = `w_${"b".repeat(32)}`;
const INSIDE = "acct-inside", OUTSIDE = "acct-outside", RESET = 1_798_000_000;
const previous = process.env.LLV_STATE_DIR;
const cookies = new Map<string, string>();
let root: string, store: TeamStore, owner: Member, member: Member, conversation: string, launch: string;
let catalog: ReturnType<typeof conversationCatalogSnapshot>;

const at = () => new Date().toISOString();
const at_ = { params: Promise.resolve({ id: "lane-alpha" }) }, atTask = { params: Promise.resolve({ id: "task-alpha" }) };
const role = { roleId: null, engine: "claude", model: "claude-opus-5-6", effort: "high", access: "read-write", promptScaffold: null };

function person(id: string, kind: Member["role"]): Member {
  const row: Member = { id, name: id, role: kind, status: "active", color: "teal", telegram: null, createdAt: at(), createdBy: "claim", revokedAt: null };
  store.insertMember(row);
  cookies.set(id, mintSession(store, id, "claim", { surface: "desktop", browser: "chrome" }, Date.now()).value);
  return row;
}

type Route = (request: NextRequest, context?: never) => Promise<Response>;
async function call(handler: unknown, actor: Member, url: string, context?: unknown, body?: unknown, method = "PATCH"): Promise<Response> {
  const request = new NextRequest(`http://localhost${url}`, { method: body === undefined ? "GET" : method,
    headers: { host: "localhost", origin: "http://localhost", cookie: `${MEMBER_COOKIE}=${cookies.get(actor.id)}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return (handler as Route)(request, context as never);
}
const read = async (response: Response) => { expect(response.status).toBe(200); return response.text(); };

const task = (id: string, project: string): BoardTask => ({ id, project, text: id, status: "inbox", placement: "unplaced", assignments: [], createdAt: at(), updatedAt: at() }) as unknown as BoardTask;

function lane(id: string, project: string, taskIds: string[], link: number): Pipeline {
  const row = buildPipeline({ id, project, task: `lane ${id}`, repoDir: root, taskIds, srcPath: null, srcConversationId: null, now: at(), state: "draft",
    stages: [{ id: "build", kind: "run", prompt: "build", next: null, effectiveRole: role }] as never });
  (row as { workLinks?: unknown }).workLinks = [{ kind: "issue", repository: `example/${project}`, number: link, addedAt: at() }];
  return row;
}

function spawn(project: string) {
  const { launchId, conversationId } = agentRegistry().beginSpawn("claude", root, { project, title: project });
  const sessionId = crypto.randomUUID(), transcript = path.join(root, `${sessionId}.jsonl`);
  agentRegistry().completeSpawn(launchId, { key: { engine: "claude", sessionId }, artifactPath: transcript, cwd: root, accountId: null,
    status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
  return { launchId, conversationId, path: transcript };
}

/** A finished lane whose attempt ran on one account and was limited on both. */
function finishedOn(accountId: string): Pipeline {
  const row = lane("lane-alpha", "repo-alpha", ["task-alpha"], 11);
  Object.assign(row, { state: "completed", closedAt: at(), cursor: null });
  row.runs[0]!.attempts = [{ n: 1, state: "passed", effectiveRole: role, launchId: null, conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null,
    expectedReviewHeadSha: null, reviewHeadSha: null, startedAt: at(), completedAt: at(), input: null, activatedBy: null, output: null, verdict: null, error: null,
    accountId, usageLimitedAccounts: [{ accountId: INSIDE, engine: "claude", resetsAt: RESET + 1 }, { accountId: OUTSIDE, engine: "claude", resetsAt: RESET }] }] as never;
  return row;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-records-"));
  process.env.LLV_STATE_DIR = root;
  process.env.LLV_RUNTIME_HOST_SOCKET = path.join(root, "none.sock");
  resetTeamStoreForTests();
  resetDoneCollectionsForTests();
  cookies.clear();
  catalog = conversationCatalogSnapshot();
  store = teamStore();
  setAgentRegistryForTests(new AgentRegistry(path.join(root, "registry.json")));
  owner = person("m_owner", "owner");
  member = person("m_member", "member");
  createWorkspace(store, owner, { id: SHARED, name: "Alpha", projects: ["repo-alpha"] });
  createWorkspace(store, owner, { id: OTHER, name: "Beta", projects: ["repo-beta"] });
  store.putWorkspaceMember(SHARED, member.id, "member", owner.id, at());
  ({ conversationId: conversation, launchId: launch } = spawn("repo-alpha"));
  const rows = [task("task-alpha", "repo-alpha"), task("task-beta", "repo-beta")];
  saveTasks(rows);
  saveTasks(rows, path.join(root, "tasks.json"));
  savePipelines([lane("lane-alpha", "repo-alpha", ["task-alpha", "task-beta"], 11), lane("lane-beta", "repo-beta", ["task-beta", "task-alpha"], 22)]);
});
afterEach(() => {
  replaceConversationCatalog([...catalog]);
  setAgentRegistryForTests(null);
  resetTeamStoreForTests();
  delete process.env.LLV_RUNTIME_HOST_SOCKET;
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

const LINK = "https://github.com/example/alpha/issues/33";

test("a task's pipelineIds name the lanes the reader reaches", async () => {
  const lanes = async (who: Member) => (JSON.parse(await read(await call(tasksGET, who, "/api/tasks?project=repo-alpha"))) as { tasks: { pipelineIds: string[] }[] }).tasks[0]!.pipelineIds;
  expect(await lanes(member)).toEqual(["lane-alpha"]);
  expect((await lanes(owner)).sort()).toEqual(["lane-alpha", "lane-beta"]);
});

for (const action of ["attachLinks", "detachLinks"]) test(`${action} on a task answers no link of a lane out of reach`, async () => {
  const edit = async (who: Member) => read(await call(taskPATCH, who, "/api/tasks/task-alpha", atTask, { [action]: [LINK] }));
  const seen = await edit(member);
  expect(seen).toContain("example/repo-alpha");
  expect(seen).not.toContain("example/repo-beta");
  expect(await edit(owner)).toContain("example/repo-beta");
});

for (const action of ["attach-link", "detach-link"]) test(`${action} on a lane answers no link of a lane out of reach`, async () => {
  if (action === "detach-link") await read(await call(pipelinePATCH, owner, "/api/pipelines/lane-alpha", at_, { action: "attach-link", link: LINK }));
  const seen = await read(await call(pipelinePATCH, member, "/api/pipelines/lane-alpha", at_, { action, link: LINK }));
  expect(seen).toContain("taskWorkLinks");
  expect(seen).not.toContain("example/repo-beta");
  expect(seen).not.toContain("task-beta");
  const whole = await read(await call(pipelinePATCH, owner, "/api/pipelines/lane-alpha", at_, { action, link: LINK }));
  expect(whole).toContain("example/repo-beta");
});

test("a lane names no task of a project out of reach, in the list and on its own", async () => {
  for (const [handler, url, context] of [[pipelinesGET, "/api/pipelines", undefined], [pipelinesGET, "/api/pipelines?project=repo-alpha", undefined], [pipelineGET, "/api/pipelines/lane-alpha", at_]] as const) {
    const seen = await read(await call(handler, member, url, context));
    expect(seen, url).toContain("task-alpha");
    expect(seen, url).not.toContain("task-beta");
    expect(await read(await call(handler, owner, url, context)), url).toContain("task-beta");
  }
});

/** A task of the shared project, holding a conversation of each project. */
function heldByBoth(): { held: BoardTask; own: string; foreign: { conversationId: string; path: string } } {
  const foreign = spawn("repo-beta");
  const row = (conversationId: string, file: string) => ({ conversationId, path: file, panePid: null, state: "delivered", error: null, at: at() });
  const held = { ...task("task-alpha", "repo-alpha"), assignments: [row(conversation, path.join(root, "own.jsonl")), row(foreign.conversationId, foreign.path)] } as unknown as BoardTask;
  return { held, own: conversation, foreign };
}

test("an assignment is read in the project of its own conversation, by whatever it is named", () => {
  const { held, own, foreign } = heldByBoth();
  const sources = { tasks: () => [held], lanes: () => [] };
  const mine = workspaceRecordsFor(workspaceScope(store, member.id), sources);
  expect(mine.task(held).assignments.map(row => row.conversationId)).toEqual([own]);
  const beta = spawn("repo-beta"), alpha = spawn("repo-alpha");
  const named = [{ launchId: beta.launchId }, { path: beta.path }, { launchId: alpha.launchId }, { path: alpha.path }, { conversationId: "conversation_unrecorded", path: "/t/unrecorded.jsonl" }];
  const loose = { ...held, assignments: named } as unknown as BoardTask;
  expect(mine.task(loose).assignments).toEqual(named.slice(2, 4) as never);
  expect(workspaceRecordsFor(workspaceScope(store, owner.id), sources).task(loose)).toBe(loose);

  /* The album reads the same assignments for the task's pictures. */
  const lanes = [lane("lane-beta", "repo-beta", ["task-alpha"], 22)];
  const album = readableAlbumDeps({ world: { task: () => held, pipelines: () => lanes }, seen: null } as never, project => project === "repo-alpha").world;
  expect(album.task("task-alpha")!.assignments.map(row => row.conversationId)).toEqual([own]);
  expect(album.pipelines("task-alpha")).toEqual([]);
  expect(foreign.conversationId).not.toBe(own);
});

for (const [name, days] of [["closed", 0], ["archived", 5], ["gone", null]] as const) test(`a conversation of another project stays off the task once its lane is ${name}`, async () => {
  const { held, own, foreign } = heldByBoth();
  const settled = new Date(Date.now() - (days ?? 0) * 86_400_000).toISOString();
  const closed = lane("lane-beta", "repo-beta", ["task-beta", "task-alpha"], 22);
  Object.assign(closed, { state: "completed", closedAt: settled, updatedAt: settled, cursor: null, terminalReap: { rounds: 1, stopped: 0, lastAt: settled, settledAt: settled } });
  savePipelines(days === null ? [] : [closed]);
  saveTasks([held, task("task-beta", "repo-beta")]);
  saveTasks([held, task("task-beta", "repo-beta")], path.join(root, "tasks.json"));
  const payload = { files: [], tasks: [held], flows: [], workflows: [], pipelines: [], projectCatalog: [], systemHealth: {} } as unknown as FilesResponse;
  const answers = async (who: Member) => [
    await read(await call(tasksGET, who, "/api/tasks?project=repo-alpha")),
    await read(await call(taskPATCH, who, "/api/tasks/task-alpha", atTask, { attachLinks: [LINK] })),
    JSON.stringify(workspaceFiles(workspaceScope(store, who.id), payload)),
  ];
  for (const text of await answers(member)) {
    expect(text).toContain(own);
    for (const hidden of [foreign.conversationId, foreign.path]) expect(text).not.toContain(hidden);
  }
  for (const text of await answers(owner)) expect(text).toContain(foreign.conversationId);
});

test("a lane names no task whose record the list leaves out", () => {
  const records = workspaceRecordsFor(workspaceScope(store, member.id), { tasks: () => [task("task-alpha", "repo-alpha")], lanes: () => [] });
  expect(records.lane(lane("lane-alpha", "repo-alpha", ["task-alpha", "task-omitted"], 11)).taskIds).toEqual(["task-alpha"]);
  expect(records.laneIds(["lane-omitted"])).toEqual([]);
});

const LANE_READS = [
  ["the list", pipelinesGET, "/api/pipelines", undefined, undefined],
  ["the filtered list", pipelinesGET, "/api/pipelines?project=repo-alpha", undefined, undefined],
  ["the record", pipelineGET, "/api/pipelines/lane-alpha", at_, undefined],
  ["a link edit's answer", pipelinePATCH, "/api/pipelines/lane-alpha", at_, { action: "attach-link", link: LINK }],
] as const;

test("with no account list a member's lane names no account and no reset", async () => {
  savePipelines([finishedOn(OUTSIDE)]);
  for (const [name, handler, url, context, body] of LANE_READS) {
    const seen = await read(await call(handler, member, url, context, body));
    for (const hidden of [OUTSIDE, INSIDE, String(RESET), String(RESET + 1)]) expect(seen, name).not.toContain(hidden);
    const whole = await read(await call(handler, owner, url, context, body));
    for (const known of [OUTSIDE, INSIDE, String(RESET), String(RESET + 1)]) expect(whole, name).toContain(known);
  }
});

test("a listed account stays on a member's lane with its reset; the others leave it", async () => {
  expect(bindAccountToProject("claude", INSIDE, "repo-alpha").ok).toBe(true);
  savePipelines([finishedOn(INSIDE)]);
  for (const [name, handler, url, context, body] of LANE_READS) {
    const seen = await read(await call(handler, member, url, context, body));
    expect(seen, name).toContain(`"accountId":"${INSIDE}"`);
    expect(seen, name).toContain(String(RESET + 1));
    expect(seen, name).not.toContain(OUTSIDE);
    expect(seen.replaceAll(String(RESET + 1), ""), name).not.toContain(String(RESET));
  }
});

test("a sentence the controller wrote loses the account it names, and only that", () => {
  bindAccountToProject("claude", INSIDE, "repo-alpha");
  const records = workspaceRecordsFor(workspaceScope(store, member.id), { tasks: () => [], lanes: () => [] });
  const line = (accountId: string) => {
    const row = { ...finishedOn(INSIDE), stateDetail: `waiting for claude capacity on account ${accountId}` } as Pipeline;
    return records.lane(row).stateDetail;
  };
  expect(line(OUTSIDE)).toBe("waiting for claude capacity");
  expect(line(INSIDE)).toBe(`waiting for claude capacity on account ${INSIDE}`);
  const report = { report: { summary: `the login of account "${OUTSIDE}" was tested` } };
  expect(records.answer("repo-alpha", report)).toEqual(report);
});

test("the board's lanes and conversations follow the project's account list", () => {
  bindAccountToProject("claude", INSIDE, "repo-alpha");
  const file = (targetAccountId: string) => ({ path: `/t/${targetAccountId}.jsonl`, project: "repo-alpha", engine: "claude", conversationId: `conversation_${targetAccountId}`,
    switchHold: { targetAccountId, reason: "limit", since: at() }, rateLimit: { accountId: targetAccountId, resetsAt: RESET } }) as unknown as FileEntry;
  const source = { files: [file(INSIDE), file(OUTSIDE)], tasks: [], flows: [], workflows: [], pipelines: [finishedOn(OUTSIDE)], projectCatalog: [], systemHealth: {} } as unknown as FilesResponse;
  const seen = workspaceFiles(workspaceScope(store, member.id), source);
  expect(seen.files.map(row => row.switchHold?.targetAccountId)).toEqual([INSIDE, ""]);
  expect(JSON.stringify([seen.pipelines, seen.files.map(({ switchHold, rateLimit }) => [switchHold, rateLimit])])).not.toContain(OUTSIDE);
  expect(workspaceFiles(workspaceScope(store, owner.id), source)).toBe(source);
});

const event = (seq: number, kind: string, accountId: string): RuntimeEvent => ({ schemaVersion: 1, seq, eventId: `evt-${seq}`, scope: runtimeScope("session", conversation), revision: seq, kind,
  occurredAt: at(), recordedAt: at(), producer: { kind: "claude-stream-broker", accountId }, causationId: null, correlationId: null, payload: { mark: `event-${seq}`, accountId } });

async function streamed(actor: Member, events: RuntimeEvent[]): Promise<string> {
  const abort = new AbortController();
  let served = false;
  const client = { waitEvents: async () => {
    if (served) { abort.abort(); return { reset: false, floorSeq: 0, events: [] }; }
    served = true;
    return { reset: false, floorSeq: 0, events };
  } };
  const host = spyOn(runtimeClient, "runtimeHostClient").mockReturnValue(client as never);
  try {
    const response = await (streamGET as Route)(new NextRequest("http://localhost/api/runtime/stream?after=0", { signal: abort.signal, headers: { host: "localhost", cookie: `${MEMBER_COOKIE}=${cookies.get(actor.id)}` } }));
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const text = new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    return text;
  } finally { host.mockRestore(); }
}

test("runtime sessions and live events name the accounts on the list", async () => {
  bindAccountToProject("claude", INSIDE, "repo-alpha");
  const session = (accountId: string) => ({ conversationId: conversation, sessionKey: { engine: "claude", sessionId: accountId }, accountId, attentionIds: [], recentReceipts: [], pendingReconfigure: { accountId } });
  const snapshot = { sessions: [session(INSIDE), session(OUTSIDE)], attentions: [], recentOperations: [], edges: [], tasks: [], flows: [], workflows: [], deployments: [] } as unknown as RuntimeSnapshot;
  const seen = await workspaceRuntime(workspaceScope(store, member.id), snapshot);
  expect(seen.sessions.map(row => [row.accountId, row.pendingReconfigure?.accountId])).toEqual([[INSIDE, INSIDE], [null, null]] as never);
  expect(await workspaceRuntime(workspaceScope(store, owner.id), snapshot)).toBe(snapshot);

  const events = [event(1, "session-status", INSIDE), event(2, "session-status", OUTSIDE), event(3, "limits", INSIDE)];
  const text = await streamed(member, events);
  expect(text).toContain("event-1");
  expect(text).toContain(`"accountId":"${INSIDE}"`);
  expect(text).toContain("event-2");
  expect(text).not.toContain(OUTSIDE);
  expect(text).not.toContain("event-3");
  const whole = await streamed(owner, events);
  for (const part of ["event-1", "event-2", "event-3", OUTSIDE]) expect(whole).toContain(part);
});

test("the cloud accounts of a project follow the list, where no list lets every account run", async () => {
  const rows = [{ accountId: INSIDE }, { accountId: OUTSIDE }];
  const spies = [
    spyOn(cloudEnvironments, "readCloudEnvironmentBindings").mockReturnValue({ bindings: rows, nextCursor: null } as never),
    spyOn(cloudTasks, "readClaudeCloudReadiness").mockReturnValue(rows as never),
  ];
  try {
    const get = async (handler: unknown, who: Member, url: string) => JSON.parse(await read(await call(handler, who, `${url}?project=repo-alpha`))) as Record<string, { accountId: string }[]>;
    const shown = async (who: Member) => {
      const settings = await get(settingsGET, who, "/api/projects/settings");
      return [(await get(cloudEnvironmentsGET, who, "/api/projects/cloud-environments")).bindings!, (await get(cloudTasksGET, who, "/api/projects/claude-cloud-tasks")).accounts!,
        settings.codexCloudEnvironments!, settings.claudeCloudReadiness!].map(list => list.map(row => row.accountId));
    };
    const every = (ids: string[]) => [ids, ids, ids, ids];
    expect(await shown(member)).toEqual(every([]));
    expect(await shown(owner)).toEqual(every([INSIDE, OUTSIDE]));
    for (const engine of ["claude", "codex"] as const) bindAccountToProject(engine, INSIDE, "repo-alpha");
    expect(await shown(member)).toEqual(every([INSIDE]));
  } finally { for (const spy of spies) spy.mockRestore(); }
});

test("the seat's status and the attach command name an account only where it is listed", async () => {
  bindAccountToProject("claude", INSIDE, "repo-alpha");
  for (const accountId of [INSIDE, OUTSIDE]) {
    const seat = spyOn(incumbent, "readOrchestratorIncumbent").mockResolvedValue({ engine: "claude", accountId } as never);
    const attach = spyOn(attachCommand, "resolveLaunchAttachCommand").mockReturnValue({ ok: true, value: { engine: "claude", accountId, accountLabel: `label of ${accountId}`, cwd: "/w", command: "claude", cdCommand: "cd /w", fullCommand: "claude" } } as never);
    try {
      const seen = async (who: Member) => [await read(await call(seatStatusGET, who, "/api/orchestrator/seat/status?project=repo-alpha")), await read(await call(attachGET, who, `/api/attach-command?path=spawn:${launch}`))];
      for (const text of await seen(owner)) expect(text).toContain(accountId);
      for (const text of await seen(member)) {
        if (accountId === INSIDE) expect(text).toContain(INSIDE);
        else expect(text).not.toContain(OUTSIDE);
        expect(text).toContain("claude");
      }
    } finally { seat.mockRestore(); attach.mockRestore(); }
  }
});

test("what a lane needs from the member repeats no account out of the list", async () => {
  const parked = { ...lane("lane-alpha", "repo-alpha", ["task-alpha"], 11), state: "needs_decision", stateDetail: `claude account ${OUTSIDE} is signed out` } as Pipeline;
  savePipelines([parked]);
  const read_ = spyOn(board, "operatorBoardRepresentation").mockResolvedValue({ files: [], tasks: [], pipelines: [parked] } as never);
  try {
    const ask = async (who: Member) => {
      const response = await (needsYouPOST as Route)(new NextRequest("http://localhost/api/attention/needs-you", { method: "POST",
        headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json", cookie: `${MEMBER_COOKIE}=${cookies.get(who.id)}` }, body: JSON.stringify({ project: "repo-alpha", full: true }) }));
      return read(response);
    };
    expect(await ask(owner)).toContain(OUTSIDE);
    const seen = await ask(member);
    expect(seen).toContain("lane-alpha");
    expect(seen).not.toContain(OUTSIDE);
  } finally { read_.mockRestore(); }
});

/** The seat of repo-alpha, launched on the account and carrying what the store keeps of it. */
function seated(accountId: string): void {
  const clientRequestId = "seat-records-0001";
  const begun = beginOrchestratorSeatIntent({ project: "repo-alpha", mandate: "m", clientRequestId, mode: "existing", conversationId: conversation, engine: "claude", model: "claude-opus-5-6" } as never) as unknown as { seat: { seatEpoch: number } };
  completeOrchestratorSeatIntent({ project: "repo-alpha", clientRequestId, seatEpoch: begun.seat.seatEpoch, conversationId: conversation, path: null, engine: "claude" } as never);
  const file = readOrchestratorSeatStore(["slots", "revocations", "history"]).file!;
  const seat = file.seats["repo-alpha"]!;
  Object.assign(seat, { authCredentialBaseline: { engine: "claude", accountId, stamp: "stamp-of-login", scope: "seat-auth-baseline:repo-alpha:1" } });
  Object.assign(seat.intent, { automaticReplacement: { conversationId: conversation, seatEpoch: begun.seat.seatEpoch, quotaAccountId: accountId } });
  writeStoredSeatRecord(file);
}

test("the seat panel names a listed account and no other, and no login of any", async () => {
  bindAccountToProject("claude", INSIDE, "repo-alpha");
  for (const accountId of [INSIDE, OUTSIDE]) {
    seated(accountId);
    const seen = await read(await call(seatGET, member, "/api/orchestrator/seat?project=repo-alpha"));
    expect(seen).toContain(conversation);
    expect(seen).not.toContain("stamp-of-login");
    if (accountId === INSIDE) expect(seen).toContain(`"quotaAccountId":"${INSIDE}"`);
    else expect(seen).not.toContain(OUTSIDE);
    const whole = await read(await call(seatGET, owner, "/api/orchestrator/seat?project=repo-alpha"));
    expect(whole).toContain(`"quotaAccountId":"${accountId}"`);
    expect(whole).toContain("stamp-of-login");
  }
});

test("a pending seat, its last failure and a designation's answer name no unlisted account", async () => {
  bindAccountToProject("claude", INSIDE, "repo-alpha");
  const seat = (accountId: string) => ({ project: "repo-alpha", engine: "claude", conversationId: conversation, authCredentialBaseline: { engine: "claude", accountId, stamp: "s" },
    intent: { automaticReplacement: { quotaAccountId: accountId }, launch: { engine: "claude", accountId } } });
  for (const accountId of [INSIDE, OUTSIDE]) {
    const body = { seat: seat(accountId), pending: seat(accountId), lastFailure: { error: `claude account ${accountId} is signed out` } };
    const spy = spyOn(seatCommand, "executeOrchestratorSeatRequest").mockResolvedValue({ status: 200, body } as never);
    try {
      const post = async (who: Member) => read(await call(seatPOST, who, "/api/orchestrator/seat", undefined, { project: "repo-alpha", action: "designate" }, "POST"));
      const seen = JSON.parse(await post(member));
      const id = accountId === INSIDE ? INSIDE : null;
      for (const row of [seen.seat, seen.pending]) {
        expect(row.authCredentialBaseline).toBeUndefined();
        expect(row.intent).toEqual({ automaticReplacement: { quotaAccountId: id }, launch: { engine: "claude", accountId: id } });
      }
      expect(seen.lastFailure.error).toBe(id ? `claude account ${id} is signed out` : "claude account is signed out");
      expect(JSON.parse(await post(owner))).toEqual(body);
    } finally { spy.mockRestore(); }
  }
});

test("every account-switch answer names a listed account and no other", async () => {
  bindAccountToProject("claude", INSIDE, "repo-alpha");
  const url = `/api/conversations/${conversation}/migration`, context = { params: Promise.resolve({ conversationId: conversation }) };
  const post = async (who: Member, action: string) => read(await call(migrationPOST, who, url, context, { action }, "POST"));
  for (const accountId of [INSIDE, OUTSIDE]) {
    const stored = spawn("repo-alpha").conversationId;
    (agentRegistry() as unknown as { mutate(run: (file: { conversations: Record<string, { generations: { accountId: string | null }[] }> }) => void): void })
      .mutate(file => { file.conversations[stored]!.generations.at(-1)!.accountId = accountId; });
    const at_ = { params: Promise.resolve({ conversationId: stored }) };
    const kept = async (who: Member) => read(await call(migrationPOST, who, `/api/conversations/${stored}/migration`, at_, { action: "keep-current" }, "POST"));
    expect(await kept(owner)).toContain(accountId);
    if (accountId === INSIDE) expect(await kept(member)).toContain(INSIDE); else expect(await kept(member)).not.toContain(OUTSIDE);

    const record = { id: conversation, engine: "claude", generations: [{ id: "g", accountId }], migration: { phase: "queued", targetId: accountId, targetLabel: accountId }, reconfigure: { target: { accountId } } };
    const bodies = { reseat: { reseat: "requested", phase: "queued", targetId: accountId, targetLabel: accountId, conversation: record }, "already-migrating": { reseat: "already-migrating", phase: "queued", conversation: record },
      withdraw: { withdraw: "withdrawn", conversation: record }, cancel: { cancel: "cancelled", conversation: record } };
    for (const [action, body] of Object.entries(bodies)) {
      const spy = spyOn(migrationCommand, "applyConversationMigration").mockResolvedValue({ status: 200, body } as never);
      try {
        const seen = await post(member, action);
        expect(seen, action).toContain(conversation);
        if (accountId === INSIDE) expect(JSON.parse(seen), action).toEqual(body);
        else expect(seen, action).not.toContain(OUTSIDE);
        expect(JSON.parse(await post(owner, action)), action).toEqual(body);
      } finally { spy.mockRestore(); }
    }
  }
});

const PICTURE = { src: "/api/image?done=x&media=y", caption: "beta picture" };
/** A Done row as the projector stores it: its words, icon and picture come from the lane's first task. */
const doneRow = (key: string, kind: DoneItemV1["kind"], taskIds: string[], refs: DoneItemV1["refs"] = {}): DoneItemV1 => ({ key, kind, look: "visible", project: "repo-alpha", at: at(), createdAt: at(),
  title: taskIds[0] === "task-beta" ? "words of beta" : "words of alpha", icon: "beta-icon", refs: { ...refs, taskIds }, frame: PICTURE, frameCheckedAt: at(), acknowledgedAt: null, acknowledgedBy: null });

test("a Done row says nothing of a task out of reach, and serves no picture of it", async () => {
  const rows = [doneRow("pipeline:lane-alpha:passed", "pipeline", ["task-beta", "task-alpha"], { pipelineId: "lane-alpha" }),
    doneRow("pr:example/alpha#7", "pr", ["task-beta"], { pr: { repository: "example/alpha", number: 7, url: "https://github.com/example/alpha/pull/7" } }),
    doneRow("task:task-beta", "task", ["task-beta"]), doneRow("task:task-alpha", "task", ["task-alpha"])];
  writeDoneProjection({ upserts: rows, limitEpisodes: {} } as never, Date.now());
  type Answer = { items?: DoneItemV1[]; changed?: DoneItemV1[] };
  const items = async (who: Member) => (JSON.parse(await read(await call(doneGET, who, "/api/attention/done"))) as Answer).items!;
  const check = (seen: DoneItemV1[]) => {
    const row = (key: string) => seen.find(item => item.key === key);
    expect(row(rows[0]!.key)).toMatchObject({ title: "task-alpha", icon: null, frame: null, refs: { pipelineId: "lane-alpha", taskIds: ["task-alpha"] } });
    expect(row(rows[1]!.key)).toMatchObject({ title: "#7", icon: null, frame: null });
    expect(row(rows[2]!.key)).toBeUndefined();
    expect(row(rows[3]!.key)).toMatchObject({ title: "words of alpha", frame: PICTURE });
    expect(JSON.stringify(seen)).not.toMatch(/task-beta|words of beta|beta-icon.*lane-alpha/);
  };
  check(await items(member));
  expect((await items(owner)).map(row => [row.key, row.title, row.icon, row.frame, row.refs]).sort()).toEqual(rows.map(row => [row.key, row.title, row.icon, row.frame, row.refs]).sort() as never);

  /* The gate refuses the picture; a readable row's request reaches the store, which holds no bytes here. */
  const picture = async (who: Member, key: string) => (await call(imageGET, who, `/api/image?${new URLSearchParams({ done: key, media: "a".repeat(64) })}`)).status;
  const none = await picture(owner, rows[0]!.key);
  expect(none).not.toBe(403);
  expect([await picture(member, rows[0]!.key), await picture(member, rows[1]!.key), await picture(member, rows[3]!.key)]).toEqual([403, 403, none]);

  check((JSON.parse(await read(await call(donePOST, member, "/api/attention/done", undefined, { keys: rows.map(row => row.key), surface: "desktop" }, "POST"))) as Answer).changed!);
});

const observed = async (who: Member, name: ObserverToolName, args: Record<string, unknown>) => JSON.stringify(await callObserverTool(name, args, observerPrincipal(store, who.id), productionObserverSources()));

test("the observer's cards name no lane, link or conversation out of reach", async () => {
  const { held, own, foreign } = heldByBoth();
  saveTasks([held, task("task-beta", "repo-beta")]);
  saveTasks([held, task("task-beta", "repo-beta")], path.join(root, "tasks.json"));
  for (const [name, args] of [["get_card", { taskId: "task-alpha" }], ["list_cards", { project: "repo-alpha" }]] as const) {
    const seen = await observed(member, name, args);
    expect(seen).toContain("lane-alpha");
    expect(seen).not.toContain("beta");
    expect(seen).not.toContain(foreign.conversationId);
    expect(await observed(owner, name, args)).toContain("lane-beta");
  }
  const card = await observed(member, "get_card", { taskId: "task-alpha" });
  expect(card).toContain("example/repo-alpha");
  expect(card).toContain(own);
  const whole = await observed(owner, "get_card", { taskId: "task-alpha" });
  for (const known of ["example/repo-beta", foreign.conversationId]) expect(whole).toContain(known);
});

test("what waits on the owner and the event feed name a listed account and no other to an observer", async () => {
  bindAccountToProject("claude", INSIDE, "repo-alpha");
  for (const accountId of [INSIDE, OUTSIDE]) {
    const line = `claude account ${accountId} is signed out`;
    const parked = { ...lane("lane-alpha", "repo-alpha", ["task-alpha"], 11), state: "needs_decision", stateDetail: line } as Pipeline;
    savePipelines([parked]);
    const event = { id: "e", seq: 1, at: at(), type: "stage_failed", state: "failed", project: "repo-alpha", pipelineId: "lane-alpha", stageId: null, attempt: null, conversationId: null, role: null, summary: line };
    const spies = [spyOn(board, "operatorBoardRepresentation").mockResolvedValue({ files: [], tasks: [], pipelines: [parked] } as never),
      spyOn(lifecycle, "readLifecycleJournal").mockReturnValue({ version: 1, lastSeq: 1, events: [event], retired: [] } as never)];
    try {
      for (const [name, args] of [["list_waiting_on_owner", { project: "repo-alpha" }], ["events_since", { project: "repo-alpha" }]] as const) {
        const seen = await observed(member, name, args);
        expect(seen, name).toContain("lane-alpha");
        if (accountId === INSIDE) expect(seen, name).toContain(INSIDE); else expect(seen, name).not.toContain(OUTSIDE);
        expect(await observed(owner, name, args), name).toContain(accountId);
      }
    } finally { for (const spy of spies) spy.mockRestore(); }
  }
});
