import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import * as board from "@/app/api/files/operatorProjection";
import { POST as dismissPOST } from "@/app/api/attention/dismissals/route";
import { GET as doneGET, POST as donePOST } from "@/app/api/attention/done/route";
import { POST as needsYouPOST } from "@/app/api/attention/needs-you/route";
import { GET as attachGET } from "@/app/api/attach-command/route";
import { POST as migrationPOST } from "@/app/api/conversations/[conversationId]/migration/route";
import { GET as conversationsGET } from "@/app/api/conversations/route";
import { GET as filesGET } from "@/app/api/files/route";
import { GET as imageGET } from "@/app/api/image/route";
import * as incumbent from "@/app/api/orchestrator/seat/status/incumbent";
import { GET as cloudTasksGET } from "@/app/api/projects/claude-cloud-tasks/route";
import { GET as cloudEnvironmentsGET } from "@/app/api/projects/cloud-environments/route";
import { GET as settingsGET } from "@/app/api/projects/settings/route";
import { DELETE as pipelineDELETE, GET as pipelineGET, PATCH as pipelinePATCH } from "@/app/api/pipelines/[id]/route";
import { GET as pipelinesGET, POST as pipelinesPOST } from "@/app/api/pipelines/route";
import { GET as seatStatusGET } from "@/app/api/orchestrator/seat/status/route";
import { GET as seatGET, POST as seatPOST } from "@/app/api/orchestrator/seat/route";
import { POST as rotatePOST } from "@/app/api/orchestrator/rotate/route";
import { GET as provenanceGET } from "@/app/api/log/provenance/route";
import { GET as progressGET } from "@/app/api/runtime/delivery-progress/route";
import { GET as snapshotGET } from "@/app/api/runtime/snapshot/route";
import { GET as streamGET } from "@/app/api/runtime/stream/route";
import { DELETE as assignmentDELETE, PATCH as assignmentPATCH, POST as assignmentPOST } from "@/app/api/tasks/[id]/assignment/route";
import { GET as prototypesGET, POST as prototypesPOST } from "@/app/api/tasks/[id]/prototypes/route";
import { PATCH as taskPATCH } from "@/app/api/tasks/[id]/route";
import { GET as tasksGET } from "@/app/api/tasks/route";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import * as migrationCommand from "@/lib/accounts/migration/conversationCommand";
import { bindAccountToProject } from "@/lib/accounts/projectBindings";
import { createManagedCodexAccount } from "@/lib/accounts/codex";
import type { AttachCommand } from "@/lib/agent/attachCommand";
import { AgentRegistry, agentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { dismissAttention } from "@/lib/attention/dismissals";
import { resetDoneCollectionsForTests, writeDoneProjection } from "@/lib/done/store";
import type { DoneItemV1 } from "@/lib/done/types";
import * as lifecycle from "@/lib/lifecycle/journal";
import { observerPrincipal, productionObserverSources } from "@/lib/mcp/observer/sources";
import { callObserverTool, type ObserverToolName } from "@/lib/mcp/observer/tools";
import * as workerSlots from "@/lib/state/workerSlots";
import * as seatCommand from "@/lib/orchestrator/seatCommand";
import { readOrchestratorSeatStore } from "@/lib/orchestrator/seatStore";
import { writeStoredSeatRecord } from "@/lib/orchestrator/seatStoreFixture";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { pipelineCreationQueueDir } from "@/lib/pipelines/creationQueue";
import * as engine from "@/lib/pipelines/engine";
import { archiveSettledPipelines, buildPipeline, createPipelineWithDelivery, savePipelines } from "@/lib/pipelines/store";
import type { Pipeline } from "@/lib/pipelines/types";
import * as cloudTasks from "@/lib/projects/claudeCloudTasks";
import * as cloudEnvironments from "@/lib/projects/codexCloudEnvironments";
import * as aliases from "@/lib/projects/aliases";
import * as deliveryWorker from "@/lib/prototypeReview/deliveryWorker";
import { readPrototypeReviews, withPrototypeReviewSummaries } from "@/lib/prototypeReview/read";
import { agentMessageOrigin, delegatusMessageOrigin } from "@/lib/runtime/agentMessageAuthor";
import { FileClaudeDeliveryLedger } from "@/lib/runtime/claudeStreamBrokerHost";
import * as runtimeClient from "@/lib/runtime/client";
import { deliveryProgressStore, setDeliveryProgressStoreForTests } from "@/lib/runtime/deliveryProgress";
import * as occurrences from "@/lib/runtime/deliveredMessageOccurrences";
import { runtimeScope, type RuntimeEvent, type RuntimeSnapshot } from "@/lib/runtime/contracts";
import { catalogEntryToFileEntry, conversationCatalogSnapshot, replaceConversationCatalog } from "@/lib/scanner/conversationCatalog";
import { setFilesResponseWorkerRuntimeForTests, shutdownFilesResponseWorker } from "@/lib/scanner/filesResponseWorker";
import { projectForCwd } from "@/lib/scanner/describe";
import { scanRootEntries } from "@/lib/scanner/roots";
import * as scanCache from "@/lib/scanner/scanCache";
import { StoreBusyBeforeAdmissionError } from "@/lib/state/fileTransaction";
import { readableAlbumDeps } from "@/lib/taskAlbum/world";
import * as taskCommands from "@/lib/tasks/commands";
import type { BoardTask } from "@/lib/tasks/types";
import { loadTasksForList, saveTasks } from "@/lib/tasks/store";
import type { FileEntry, FilesResponse } from "@/lib/types";

import type { Member } from "./contract";
import { MEMBER_COOKIE, mintSession } from "./sessions";
import { resetTeamStoreForTests, teamStore, type TeamStore } from "./store";
import { workspaceScope } from "./workspaceAccess";
import { workspaceEventReader, workspaceFiles, workspaceRuntime } from "./workspaceProjection";
import { createWorkspaceFilesResponder } from "./workspaceFilesResponse";
import { workspaceRecordsFor } from "./workspaceRecords";
import { workspaceRoute } from "./workspaceRoute";
import { MEMBER_REFUSAL_ROUTES } from "./workspaceRoutes";
import { createWorkspace, placeProject } from "./workspaces";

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
let sandbox: string, root: string, store: TeamStore, owner: Member, member: Member, conversation: string;
let catalog: ReturnType<typeof conversationCatalogSnapshot>;

const at = () => new Date().toISOString();
const STAMP = "2026-12-24T00:00:00.000Z";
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
  // Managed homes are siblings of the state directory.
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-records-"));
  root = path.join(sandbox, "state");
  fs.mkdirSync(root);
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
  conversation = spawn("repo-alpha").conversationId;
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
  fs.rmSync(sandbox, { recursive: true, force: true });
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

test("the seat's status names an account only where it is listed", async () => {
  bindAccountToProject("claude", INSIDE, "repo-alpha");
  for (const accountId of [INSIDE, OUTSIDE]) {
    const seat = spyOn(incumbent, "readOrchestratorIncumbent").mockResolvedValue({ engine: "claude", accountId } as never);
    try {
      const seen = async (who: Member) => read(await call(seatStatusGET, who, "/api/orchestrator/seat/status?project=repo-alpha"));
      expect(await seen(owner)).toContain(accountId);
      const text = await seen(member);
      if (accountId === INSIDE) expect(text).toContain(INSIDE);
      else expect(text).not.toContain(OUTSIDE);
      expect(text).toContain("claude");
    } finally { seat.mockRestore(); }
  }
});

for (const worker of [false, true]) test(`attach checks the account and launcher before composing a ${worker ? "worker" : "direct"} command`, async () => {
  const account = createManagedCodexAccount("Terminal fixture", { id: INSIDE });
  const launcher = spawn("repo-beta");
  const sessionId = ["a".repeat(8), "bbbb", "cccc", "dddd", "e".repeat(12)].join("-");
  const file = path.join(account.sessionsDir, `rollout-${sessionId}.jsonl`);
  fs.mkdirSync(account.sessionsDir, { recursive: true });
  fs.writeFileSync(file, "");
  const begun = agentRegistry().beginSpawnRequest({
    engine: "codex", cwd: root, transport: "structured", accountId: account.id, origin: { kind: "operator" },
    explicitProject: "repo-alpha", launchProfile: emptyLaunchProfile({ cwd: root, project: "repo-alpha", title: "Resume a terminal session" }),
    launcher: worker ? { conversationId: launcher.conversationId, notify: true } : null,
  });
  if (begun.kind !== "created") throw new Error("expected a launch");
  const { launchId } = begun.receipt;
  agentRegistry().completeSpawn(launchId, { key: { engine: "codex", sessionId }, artifactPath: file, cwd: root, accountId: account.id,
    status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
  const row = { path: file, root: "codex-sessions", engine: "codex", kind: "session", project: "repo-alpha" };
  // Only the two external CLI inventory reads need a fixture. The command,
  // account home and worker policy all come from the production resolvers.
  const previousBinary = process.env.LLV_CODEX_BINARY;
  const binary = path.join(root, "codex-inventory");
  fs.writeFileSync(binary, `#!/bin/sh
case "$*" in
  "features list") echo 'multi_agent stable true' ;;
  *"mcp list --json") echo '[{"name":"viewer"}]' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const scan = spyOn(scanCache, "cachedFileScan");
  const attach = (who: Member, target: string) => call(attachGET, who, `/api/attach-command?path=${encodeURIComponent(target)}`);
  const launch = `spawn:${launchId}`;
  // Scan lag uses the receipt. Once scanned the same URL resolves by path.
  const paths = [[launch, []], [file, [row]], [launch, [row]]] as const;
  const check = async (who: Member, listed: boolean, visible: boolean) => {
    for (const [target, files] of paths) {
      scan.mockResolvedValue({ snapshot: { files } } as never);
      const response = await attach(who, target);
      const body = await response.text();
      if (!visible) expect(body).not.toContain(launcher.conversationId);
      if (!listed) {
        expect(response.status).toBe(403);
        expect(body).not.toContain(account.id);
        expect(body).not.toContain(account.label);
        expect(body).not.toContain(sessionId);
        continue;
      }
      expect(response.status, body).toBe(200);
      const result = JSON.parse(body) as AttachCommand;
      expect(result.accountId).toBe(account.id);
      for (const command of [result.command, result.fullCommand]) {
        expect(command).toContain(account.home);
        expect(command).toContain(`resume ${sessionId}`);
        expect(command.includes("send_message_to_user_async")).toBe(worker);
        expect(command.includes(launcher.conversationId)).toBe(worker && visible);
      }
    }
  };
  try {
    process.env.LLV_CODEX_BINARY = binary;
    expect((await attach(member, `spawn:${launcher.launchId}`)).status).toBe(403);
    await check(member, false, false);
    await check(owner, true, true);
    bindAccountToProject("claude", account.id, "repo-alpha");
    await check(member, false, false);
    bindAccountToProject("codex", account.id, "repo-alpha");
    await check(member, true, false);
    store.putWorkspaceMember(OTHER, member.id, "member", owner.id, STAMP);
    await check(member, true, true);
    // The registry still names the listed account, but the CLI follows the
    // transcript to its actual home. A refusal must survive receipt fallback.
    const hidden = createManagedCodexAccount("Other terminal", { id: OUTSIDE });
    const moved = path.join(hidden.sessionsDir, path.basename(file));
    fs.mkdirSync(hidden.sessionsDir, { recursive: true });
    fs.renameSync(file, moved);
    fs.symlinkSync(moved, file);
    for (const target of [file, launch]) {
      const response = await attach(member, target);
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain(hidden.id);
    }
  } finally {
    scan.mockRestore();
    if (previousBinary === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = previousBinary;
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
const doneRow = (key: string, kind: DoneItemV1["kind"], taskIds: string[], refs: DoneItemV1["refs"] = {}): DoneItemV1 => ({ key, kind, look: "visible", project: "repo-alpha", at: STAMP, createdAt: STAMP,
  title: taskIds[0] === "task-beta" ? "words of beta" : "words of alpha", icon: "beta-icon", refs: { ...refs, taskIds }, frame: PICTURE, frameCheckedAt: STAMP, acknowledgedAt: null, acknowledgedBy: null });

for (const order of ["oldest", "newest"]) test(`a Done row says nothing of a task out of reach, and serves no picture of it, the lane's row ${order}`, async () => {
  const noon = Date.now() - 3_600_000;
  const rows = [doneRow("pipeline:lane-alpha:passed", "pipeline", ["task-beta", "task-alpha"], { pipelineId: "lane-alpha" }),
    doneRow("pr:example/alpha#7", "pr", ["task-beta"], { pr: { repository: "example/alpha", number: 7, url: "https://github.com/example/alpha/pull/7" } }),
    doneRow("task:task-beta", "task", ["task-beta"]), doneRow("task:task-alpha", "task", ["task-alpha"])]
    .map((row, minute) => ({ ...row, at: new Date(noon + (order === "oldest" ? minute : -minute) * 60_000).toISOString() }));
  writeDoneProjection({ upserts: rows, limitEpisodes: {} } as never, Date.now());
  type Answer = { items?: DoneItemV1[]; changed?: DoneItemV1[] };
  const items = async (who: Member) => (JSON.parse(await read(await call(doneGET, who, "/api/attention/done"))) as Answer).items!;
  const check = (seen: DoneItemV1[]) => {
    const row = (key: string) => seen.find(item => item.key === key);
    expect(row(rows[0]!.key)).toMatchObject({ title: "task-alpha", icon: null, frame: null, refs: { pipelineId: "lane-alpha", taskIds: ["task-alpha"] } });
    expect(row(rows[1]!.key)).toMatchObject({ title: "#7", icon: null, frame: null });
    expect(row(rows[2]!.key)).toBeUndefined();
    expect(row(rows[3]!.key)).toMatchObject({ title: "words of alpha", icon: "beta-icon", frame: PICTURE });
    expect(JSON.stringify(seen)).not.toMatch(/task-beta|words of beta/);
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

/*
 * A record of the shared project can name a conversation of another one: who
 * created a lane, wrote a note or launched a conversation. Each record below is
 * built twice, naming a conversation of either project in every field that can.
 */
type Named = { conversationId: string; path: string; launchId: string };
const said = (named: Named) => [named.conversationId, named.path, named.launchId];
const actor = (named: Named) => ({ kind: "agent", role: "orchestrator", conversationId: named.conversationId, via: { deputy: named.conversationId } });
const memberRecords = (rows: { tasks?: BoardTask[]; lanes?: Pipeline[] } = {}) => workspaceRecordsFor(workspaceScope(store, member.id), { tasks: () => rows.tasks ?? [], lanes: () => rows.lanes ?? [] });
const withoutBeta = (value: unknown, beta: Named, about: string) => { const text = JSON.stringify(value); for (const hidden of said(beta)) expect(text, about).not.toContain(hidden); };

function laneNaming(named: Named): Pipeline {
  const row = finishedOn("");
  Object.assign(row, { createdAt: STAMP, updatedAt: STAMP, closedAt: STAMP, workLinks: [] });
  Object.assign(row.runs[0]!.attempts[0]!, { startedAt: STAMP, completedAt: STAMP });
  row.runs[0]!.attempts[0]!.usageLimitedAccounts = [];
  row.runs[0]!.attempts[0]!.accountId = null;
  Object.assign(row.runs[0]!.attempts[0]!, {
    conversationId: named.conversationId, agentPath: named.path, launchId: named.launchId,
    launchedBy: { actor: actor(named), at: STAMP }, report: { seq: 1, at: STAMP, actor: actor(named), summary: "built" },
    restoreContinuation: { conversationId: named.conversationId, transcriptPath: named.path, clientMessageId: "m" },
    restartContext: { previousAttempt: 1, transcriptPath: named.path }, startupOwnerWait: { launchId: named.launchId, deadline: STAMP },
    priorWriterStops: [{ conversationId: named.conversationId, tries: 1, lastAt: STAMP, error: null }],
    retiredLaunches: [{ launchId: named.launchId, conversationId: named.conversationId, error: "gone", retiredAt: STAMP }],
    runtimeSwitches: [{ id: "s", actor: actor(named), from: { conversationId: named.conversationId, launchId: named.launchId, sessionId: null, agentPath: named.path } }],
  });
  Object.assign(row, {
    srcPath: named.path, srcConversationId: named.conversationId, srcDeputyConversationId: named.conversationId,
    conversationSource: { conversationId: named.conversationId, branch: "b", head: "h", capturedAt: STAMP },
    delivery: { ...row.delivery, journal: [{ at: STAMP, kind: "claim", ownerId: "lane-alpha", epoch: 1, conversationId: named.conversationId, reason: "start" }] },
    stateDetail: `paused by orchestrator ${named.conversationId} (parallel self ${named.conversationId})`,
    pause: { reason: "r", actor: actor(named) }, dismissedBy: { kind: "manager", conversationId: named.conversationId, role: null, via: { deputy: named.conversationId } },
    attentionRoute: { key: "lane:lane-alpha:lane-decision:1", owner: "seat", seat: named.conversationId },
    remoteAction: { id: "a", action: "takeover", state: "settled", fence: "f", at: STAMP, actor: actor(named), retryReceipt: { launchId: named.launchId, state: "live" } },
    graphEdits: [{ seq: 1, at: STAMP, actor: actor(named), summary: "edge" }], stageReports: [{ seq: 1, at: STAMP, actor: actor(named), stageId: "build", summary: null }],
    decisionAnswers: [{ clientRequestId: "c", question: "q", answer: "a", actor: actor(named), at: STAMP }],
    reviewGrants: [{ stageId: "build", actor: actor(named), at: STAMP }], reviewAcceptances: [{ stageId: "build", actor: actor(named), at: STAMP }],
  });
  return row;
}

function taskNaming(named: Named): BoardTask {
  return { ...task("task-alpha", "repo-alpha"), createdAt: STAMP, updatedAt: STAMP, status: "done", doneAt: STAMP,
    note: { text: "what stands now", author: { kind: "orchestrator", conversationId: named.conversationId }, updatedAt: STAMP },
    summary: { headline: "h", text: "t", author: { kind: "agent", conversationId: named.conversationId }, updatedAt: STAMP },
    statusBy: { actor: actor(named), from: "inbox", at: STAMP }, progress: { value: 40, setAt: STAMP, by: actor(named) },
    hold: { kind: "worker", note: "waits", since: STAMP, by: "agent", conversationId: named.conversationId },
    steps: [{ id: "one", text: "step", state: "open", hold: { kind: "worker", note: "n", since: STAMP, by: "agent", conversationId: named.conversationId } }],
    dueHistory: { firstAt: STAMP, slips: 1, last: { at: STAMP, from: STAMP, to: STAMP, by: "agent", conversationId: named.conversationId } },
    origin: { kind: "conversation", key: named.conversationId, refinement: "titled", refinedBy: named.conversationId },
    source: { path: named.path, ts: null, text: "asked", fingerprint: "f", engine: "claude" },
    assignments: [{ conversationId: named.conversationId, launchId: named.launchId, path: named.path, panePid: null, state: "delivered", error: null, at: STAMP }],
    doneAdmissions: said(named).sort(), groupHidden: { at: STAMP, by: "agent", admitted: said(named).sort() } } as unknown as BoardTask;
}

function rowNaming(named: Named): FileEntry {
  return { path: path.join(root, "own.jsonl"), conversationId: conversation, project: "repo-alpha", engine: "claude", root: "claude-projects", kind: "session", title: "own", mtime: 1,
    parent: named.path, parentRemoved: { conversationId: named.conversationId, path: named.path },
    supersededBy: { conversationId: named.conversationId, path: named.path, at: STAMP, reason: "stage-retry", tailConversationId: named.conversationId, tailPath: named.path },
    continues: { conversationId: named.conversationId, path: named.path, round: 2 }, predecessorPath: named.path,
    durableLineage: { kind: "spawn", role: "builder", depth: 1, parentConversationId: named.conversationId, reviewsConversationId: named.conversationId,
      memberships: [{ kind: "pipeline", containerId: "lane-alpha", role: "builder", slot: "s", stageId: "build", stageOrder: 0, round: 1, parentConversationId: named.conversationId }] },
    stuckDelivery: { since: STAMP, attempts: 1, state: "held", origin: { kind: "agent", role: "orchestrator", conversationId: named.conversationId } },
    attentionDismissal: { at: STAMP, by: { kind: "agent", conversationId: named.conversationId, role: null } },
    attentionRoute: { key: "reason:own", owner: "seat", seat: named.conversationId } } as unknown as FileEntry;
}

test("a lane names the conversations of readable projects and no other, in every field", () => {
  const alpha = spawn("repo-alpha"), beta = spawn("repo-beta");
  const records = memberRecords({ tasks: [task("task-alpha", "repo-alpha")] });
  const seen = records.lane(laneNaming(beta));
  withoutBeta(seen, beta, "lane");
  expect(seen).toMatchObject({ srcPath: null, srcConversationId: null, srcDeputyConversationId: null, stateDetail: "paused by orchestrator" });
  expect(seen.conversationSource).toBeUndefined();
  expect(seen.graphEdits![0]!.actor).toMatchObject({ kind: "agent", role: "orchestrator", conversationId: null });
  expect(records.lane(laneNaming(alpha))).toEqual(laneNaming(alpha));
  expect(workspaceRecordsFor(workspaceScope(store, owner.id)).lane(laneNaming(beta)).srcPath).toBe(beta.path);
});

test("a task keeps what was written and names no author, launcher or source out of reach", () => {
  const alpha = spawn("repo-alpha"), beta = spawn("repo-beta");
  const seen = memberRecords().task(taskNaming(beta));
  withoutBeta(seen, beta, "task");
  expect(seen.note).toMatchObject({ text: "what stands now", author: { kind: "orchestrator", conversationId: null } });
  expect(seen).toMatchObject({ summary: { headline: "h", author: { kind: "agent" } }, statusBy: { actor: { role: "orchestrator" } }, progress: { value: 40 },
    hold: { note: "waits" }, dueHistory: { slips: 1, last: { by: "agent" } }, origin: { kind: "conversation", refinement: "titled" }, source: { text: "asked" }, assignments: [] });
  expect(memberRecords().task(taskNaming(alpha))).toEqual(taskNaming(alpha));
  const whole = taskNaming(beta);
  expect(workspaceRecordsFor(workspaceScope(store, owner.id)).task(whole)).toBe(whole);
});

test("a task names no lane out of reach as its origin, its step or the writer of its summary", () => {
  const rows = { tasks: [task("task-alpha", "repo-alpha")], lanes: [lane("lane-alpha", "repo-alpha", [], 1), lane("lane-beta", "repo-beta", [], 2)] };
  const naming = (id: string) => ({ ...rows.tasks[0]!, origin: { kind: "pipeline", key: id, refinement: "titled" }, steps: [{ id: "one", text: "s", state: "open", ref: id }],
    summary: { headline: "h", text: "t", author: { kind: "stage", pipelineId: id, stageId: "build", attempt: 1, conversationId: null }, updatedAt: at() } }) as unknown as BoardTask;
  expect(JSON.stringify(memberRecords(rows).task(naming("lane-beta")))).not.toContain("lane-beta");
  const kept = naming("lane-alpha");
  expect(memberRecords(rows).task(kept)).toEqual(kept);
});

for (const [name, days] of [["active", 0], ["archived", 9], ["deleted", null]] as const) test(`a lane of another project that is ${name} leaves no id on a task or a row`, async () => {
  const settled = new Date(Date.now() - (days ?? 0) * 86_400_000).toISOString();
  const old = (id: string, project: string) => {
    const row = lane(id, project, [], 7);
    return days ? Object.assign(row, { state: "closed", workLinks: [], closedAt: settled, updatedAt: settled, cursor: null, terminalReap: { rounds: 1, stopped: 0, lastAt: settled, settledAt: settled } }) as Pipeline : row;
  };
  savePipelines(days === null ? [old("lane-near", "repo-alpha")] : [old("lane-near", "repo-alpha"), old("lane-beta", "repo-beta")]);
  if (days) expect(await archiveSettledPipelines()).toBe(2);
  const naming = (id: string) => ({ ...task("task-alpha", "repo-alpha"), createdAt: STAMP, updatedAt: STAMP, origin: { kind: "pipeline", key: id, refinement: "titled" },
    steps: [{ id: "one", text: "s", state: "open", ref: id, hold: { kind: "task", note: "n", since: STAMP, by: "agent", ref: id } }, { id: "two-b", text: "s", state: "open", ref: "#12" }, { id: "3", text: "s", state: "open", ref: "5364" }],
    hold: { kind: "operator", note: "n", since: STAMP, by: "agent", ref: `pr_${"c".repeat(32)}` },
    summary: { headline: "h", text: "t", author: { kind: "stage", pipelineId: id, stageId: "build", attempt: 1, conversationId: null }, updatedAt: STAMP } }) as unknown as BoardTask;
  const routed = async (who: Member, id: string) => {
    for (const file of [undefined, path.join(root, "tasks.json")]) saveTasks([naming(id)], file);
    return read(await call(tasksGET, who, "/api/tasks?project=repo-alpha"));
  };
  const seen = await routed(member, "lane-beta");
  expect(seen).toContain("task-alpha");
  expect(seen).not.toContain("lane-beta");
  expect(await routed(owner, "lane-beta")).toContain('"pipelineId":"lane-beta"');
  const records = workspaceRecordsFor(workspaceScope(store, member.id));
  expect(records.task(naming("lane-near"))).toEqual({ ...naming("lane-near"), steps: naming("lane-near").steps!.map((step, index) => index ? step : { ...step, hold: { ...step.hold!, ref: undefined } }) } as never);

  const member_ = (containerId: string, kind = "pipeline") => ({ kind, containerId, role: "builder", slot: "s", stageId: "build", stageOrder: 0, round: 1, parentConversationId: null });
  const row = { ...rowNaming(spawn("repo-alpha")), durableLineage: { kind: "spawn", role: "builder", parentConversationId: null, reviewsConversationId: null,
    memberships: [member_("lane-beta"), member_("lane-near"), member_("flow-gone", "flow"), member_("repo-beta", "orchestrator"), member_("repo-alpha", "orchestrator")] } } as unknown as FileEntry;
  expect(records.file(row).durableLineage!.memberships.map(item => item.containerId)).toEqual(["lane-near", "repo-alpha"]);
  expect(workspaceRecordsFor(workspaceScope(store, owner.id)).file(row)).toBe(row);
});

test("a board row whose parent is out of reach is a root, with no marker of a removed one", () => {
  const alpha = spawn("repo-alpha"), beta = spawn("repo-beta");
  const board = (named: Named) => ({ files: [rowNaming(named)], tasks: [taskNaming(named)], flows: [], workflows: [], pipelines: [laneNaming(named)], projectCatalog: [], systemHealth: {} }) as unknown as FilesResponse;
  const seen = workspaceFiles(workspaceScope(store, member.id), board(beta));
  withoutBeta(seen, beta, "board");
  const row = seen.files[0]!;
  expect(row).toMatchObject({ path: path.join(root, "own.jsonl"), conversationId: conversation, parent: null, durableLineage: { parentConversationId: null, reviewsConversationId: null, role: "builder" } });
  for (const gone of ["parentRemoved", "supersededBy", "continues"]) expect(row).not.toHaveProperty(gone);
  expect(workspaceFiles(workspaceScope(store, member.id), board(alpha)).files).toEqual([rowNaming(alpha)]);
  const whole = board(beta);
  expect(workspaceFiles(workspaceScope(store, owner.id), whole)).toBe(whole);

  /* A parent the registry never saw is placed by its own row on the board. */
  const loose = (project: string) => { const parent = { path: path.join(root, `${project}-loose.jsonl`), project } as FileEntry;
    return workspaceFiles(workspaceScope(store, member.id), { ...board(alpha), files: [{ path: "/own.jsonl", project: "repo-alpha", parent: parent.path } as FileEntry, parent] }).files[0]!.parent; };
  expect([loose("repo-alpha"), loose("repo-beta")]).toEqual([path.join(root, "repo-alpha-loose.jsonl"), null]);
});

const sessionOf = (named: Named) => path.basename(named.path, ".jsonl");
/** Every form in which a text can name what belongs to one side: its conversation, launch, session, lane, task and project. */
const forms = (named: Named, side: "alpha" | "beta") => ({
  laterField: named.conversationId, laterPlace: named.path, laterStart: named.launchId, laterSpawn: `spawn:${named.launchId}`, laterKey: `reason:question:${named.conversationId}:1`,
  laterPlaceKey: `ask:${named.path}`, laterSentence: `started by ${named.conversationId}, then paused`, laterStory: `resumed from ${named.path} again`, laterSession: `claude:${sessionOf(named)}`,
  laterLaunch: `launch:${named.launchId}`, laterMessage: `spawn_message_${named.launchId}`, laterRecord: `lane-${side}`, laterWork: `task-${side}`, laterOwner: `repo-${side}`,
  laterWaits: `waits on lane-${side} and task-${side} of repo-${side}`, laterOrder: `lane:lane-${side}:build:1`,
});
/** The value with unlisted fields put into every object of it. */
function planted(value: unknown, named: Named, side: "alpha" | "beta"): unknown {
  if (Array.isArray(value)) return value.map(item => planted(item, named, side));
  if (!value || typeof value !== "object") return value;
  return { ...Object.fromEntries(Object.entries(value).map(([key, item]) => [key, planted(item, named, side)])),
    ...forms(named, side), laterList: Object.values(forms(named, side)), laterRows: [{ who: { by: named.conversationId } }], [named.conversationId]: 1 };
}

test("a reference in a field nobody listed is withheld too, in every form and on every record", async () => {
  const alpha = spawn("repo-alpha"), beta = spawn("repo-beta");
  const records = memberRecords({ tasks: [task("task-alpha", "repo-alpha"), task("task-beta", "repo-beta")], lanes: [lane("lane-alpha", "repo-alpha", [], 1), lane("lane-beta", "repo-beta", [], 2)] });
  const readEvent = workspaceEventReader(workspaceScope(store, member.id), () => "repo-alpha");
  const session = { conversationId: conversation, sessionKey: { engine: "claude", sessionId: "s" }, accountId: null, recentReceipts: [], attentionIds: [], pendingReconfigure: null };
  type Side = "alpha" | "beta";
  const runtime = async (named: Named, side: Side) => workspaceRuntime(workspaceScope(store, member.id), { sessions: [{ ...planted(session, named, side) as object, conversationId: conversation }], attentions: [], recentOperations: [], edges: [], tasks: [], flows: [], workflows: [], deployments: [] } as unknown as RuntimeSnapshot);
  const surfaces: [string, (named: Named, side: Side) => unknown][] = [
    ["lane", (named, side) => records.lane(planted(laneNaming(alpha), named, side) as Pipeline)],
    ["task", (named, side) => records.task(planted(taskNaming(alpha), named, side) as BoardTask)],
    ["row", (named, side) => records.file(planted(rowNaming(alpha), named, side) as FileEntry)],
    ["event", (named, side) => readEvent({ ...event(1, "session-status", ""), payload: planted({ session, item: { kind: "x" } }, named, side) } as RuntimeEvent)],
    ["session", runtime],
  ];
  for (const [name, project] of surfaces) {
    const seen = await project(beta, "beta");
    withoutBeta(seen, beta, name);
    for (const hidden of [sessionOf(beta), "lane-beta", "task-beta", "repo-beta"]) expect(JSON.stringify(seen), name).not.toContain(hidden);
    expect(JSON.stringify(seen), name).toContain('"laterSentence":"started by, then paused"');
    const kept = JSON.stringify(await project(alpha, "alpha"));
    for (const [field, value] of Object.entries(forms(alpha, "alpha"))) expect(kept, `${name} ${field}`).toContain(`"${field}":${JSON.stringify(value)}`);
  }
  /* What a person or an agent wrote stays, whatever it names. */
  const wrote = { ...task("task-alpha", "repo-alpha"), text: `follow ${beta.conversationId}`, details: "see lane-beta of repo-beta", note: { text: `asked in ${beta.path}`, author: { kind: "operator" }, updatedAt: STAMP } } as BoardTask;
  expect(records.task(wrote)).toEqual(wrote);
});

test("a stored lane's short hex id is known inside a branch, a path and a sentence", () => {
  savePipelines([lane("a1b2c3d4", "repo-alpha", [], 1), lane("0f1e2d3c4b5a6978", "repo-beta", [], 2), lane("deadbee5", "repo-beta", [], 3)]);
  const row = (branch: string) => (workspaceRecordsFor(workspaceScope(store, member.id)).file({ path: "/own.jsonl", project: "repo-alpha", branch } as unknown as FileEntry) as unknown as { branch: string | null }).branch;
  expect([row("pipeline/work-a1b2c3d4"), row("pipeline/work-deadbee5"), row("after 0f1e2d3c4b5a6978: done"), row("deadbee5f00d")]).toEqual(["pipeline/work-a1b2c3d4", null, "after done", "deadbee5f00d"]);
});

test("a conversation no record places is withheld, and a tool's name or a file is not one", () => {
  const records = memberRecords();
  const unknown = `conversation_${crypto.randomUUID()}`;
  const row = { path: "/own.jsonl", conversationId: conversation, project: "repo-alpha", engine: "claude", parent: "/gone/nowhere.jsonl", seat: unknown,
    nativeParentThreadId: crypto.randomUUID(), pendingPermission: { tool: "conversation_messages", requestId: crypto.randomUUID() }, cwd: "/w/project", title: `about ${unknown}` } as unknown as FileEntry;
  expect(records.file(row)).toEqual({ ...row, parent: null, seat: null, nativeParentThreadId: null } as never);
});

test("a native thread id is judged by the conversation it belongs to", () => {
  const thread = (project: string) => { const id = crypto.randomUUID(); const file = path.join(root, `rollout-${id}.jsonl`);
    return { id, entry: { path: file, root: "codex-sessions", name: id, project, title: id, firstPrompt: "", engine: "codex", kind: "session", fmt: "codex", mtime: 1, size: 1 } }; };
  const alpha = thread("repo-alpha"), beta = thread("repo-beta");
  replaceConversationCatalog([alpha.entry, beta.entry] as never);
  const seen = (id: string) => memberRecords().file({ path: "/own.jsonl", project: "repo-alpha", nativeParentThreadId: id } as FileEntry).nativeParentThreadId;
  expect([seen(alpha.id), seen(beta.id)]).toEqual([alpha.id, null]);
});

test("the lane and task routes answer a member without the conversations out of reach, and the owner as stored", async () => {
  const beta = spawn("repo-beta");
  const stored = lane("lane-alpha", "repo-alpha", ["task-alpha"], 11);
  Object.assign(stored, { srcPath: beta.path, srcConversationId: beta.conversationId });
  savePipelines([stored]);
  const noted = { ...task("task-alpha", "repo-alpha"), note: { text: "what stands now", author: { kind: "orchestrator", conversationId: beta.conversationId }, updatedAt: at() } } as BoardTask;
  saveTasks([noted]);
  saveTasks([noted], path.join(root, "tasks.json"));
  for (const [name, handler, url, context, body] of [...LANE_READS, ["the tasks", tasksGET, "/api/tasks", undefined, undefined],
    ["a task edit's answer", taskPATCH, "/api/tasks/task-alpha", atTask, { attachLinks: [LINK] }]] as const) {
    const seen = await read(await call(handler, member, url, context, body));
    expect(seen, name).toContain("task-alpha");
    for (const hidden of said(beta)) expect(seen, name).not.toContain(hidden);
    expect(await read(await call(handler, owner, url, context, body)), name).toContain(beta.conversationId);
  }
});

/** A launched conversation whose transcript a scan finds, a child of `parent` when it names one. */
function born(project: string, parentConversationId?: string): Named & { row: Record<string, unknown> } {
  const id = crypto.randomUUID(), home = scanRootEntries().find(([key]) => key === "codex-sessions")![1];
  const file = path.join(home, "2026/12/23", `rollout-2026-12-23T00-00-00-${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ type: "user", message: project })}\n`);
  const begun = agentRegistry().beginSpawnRequest({ engine: "codex", cwd: root, transport: "structured", accountId: null, role: "builder", origin: { kind: "operator" }, explicitProject: project,
    launchProfile: emptyLaunchProfile({ cwd: root, project, title: project }), ...(parentConversationId ? { parentConversationId } : {}) } as never);
  if (begun.kind !== "created") throw new Error("the fixture launch was not created");
  const { launchId, conversationId } = begun.receipt;
  agentRegistry().completeSpawn(launchId, { key: { engine: "codex", sessionId: id }, artifactPath: file, cwd: root, accountId: null, status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
  return { conversationId, path: file, launchId, row: { path: file, root: "codex-sessions", name: path.basename(file), project, title: project, firstPrompt: "", engine: "codex", kind: "session", fmt: "codex", mtime: Date.now() / 1000, size: 10 } };
}

test("the board draws a conversation launched from another project as a root", async () => {
  // The board's worker opens the registry under its own name.
  setAgentRegistryForTests(new AgentRegistry(path.join(root, "agent-registry.json")));
  const beta = born("repo-beta"), first = born("repo-alpha"), child = born("repo-alpha", first.conversationId), stray = born("repo-alpha", beta.conversationId);
  const every = [beta, first, child, stray];
  scanCache.resetFilesRouteCacheForTests();
  scanCache.setFileScanRunnerForTests(async () => ({ files: every.map(({ row }) => catalogEntryToFileEntry(row as never, Date.now())), complete: true, projectCatalog: [] }) as never);
  setFilesResponseWorkerRuntimeForTests({ launch: { executable: process.execPath, workerPath: path.join(process.cwd(), "src/lib/filesResponse.worker.ts") }, timeoutMs: 30_000 });
  try {
    for (const view of ["?view=summary", ""]) {
      const text = await read(await call(filesGET, member, `/api/files${view}`));
      for (const hidden of said(beta)) expect(text, view).not.toContain(hidden);
      const rows = new Map((JSON.parse(text) as FilesResponse).files.map(row => [row.path, row]));
      expect([...rows.keys()].sort()).toEqual([first.path, child.path, stray.path].sort());
      expect(rows.get(child.path)).toMatchObject({ parent: first.path, durableLineage: { parentConversationId: first.conversationId } });
      expect(rows.get(stray.path)).toMatchObject({ parent: null, durableLineage: { parentConversationId: null } });
      expect(rows.get(stray.path)).not.toHaveProperty("parentRemoved");
      const whole = (JSON.parse(await read(await call(filesGET, owner, `/api/files${view}`))) as FilesResponse).files.find(row => row.path === stray.path)!;
      expect(whole).toMatchObject({ parent: beta.path, durableLineage: { parentConversationId: beta.conversationId } });
    }
  } finally {
    scanCache.setFileScanRunnerForTests(null);
    scanCache.resetFilesRouteCacheForTests();
    setFilesResponseWorkerRuntimeForTests(null);
    shutdownFilesResponseWorker("test");
    for (const row of every) fs.rmSync(row.path, { force: true });
  }
}, 60_000);

test("the conversation list names no successor out of reach", async () => {
  const beta = born("repo-beta"), next = born("repo-alpha"), replaced = born("repo-alpha"), stray = born("repo-alpha");
  const refreshed = spyOn(scanCache, "refreshFileCatalogMembership").mockResolvedValue(true);
  try {
    agentRegistry().recordSupersedence(stray.conversationId as never, beta.conversationId as never);
    agentRegistry().recordSupersedence(replaced.conversationId as never, next.conversationId as never);
    replaceConversationCatalog([beta, next, replaced, stray].map(({ row }) => row) as never);
    const items = async (who: Member) => new Map((JSON.parse(await read(await call(conversationsGET, who, "/api/conversations"))) as { items: FileEntry[] }).items.map(row => [row.path, row]));
    const seen = await items(member);
    expect([...seen.keys()].sort()).toEqual([next.path, replaced.path, stray.path].sort());
    withoutBeta([...seen.values()], beta, "list");
    expect(seen.get(replaced.path)!.supersededBy).toMatchObject({ conversationId: next.conversationId, path: next.path });
    expect((await items(owner)).get(stray.path)!.supersededBy).toMatchObject({ conversationId: beta.conversationId, path: beta.path });
  } finally { refreshed.mockRestore(); for (const row of [beta, next, replaced, stray]) fs.rmSync(row.path, { force: true }); }
});

test("the runtime snapshot, its stream and a replay name a parent in reach and no other", async () => {
  const alpha = spawn("repo-alpha"), beta = spawn("repo-beta");
  const session = (parent: Named) => ({ conversationId: conversation, sessionKey: { engine: "claude", sessionId: "native" }, accountId: null, parentConversationId: parent.conversationId, artifactPath: path.join(root, "just-started.jsonl"),
    attentionIds: [], recentReceipts: [{ operationId: "op", conversationId: conversation, origin: { kind: "agent", role: "orchestrator", project: "repo-beta", conversationId: parent.conversationId } }] });
  for (const parent of [alpha, beta]) {
    const snapshot = { sessions: [session(parent)], attentions: [], recentOperations: [], edges: [], tasks: [], flows: [], workflows: [], deployments: [] };
    const host = spyOn(runtimeClient, "runtimeHostClient").mockReturnValue({ snapshot: async () => snapshot } as never);
    try {
      const seen = JSON.parse(await read(await call(snapshotGET, member, "/api/runtime/snapshot"))) as RuntimeSnapshot;
      if (parent === beta) withoutBeta(seen, beta, "snapshot");
      expect(seen.sessions[0]).toMatchObject({ conversationId: conversation, parentConversationId: parent === alpha ? alpha.conversationId : null, artifactPath: path.join(root, "just-started.jsonl"), sessionKey: { sessionId: "native" } });
      const whole = await read(await call(snapshotGET, owner, "/api/runtime/snapshot"));
      expect(JSON.parse(whole).sessions).toEqual(snapshot.sessions);
    } finally { host.mockRestore(); }
  }
  /* The stream serves a replay from the journal and what happens live through one reader. */
  const events = [alpha, beta].map((parent, index) => ({ ...event(index + 1, "session-status", ""), payload: { mark: `event-${index + 1}`, ...session(parent) } })) as RuntimeEvent[];
  const seen = await streamed(member, events);
  for (const part of ["event-1", "event-2", `"parentConversationId":"${alpha.conversationId}"`, '"parentConversationId":null']) expect(seen).toContain(part);
  for (const hidden of said(beta)) expect(seen).not.toContain(hidden);
  expect(await streamed(owner, events)).toContain(`"parentConversationId":"${beta.conversationId}"`);
});

test("the seat's status counts the member's project and leaves the installation's total to the owner", async () => {
  const snapshot = workerSlots.workerSnapshot();
  const byProject = new Map([["repo-alpha", 1], ["repo-beta", 4241]]);
  const counts = spyOn(workerSlots, "workerSnapshot").mockReturnValue({
    ...snapshot, machine: 4242, byProject, running: project => byProject.get(snapshot.resolve(project)) ?? 0,
  });
  try {
    const workers = async (who: Member) => (JSON.parse(await read(await call(seatStatusGET, who, "/api/orchestrator/seat/status?project=repo-alpha"))) as { workers: Record<string, unknown> }).workers;
    const whole = await workers(owner);
    expect(Object.keys(whole)).toEqual(["running", "runningMachine", "limit", "source", "machine"]);
    expect(whole).toMatchObject({ running: 1, runningMachine: 4242 });
    const seen = await workers(member);
    expect(seen).not.toHaveProperty("runningMachine");
    expect<Record<string, unknown>>({ ...seen, runningMachine: 4242 }).toEqual(whole);
  } finally { counts.mockRestore(); }
});

test("what the owner holds is listed to an observer without the conversation that wrote it", async () => {
  const beta = spawn("repo-beta");
  const held = { ...taskNaming(beta), status: "blocked", doneAt: undefined, doneAdmissions: undefined, hold: { kind: "operator", note: "waits", since: at(), by: "agent" } } as unknown as BoardTask;
  saveTasks([held]);
  saveTasks([held], path.join(root, "tasks.json"));
  const board_ = spyOn(board, "operatorBoardRepresentation").mockResolvedValue({ files: [], tasks: [], pipelines: [] } as never);
  try {
    const seen = await observed(member, "list_waiting_on_owner", { project: "repo-alpha" });
    expect(seen).toContain("what stands now");
    expect(seen).not.toContain(beta.conversationId);
    expect(await observed(owner, "list_waiting_on_owner", { project: "repo-alpha" })).toContain(beta.conversationId);
  } finally { board_.mockRestore(); }
});

/** A Claude conversation of the project, with a transcript the routes open. */
function talked(project: string, rows: object[] = [{ type: "user", message: { content: project } }]): Named & { sessionId: string } {
  const sessionId = crypto.randomUUID(), home = scanRootEntries().find(([key]) => key === "claude-projects")![1];
  const file = path.join(home, "-workspace-records", `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(row => `${JSON.stringify({ sessionId, cwd: root, timestamp: STAMP, ...row })}\n`).join(""));
  const { launchId, conversationId } = agentRegistry().beginSpawn("claude", root, { project, title: project });
  agentRegistry().completeSpawn(launchId, { key: { engine: "claude", sessionId }, artifactPath: file, cwd: root, accountId: null, status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
  return { conversationId, path: file, launchId, sessionId };
}
const originOf = (from: Named) => agentMessageOrigin(agentRegistry().readOnlySnapshot(), from.conversationId, "orchestrator");
/** The projects' names as the operator gave them, unlike their keys. */
function withNames<T>(run: () => T): T {
  const real = aliases.projectAliasSnapshot();
  const spy = spyOn(aliases, "projectAliasSnapshot").mockReturnValue({ ...real, displayNames: { ...real.displayNames, "repo-alpha": "Alpha Product", "repo-beta": "Beta Product" } });
  const done = () => { spy.mockRestore(); };
  try { const out = run(); if (out instanceof Promise) return out.finally(done) as T; done(); return out; } catch (error) { done(); throw error; }
}

test("the authors of a conversation's messages are named only in reach, by each kind of evidence", () => withNames(async () => {
  const seat = talked("repo-alpha"), near = talked("repo-alpha"), far = talked("repo-beta");
  const ledger = new FileClaudeDeliveryLedger();
  for (const [id, from] of [["near", near], ["far", far]] as const) {
    ledger.recordQueued(seat.sessionId, { id: `op-${id}`, text: `words of ${id}`, origin: originOf(from) } as never, "turn-started");
    ledger.confirmDelivered(seat.sessionId, `op-${id}`, `row-${id}`);
  }
  const by = (from: Named) => { const { project, conversationId } = originOf(from); return { origin: "agent", senderRole: "orchestrator", senderProject: project, senderConversationId: conversationId }; };
  const parts = (from: Named) => ({ textStart: 0, textEnd: 5, operationId: "op", text: "words", imageStart: 0, imageEnd: 0, provenance: by(from) });
  const joined = spyOn(occurrences, "deliveredMessageOccurrences").mockReturnValue([near, far].map(from => ({ ...by(from), textDigest: "d", deliveredAt: STAMP, parts: [parts(near), parts(far)] })) as never);
  try {
    const url = `/api/log/provenance?path=${encodeURIComponent(seat.path)}`;
    const text = await read(await call(provenanceGET, member, url)), seen = JSON.parse(text);
    for (const hidden of [...said(far), "Beta Product", "repo-beta"]) expect(text).not.toContain(hidden);
    expect(seen.messages["row-near"]).toMatchObject({ senderRole: "orchestrator", senderProject: "Alpha Product", senderConversationId: near.conversationId });
    expect(seen.messages["row-far"]).toMatchObject({ origin: "agent", senderRole: "orchestrator", senderProject: null, senderConversationId: null });
    expect(seen.occurrences.map((row: { senderProject: string | null }) => row.senderProject)).toEqual(["Alpha Product", null]);
    expect(seen.occurrences[0].parts.map((part: { text: string; provenance: { senderProject: string | null } }) => [part.text, part.provenance.senderProject])).toEqual([["words", "Alpha Product"], ["words", null]]);
    const whole = JSON.parse(await read(await call(provenanceGET, owner, url)));
    expect(whole.messages["row-far"]).toMatchObject({ senderProject: "Beta Product", senderConversationId: far.conversationId });
    expect(whole.occurrences[1].parts[1].provenance).toEqual(by(far));
  } finally { joined.mockRestore(); fs.rmSync(path.dirname(seat.path), { recursive: true, force: true }); }
}));

test("the observer's reading of the seat keeps a sender's words and names them only in reach", () => withNames(async () => {
  const near = talked("repo-alpha"), far = talked("repo-beta");
  const seat = talked("repo-alpha", [near, far].map((_, index) => ({ type: "user", uuid: `row-${index}`, message: { role: "user", content: `please do ${index}` } })));
  const begun = beginOrchestratorSeatIntent({ project: "repo-alpha", mandate: "m", clientRequestId: "seat-records-0002", mode: "existing", conversationId: seat.conversationId, engine: "claude", model: "claude-opus-5-6" } as never) as unknown as { seat: { seatEpoch: number } };
  completeOrchestratorSeatIntent({ project: "repo-alpha", clientRequestId: "seat-records-0002", seatEpoch: begun.seat.seatEpoch, conversationId: seat.conversationId, path: seat.path, engine: "claude" } as never);
  const ledger = new FileClaudeDeliveryLedger();
  for (const [index, from] of [near, far].entries()) {
    ledger.recordQueued(seat.sessionId, { id: `op-${index}`, text: `please do ${index}`, origin: originOf(from) } as never, "turn-started");
    ledger.confirmDelivered(seat.sessionId, `op-${index}`, `row-${index}`);
  }
  const messages = async (who: Member) => JSON.stringify(await callObserverTool("orchestrator_messages", { project: "repo-alpha" }, { ...observerPrincipal(store, who.id), readsTranscript: () => true }, productionObserverSources()));
  try {
    const seen = await messages(member);
    for (const known of ["please do 0", "please do 1", near.conversationId, "Alpha Product"]) expect(seen).toContain(known);
    for (const hidden of [...said(far), "Beta Product"]) expect(seen).not.toContain(hidden);
    const whole = await messages(owner);
    for (const known of [far.conversationId, "Beta Product"]) expect(whole).toContain(known);
  } finally { fs.rmSync(path.dirname(seat.path), { recursive: true, force: true }); }
}));

test("a sender's project is judged by the conversation beside its name, and alone by the names in reach", () => withNames(async () => {
  const near = spawn("repo-alpha"), far = spawn("repo-beta");
  const cases = [[originOf(near), originOf(near)], [originOf(far), { kind: "agent", role: "orchestrator", project: null, conversationId: null }],
    [delegatusMessageOrigin("reviewer", "repo-alpha"), { kind: "agent", role: "reviewer", project: "Alpha Product" }],
    [delegatusMessageOrigin("reviewer", "repo-beta"), { kind: "agent", role: "reviewer", project: null }]] as const;
  expect(cases.map(([origin]) => origin.project)).toEqual(["Alpha Product", "Beta Product", "Alpha Product", "Beta Product"]);
  const scope = workspaceScope(store, member.id), all = workspaceScope(store, owner.id);
  for (const [origin, expected] of cases) {
    const row = { path: "/own.jsonl", conversationId: conversation, project: "repo-alpha", projectName: "any name of its own", engine: "claude", stuckDelivery: { since: STAMP, attempts: 1, state: "held", origin } } as unknown as FileEntry;
    const session = { conversationId: conversation, sessionKey: { engine: "claude", sessionId: "s" }, accountId: null, attentionIds: [], recentReceipts: [{ operationId: "op", conversationId: conversation, origin }] };
    const snapshot = { sessions: [session], attentions: [], recentOperations: [], edges: [], tasks: [], flows: [], workflows: [], deployments: [] } as unknown as RuntimeSnapshot;
    const happened = { ...event(1, "session-status", ""), payload: session } as unknown as RuntimeEvent;
    const seen = workspaceRecordsFor(scope).file(row) as unknown as { projectName: string; stuckDelivery: { origin: unknown } };
    expect(seen).toMatchObject({ projectName: "any name of its own", stuckDelivery: { origin: expected } });
    const live = (await workspaceRuntime(scope, snapshot)).sessions[0] as unknown as typeof session;
    const told = workspaceEventReader(scope, () => "repo-alpha")(happened)!.payload as unknown as typeof session;
    expect([live.recentReceipts[0]!.origin, told.recentReceipts[0]!.origin] as unknown[]).toEqual([expected, expected]);
    expect(workspaceRecordsFor(all).file(row)).toBe(row);
    expect(await workspaceRuntime(all, snapshot)).toBe(snapshot);
    expect(workspaceEventReader(all, () => "repo-alpha")(happened)).toBe(happened);
  }
}));

test("the seat's answers name who triggered it and what its parallel self touched only in reach", async () => {
  const near = spawn("repo-alpha"), far = spawn("repo-beta");
  const requestId = "seat-records-0003";
  const begun = beginOrchestratorSeatIntent({ project: "repo-alpha", mandate: `You replace ${far.conversationId} for the project.`, clientRequestId: requestId, mode: "existing", conversationId: conversation, engine: "claude", model: "claude-opus-5-6", triggeredBy: { kind: "agent", conversationId: far.conversationId, seatEpoch: 1 } } as never) as unknown as { seat: { seatEpoch: number } };
  completeOrchestratorSeatIntent({ project: "repo-alpha", clientRequestId: requestId, seatEpoch: begun.seat.seatEpoch, conversationId: conversation, path: null, engine: "claude" } as never);
  const touched = { taskIds: ["task-alpha", "task-beta"], pipelineIds: ["lane-alpha", "lane-beta"], conversationIds: [near.conversationId, far.conversationId] };
  const deputy = { askId: "ask-1", clientRequestId: "c-1", project: "repo-alpha", seatConversationId: conversation, seatEpoch: 1, seatPath: null, deputyConversationId: near.conversationId,
    ask: { text: "compare with lane-beta", images: 0, sender: null, origin: { kind: "operator" } }, state: "ended", startedAt: STAMP, expiresAt: STAMP, activatedAt: STAMP, endedAt: STAMP, outcome: "done", touched, result: { line: "done", finalText: "all done" }, note: null };
  fs.writeFileSync(path.join(root, "orchestrator-deputies.json"), JSON.stringify({ schemaVersion: 1, deputies: [deputy], retired: [] }));
  const url = "/api/orchestrator/seat?project=repo-alpha";
  const seen = JSON.parse(await read(await call(seatGET, member, url)));
  expect(seen.seat).toMatchObject({ conversationId: conversation, triggeredBy: { kind: "agent", conversationId: null }, mandate: "You replace for the project." });
  expect(seen.deputies[0]).toMatchObject({ deputyConversationId: near.conversationId, ask: { text: "compare with lane-beta" }, touched: { taskIds: ["task-alpha"], pipelineIds: ["lane-alpha"], conversationIds: [near.conversationId] } });
  withoutBeta(seen, far, "seat");
  const whole = JSON.parse(await read(await call(seatGET, owner, url)));
  expect(whole.seat.triggeredBy.conversationId).toBe(far.conversationId);
  expect(whole.deputies[0].touched).toEqual(touched);

  const body = { seat: whole.seat, pending: whole.seat, lastFailure: { error: `${far.conversationId} holds the seat`, conversationId: far.conversationId }, rotatedFrom: { conversationId: near.conversationId, path: near.path, seatEpoch: 1 },
    triggeredBy: { kind: "agent", conversationId: far.conversationId, seatEpoch: 1 }, deputies: whole.deputies };
  const spies = [spyOn(seatCommand, "executeOrchestratorSeatRequest").mockResolvedValue({ status: 200, body } as never), spyOn(seatCommand, "handleOrchestratorRotationRequest").mockResolvedValue({ status: 200, body } as never)];
  try {
    for (const [name, handler, target] of [["designation", seatPOST, "/api/orchestrator/seat"], ["rotation", rotatePOST, "/api/orchestrator/rotate"]] as const) {
      const post = async (who: Member) => JSON.parse(await read(await call(handler, who, target, undefined, { project: "repo-alpha" }, "POST")));
      const answer = await post(member);
      withoutBeta(answer, far, name);
      expect(answer, name).toMatchObject({ seat: { conversationId: conversation, triggeredBy: { kind: "agent", conversationId: null } }, rotatedFrom: body.rotatedFrom, lastFailure: { error: "holds the seat", conversationId: null },
        triggeredBy: { kind: "agent", conversationId: null }, deputies: [{ touched: { taskIds: ["task-alpha"], pipelineIds: ["lane-alpha"], conversationIds: [near.conversationId] } }] });
      expect(await post(owner), name).toEqual(body);
    }
  } finally { for (const spy of spies) spy.mockRestore(); }
});

/*
 * A review form names conversations too: who published it, and who hid it. The
 * summary and the rounds are joined to a task's answer from their own stores.
 */
let review = "", reviews = 0;
const PROTOTYPES = "/api/tasks/task-alpha/prototypes";
/** The shared task with one waiting form, published and hidden by these two. */
async function formOn(source: Named, hiddenBy: Named, assigned: Named[] = []): Promise<string> {
  // The first to hide a form stays the one who hid it, so each form is its own.
  review = `pr_${String(++reviews).padStart(32, "0")}`;
  const variant = (number: number) => ({ number, name: `Option ${number}`, description: "d", frames: [], videos: [] });
  const row = { ...task("task-alpha", "repo-alpha"), assignments: assigned.map(({ conversationId, path: file }) => ({ conversationId, path: file, panePid: null, state: "handoff", error: null, at: STAMP })),
    prototypeReviews: [{ id: review, title: "Pick one", taskId: "task-alpha", project: "repo-alpha", createdAt: STAMP, publicationKey: "k", inputDigest: "d", variants: [variant(1), variant(2)],
      source: { conversationId: source.conversationId, pipelineId: "lane-alpha", stageId: "build", attempt: 1 } }] } as unknown as BoardTask;
  for (const file of [undefined, path.join(root, "tasks.json")]) saveTasks([row, task("task-beta", "repo-beta")], file);
  const { at: hiddenAt } = await dismissAttention({ kind: "prototype", taskId: "task-alpha", reviewId: review }, { kind: "gateway", conversationId: hiddenBy.conversationId, role: null } as never);
  return hiddenAt;
}
const list = async (who: Member) => JSON.parse(await read(await call(tasksGET, who, "/api/tasks?project=repo-alpha"))).tasks[0];
const FORM_ANSWERS: [string, (who: Member, own: Named) => Promise<{ prototypeReview?: unknown; summary?: unknown; rounds?: unknown[] }>][] = [
  ["the list", list],
  ["an edit", async who => JSON.parse(await read(await call(taskPATCH, who, "/api/tasks/task-alpha", atTask, { text: "renamed" }))).task],
  ["a detached assignment", async (who, own) => JSON.parse(await read(await call(assignmentDELETE, who, "/api/tasks/task-alpha/assignment", atTask, { path: own.path }, "DELETE"))).task],
  ["the rounds", async who => JSON.parse(await read(await call(prototypesGET, who, PROTOTYPES, atTask)))],
  ["an agent's read of them", async who => JSON.parse(await read(await call(workspaceRoute("/api/prototype-reviews/read", async () => Response.json(readPrototypeReviews(loadTasksForList()[0]!))), who,
    "/api/prototype-reviews/read", undefined, { taskId: "task-alpha" }, "POST")))],
];
for (const [name, answer] of FORM_ANSWERS) test(`a review form names who published and hid it only in reach: ${name}`, async () => {
  const alpha = spawn("repo-alpha"), beta = spawn("repo-beta");
  const summaryOf = (seen: Awaited<ReturnType<typeof answer>>) => (seen.prototypeReview ?? seen.summary) as { waitingDismissal?: unknown };
  let hiddenAt = await formOn(beta, beta, [alpha]);
  const seen = await answer(member, alpha);
  withoutBeta(seen, beta, name);
  expect(summaryOf(seen).waitingDismissal).toEqual({ at: hiddenAt, by: { kind: "gateway", conversationId: null, role: null } });
  if (seen.rounds) expect(seen.rounds[0]).toMatchObject({ id: review, title: "Pick one", hidden: { at: hiddenAt, by: { kind: "gateway", conversationId: null } }, source: { conversationId: null, pipelineId: "lane-alpha" } });

  hiddenAt = await formOn(beta, beta, [alpha]);
  expect(JSON.stringify(await answer(owner, alpha))).toContain(beta.conversationId);

  hiddenAt = await formOn(alpha, alpha, [alpha]);
  const near = await answer(member, alpha);
  expect(summaryOf(near).waitingDismissal).toEqual({ at: hiddenAt, by: { kind: "gateway", conversationId: alpha.conversationId, role: null } });
  if (near.rounds) expect(near.rounds[0]).toMatchObject({ source: { conversationId: alpha.conversationId } });
});

test("a decision's answer names no conversation out of reach", async () => {
  const beta = spawn("repo-beta");
  const delivery = spyOn(deliveryWorker, "deliverPrototypeDecision").mockResolvedValue(undefined);
  try {
    for (const who of [member, owner]) {
      await formOn(beta, beta);
      const seen = await read(await call(prototypesPOST, who, PROTOTYPES, atTask, { reviewId: review, chosen: [1], comment: "this one" }, "POST"));
      expect(JSON.parse(seen).rounds[0]).toMatchObject({ id: review, decision: { chosen: [1], comment: "this one" } });
      if (who === member) withoutBeta(JSON.parse(seen), beta, "decision"); else expect(seen).toContain(beta.conversationId);
    }
    expect(delivery).toHaveBeenCalledTimes(2);
  } finally { delivery.mockRestore(); }
});

test("the board and the task list say the same of a hidden form", async () => {
  const alpha = spawn("repo-alpha"), beta = spawn("repo-beta");
  for (const by of [alpha, beta]) {
    await formOn(by, by);
    const source = { files: [], tasks: withPrototypeReviewSummaries(loadTasksForList()), flows: [], workflows: [], pipelines: [], projectCatalog: [], systemHealth: {} } as unknown as FilesResponse;
    for (const who of [member, owner]) {
      const drawn = JSON.parse(JSON.stringify(workspaceFiles(workspaceScope(store, who.id), source))).tasks.find((row: BoardTask) => row.id === "task-alpha").prototypeReview;
      expect(drawn.waitingDismissal.by.conversationId).toBe(who === owner || by === alpha ? by.conversationId : null);
      expect((await list(who)).prototypeReview).toEqual(drawn);
    }
  }
});

test("clearing a task's attention names no conversation or lane out of reach", async () => {
  const alpha = spawn("repo-alpha"), beta = spawn("repo-beta");
  for (const who of [member, owner]) {
    await formOn(alpha, alpha, [alpha, beta]);
    const seen = await read(await call(dismissPOST, who, "/api/attention/dismissals", undefined, { target: { kind: "task", taskId: "task-alpha" } }, "POST"));
    for (const named of [alpha.conversationId, "lane-alpha", review]) expect(seen).toContain(named);
    for (const foreign of [beta.conversationId, "lane-beta"]) if (who === member) expect(seen).not.toContain(foreign); else expect(seen).toContain(foreign);
  }
});

/** A board of the shared project whose rows, tasks and lanes name both sides. */
function wideBoard(alpha: Named, beta: Named, count: number): FilesResponse {
  const rows = Array.from({ length: count }, (_, i) => ({ path: path.join(root, `row-${i}.jsonl`), conversationId: conversation, project: "repo-alpha", engine: "claude",
    parent: i % 2 ? alpha.path : beta.path, laterRow: `row-${i}`, durableLineage: { kind: "spawn", role: "builder", parentConversationId: i % 2 ? alpha.conversationId : beta.conversationId, reviewsConversationId: null, memberships: [] } }));
  return { files: rows, tasks: [taskNaming(beta)], flows: [], workflows: [], pipelines: [laneNaming(beta)], projectCatalog: [], systemHealth: {} } as unknown as FilesResponse;
}

for (const sqliteMode of ["off", "sqlite"] as const) test(`a board places its conversations over one view of the registry (${sqliteMode})`, () => {
  setAgentRegistryForTests(new AgentRegistry(path.join(root, `wide-${sqliteMode}.json`), undefined, undefined, { sqliteMode }));
  conversation = spawn("repo-alpha").conversationId;
  const alpha = spawn("repo-alpha"), beta = spawn("repo-beta"), registry = agentRegistry();
  const single = spyOn(registry, "conversationPlacement"), views = spyOn(registry, "withPlacementView");
  try {
    for (const count of [10, 200]) {
      single.mockClear(); views.mockClear();
      const seen = workspaceFiles(workspaceScope(store, member.id), wideBoard(alpha, beta, count));
      withoutBeta(seen, beta, "wide board");
      expect(seen.files.map(row => row.parent)).toEqual(Array.from({ length: count }, (_, i) => i % 2 ? alpha.path : null));
      expect([single.mock.calls.length, views.mock.calls.length]).toEqual([0, 1]);
    }
  } finally { single.mockRestore(); views.mockRestore(); }
});

test("a member's board is read in slices that let other work run, and is refused when access ends between two", async () => {
  const alpha = spawn("repo-alpha"), beta = spawn("repo-beta"), source = wideBoard(alpha, beta, 400);
  const views = spyOn(agentRegistry(), "withPlacementView");
  // Every look at the clock takes a millisecond, so the slices are the same on any machine.
  let ms = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => ms++);
  let between: (() => void) | null = null;
  const respond = createWorkspaceFilesResponder(async () => Response.json(source), () => workspaceScope(store, member.id));
  const answer = async () => {
    views.mockClear();
    let ran = 0, over = false;
    const other = () => { ran++; if (views.mock.calls.length >= 2) between?.(); if (!over) setImmediate(other); };
    setImmediate(other);
    const response = await respond(new Request("http://localhost/api/files"), workspaceScope(store, member.id), () => undefined);
    const text = await response.text();
    over = true;
    return { status: response.status, text, slices: views.mock.calls.length, ran };
  };
  try {
    const seen = await answer();
    expect(seen.status).toBe(200);
    expect(seen.slices).toBeGreaterThan(3);
    expect(seen.ran).toBeGreaterThanOrEqual(seen.slices);
    expect(JSON.parse(seen.text)).toEqual(JSON.parse(JSON.stringify(workspaceFiles(workspaceScope(store, member.id), source))));
    withoutBeta(seen.text, beta, "sliced");
    between = () => { store.removeWorkspaceMember(SHARED, member.id); between = null; };
    const refused = await answer();
    expect(refused.status).toBe(403);
    expect(refused.text).not.toContain("row-1");
  } finally { clock.mockRestore(); views.mockRestore(); }
});

/*
 * A refusal is a sentence of the engine or the store, and it names what stands
 * in the way: a lane or a task of any project. ALPHA_LANE is the member's own.
 */
const ALPHA_LANE = "a1d2e3f4", BETA_LANE = "b7e4c1a9";
const atLane = { params: Promise.resolve({ id: ALPHA_LANE }) };
const LANE_URL = `/api/pipelines/${ALPHA_LANE}`;

test("publishing a lane whose branch another project's lane owns names no lane out of reach", async () => {
  const target = { repository: `repo-${"a".repeat(32)}`, remote: "https://github.com/example/alpha.git", branch: "refs/heads/feature-shared" };
  savePipelines([]);
  await createPipelineWithDelivery(lane(BETA_LANE, "repo-beta", ["task-beta"], 22), target as never);
  await createPipelineWithDelivery(lane(ALPHA_LANE, "repo-alpha", ["task-alpha"], 11), target as never);
  const publish = async (who: Member) => { const response = await call(pipelinePATCH, who, LANE_URL, atLane, { action: "publish" }); return { status: response.status, text: await response.text() }; };
  const whole = await publish(owner), seen = await publish(member);
  expect(whole.status).toBe(409);
  expect(whole.text).toContain(`target owner is ${BETA_LANE} at epoch 1`);
  expect(seen.status).toBe(409);
  expect(seen.text).not.toContain(BETA_LANE);
  expect(JSON.parse(seen.text).error).toContain("this lane must request explicit takeover");
});

/** What a refusal can say, naming the lane and the task of one side. */
const refusalOf = (laneId: string, taskId: string) => `lane ${laneId} on branch pipeline/work-${laneId} holds ${taskId} already`;

test("every way a lane or an assignment write refuses goes through the member's reader, and the owner's answer stays", async () => {
  const key = projectForCwd(root)!, own = spawn("repo-alpha");
  placeProject(store, owner, key, SHARED);
  savePipelines([lane(ALPHA_LANE, "repo-alpha", ["task-alpha"], 11), lane(BETA_LANE, "repo-beta", ["task-beta"], 22)]);
  const held = { ...task("task-alpha", "repo-alpha"), assignments: [{ conversationId: own.conversationId, path: own.path, panePid: null, state: "delivered", error: null, at: STAMP }] } as unknown as BoardTask;
  for (const file of [undefined, path.join(root, "tasks.json")]) saveTasks([held, task("task-beta", "repo-beta")], file);
  const patched = spyOn(engine, "patchPipeline"), created = spyOn(engine, "createPipelineFromRequest");
  const assigned = spyOn(taskCommands, "applyAssignmentPatches"), removed = spyOn(taskCommands, "removeAssignment"), dismissed = spyOn(taskCommands, "dismissUnstartedLaunch");
  const assignment = "/api/tasks/task-alpha/assignment";
  type Send = (who: Member) => Promise<Response>;
  const lanePatch: Send = who => call(pipelinePATCH, who, LANE_URL, atLane, { action: "close" });
  const laneDelete: Send = who => call(pipelineDELETE, who, LANE_URL, atLane, {}, "DELETE");
  const create: Send = who => call(pipelinesPOST, who, "/api/pipelines", undefined, { project: key, repoDir: root, task: "work" }, "POST");
  const answered = (error: string) => ({ error, status: 409 }), refused = (error: string) => ({ ok: false as const, error, status: 409 });
  const fails = (make: (error: string) => Error) => (error: string) => { throw make(error); };
  const plain = fails(error => new Error(error)), busy = fails(error => new StoreBusyBeforeAdmissionError(error));
  const cases: [string, Send, (error: string) => void, number][] = [
    ["a refused patch", lanePatch, error => patched.mockImplementation(async () => ({ ...answered(error), field: "stageId", laterField: "x",
      close: { stopped: [], laterBlocker: error }, violations: [{ field: "taskIds", message: error }] }) as never), 409],
    ["a patch over a busy store", lanePatch, error => patched.mockImplementation(async () => busy(error)), 503],
    ["a patch that threw", lanePatch, error => patched.mockImplementation(async () => plain(error)), 500],
    ["a refused delete", laneDelete, error => patched.mockImplementation(async () => answered(error) as never), 409],
    ["a delete that threw", laneDelete, error => patched.mockImplementation(async () => plain(error)), 500],
    ["a refused create", create, error => created.mockImplementation(async () => ({ ...answered(error), violations: [{ field: "taskIds", message: error }] }) as never), 409],
    ["a create over a busy store", create, error => created.mockImplementation(async () => busy(error)), 503],
    ["a create that threw", create, error => created.mockImplementation(async () => plain(error)), 500],
    ["a refused handoff", who => call(assignmentPOST, who, assignment, atTask, { path: own.path }, "POST"), error => assigned.mockImplementation(() => refused(error)), 409],
    ["a refused detach", who => call(assignmentDELETE, who, assignment, atTask, { path: own.path }, "DELETE"), error => removed.mockImplementation(() => refused(error)), 409],
    ["a refused dismissal", who => call(assignmentPATCH, who, assignment, atTask, { conversationId: own.conversationId, dismiss: "launch-did-not-start" }), error => dismissed.mockImplementation(() => refused(error)), 409],
  ];
  try {
    for (const [name, send, prepare, status] of cases) {
      const foreign = refusalOf(BETA_LANE, "task-beta"), near = refusalOf(ALPHA_LANE, "task-alpha");
      prepare(foreign);
      const seen = await send(member), text = await seen.text();
      expect(seen.status, `${name}: ${text}`).toBe(status);
      for (const hidden of [BETA_LANE, "task-beta"]) expect(text, name).not.toContain(hidden);
      expect(JSON.parse(text).error, name).toBe("lane on branch holds already");
      const whole = await send(owner);
      expect(whole.status, name).toBe(status);
      expect(JSON.parse(await whole.text()).error, name).toBe(foreign);
      prepare(near);
      expect(JSON.parse(await (await send(member)).text()).error, name).toBe(near);
    }
  } finally { for (const spy of [patched, created, assigned, removed, dismissed]) spy.mockRestore(); }
});

test("what a create answers beside its lane names nothing out of reach, and the owner reads it as given", async () => {
  const key = projectForCwd(root)!;
  placeProject(store, owner, key, SHARED);
  savePipelines([lane(ALPHA_LANE, "repo-alpha", ["task-alpha"], 11), lane(BETA_LANE, "repo-beta", ["task-beta"], 22)]);
  const made = { ...lane("c0ffee12", key, [], 33), state: "draft" } as Pipeline, warnings = [refusalOf(ALPHA_LANE, "task-alpha"), refusalOf(BETA_LANE, "task-beta")];
  const created = spyOn(engine, "createPipelineFromRequest").mockImplementation(async () => ({ pipeline: made, warnings }) as never);
  const create = async (who: Member) => {
    const response = await call(pipelinesPOST, who, "/api/pipelines", undefined, { project: key, repoDir: root, task: "work" }, "POST");
    expect(response.status).toBe(201);
    return response.text();
  };
  try {
    const seen = JSON.parse(await create(member));
    expect(seen.pipeline.id).toBe("c0ffee12");
    expect(seen.warnings).toEqual([warnings[0], "lane on branch holds already"]);
    expect(await create(owner)).toBe(JSON.stringify({ ok: true, pipeline: workspaceRecordsFor(null).lane(made), warnings }));
  } finally { created.mockRestore(); }
});

test("every lane and task route takes what is out of reach out of its refusals, and leaves an answer to its handler", async () => {
  savePipelines([lane(ALPHA_LANE, "repo-alpha", ["task-alpha"], 11), lane(BETA_LANE, "repo-beta", ["task-beta"], 22)]);
  const body = { error: refusalOf(BETA_LANE, "task-beta"), laterField: BETA_LANE };
  expect(MEMBER_REFUSAL_ROUTES.size).toBeGreaterThan(0);
  for (const route of MEMBER_REFUSAL_ROUTES) {
    const context = route.startsWith("/api/tasks/") ? atTask : route.endsWith("[id]") ? atLane : undefined;
    const answer = async (who: Member, status: number) => (await call(workspaceRoute(route, async () => Response.json(body, { status })), who, `${route}?project=repo-alpha`, context)).text();
    expect(JSON.parse(await answer(member, 409)), route).toEqual({ error: "lane on branch holds already", laterField: null });
    for (const [who, status] of [[member, 200], [owner, 200], [owner, 409]] as const) expect(await answer(who, status), route).toBe(JSON.stringify(body));
  }
});

for (const [state, file, reason] of [["queued", "cafe1234.json", "store_unavailable"], ["refused", "cafe1234.refused.json", "creation_refused"]] as const) test(`a ${state} creation names the tasks a stored lane would`, async () => {
  const row = lane("cafe1234", "repo-alpha", ["task-alpha", "task-beta", "task-gone", "legacy:task/gone", "task with spaces"], 5);
  fs.mkdirSync(pipelineCreationQueueDir(), { recursive: true });
  fs.writeFileSync(path.join(pipelineCreationQueueDir(), file), JSON.stringify({ version: 1, queuedAt: STAMP, refusedAt: STAMP, reason: "busy", pipeline: row, target: {}, comparison: false }));
  const receipt = async (who: Member) => {
    const response = await call(pipelineGET, who, "/api/pipelines/cafe1234", { params: Promise.resolve({ id: "cafe1234" }) });
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    return (await response.json()).queuedCreation;
  };
  const whole = { id: "cafe1234", project: "repo-alpha", title: "lane cafe1234", taskIds: ["task-alpha", "task-beta", "task-gone", "legacy:task/gone", "task with spaces"], queuedAt: STAMP, state, reason };
  expect(await receipt(owner)).toEqual(whole);
  expect(await receipt(member)).toEqual({ ...whole, taskIds: workspaceRecordsFor(workspaceScope(store, member.id)).lane(row).taskIds });
  expect((await receipt(member)).taskIds).toEqual(["task-alpha"]);
});

test("the progress of a delivery names no lane out of reach, in its key, its detail or its phases", async () => {
  savePipelines([lane(ALPHA_LANE, "repo-alpha", ["task-alpha"], 11), lane(BETA_LANE, "repo-beta", ["task-beta"], 22)]);
  const note = (operationId: string, id: string) => deliveryProgressStore().note(operationId, conversation, { waitReason: "awaiting-turn", originalKey: `stage-verdict-request-${id}-build-1-17`, kind: "send", detail: `lane ${id}` });
  try {
    note("op-beta", BETA_LANE);
    note("op-alpha", ALPHA_LANE);
    for (const query of [`conversationId=${conversation}`, `conversationId=${conversation}&progressOnly=1`]) {
      const records = async (who: Member) => {
        const text = await read(await call(progressGET, who, `/api/runtime/delivery-progress?${query}`));
        return { text, rows: new Map((JSON.parse(text) as { records: { operationId: string }[] }).records.map(row => [row.operationId, row])) };
      };
      const whole = await records(owner), seen = await records(member);
      expect(whole.rows.get("op-beta")).toMatchObject({ originalKey: `stage-verdict-request-${BETA_LANE}-build-1-17`, detail: `lane ${BETA_LANE}` });
      expect(seen.text, query).not.toContain(BETA_LANE);
      expect(seen.rows.get("op-beta")).toMatchObject({ conversationId: conversation, originalKey: null, detail: "lane", kind: "send", waitReason: "awaiting-turn" });
      expect(seen.rows.get("op-alpha")).toEqual(whole.rows.get("op-alpha")!);
    }
  } finally { deliveryProgressStore().close(); setDeliveryProgressStoreForTests(null); }
});

test("a collection added beside the rows of the runtime snapshot stays out of a member's", async () => {
  const beta = spawn("repo-beta");
  const known = { schemaVersion: 1, snapshotSeq: 7, retentionFloorSeq: 2, serverTime: STAMP, runtime: { hostEpoch: 3, health: "ok" }, filesRevision: 4,
    sessions: [], attentions: [], recentOperations: [], edges: [], flows: [], workflows: [], tasks: [], deployments: [] };
  const later = { laterCollection: [{ conversationId: beta.conversationId }], laterNote: "words of the installation" };
  const snapshot = { ...known, ...later, runtime: { ...known.runtime, laterSeat: beta.conversationId } };
  const host = spyOn(runtimeClient, "runtimeHostClient").mockReturnValue({ snapshot: async () => snapshot } as never);
  try {
    const seen = JSON.parse(await read(await call(snapshotGET, member, "/api/runtime/snapshot"))) as Record<string, unknown>;
    withoutBeta(seen, beta, "snapshot");
    expect(seen).toMatchObject({ ...known, runtime: known.runtime });
    expect(Object.keys(seen).sort()).toEqual([...Object.keys(known), "structuredHostsEnabled", "structuredStartup"].sort());
    expect(JSON.parse(await read(await call(snapshotGET, owner, "/api/runtime/snapshot")))).toMatchObject(snapshot);
  } finally { host.mockRestore(); }
});
