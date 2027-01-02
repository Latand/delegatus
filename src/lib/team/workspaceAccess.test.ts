import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { NextRequest, NextResponse } from "next/server";

import { type Member } from "./contract";
import { createInvite, redeemJoin, TeamError } from "./members";
import { MEMBER_COOKIE, mintSession } from "./sessions";
import { resetTeamStoreForTests, teamStore, type TeamStore } from "./store";
import { workspaceScope } from "./workspaceAccess";
import { projectForCwd } from "@/lib/scanner/describe";
import { beginDeputy, readDeputies } from "@/lib/orchestrator/deputies";
import { GET as artifactGET } from "@/app/api/artifact/route";
import { GET as searchGET } from "@/app/api/search/transcripts/route";
import { GET as imageGET } from "@/app/api/image/route";
import { GET as ghostGET, POST as ghostPOST } from "@/app/api/orchestrator/ghost/route";
import { workspaceRoute } from "./workspaceRoute";
import { teamGate } from "./gate";
import { createWorkspace, placeProject } from "./workspaces";
import { GET as tasksGET, POST as tasksPOST } from "@/app/api/tasks/route";
import { PATCH as taskPATCH, DELETE as taskDELETE } from "@/app/api/tasks/[id]/route";
import { loadTasksForList, saveTasks } from "@/lib/tasks/store";
import { agentRegistry, AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { runtimeScope, type RuntimeEvent, type RuntimeSnapshot } from "@/lib/runtime/contracts";
import { workspaceRuntime, workspaceRuntimeEvent, workspaceFiles } from "./workspaceProjection";
import { conversationCatalogSnapshot, replaceConversationCatalog, catalogEntryToFileEntry } from "@/lib/scanner/conversationCatalog";
import type { FilesResponse } from "@/lib/types";
import { WORKSPACE_ROUTES } from "./workspaceRoutes";
import { GET as inviteGET, POST as invitePOST } from "@/app/api/team/invites/route";
import { DELETE as inviteDELETE } from "@/app/api/team/invites/[id]/route";
import { POST as joinPOST } from "@/app/api/team/join/[code]/route";
import { DELETE as memberDELETE, PUT as memberPUT } from "@/app/api/team/workspaces/[id]/members/route";
import { PUT as placementPUT } from "@/app/api/team/workspace-projects/route";
import { buildPipeline, savePipelines } from "@/lib/pipelines/store";
import { GET as pipelinesGET } from "@/app/api/pipelines/route";
import { GET as pipelineGET, PATCH as pipelinePATCH } from "@/app/api/pipelines/[id]/route";
import { queuePipelineCreation, pipelineCreationQueueDir } from "@/lib/pipelines/creationQueue";
import * as creationQueue from "@/lib/pipelines/creationQueue";
import { setConversationHostDependenciesForTests } from "@/app/api/conversation-host/dependencies";
import { GET as settingsGET, PUT as settingsPUT } from "@/app/api/projects/settings/route";
import { GET as decisionsRouteGET } from "@/app/api/projects/decisions/route";
import { GET as legatusGET } from "@/app/api/legatus/route";
import { clearSeatRoundsForTests, insertSeatRound } from "@/lib/prototypeReview/seatRounds";
import { setBridgeReports, setMergeOnReview, setReportTelegram } from "@/lib/projects/settings";
import { registerPipelineTick } from "@/lib/pipelines/controllerSignal";
import * as scanner from "@/lib/scanner";
import * as sourceCwd from "@/app/api/spawn/sourceCwd";
import { GET as spawnGET } from "@/app/api/spawn/route";
import { spawnSuggestions } from "@/lib/agent/spawnCommand";
import { GET as seatGET } from "@/app/api/orchestrator/seat/route";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { defaultSeatTickSettings, writeSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { GET as memberGET } from "@/app/api/team/workspaces/[id]/members/route";
import { GET as workspacesGET } from "@/app/api/team/workspaces/route";
import { POST as spawnPOST } from "@/app/api/spawn/route";
import { POST as spawnValidatePOST } from "@/app/api/spawn/validate/route";
import { POST as pipelinesPOST } from "@/app/api/pipelines/route";
import { POST as preflightPOST } from "@/app/api/pipelines/preflight/route";
import * as scanCache from "@/lib/scanner/scanCache";
import { GET as conversationsGET } from "@/app/api/conversations/route";
import { GET as filesGET, HEAD as filesHEAD } from "@/app/api/files/route";
import { memberFiles } from "@/app/api/files/memberFiles";
import { createFilesProjectionQueue, type FilesProjectionQueue } from "@/app/api/files/projectionQueue";
import { setFilesResponseWorkerRuntimeForTests, shutdownFilesResponseWorker } from "@/lib/scanner/filesResponseWorker";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";

const W1 = `w_${"a".repeat(32)}`;
const W2 = `w_${"b".repeat(32)}`;
const fixtureSessionId = (suffix: number) => ["00000000", "0000", "4000", "8000", String(suffix).padStart(12, "0")].join("-");
const device = { surface: "desktop" as const, browser: "chrome" as const };
const routeTargetDenied = {
  error: "workspace access denied (route-target)",
  code: "workspace_forbidden",
  check: "route-target",
};
let store: TeamStore;
let root: string;
let priorCatalog: ReturnType<typeof conversationCatalogSnapshot>;
let now: number;
let owner: Member;
let manager: Member;
let member: Member;
let outsider: Member;
const previous = process.env.LLV_STATE_DIR;
const cookies = new Map<string, string>();

function person(id: string, role: Member["role"] = "member"): Member {
  const row: Member = { id, name: id, role, status: "active", color: "teal", telegram: null, createdAt: new Date(now).toISOString(), createdBy: "claim", revokedAt: null };
  store.insertMember(row);
  cookies.set(id, mintSession(store, id, "claim", device, now).value);
  return row;
}

function request(url: string, actor: Member, method = "GET", body?: unknown): NextRequest {
  return new NextRequest(`http://localhost${url}`, { method, headers: { host: "localhost", cookie: `${MEMBER_COOKIE}=${cookies.get(actor.id)}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-access-"));
  process.env.LLV_STATE_DIR = root;
  resetTeamStoreForTests();
  priorCatalog = conversationCatalogSnapshot();
  replaceConversationCatalog([{ path: "catalog-new.jsonl", root: "codex-sessions", name: "new", project: "repo-new", title: "new", firstPrompt: "", engine: "codex", kind: "session", fmt: "codex", mtime: 0, size: 0 }]);
  cookies.clear();
  now = Date.now();
  store = teamStore();
  setAgentRegistryForTests(new AgentRegistry(path.join(root, "registry.json")));
  owner = person("m_owner", "owner");
  manager = person("m_manager");
  member = person("m_member");
  outsider = person("m_unplaced");
  createWorkspace(store, owner, { id: W1, name: "Alpha", projects: ["repo-alpha"] });
  createWorkspace(store, owner, { id: W2, name: "Beta", projects: ["repo-beta"] });
  store.putWorkspaceMember(W1, manager.id, "manager", owner.id, new Date(now).toISOString());
  store.putWorkspaceMember(W1, member.id, "member", owner.id, new Date(now).toISOString());
  saveTasks(["alpha", "beta"].map(name => ({ id: `task-${name}`, project: `repo-${name}`, text: name, status: "inbox", placement: "unplaced", assignments: [], createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() })));
});

afterEach(() => {
  replaceConversationCatalog([...priorCatalog]);
  setAgentRegistryForTests(null);
  resetTeamStoreForTests();
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("workspace authority", () => {
  test("raw session, log and search reads keep the Legatus transcript private after workspace placement", async () => {
    const project = "legatus:fixture";
    const file = path.join(root, "legatus.jsonl");
    agentRegistry().reconcileConversations([{ engine: "claude", path: file, accountId: null,
      launchProfile: emptyLaunchProfile({ cwd: root, project }), turn: { state: "idle", source: "empty", terminalAt: null },
      observedAt: new Date(now).toISOString() }]);
    placeProject(store, owner, project, W1);
    const subs = [{ id: "seat", path: file, offset: 0 }];
    for (const [route, query, body] of [
      ["/api/log", new URLSearchParams({ path: file, before: "100" })],
      ["/api/logs", new URLSearchParams(), { reqs: subs }],
      ["/api/logs/stream", new URLSearchParams({ subs: JSON.stringify(subs) })],
      ["/api/session", new URLSearchParams({ path: file })],
    ] as const) {
      const read = workspaceRoute(route, (_request: Request) => Response.json("Outside form"));
      const send = (actor: Member) => read(request(`${route}?${query}`, actor, body ? "POST" : "GET", body));
      expect((await send(member)).status).toBe(403);
      expect((await send(owner)).status).toBe(200);
    }
    expect((await searchGET(request("/api/search/transcripts?q=choice", member))).status).toBe(403);
  });

  function queued(id = "queued-alpha", project = "repo-alpha") {
    const pipeline = buildPipeline({ id, project, task: "Accepted creation", repoDir: root, taskIds: [],
      srcPath: null, srcConversationId: null, now: "2030-01-01T00:00:00Z", stages: [] });
    pipeline.state = "draft";
    queuePipelineCreation(pipeline, { repository: project, remote: "https://example.invalid/project.git", branch: "refs/heads/fixture" }, false, "store busy");
    return pipeline;
  }

  test("queued ID reads admit current members and deny foreign, unplaced and anonymous readers", async () => {
    const pipeline = queued();
    for (const actor of [owner, manager, member]) {
      const result = await pipelineGET(request(`/api/pipelines/${pipeline.id}`, actor), { params: Promise.resolve({ id: pipeline.id }) });
      expect(result.status).toBe(404);
      expect(result.headers.get("cache-control")).toBe("private, no-store");
      expect(await result.json()).toMatchObject({ code: "pipeline_queued", queuedCreation: { id: pipeline.id, project: "repo-alpha", state: "queued" } });
    }
    for (const id of [pipeline.id, queued("queued-beta", "repo-beta").id]) {
      const result = await pipelineGET(request(`/api/pipelines/${id}?project=repo-alpha`, outsider), { params: Promise.resolve({ id }) });
      expect(result.status).toBe(403);
      expect(await result.text()).not.toContain("Accepted creation");
    }
    const foreign = await pipelineGET(request("/api/pipelines/queued-beta?project=repo-alpha", member), { params: Promise.resolve({ id: "queued-beta" }) });
    expect(foreign.status).toBe(403);
    const anonymous = await pipelineGET(new NextRequest("http://localhost/api/pipelines/queued-alpha"), { params: Promise.resolve({ id: pipeline.id }) });
    expect(anonymous.status).toBe(401);
    // The new read resolver does not grant queue mutation access.
    expect((await pipelinePATCH(request(`/api/pipelines/${pipeline.id}`, member, "PATCH", { action: "start" }), { params: Promise.resolve({ id: pipeline.id }) })).status).toBe(403);
  });

  test("exact queue reads distinguish missing, malformed, conflicting and unsafe files without exposing private fields", async () => {
    const pipeline = queued("read-boundary");
    const file = path.join(pipelineCreationQueueDir(), `${pipeline.id}.json`);
    const original = fs.readFileSync(file, "utf8");
    expect((await creationQueue.readPipelineCreationReceipt(pipeline.id)).kind).toBe("found");
    expect(await creationQueue.readPipelineCreationReceipt("missing")).toEqual({ kind: "missing" });
    expect(await creationQueue.readPipelineCreationReceipt("../read-boundary")).toEqual({ kind: "unavailable" });
    fs.writeFileSync(file, "{");
    expect(await creationQueue.readPipelineCreationReceipt(pipeline.id)).toEqual({ kind: "unavailable" });
    fs.writeFileSync(file, original);
    const refused = path.join(pipelineCreationQueueDir(), `${pipeline.id}.refused.json`);
    fs.writeFileSync(refused, JSON.stringify({ ...JSON.parse(original), refusedAt: "2030-01-01T00:00:01Z" }));
    expect(await creationQueue.readPipelineCreationReceipt(pipeline.id)).toEqual({ kind: "unavailable" });
    // Ambiguous ownership discloses no receipt, even with a permitted hint.
    for (const actor of [owner, member, outsider]) {
      const response = await pipelineGET(request(`/api/pipelines/${pipeline.id}?project=repo-alpha`, actor), { params: Promise.resolve({ id: pipeline.id }) });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "workspace authorization unavailable", code: "team_store_unavailable" });
    }
    const anonymous = await pipelineGET(new NextRequest(`http://localhost/api/pipelines/${pipeline.id}`), { params: Promise.resolve({ id: pipeline.id }) });
    expect(anonymous.status).toBe(401);
    fs.unlinkSync(refused);
    fs.unlinkSync(file);
    fs.symlinkSync(path.join(root, "missing-private"), file);
    expect(await creationQueue.readPipelineCreationReceipt(pipeline.id)).toEqual({ kind: "unavailable" });
    fs.unlinkSync(file);
    const oversized = fs.openSync(file, "w");
    try { fs.ftruncateSync(oversized, creationQueue.CREATION_READ_MAX_BYTES + 1); } finally { fs.closeSync(oversized); }
    expect(await creationQueue.readPipelineCreationReceipt(pipeline.id)).toEqual({ kind: "unavailable" });
    fs.writeFileSync(file, original);
    const entry = JSON.parse(original);
    entry.pipeline.task = "\u0001".repeat(4000);
    entry.pipeline.spec = "\u0001".repeat(16000);
    entry.pipeline.stages = Array.from({ length: 8 }, (_, index) => ({ id: `stage-${index}`, kind: "run", prompt: "\u0001".repeat(8000), next: null }));
    fs.writeFileSync(file, JSON.stringify(entry));
    const read = await pipelineGET(request(`/api/pipelines/${pipeline.id}`, member), { params: Promise.resolve({ id: pipeline.id }) });
    expect(read.status).toBe(404);
    const body = await read.json();
    expect(body.queuedCreation.title).toHaveLength(4000);
    expect(Object.keys(body.queuedCreation).sort()).toEqual(["id", "project", "queuedAt", "reason", "state", "taskIds", "title"]);
    expect(read.headers.get("cache-control")).toBe("private, no-store");
  });

  test("queue lookup reads four exact paths with unrelated retained history and rejects altered ownership", async () => {
    const pipeline = queued("read-history");
    const directory = pipelineCreationQueueDir();
    const file = path.join(directory, `${pipeline.id}.json`);
    const original = fs.readFileSync(file, "utf8");
    for (let index = 0; index < 512; index++) fs.writeFileSync(path.join(directory, `unrelated-${index}.json`), original);
    const open = fsPromises.open;
    const paths: string[] = [];
    const observer = spyOn(fsPromises, "open").mockImplementation((...args) => {
      paths.push(String(args[0]));
      return open(...args);
    });
    try {
      for (let pass = 0; pass < 2; pass++) {
        paths.length = 0;
        expect((await creationQueue.readPipelineCreationReceipt(pipeline.id)).kind).toBe("found");
        expect(paths).toEqual([".json", ".refused.json", ".admission", ".admission.refused"].map(suffix => path.join(directory, pipeline.id + suffix)));
      }
    } finally { observer.mockRestore(); }
    const entry = JSON.parse(original);
    entry.pipeline.id = "different-id";
    fs.writeFileSync(file, JSON.stringify(entry));
    expect(await creationQueue.readPipelineCreationReceipt(pipeline.id)).toEqual({ kind: "unavailable" });
    entry.pipeline.id = pipeline.id;
    entry.pipeline.project = "";
    fs.writeFileSync(file, JSON.stringify(entry));
    expect(await creationQueue.readPipelineCreationReceipt(pipeline.id)).toEqual({ kind: "unavailable" });
  });

  test("queue readback accepts the non-empty task identifiers the producer stores", async () => {
    const pipeline = queued("legacy-task-ids");
    pipeline.taskIds = ["legacy:task/one", "task with spaces"];
    queuePipelineCreation(pipeline, { repository: pipeline.project, remote: "https://example.invalid/project.git", branch: "refs/heads/fixture" }, false, "store busy");
    const response = await pipelineGET(request(`/api/pipelines/${pipeline.id}`, member), { params: Promise.resolve({ id: pipeline.id }) });
    expect(response.status).toBe(404);
    expect((await response.json()).queuedCreation.taskIds).toEqual(pipeline.taskIds);
  });

  test("queued read fences params revocation, owner demotion and project replacement during IO", async () => {
    const pipeline = queued();
    const params = Promise.resolve().then(() => { store.removeWorkspaceMember(W1, member.id); return { id: pipeline.id }; });
    expect((await pipelineGET(request(`/api/pipelines/${pipeline.id}`, member), { params })).status).toBe(403);
    store.putWorkspaceMember(W1, member.id, "member", owner.id, new Date(now).toISOString());
    const read = creationQueue.readPipelineCreationReceipt;
    let calls = 0;
    const spy = spyOn(creationQueue, "readPipelineCreationReceipt").mockImplementation(async id => {
      const result = await read(id);
      if (++calls === 2) store.removeWorkspaceMember(W1, member.id);
      return result;
    });
    try { expect((await pipelineGET(request(`/api/pipelines/${pipeline.id}`, member), { params: Promise.resolve({ id: pipeline.id }) })).status).toBe(403); }
    finally { spy.mockRestore(); }
    // Keep a second owner active so demotion cannot turn the installation solo.
    person("m_second_owner", "owner");
    const demote = Promise.resolve().then(() => { store.updateMember({ ...owner, role: "member" }); return { id: pipeline.id }; });
    expect((await pipelineGET(request(`/api/pipelines/${pipeline.id}`, owner), { params: demote })).status).toBe(403);
    store.putWorkspaceMember(W1, member.id, "member", owner.id, new Date(now).toISOString());
    calls = 0;
    const move = spyOn(creationQueue, "readPipelineCreationReceipt").mockImplementation(async id => {
      if (++calls === 2) queued(id, "repo-beta");
      return read(id);
    });
    try { expect((await pipelineGET(request(`/api/pipelines/${pipeline.id}`, member), { params: Promise.resolve({ id: pipeline.id }) })).status).toBe(403); }
    finally { move.mockRestore(); }
  });

  test("refused read keeps the ID, hides filesystem errors, and yields to stored data", async () => {
    const pipeline = queued();
    const file = path.join(pipelineCreationQueueDir(), `${pipeline.id}.json`);
    const entry = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(path.join(pipelineCreationQueueDir(), `${pipeline.id}.refused.json`), JSON.stringify({ ...entry,
      refusedAt: "2030-01-01T00:01:00Z", error: "private filesystem diagnostic" }));
    fs.rmSync(file);
    const read = await pipelineGET(request(`/api/pipelines/${pipeline.id}`, member), { params: Promise.resolve({ id: pipeline.id }) });
    expect(await read.json()).toEqual({ error: "creation refused", code: "pipeline_creation_refused", queuedCreation: {
      id: pipeline.id, project: pipeline.project, title: pipeline.task, taskIds: [], queuedAt: entry.queuedAt,
      state: "refused", reason: "creation_refused",
    } });
    savePipelines([pipeline]);
    const stored = await pipelineGET(request(`/api/pipelines/${pipeline.id}`, member), { params: Promise.resolve({ id: pipeline.id }) });
    expect(stored.status).toBe(200);
    expect((await stored.json()).pipeline.id).toBe(pipeline.id);
  });

  test("a solo read cannot cross an awaited transition into team mode", async () => {
    const pipeline = queued("solo-transition");
    store.updateMember({ ...owner, status: "revoked", revokedAt: new Date(now).toISOString() });
    const request = new NextRequest(`http://localhost/api/pipelines/${pipeline.id}`);
    const params = Promise.resolve().then(() => { store.updateMember(owner); return { id: pipeline.id }; });
    expect((await pipelineGET(request, { params })).status).toBe(403);
    expect((await pipelineGET(new NextRequest(request), { params: Promise.resolve({ id: pipeline.id }) })).status).toBe(401);
  });

  test.each([false, true])("final scope fence refuses revocation after the real handler encoded its answer (stored=%s)", async stored => {
    const pipeline = queued("final-await");
    if (stored) savePipelines([pipeline]);
    const encode = NextResponse.json;
    const spy = spyOn(NextResponse, "json").mockImplementation(<JsonBody>(body: JsonBody, init?: Parameters<typeof NextResponse.json>[1]) => {
      const response = encode(body, init);
      const answer = body as { pipeline?: { id: string }; queuedCreation?: { id: string } };
      if (answer.pipeline?.id === pipeline.id || answer.queuedCreation?.id === pipeline.id) {
        queueMicrotask(() => store.removeWorkspaceMember(W1, member.id));
      }
      return response;
    });
    try {
      const result = await pipelineGET(request(`/api/pipelines/${pipeline.id}`, member), { params: Promise.resolve({ id: pipeline.id }) });
      expect(result.status).toBe(403);
      expect(await result.text()).not.toContain(pipeline.task);
    } finally { spy.mockRestore(); }
  });

  test("spawn suggestions with an own source and no project never return foreign directories", async () => {
    const dirs = ["alpha", "beta"].map(name => path.join(root, name));
    const entries = dirs.map((cwd, index) => {
      fs.mkdirSync(cwd);
      const transcript = path.join(root, `${index}.jsonl`);
      fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { cwd } }) + "\n");
      return catalogEntryToFileEntry({ path: transcript, root: "codex-sessions", name: String(index), project: projectForCwd(cwd)!, title: "test", firstPrompt: "", engine: "codex", kind: "session", fmt: "codex", mtime: now / 1000 + index, size: fs.statSync(transcript).size }, now);
    });
    replaceConversationCatalog(entries.map(entry => ({ ...entry, kind: "session", fmt: "codex", engine: "codex", title: "test", firstPrompt: "" })));
    for (let index = 0; index < entries.length; index++) placeProject(store, owner, entries[index]!.project!, index === 0 ? W1 : W2);
    const files = spyOn(scanner, "listFiles").mockResolvedValue(entries);
    const source = spyOn(sourceCwd, "sourceCwdStatus").mockReturnValue({ cwd: dirs[0]!, cwdExists: true });
    try {
      const url = `/api/spawn?src=${encodeURIComponent(entries[0]!.path)}`;
      for (const actor of [member, manager]) {
        const response = await spawnGET(request(url, actor));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ dirs: [dirs[0]!], cwd: dirs[0]!, cwdExists: true });
        expect((await spawnGET(request(`/api/spawn?src=${encodeURIComponent(entries[1]!.path)}`, actor))).status).toBe(403);
      }
      const response = await spawnGET(request(url, owner));
      expect(response.status).toBe(200);
      expect((await response.json()).dirs).toEqual([dirs[0]!, dirs[1]!]);
      expect((await spawnGET(request(url, outsider))).status).toBe(403);
      source.mockReturnValue({ cwd: dirs[1]!, cwdExists: true });
      expect(await (await spawnGET(request(url, member))).json()).toMatchObject({ dirs: [dirs[0]!], cwd: null, cwdExists: false });
      source.mockReturnValue({ cwd: dirs[0]!, cwdExists: true });
      files.mockImplementationOnce(async () => { store.removeWorkspaceMember(W1, member.id); return entries; });
      expect((await spawnGET(request(url, member))).status).toBe(403);
      store.putWorkspaceMember(W1, member.id, "member", owner.id, new Date(now).toISOString());
      files.mockImplementationOnce(async () => { store.removeWorkspaceMember(W1, member.id); return entries; });
      expect(await (await spawnSuggestions(request(url, member))).json()).toMatchObject({ dirs: [], cwd: null, cwdExists: false });
    } finally { files.mockRestore(); source.mockRestore(); }
  });

  test("spawn suggestions name the home folder's project, where an agent with no project picked starts, to the owner alone", async () => {
    const files = spyOn(scanner, "listFiles").mockResolvedValue([]);
    try {
      const home = { project: projectForCwd(os.homedir())!, displayName: `home-${path.basename(fs.realpathSync(os.homedir()))}` };
      expect((await (await spawnSuggestions(request("/api/spawn?project=", owner))).json()).home).toEqual(home);
      for (const actor of [member, manager, outsider]) expect((await (await spawnSuggestions(request("/api/spawn?project=", actor))).json()).home).toBeNull();
    } finally { files.mockRestore(); }
  });

  test("scope=all with an own project redacts foreign seat identities for non-owners", async () => {
    const foreignPath = path.join(root, "foreign-seat.jsonl");
    beginOrchestratorSeatIntent({ project: "repo-beta", mandate: "fixture", clientRequestId: "seat-beta", mode: "existing", conversationId: "conversation_beta_seat", now: new Date(now).toISOString() });
    completeOrchestratorSeatIntent({ project: "repo-beta", clientRequestId: "seat-beta", conversationId: "conversation_beta_seat", path: foreignPath, now: new Date(now).toISOString(), preparedAuthCredentialBaseline: null });
    for (const actor of [member, manager]) {
      const response = await seatGET(request("/api/orchestrator/seat?project=repo-alpha&scope=all", actor));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ all: null });
      expect((await seatGET(request("/api/orchestrator/seat?scope=all", actor))).status).toBe(403);
    }
    for (const query of ["scope=all", "project=repo-alpha&scope=all"]) {
      const response = await seatGET(request(`/api/orchestrator/seat?${query}`, owner));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ all: { conversationIds: ["conversation_beta_seat"], paths: [foreignPath] } });
    }
    expect((await seatGET(request("/api/orchestrator/seat?project=repo-alpha&scope=all", outsider))).status).toBe(403);
  });

  test("the seat read carries the tick schedule for the owner and never for a workspace member", async () => {
    const seatPath = path.join(root, "alpha-seat.jsonl");
    beginOrchestratorSeatIntent({ project: "repo-alpha", mandate: "fixture", clientRequestId: "seat-alpha-tick", mode: "existing", conversationId: "conversation_alpha_tick", now: new Date(now).toISOString() });
    completeOrchestratorSeatIntent({ project: "repo-alpha", clientRequestId: "seat-alpha-tick", conversationId: "conversation_alpha_tick", path: seatPath, now: new Date(now).toISOString(), preparedAuthCredentialBaseline: null });
    const owned = await (await seatGET(request("/api/orchestrator/seat?project=repo-alpha", owner))).json();
    expect(owned.seat).toMatchObject({ conversationId: "conversation_alpha_tick" });
    expect(owned.tick).toMatchObject({ view: "summary", project: "repo-alpha" });
    for (const actor of [member, manager]) {
      const response = await seatGET(request("/api/orchestrator/seat?project=repo-alpha", actor));
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.seat).toMatchObject({ conversationId: "conversation_alpha_tick" });
      expect("tick" in body).toBe(false);
    }
  });

  test("membership reads and invite choices follow live workspace roles", async () => {
    for (const actor of [owner, manager, member, outsider]) {
      const answer = await (await workspacesGET(request("/api/team/workspaces", actor))).json();
      expect(answer.managedWorkspaceIds).toEqual(actor === owner ? [W1, W2] : actor === manager ? [W1] : []);
      const response = await memberGET(request(`/api/team/workspaces/${W1}/members`, actor), { params: Promise.resolve({ id: W1 }) });
      expect(response.status).toBe(actor === outsider ? 403 : 200);
      if (response.status === 200) {
        const body = await response.json();
        expect(body.canManage).toBe(actor === owner || actor === manager);
        expect(body.members.map((row: { id: string }) => row.id).sort()).toEqual([manager.id, member.id, owner.id].sort());
        expect(body.candidates.map((row: { id: string }) => row.id)).toEqual(actor === member ? [] : [outsider.id]);
      }
    }
    expect((await memberGET(request(`/api/team/workspaces/${W2}/members`, manager), { params: Promise.resolve({ id: W2 }) })).status).toBe(403);
    const response = await memberGET(request(`/api/team/workspaces/${W1}/members`, manager), { params: Promise.resolve().then(() => { store.removeWorkspaceMember(W1, manager.id); return { id: W1 }; }) });
    expect(response.status).toBe(403);
  });

  test("a cwd or repoDir that resolves outside the member's workspace is refused on every directory route", async () => {
    const [alpha, beta] = ["alpha", "beta"].map(name => {
      const directory = path.join(root, "Projects", name);
      fs.mkdirSync(directory, { recursive: true });
      expect(spawnSync("git", ["init", "-q", directory]).status).toBe(0);
      return directory;
    }) as [string, string];
    const [alphaKey, betaKey] = [projectForCwd(alpha)!, projectForCwd(beta)!];
    expect(alphaKey).not.toBe(betaKey);
    placeProject(store, owner, alphaKey, W1);
    placeProject(store, owner, betaKey, W2);
    saveTasks([...structuredClone(loadTasksForList()), { id: "task-own", project: alphaKey, text: "own", status: "inbox", placement: "unplaced", assignments: [], createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() }]);
    const link = path.join(alpha, "beta-link");
    fs.symlinkSync(beta, link);
    const escapes = [
      `${alpha}/worktrees/../../beta`,
      `${alpha}/.claude/worktrees/w/../../../../beta`,
      `${alpha}/.worktrees/x/../../../beta`,
      link,
      `${link}/not-created-yet`,
      `  ${beta}  `,
    ];
    // The recognizers read these segments as the own repository.
    for (const escape of escapes.slice(0, 3)) expect(projectForCwd(escape)).toBe(alphaKey);
    const routes = (actor: Member, directory: string) => [
      ["/api/spawn", () => spawnPOST(request("/api/spawn", actor, "POST", { cwd: directory, engine: "codex", prompt: "escape" }))],
      ["/api/spawn/validate", () => spawnValidatePOST(request("/api/spawn/validate", actor, "POST", { cwd: directory, engine: "codex" }))],
      ["/api/pipelines", () => pipelinesPOST(request("/api/pipelines", actor, "POST", { project: alphaKey, repoDir: directory }))],
      ["/api/pipelines/preflight", () => preflightPOST(request("/api/pipelines/preflight", actor, "POST", { repoDir: directory }))],
      ["/api/orchestrator/seat", () => seatGET(request(`/api/orchestrator/seat?project=${encodeURIComponent(alphaKey)}&cwd=${encodeURIComponent(directory)}`, actor))],
    ] as const;
    for (const actor of [member, manager]) {
      for (const escape of escapes) {
        for (const [route, call] of routes(actor, escape)) {
          const denied = await (call as () => Promise<Response>)();
          expect(denied.status, `${actor.id} ${route} ${escape}`).toBe(403);
          expect(await denied.json()).toEqual(routeTargetDenied);
        }
      }
    }
    expect(loadTasksForList().find(task => task.id === "task-own")?.assignments).toEqual([]);

    // In-workspace directories, including a traversal that stays inside, reach the real handler.
    for (const own of [alpha, `${alpha}/worktrees/..`, `${alpha}/sub/../`]) {
      const response = await preflightPOST(request("/api/pipelines/preflight", member, "POST", { repoDir: own }));
      expect(response.status, own).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, repoDir: fs.realpathSync(alpha) });
    }
    // The owner's access to the same paths is unchanged.
    const ownerResponse = await preflightPOST(request("/api/pipelines/preflight", owner, "POST", { repoDir: escapes[0] }));
    expect(ownerResponse.status).toBe(200);
    expect(await ownerResponse.json()).toMatchObject({ ok: true, repoDir: fs.realpathSync(beta) });
    for (const route of ["/api/spawn", "/api/spawn/validate", "/api/pipelines", "/api/pipelines/preflight"]) {
      const reached: string[] = [];
      const probe = workspaceRoute(route, async (req: NextRequest) => { reached.push(req.method); return Response.json({ ok: true }); });
      const body = { cwd: alpha, repoDir: alpha, project: alphaKey };
      expect((await probe(request(route, member, "POST", body))).status, route).toBe(200);
      expect((await probe(request(route, owner, "POST", { ...body, cwd: escapes[0], repoDir: escapes[0] }))).status, route).toBe(200);
      expect(reached).toEqual(["POST", "POST"]);
    }
  });

  test("a pid beside an authorized conversation, launch or path never sends to another workspace's process", async () => {
    const registry = agentRegistry();
    const ownTranscript = path.join(root, "own.jsonl");
    const foreignTranscript = path.join(root, "foreign.jsonl");
    const receipt = registry.beginSpawn("codex", root, { project: "repo-alpha", title: "Own conversation" });
    registry.completeSpawn(receipt.launchId, { key: { engine: "codex", sessionId: fixtureSessionId(4) }, artifactPath: ownTranscript, cwd: root, accountId: null, status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
    const catalogRow = (transcript: string, project: string) => ({ path: transcript, root: "codex-sessions" as const, name: path.basename(transcript), project, title: project, firstPrompt: "", engine: "codex" as const, kind: "session" as const, fmt: "codex" as const, mtime: now / 1000, size: 0 });
    replaceConversationCatalog([catalogRow(ownTranscript, "repo-alpha"), catalogRow(foreignTranscript, "repo-beta")]);
    const ownPid = 4242;
    const foreignPid = 4343;
    const unknownPid = 4444;
    const files = [
      { ...catalogEntryToFileEntry(catalogRow(ownTranscript, "repo-alpha"), now), pid: ownPid, proc: "running" as const },
      { ...catalogEntryToFileEntry(catalogRow(foreignTranscript, "repo-beta"), now), pid: foreignPid, proc: "running" as const },
    ];
    const sends: unknown[] = [];
    const scanned = async () => ({ snapshot: { files } }) as never;
    const deliver = async (message: unknown) => { sends.push(message); return { ok: true, target: "probe:0.0", operationId: "op-probe" } as never; };
    setConversationHostDependenciesForTests({
      completedFileScan: scanned,
      deliverConversationMessage: deliver as never,
      // Structured admission declines, so a send that passes the gate reaches the legacy pid ladder.
      enqueueStructuredMessage: (async (message: unknown) => { sends.push(message); return null; }) as never,
    });
    const scan = spyOn(scanCache, "completedFileScan").mockImplementation(scanned);
    const previousHosts = process.env.LLV_STRUCTURED_HOSTS;
    const send = (route: string, actor: Member, body: Record<string, unknown>) => request(`/api/${route}`, actor, "POST", { text: "probe", ...body });
    try {
      for (const route of ["conversation-host", "tmux"]) {
        const { POST: sendPOST } = await import(`../../app/api/${route}/route.ts`);
        const identities = [receipt.conversationId, `spawn:${receipt.launchId}`, ownTranscript];
        for (const actor of [member, manager]) {
          for (const pid of [foreignPid, unknownPid]) {
            for (const identity of identities) {
              for (const structured of ["1", "0"]) {
                process.env.LLV_STRUCTURED_HOSTS = structured;
                for (const body of [{ conversationId: identity, pid }, { path: identity, pid }, { conversationId: identity, pid: String(pid) }]) {
                  const delivered = await sendPOST(send(route, actor, body));
                  expect(delivered.status, `${route} POST ${JSON.stringify(body)} structured=${structured}`).toBe(403);
                }
              }
            }
          }
          expect(sends).toEqual([]);
          // The member's own agent pid, beside its own conversation, still reaches the handlers.
          process.env.LLV_STRUCTURED_HOSTS = "0";
          expect((await sendPOST(send(route, actor, { conversationId: `spawn:${receipt.launchId}`, pid: ownPid }))).status).toBe(200);
          expect(sends).toEqual([expect.objectContaining({ pid: ownPid, path: "", text: "probe" })]);
          sends.length = 0;
        }
        // The owner's pid-addressed sends are unchanged.
        expect((await sendPOST(send(route, owner, { conversationId: `spawn:${receipt.launchId}`, pid: foreignPid }))).status).toBe(200);
        expect(sends).toEqual([expect.objectContaining({ pid: foreignPid, path: "" })]);
        sends.length = 0;
      }
    } finally {
      if (previousHosts === undefined) delete process.env.LLV_STRUCTURED_HOSTS;
      else process.env.LLV_STRUCTURED_HOSTS = previousHosts;
      setConversationHostDependenciesForTests(null);
      scan.mockRestore();
    }
  });

  test("a conversation page counts only rows the caller's workspaces own after registry ownership", async () => {
    const own = path.join(root, "own-row.jsonl");
    const moved = path.join(root, "moved-row.jsonl");
    for (const transcript of [own, moved]) fs.writeFileSync(transcript, JSON.stringify({ type: "user", message: { content: "row" } }) + "\n");
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere);
    // Both rows are catalogued in the member's project; the registry owns the older one elsewhere.
    replaceConversationCatalog([own, moved].map((transcript, index) => ({ path: transcript, root: "claude-projects" as const, name: path.basename(transcript), project: "repo-alpha", title: "row", firstPrompt: "", engine: "claude" as const, kind: "session" as const, fmt: "claude" as const, mtime: now / 1000 - index, size: fs.statSync(transcript).size })));
    agentRegistry().reconcileConversations([{ engine: "claude", path: moved, accountId: null, launchProfile: emptyLaunchProfile({ cwd: elsewhere, title: "moved", project: "repo-beta" }), turn: { state: "idle", source: "empty", terminalAt: null }, observedAt: new Date(now).toISOString() }]);
    scanCache.setFileCatalogMembershipProbeForTests(async () => null);
    try {
      for (const query of ["", "&q=row"]) {
        for (const actor of [member, manager]) {
          const response = await conversationsGET(request(`/api/conversations?limit=1${query}`, actor));
          expect(response.status).toBe(200);
          const page = await response.json() as { items: { path: string }[]; total: number };
          expect(page.items.map(item => item.path), query).toEqual([own]);
          expect(page.total, query).toBe(1);
        }
        const ownerPage = await (await conversationsGET(request(`/api/conversations?limit=1${query}`, owner))).json() as { total: number };
        expect(ownerPage.total, query).toBe(2);
      }
    } finally {
      scanCache.setFileCatalogMembershipProbeForTests(null);
    }
  });

  test("a request without a live session gets the sign-in refusal before any target is resolved", async () => {
    const reached: string[] = [];
    const probe = workspaceRoute("/api/conversation-host", async (req: NextRequest) => { reached.push(req.method); return Response.json({ ok: true }); });
    const anonymous = (method: string, body?: unknown) => new NextRequest(`http://localhost/api/conversation-host?path=${encodeURIComponent("spawn:missing")}`, { method, headers: { host: "localhost", ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const call of [anonymous("GET"), anonymous("POST", { conversationId: "conversation_foreign", text: "x" })]) {
      const response = await probe(call);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "sign in required", code: "member_required" });
    }
    store.updateMember({ ...member, status: "revoked", revokedAt: new Date(now).toISOString() });
    expect((await probe(request("/api/conversation-host?path=spawn%3Amissing", member))).status).toBe(401);
    expect(reached).toEqual([]);
  });

  test("project settings reads allow members; writes require that workspace's manager or owner", async () => {
    const restoreTick = registerPipelineTick(async () => {});
    const settings = async (actor: Member, project = "repo-alpha") => {
      const response = await settingsGET(request(`/api/projects/settings?project=${project}`, actor));
      expect(response.status).toBe(200);
      return response.json();
    };
    const seed = () => {
      const stamp = new Date(now).toISOString();
      setMergeOnReview("repo-alpha", false, "fixture", stamp);
      setBridgeReports("repo-alpha", true, "fixture", stamp);
      setReportTelegram("repo-alpha", { chat: "fixture-reports", name: "Alpha" }, "fixture", stamp);
    };
    try {
      seed();
      const before = await settings(owner);
      expect(await settings(member)).toEqual(before);
      for (const actor of [member, outsider]) {
        for (const change of [{ mergeOnReview: true }, { bridgeReports: false }, { reportTelegram: null }, { mergeOnReview: true, bridgeReports: false, reportTelegram: null }]) {
          const denied = await settingsPUT(request("/api/projects/settings", actor, "PUT", { project: "repo-alpha", ...change }));
          expect(denied.status).toBe(403);
          expect(await denied.json()).toEqual(routeTargetDenied);
          expect(await settings(owner)).toEqual(before);
        }
      }
      for (const actor of [manager, owner]) {
        seed();
        const response = await settingsPUT(request("/api/projects/settings", actor, "PUT", { project: "repo-alpha", mergeOnReview: true, bridgeReports: false, reportTelegram: null }));
        expect(response.status).toBe(200);
        expect(await settings(member)).toMatchObject({ mergeOnReview: { enabled: true }, bridgeReports: { enabled: false }, reportTelegram: { chat: null } });
      }
      for (const project of ["repo-beta", "repo-new"]) {
        const before = await settings(owner, project);
        const denied = await settingsPUT(request("/api/projects/settings", manager, "PUT", { project, mergeOnReview: true }));
        expect(denied.status).toBe(403);
        expect(await settings(owner, project)).toEqual(before);
      }
    } finally {
      restoreTick();
    }
  });

  test("a manager reads only catalog files and cannot place an undiscovered key", async () => {
    const previousHome = process.env.HOME;
    // The file route treats the state directory as private, even for a catalog root.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-files-"));
    process.env.HOME = home;
    try {
      const privateDir = path.join(home, ".codex");
      const projectDir = path.join(home, "Projects", "project");
      fs.mkdirSync(privateDir);
      fs.mkdirSync(projectDir, { recursive: true });
      fs.writeFileSync(path.join(privateDir, "auth.json"), JSON.stringify({ fixture: true }));
      fs.writeFileSync(path.join(projectDir, "README.md"), "catalog project");
      fs.writeFileSync(path.join(home, "README.md"), "home project");
      fs.symlinkSync(path.join(privateDir, "auth.json"), path.join(projectDir, "linked.json"));
      const project = projectForCwd(projectDir)!;
      fs.writeFileSync(path.join(root, "project-catalog.json"), JSON.stringify({ files: { fixture: { cwd: projectDir, projectRoot: projectDir }, home: { cwd: home, projectRoot: home } } }));
      replaceConversationCatalog([{ ...conversationCatalogSnapshot()[0]!, project }]);
      const undiscovered = projectForCwd(privateDir);
      for (const actor of [manager, member, outsider]) {
        for (const [route, handler] of [["artifact", artifactGET], ["image", imageGET]] as const) {
          for (const file of ["~/.codex/auth.json", path.join(projectDir, "linked.json")]) {
            const response = await handler(request(`/api/${route}?path=${encodeURIComponent(file)}`, actor));
            if (response.status !== 403) await response.body?.cancel();
            expect(response.status).toBe(403);
            expect(await response.json()).toEqual(routeTargetDenied);
          }
        }
      }
      const placement = await placementPUT(request("/api/team/workspace-projects", manager, "PUT", { project: undiscovered, workspaceId: W1 }));
      expect(placement.status).toBe(403);
      expect(store.workspaceProjectRows().some(row => row.project === undiscovered)).toBe(false);
      // Older arbitrary placements confer no file authority either.
      placeProject(store, owner, undiscovered, W1);
      for (const actor of [manager, member]) expect((await artifactGET(request("/api/artifact?path=~/.codex/auth.json", actor))).status).toBe(403);
      const file = `/api/artifact?path=${encodeURIComponent(path.join(projectDir, "README.md"))}`;
      for (const actor of [manager, owner]) {
        const real = await artifactGET(request(file, actor));
        expect(real.status).toBe(200);
        expect(await real.text()).toBe("catalog project");
      }
      expect((await artifactGET(request(file, member))).status).toBe(403);
      for (const file of ["~/README.md", "~/.codex/auth.json"]) {
        const privateRead = await artifactGET(request(`/api/artifact?path=${encodeURIComponent(file)}`, owner));
        expect(privateRead.status).toBe(403);
        await privateRead.body?.cancel();
      }
      expect((await placementPUT(request("/api/team/workspace-projects", manager, "PUT", { project, workspaceId: W1 }))).status).toBe(200);
      const placed = await artifactGET(request(file, member));
      expect(placed.status).toBe(200);
      await placed.body?.cancel();
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("deputy reads, retries and request replays resolve stored projects before a forged hint", async () => {
    const askId = "deputy-foreign";
    beginDeputy({ project: "repo-beta", seatConversationId: "conversation_foreign", seatEpoch: 1, seatPath: null, askId, clientRequestId: "foreign-request", ask: { text: "foreign question", images: 0, sender: null }, now: new Date(now) });
    const before = readDeputies();
    for (const actor of [member, manager]) {
      for (const body of [
        { retryAskId: askId, clientRequestId: "retry" },
        { retryAskId: "missing", clientRequestId: "retry" },
        { clientRequestId: "foreign-request", text: "forged" },
        { seatConversationId: "conversation_foreign", clientRequestId: "new-request", text: "forged" },
      ]) {
        const denied = await ghostPOST(request("/api/orchestrator/ghost", actor, "POST", { project: "repo-alpha", ...body }));
        expect(denied.status).toBe(403);
        expect(await denied.json()).toEqual(routeTargetDenied);
      }
      const read = await ghostGET(request(`/api/orchestrator/ghost?project=repo-alpha&askId=${askId}`, actor));
      expect(read.status).toBe(403);
    }
    expect(readDeputies()).toEqual(before);
    let ran = false;
    const allowed = workspaceRoute("/api/orchestrator/ghost", (received: Request) => { ran = true; return Response.json({ ok: true, url: received.url }); });
    expect((await allowed(request(`/api/orchestrator/ghost?askId=${askId}`, owner))).status).toBe(200);
    beginDeputy({ project: "repo-alpha", seatConversationId: "conversation_own", seatEpoch: 1, seatPath: null, askId: "deputy-own", clientRequestId: "own-request", ask: { text: "own question", images: 0, sender: null }, now: new Date(now) });
    ran = false;
    expect((await allowed(request("/api/orchestrator/ghost?askId=deputy-own", member))).status).toBe(200);
    expect(ran).toBe(true);
    ran = false;
    expect((await allowed(request("/api/orchestrator/ghost", member, "POST", { retryAskId: "deputy-own", clientRequestId: "own-retry" }))).status).toBe(200);
    expect(ran).toBe(true);
    const ownRead = await ghostGET(request("/api/orchestrator/ghost?askId=deputy-own", member));
    expect(ownRead.status).toBe(200);
    expect(await ownRead.json()).toEqual({ askId: "deputy-own", lines: [], missing: true });
  });

  test("pipeline ids are resolved independently of a forged project hint", async () => {
    const rows = ["alpha", "beta"].map(name => buildPipeline({ id: `pipeline-${name}`, project: `repo-${name}`, task: name, repoDir: root, taskIds: [], srcPath: null, srcConversationId: null, now: new Date(now).toISOString(), stages: [{ id: "run", kind: "run", prompt: "work", next: null, effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } }] }));
    savePipelines(rows);
    const response = await pipelinesGET(request("/api/pipelines", member));
    expect((await response.json()).pipelines.map((row: { id: string }) => row.id)).toEqual(["pipeline-alpha"]);
    const denied = await pipelinePATCH(request("/api/pipelines/pipeline-beta", member, "PATCH", { action: "hide", project: "repo-alpha" }), { params: Promise.resolve({ id: "pipeline-beta" }) });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual(routeTargetDenied);
  });

  test("conversation ids and transcript paths cannot be authorized by a different project's hint", async () => {
    const registry = agentRegistry();
    const receipt = registry.beginSpawn("codex", root, { project: "repo-beta", title: "Workspace foreign conversation" });
    const artifactPath = `${root}/foreign.jsonl`;
    registry.completeSpawn(receipt.launchId, { key: { engine: "codex", sessionId: fixtureSessionId(2) }, artifactPath, cwd: root, accountId: null, status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
    for (const route of ["runtime/send", "runtime/inject", "runtime/interrupt", "runtime/steer", "runtime/answer", "runtime/queue", "conversation-host", "tmux"]) {
      const routes = await import(`../../app/api/${route}/route.ts`) as { POST(req: NextRequest): Promise<Response> };
      const denied = await routes.POST(request(`/api/${route}`, member, "POST", { project: "repo-alpha", conversationId: receipt.conversationId, path: artifactPath, transcriptPath: artifactPath, action: "interrupt", text: "message", idempotencyKey: "workspace-message" }));
      expect(denied.status, route).toBe(403);
      expect(await denied.json()).toEqual(routeTargetDenied);
    }
  });

  test("runtime events resolve durable conversation ownership and recheck revocation after lookup", async () => {
    const registry = agentRegistry();
    const receipt = registry.beginSpawn("codex", root, { project: "repo-alpha", title: "Workspace conversation" });
    registry.completeSpawn(receipt.launchId, { key: { engine: "codex", sessionId: fixtureSessionId(1) }, artifactPath: `${root}/session.jsonl`, cwd: root, accountId: null, status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
    const event: RuntimeEvent = { schemaVersion: 1, seq: 1, eventId: "evt-workspace", scope: runtimeScope("session", receipt.conversationId), revision: 1, kind: "turn-started", occurredAt: new Date(now).toISOString(), recordedAt: new Date(now).toISOString(), producer: { kind: "test" }, causationId: null, correlationId: null, payload: {} };
    const scope = workspaceScope(store, member.id);
    expect(await workspaceRuntimeEvent(scope, event)).toBe(true);
    expect(await workspaceRuntimeEvent(workspaceScope(store, outsider.id), event)).toBe(false);
    expect(await workspaceRuntimeEvent(scope, event, () => {
      store.removeWorkspaceMember(W1, member.id);
      return workspaceScope(store, member.id);
    })).toBe(false);
  });

  test("runtime snapshot ownership is filtered in one batch and rechecks membership after resolving", async () => {
    const registry = agentRegistry();
    const ids = ["alpha", "beta"].map((project, index) => {
      const receipt = registry.beginSpawn("codex", root, { project: `repo-${project}`, title: project });
      registry.completeSpawn(receipt.launchId, { key: { engine: "codex", sessionId: fixtureSessionId(index + 10) }, artifactPath: `${root}/${project}.jsonl`, cwd: root, accountId: null, status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
      return receipt.conversationId;
    });
    const source: RuntimeSnapshot = { schemaVersion: 1, snapshotSeq: 1, retentionFloorSeq: 0, serverTime: new Date(now).toISOString(), runtime: { hostEpoch: 1, health: "healthy" }, filesRevision: 1, sessions: ids.map(conversationId => ({ conversationId, revision: 1 })) as RuntimeSnapshot["sessions"], attentions: [], recentOperations: [], edges: [], tasks: [], flows: [], workflows: [], deployments: [] };
    const scope = workspaceScope(store, member.id);
    const visible = await workspaceRuntime(scope, source);
    expect(visible.sessions.map(row => row.conversationId)).toEqual([ids[0]!]);
    expect(visible.filesRevision).toBe(0);
    expect(await workspaceRuntime(scope, { ...source, snapshotSeq: 49, retentionFloorSeq: 39, filesRevision: 42 })).toEqual(visible);
    const revoked = await workspaceRuntime(scope, source, () => { store.removeWorkspaceMember(W1, member.id); return workspaceScope(store, member.id); });
    expect(revoked.sessions).toEqual([]);
    expect(await workspaceRuntime(workspaceScope(store, owner.id), source)).toBe(source);
  });

  test("member snapshots, chosen cursors and reconnects count only admitted journal events", async () => {
    const { RuntimeJournal } = await import("@/runtime-host/journal");
    const { runtimeJournalClient } = await import("@/lib/runtime/startupRecipient.fixture");
    const { filesRevisionEvent } = await import("@/lib/runtime/filesRevision");
    const runtimeClient = await import("@/lib/runtime/client");
    const { GET: snapshotGET } = await import("@/app/api/runtime/snapshot/route");
    const { GET: streamGET } = await import("@/app/api/runtime/stream/route");
    const registry = agentRegistry();
    const [own, foreign] = ["alpha", "beta"].map((project, index) => {
      const row = registry.beginSpawn("codex", root, { project: "repo-" + project, title: project });
      registry.completeSpawn(row.launchId, { key: { engine: "codex", sessionId: fixtureSessionId(30 + index) },
        artifactPath: root + "/" + project + ".jsonl", cwd: root, accountId: null, status: "idle",
        host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
      return row.conversationId;
    });
    const journal = new RuntimeJournal(":memory:", { now: () => 1_800_000_000_000 });
    const previousSocket = process.env.LLV_RUNTIME_HOST_SOCKET;
    process.env.LLV_RUNTIME_HOST_SOCKET = path.join(root, "fixture.sock");
    let beforeJoin: (() => void) | undefined;
    let onJoin: (() => void) | undefined;
    let legacyHost = false;
    const client = spyOn(runtimeClient, "runtimeHostClient").mockReturnValue({
      ...runtimeJournalClient(journal),
      workspaceHeads: async (_, ids) => {
        if (ids) beforeJoin?.();
        const result = journal.workspaceHeads(legacyHost ? undefined : ids);
        if (ids) onJoin?.();
        return result;
      },
      snapshot: async (_, options) => options?.workspaceIds ? journal.workspaceSnapshot(options.workspaceIds, options.voiceBodiesFor) : journal.snapshot(),
      // End an idle wait immediately, preserving the journal's real reset and replay decisions.
      waitEvents: async cursor => journal.replay(cursor),
    });
    const write = (id: string) => journal.append({ scope: runtimeScope("session", id), kind: "session-status",
      payload: { conversationId: id, sessionKey: { engine: "codex", sessionId: id }, host: "hosted", turn: "idle" } });
    const snapshot = async () => (await snapshotGET(request("/api/runtime/snapshot?view=summary", member))).json();
    let workspace = "";
    const frame = async (after: number, last?: number) => {
      const req = request("/api/runtime/stream?after=" + after + "&workspace=" + workspace, member);
      if (last !== undefined) req.headers.set("last-event-id", String(last));
      const response = await streamGET(req);
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      try { return new TextDecoder().decode((await reader.read()).value); }
      finally { await reader.cancel(); }
    };
    try {
      write(foreign);
      write(own);
      const first = await snapshot();
      workspace = first.workspaceCursor;
      const seq = first.snapshotSeq;
      const reset = 'event: reset\ndata: {"floorSeq":0}\n\n';
      const probes = () => Promise.all([seq, seq - 1, seq + 1, Number.MAX_SAFE_INTEGER].map(cursor => frame(cursor)));
      const quiet = await probes();
      expect(quiet[0]).toContain('"publishedSeq":1');
      const summary = (frame: string, seq: number) => {
        expect(frame.startsWith(`id: ${seq}\nevent: snapshot\ndata: `)).toBe(true);
        expect(frame).not.toContain(foreign);
        const value = JSON.parse(frame.split("data: ")[1]!);
        expect(value).toMatchObject({ workspaceCursor: workspace, snapshotSeq: seq, filesRevision: 0, retentionFloorSeq: 0 });
        expect(value.sessions.map((session: { conversationId: string }) => session.conversationId)).toEqual([own]);
        return value;
      };
      expect(summary(quiet[1]!, seq).sessions).toEqual(first.sessions);
      expect(quiet.slice(2)).toEqual([reset, reset]);
      journal.append(filesRevisionEvent(0));
      expect(await probes()).toEqual(quiet);
      write(foreign);
      journal.compact(1);
      expect(await probes()).toEqual(quiet);
      expect(await snapshot()).toEqual(first);
      write(own);
      expect(summary(await frame(seq), 2).sessions[0].revision).toBe(2);
      expect(await frame(seq, 2)).toContain('"publishedSeq":2');
      for (let i = 0; i < 127; ++i) write(foreign);
      write(own);
      expect(summary(await frame(seq, 2), 3).sessions[0].revision).toBe(3);
      expect((await snapshot()).snapshotSeq).toBe(3);
      const end = (id: string) => journal.append({ scope: runtimeScope("session", id), kind: "session-status",
        payload: { conversationId: id, sessionKey: { engine: "codex", sessionId: id }, host: "dead", turn: "idle" } });
      end(own);
      const ended = await snapshot();
      const before = await frame(4);
      for (let i = 0; i < 130; i++) end("inactive-" + i);
      expect(journal.snapshot().sessions.some(row => row.conversationId === own)).toBe(false);
      expect(await snapshot()).toEqual(ended);
      expect(await frame(4)).toBe(before);
      for (let i = 0; i < 8; i++) write(own);
      expect(summary(await frame(4), 12).sessions[0].revision).toBe(12);
      expect((await snapshot()).snapshotSeq).toBe(12);
      placeProject(store, owner, "repo-beta", W1);
      expect(await frame(12)).toBe(reset);
      placeProject(store, owner, "repo-beta", W2);
      placeProject(store, owner, "repo-alpha", W2);
      expect(await frame(12)).toBe(reset);
      placeProject(store, owner, "repo-alpha", W1);
      legacyHost = true;
      expect(await frame(11)).toBe(reset);
      legacyHost = false;
      beforeJoin = () => { write(own); };
      // An event after the fenced read must be the next frame, with no
      // history replay and no hole from the intervening private write.
      onJoin = () => { write(foreign); write(own); };
      const stream = await streamGET(request("/api/runtime/stream?after=11&workspace=" + workspace, member));
      const reader = stream.body!.getReader();
      try {
        expect(summary(new TextDecoder().decode((await reader.read()).value), 13).sessions[0].revision).toBe(13);
        const next = new TextDecoder().decode((await reader.read()).value);
        expect(next.startsWith("id: 14\n")).toBe(true);
        expect(JSON.parse(next.split("data: ")[1]!)).toMatchObject({ seq: 14, revision: 14, scope: { id: own } });
      } finally { await reader.cancel(); }
      beforeJoin = undefined;
      onJoin = () => { placeProject(store, owner, "repo-alpha", W2); };
      expect(await frame(12)).toBe(reset);
      onJoin = undefined;
      placeProject(store, owner, "repo-alpha", W1);
      workspace = "different";
      expect(await frame(12)).toBe(reset);
      expect((await (await snapshotGET(request("/api/runtime/snapshot", owner))).json()).snapshotSeq).toBe(journal.publishedSeq());
    } finally {
      client.mockRestore();
      journal.close();
      if (previousSocket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET;
      else process.env.LLV_RUNTIME_HOST_SOCKET = previousSocket;
    }
  });

  test("the board projection removes foreign rows, aliases, names and navigation maps", () => {
    const files = ["alpha", "beta"].map(name => ({ ...catalogEntryToFileEntry({ path: `${root}/${name}.jsonl`, root: "codex-sessions", name, project: `repo-${name}`, title: name, firstPrompt: "", engine: "codex", kind: "session", fmt: "codex", mtime: now / 1000, size: 10 }, now), conversationId: `conversation_${name}` as const }));
    const source: FilesResponse = { files, tasks: [...loadTasksForList()], flows: [], pipelines: [], workflows: [], systemHealth: {}, projectCatalog: [], projectAliases: { "repo-alpha": "repo-beta" }, projectDisplayNames: { "repo-alpha": "alpha", "repo-beta": "beta" }, conversationAliases: { hidden: "conversation_beta" }, launchRoutes: { hidden: "conversation_beta" }, projectCwds: { "repo-alpha": "alpha", "repo-beta": "beta" }, crownedProjects: ["repo-alpha", "repo-beta"] };
    source.secretRequestNotices = [{ id: "secret-fixture", project: "repo-alpha", createdAt: 1, expiresAt: 2, target: "entry" }];
    const result = workspaceFiles(workspaceScope(store, member.id), source);
    expect(result.files).toHaveLength(1);
    expect(result.tasks).toHaveLength(1);
    expect(result).not.toHaveProperty("secretRequestNotices");
    expect(JSON.stringify(result)).not.toContain("beta");
    expect(workspaceFiles(workspaceScope(store, owner.id), source)).toBe(source);
  });

  test("every project route and method refuses a foreign project before its handler", async () => {
    let checked = 0;
    for (const [route, decision] of Object.entries(WORKSPACE_ROUTES)) {
      if (decision !== "project" && decision !== "collection") continue;
      const routes = await import(`../../app${route}/route.ts`) as Record<string, unknown>;
      for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
        const handler = routes[method];
        if (typeof handler !== "function") continue;
        const invoke = handler as (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Response | Promise<Response>;
        const call = request(`${route}?project=repo-beta`, member, method, ["GET", "HEAD"].includes(method) ? undefined : { project: "repo-beta", taskId: "task-beta" });
        const response = await invoke(call, { params: Promise.resolve({ id: "task-beta", conversationId: "conversation_foreign", reviewId: "review", mediaId: "media" }) });
        expect(response.status, `${method} ${route}`).toBe(403);
        if (method !== "HEAD") {
          const expected = route === "/api/pipelines/[id]" && method === "GET"
            ? { error: "workspace access denied (route-authority)", code: "workspace_forbidden", check: "route-authority" }
            : routeTargetDenied;
          expect(await response.json(), `${method} ${route}`).toEqual(expected);
        }
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(70);
    expect(loadTasksForList().map(task => task.text)).toEqual(["alpha", "beta"]);
  });
  test("owner, manager, member and unplaced member; Unassigned is manager/owner only", () => {
    for (const [actor, expected] of [[owner, ["owner", "owner", "owner"]], [manager, ["manager", "none", "manager"]], [member, ["member", "none", "none"]], [outsider, ["none", "none", "none"]]] as const) {
      const scope = workspaceScope(store, actor.id);
      expect([scope.access("repo-alpha"), scope.access("repo-beta"), scope.access("repo-new")]).toEqual([...expected]);
    }
  });

  test("«Needs you» across projects: the real decisions route admits a member's scope=all and keeps only the forms of the projects they reach", async () => {
    clearSeatRoundsForTests();
    const question = [{ id: "go", text: "Go?", options: [{ label: "Yes", recommended: true }, { label: "No" }] }];
    for (const [index, project] of (["repo-alpha", "repo-beta"] as const).entries()) insertSeatRound({ id: `pr_${String(index + 1).repeat(32)}`, taskId: null, project, title: `Form ${project}`,
      createdAt: new Date(now - (2 - index) * 60_000).toISOString(), publicationKey: `fixture-${project}`, inputDigest: "fixture", source: { conversationId: null }, variants: [], questions: question });
    const across = async (actor: Member, query = "?scope=all") => {
      const response = await decisionsRouteGET(request(`/api/projects/decisions${query}`, actor));
      return { status: response.status, body: await response.json() as { project?: string; decisions?: { project: string; title: string }[]; code?: string } };
    };
    const projects = (read: Awaited<ReturnType<typeof across>>) => read.body.decisions?.map(row => row.project);
    expect(await across(owner).then(projects)).toEqual(["repo-alpha", "repo-beta"]);
    for (const actor of [manager, member]) {
      const read = await across(actor);
      expect(read.status, actor.id).toBe(200);
      expect(read.body.project).toBe("*");
      expect(projects(read), actor.id).toEqual(["repo-alpha"]);
      /* scope=all never widens a named project: a foreign one is still refused before the handler. */
      expect((await across(actor, "?scope=all&project=repo-beta")).body, actor.id).toEqual(routeTargetDenied);
      /* Without scope=all a read still names its project. */
      expect((await across(actor, "")).body, actor.id).toEqual(routeTargetDenied);
    }
    /* A member placed in no workspace reaches no project: an empty list, never another workspace's form. */
    const outside = await across(outsider);
    expect(outside.status).toBe(200);
    expect(outside.body.decisions).toEqual([]);
  });

  test("the Legatus read tells a member the seat is the owner's, so their screen neither claims Legatus stopped nor offers a start", async () => {
    for (const [actor, isOwner] of [[owner, true], [member, false]] as const) {
      const response = await legatusGET(request("/api/legatus", actor));
      expect(response.status, actor.id).toBe(200);
      const read = await response.json() as { seat: unknown; owner: boolean; workers: unknown };
      expect(read.owner, actor.id).toBe(isOwner);
      if (!isOwner) expect([read.seat, read.workers]).toEqual([null, null]);
    }
  });

  test("the Legatus read carries a seat's tick for the owner and never for a workspace member", async () => {
    const at = new Date(now).toISOString();
    beginOrchestratorSeatIntent({ project: "repo-alpha", mandate: "fixture", clientRequestId: "seat-alpha-legatus", mode: "existing", conversationId: "conversation_alpha_legatus", now: at });
    completeOrchestratorSeatIntent({ project: "repo-alpha", clientRequestId: "seat-alpha-legatus", conversationId: "conversation_alpha_legatus", path: path.join(root, "alpha-legatus.jsonl"), now: at, preparedAuthCredentialBaseline: null });
    writeSeatTickSettings("repo-alpha", { ...defaultSeatTickSettings("repo-alpha"), wakeIntervalMinutes: 10, reason: "owner's private note", updatedAt: at });
    for (const actor of [owner, manager, member]) {
      const response = await legatusGET(request("/api/legatus", actor));
      expect(response.status, actor.id).toBe(200);
      const text = await response.text();
      const card = (JSON.parse(text) as { orchestrators: Array<{ project: string; tick?: { settings: { reason: string | null } } }> }).orchestrators.find((row) => row.project === "repo-alpha")!;
      expect(card, actor.id).toBeDefined();
      if (actor === owner) expect(card.tick?.settings.reason).toBe("owner's private note");
      else {
        expect("tick" in card, actor.id).toBe(false);
        expect(text, actor.id).not.toContain("owner's private note");
      }
    }
  });

  test("the real task routes filter reads and refuse cross-workspace reads and writes", async () => {
    for (const actor of [owner, manager, member, outsider]) {
      const list = await tasksGET(request("/api/tasks", actor));
      expect((await list.json()).tasks.map((task: { id: string }) => task.id)).toEqual(actor === owner ? ["task-alpha", "task-beta"] : actor === outsider ? [] : ["task-alpha"]);
      const read = await tasksGET(request("/api/tasks?project=repo-beta", actor));
      expect(read.status).toBe(actor === owner ? 200 : 403);
      const write = await tasksPOST(request("/api/tasks", actor, "POST", { project: "repo-beta", text: "new task", placement: "unplaced", clientRequestId: `create-${actor.id}` }));
      expect(write.status).toBe(actor === owner ? 200 : 403);
      if (actor !== owner) expect(await write.json()).toEqual(routeTargetDenied);
    }
  });

  test("a forged project beside a foreign task id never authorizes the task", async () => {
    for (const actor of [member, manager, outsider]) {
      for (const [method, call] of [["PATCH", taskPATCH], ["DELETE", taskDELETE]] as const) {
        const response = await call(request("/api/tasks/task-beta", actor, method, { project: "repo-alpha", text: "changed" }), { params: Promise.resolve({ id: "task-beta" }) });
        expect(response.status).toBe(403);
      }
    }
    const unassigned = await tasksPOST(request("/api/tasks", manager, "POST", { project: "repo-new", text: "new" }));
    expect(unassigned.status).toBe(403);
    expect(loadTasksForList().find(task => task.id === "task-beta")?.text).toBe("beta");
    const response = await taskPATCH(request("/api/tasks/task-alpha", member, "PATCH", { text: "edited" }), { params: Promise.resolve({ id: "task-alpha" }) });
    expect(response.status).toBe(200);
  });

  test("target resolution rechecks membership after an awaited parameter", async () => {
    let ran = false;
    const route = workspaceRoute("/api/tasks/[id]", async (received: Request, ctx: { params: Promise<{ id: string }> }) => { ran = true; return Response.json({ url: received.url, target: await ctx.params }); });
    const response = await route(request("/api/tasks/task-alpha", member), { params: Promise.resolve().then(() => {
      store.removeWorkspaceMember(W1, member.id);
      return { id: "task-alpha" };
    }) });
    expect(response.status).toBe(403);
    expect(ran).toBe(false);
  });

  test("settings writes recheck the manager role after target resolution", async () => {
    let ran = false;
    const route = workspaceRoute("/api/projects/settings", async (received: Request, ctx: { params: Promise<Record<string, string>> }) => {
      ran = true;
      return Response.json({ url: received.url, target: await ctx.params });
    });
    const response = await route(request("/api/projects/settings", manager, "PUT", { project: "repo-alpha", mergeOnReview: true }), { params: Promise.resolve().then(() => {
      store.putWorkspaceMember(W1, manager.id, "member", owner.id, new Date(now).toISOString());
      return {};
    }) });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(routeTargetDenied);
    expect(ran).toBe(false);
  });

  test("every installation endpoint is owner-only; unplaced navigation opens Team", () => {
    for (const actor of [member, manager, outsider]) {
      expect(teamGate(request("/api/accounts", actor), { bearerAuthenticated: false })?.status).toBe(403);
    }
    expect(teamGate(request("/api/accounts", owner), { bearerAuthenticated: false })).toBeNull();
    expect(teamGate(request("/", outsider), { bearerAuthenticated: false })?.headers.get("location")).toBe("http://localhost/team");
    expect(teamGate(request("/api/team", outsider), { bearerAuthenticated: false })).toBeNull();
    expect(teamGate(request("/api/files", outsider), { bearerAuthenticated: false })?.status).toBe(403);
  });

  test("ChatGPT plan status reaches workspace members through the production team gate", () => {
    expect(WORKSPACE_ROUTES["/api/chatgpt-plan"]).toBe("team");
    expect(teamGate(request("/api/chatgpt-plan", member), { bearerAuthenticated: false })).toBeNull();
  });

  test("placement changes apply on the next request and after reopening the store", async () => {
    placeProject(store, owner, "repo-alpha", W2);
    resetTeamStoreForTests();
    store = teamStore();
    const response = await tasksGET(request("/api/tasks?project=repo-alpha", member));
    expect(response.status).toBe(403);
  });

  test("without workspaces the owner retains every project", () => {
    store.deleteWorkspace(W1);
    store.deleteWorkspace(W2);
    expect(workspaceScope(store, owner.id).access("repo-beta")).toBe("owner");
    expect(teamGate(request("/api/files", owner), { bearerAuthenticated: false })).toBeNull();
  });
});

describe("workspace invitations", () => {
  test("the real invite and membership routes enforce manager, owner and workspace boundaries", async () => {
    for (const actor of [member, outsider]) {
      expect((await invitePOST(request("/api/team/invites", actor, "POST", { workspaceId: W1 }))).status).toBe(403);
    }
    expect((await invitePOST(request("/api/team/invites", manager, "POST", { workspaceId: W2 }))).status).toBe(403);
    expect((await invitePOST(request("/api/team/invites", manager, "POST", {}))).status).toBe(403);
    const created = await invitePOST(request("/api/team/invites", manager, "POST", { workspaceId: W1, name: "Joiner" }));
    expect(created.status).toBe(200);
    const invite = await created.json();
    const code = new URL(invite.url).pathname.split("/").at(-1)!;
    const joined = await joinPOST(request(`/api/team/join/${code}`, outsider, "POST", { name: "Joiner" }), { params: Promise.resolve({ code }) });
    expect(joined.status).toBe(200);
    const joinedId = (await joined.json()).me.id;
    expect(store.workspaceMemberships(joinedId)).toEqual([{ workspaceId: W1, role: "member" }]);
    const ctx = { params: Promise.resolve({ id: W2 }) };
    expect((await memberPUT(request(`/api/team/workspaces/${W2}/members`, manager, "PUT", { memberId: outsider.id, role: "manager" }), ctx)).status).toBe(403);
    expect((await memberPUT(request(`/api/team/workspaces/${W2}/members`, owner, "PUT", { memberId: outsider.id, role: "manager" }), ctx)).status).toBe(200);
    const foreign = await invitePOST(request("/api/team/invites", outsider, "POST", { workspaceId: W2 }));
    expect(foreign.status).toBe(200);
    const foreignId = (await foreign.json()).id;
    const shown = await (await inviteGET(request("/api/team/invites", manager))).json();
    expect(shown.invites.some((row: { id: string }) => row.id === foreignId)).toBe(false);
    expect(shown.requests).toEqual([]);
    expect((await memberPUT(request(`/api/team/workspaces/${W2}/members`, owner, "PUT", { memberId: outsider.id, role: "owner" }), ctx)).status).toBe(400);
    expect((await inviteDELETE(request(`/api/team/invites/${foreignId}`, manager, "DELETE"), { params: Promise.resolve({ id: foreignId }) })).status).toBe(403);
    expect((await inviteDELETE(request(`/api/team/invites/${foreignId}`, outsider, "DELETE"), { params: Promise.resolve({ id: foreignId }) })).status).toBe(200);
    const membersCtx = { params: Promise.resolve({ id: W1 }) };
    expect((await memberDELETE(request(`/api/team/workspaces/${W1}/members`, member, "DELETE", { memberId: joinedId }), membersCtx)).status).toBe(403);
    expect((await memberDELETE(request(`/api/team/workspaces/${W1}/members`, manager, "DELETE", { memberId: joinedId }), membersCtx)).status).toBe(200);
    expect(store.workspaceMemberships(joinedId)).toEqual([]);
  });

  test("a manager places Unassigned projects in their workspace and cannot move a foreign project", async () => {
    const put = (project: string, workspaceId: string) => placementPUT(request("/api/team/workspace-projects", manager, "PUT", { project, workspaceId }));
    expect((await put("repo-new", W1)).status).toBe(200);
    expect((await put("repo-beta", W1)).status).toBe(403);
    expect((await put("repo-alpha", W2)).status).toBe(403);
    expect(workspaceScope(store, member.id).access("repo-new")).toBe("member");
  });
  test("a manager enrolls a person only into their workspace, atomically and once", () => {
    const invite = createInvite(store, manager, "Joiner", now, W1);
    const joined = redeemJoin(store, invite.code, "Joiner", device, now);
    expect(store.workspaceMemberships(joined.member.id)).toEqual([{ workspaceId: W1, role: "member" }]);
    expect(() => redeemJoin(store, invite.code, "Another", device, now)).toThrow(TeamError);
    expect(store.members()).toHaveLength(5);
    resetTeamStoreForTests();
    store = teamStore();
    expect(workspaceScope(store, joined.member.id).access("repo-alpha")).toBe("member");
  });

  test("member, foreign manager and manager without a workspace cannot invite", () => {
    for (const [actor, workspace] of [[member, W1], [manager, W2], [manager, undefined], [outsider, W1]] as const) {
      expect(() => createInvite(store, actor, "Joiner", now, workspace)).toThrow(TeamError);
    }
    expect(store.openChallenges("invite", new Date(now).toISOString())).toEqual([]);
  });

  test("an owner's plain invite gives Team only; failed redemption consumes nothing", () => {
    const invite = createInvite(store, owner, "Joiner", now);
    const joined = redeemJoin(store, invite.code, "Joiner", device, now);
    expect(store.workspaceMemberships(joined.member.id)).toEqual([]);
    const scoped = createInvite(store, manager, "Second", now, W1);
    store.removeWorkspaceMember(W1, manager.id);
    expect(() => redeemJoin(store, scoped.code, "Second", device, now)).toThrow(TeamError);
    expect(store.challenge(scoped.challenge.id)?.consumedAt).toBeNull();
    expect(store.members()).toHaveLength(5);
  });

  test("a deleted workspace cannot be redeemed or revived by an outstanding invite", () => {
    const invite = createInvite(store, manager, "Joiner", now, W1);
    store.deleteWorkspace(W1);
    expect(() => redeemJoin(store, invite.code, "Joiner", device, now)).toThrow(TeamError);
    expect(store.challenge(invite.challenge.id)?.consumedAt).toBeNull();
    expect(store.workspaceMemberships(manager.id)).toEqual([]);
  });
});

// Keep the browser's last confirmed membership until its next workspace refresh.
test.each(["stored", "refused", "queued"] as const)("retained %s creation disappears after server membership revocation", async terminal => {
  const { createFilesClientCache } = await import("@/hooks/useFiles");
  const { memoryFilesSnapshotStore } = await import("@/lib/client/filesSnapshotStore");
  const pipeline = buildPipeline({ id: "retained-creation", project: "repo-alpha", task: "Protected accepted title", repoDir: root,
    taskIds: [], srcPath: null, srcConversationId: null, now: "2030-01-01T00:00:00Z", stages: [] });
  pipeline.state = "draft";
  const storage = memoryFilesSnapshotStore();
  let reads = 0;
  let catalogs = 0;
  const cache = createFilesClientCache(async url => {
    if (url.startsWith("/api/pipelines/")) {
      reads++;
      return pipelineGET(request(url, member), { params: Promise.resolve({ id: pipeline.id }) });
    }
    catalogs++;
    const scope = workspaceScope(store, member.id);
    return Response.json(workspaceFiles(scope, { files: [], pipelines: [pipeline], tasks: [], flows: [], workflows: [], systemHealth: {} } as FilesResponse),
      { headers: { ETag: '"retained-catalog"' } });
  }, { authority: () => ({ owner: member.id, signature: "last-confirmed-alpha-membership" }), creationStore: () => storage });
  try {
    const reservation = cache.reserveCreation()!;
    await reservation.accept(pipeline, pipeline.createdAt); reservation.release();
    if (terminal === "stored") savePipelines([pipeline]);
    else {
      queuePipelineCreation(pipeline, { repository: "repo-alpha", remote: "https://example.invalid/project.git", branch: "refs/heads/fixture" }, false, "busy");
      if (terminal === "refused") {
        const queued = path.join(pipelineCreationQueueDir(), pipeline.id + ".json");
        const value = JSON.parse(fs.readFileSync(queued, "utf8"));
        fs.writeFileSync(path.join(pipelineCreationQueueDir(), pipeline.id + ".refused.json"), JSON.stringify({ ...value, refusedAt: "2030-01-01T00:01:00Z", error: "refused" }));
        fs.unlinkSync(queued);
      }
    }
    await cache.reconcileCreations();
    expect(reads).toBe(1);
    await cache.reconcileCreations();
    expect(cache.read().pipelines.some(row => row.id === pipeline.id) || cache.creationCards().some(row => row.receipt?.id === pipeline.id)).toBe(true);
    store.removeWorkspaceMember(W1, member.id);
    expect((await pipelineGET(request(`/api/pipelines/${pipeline.id}`, member), { params: Promise.resolve({ id: pipeline.id }) })).status).toBe(403);
    await cache.revalidate(); await cache.reconcileCreations();
    await cache.revalidate(); await cache.reconcileCreations();
    expect(catalogs).toBe(2);
    expect(cache.read().pipelines.some(row => row.id === pipeline.id) || cache.creationCards().some(row => row.receipt?.id === pipeline.id)).toBe(false);
    expect(storage.current()?.creations?.entries.some(row => row.id === pipeline.id)).toBe(false);
  } finally { cache.dispose(); }
});

// The real drainer settles between the reader's two exact file opens.
test("refusal transition retains the accepted ID for an authorized member", async () => {
  const { createFilesClientCache } = await import("@/hooks/useFiles");
  const { memoryFilesSnapshotStore } = await import("@/lib/client/filesSnapshotStore");
  const pipeline = buildPipeline({ id: "refusal-race", project: "repo-alpha", task: "Accepted task title", repoDir: root,
    taskIds: [], srcPath: null, srcConversationId: null, now: "2030-01-01T00:00:00Z", stages: [] });
  pipeline.state = "draft";
  queuePipelineCreation(pipeline, { repository: pipeline.project, remote: "https://example.invalid/project.git", branch: "refs/heads/fixture" }, false, "busy");
  const queued = path.join(pipelineCreationQueueDir(), pipeline.id + ".json");
  const value = JSON.parse(fs.readFileSync(queued, "utf8"));
  value.pipeline.stages = [{ id: "retired", kind: "review-loop" }];
  fs.writeFileSync(queued, JSON.stringify(value));
  const storage = memoryFilesSnapshotStore();
  const statuses: number[] = [];
  const cache = createFilesClientCache(async url => {
    const response = await pipelineGET(request(url, member), { params: Promise.resolve({ id: pipeline.id }) });
    statuses.push(response.status);
    return response;
  }, { authority: () => ({ owner: member.id, signature: "current-alpha-membership" }), creationStore: () => storage });
  const open = fsPromises.open;
  let settled = false;
  const observer = spyOn(fsPromises, "open").mockImplementation(async (...args) => {
    if (!settled && String(args[0]).endsWith(pipeline.id + ".refused.json")) {
      settled = true;
      await creationQueue.admitQueuedPipelineCreations();
    }
    return open(...args);
  });
  try {
    const reservation = cache.reserveCreation()!;
    await reservation.accept(pipeline, pipeline.createdAt); reservation.release();
    await cache.reconcileCreations();
    observer.mockRestore();
    const following = await pipelineGET(request(`/api/pipelines/${pipeline.id}`, member), { params: Promise.resolve({ id: pipeline.id }) });
    const followingBody = await following.json();
    expect(settled).toBe(true);
    expect(statuses).toEqual([503]);
    expect(cache.creationCards().some(row => row.id === pipeline.id && row.status === "unavailable")).toBe(true);
    expect(storage.current()?.creations?.entries.map(row => row.id)).toEqual([pipeline.id]);
    expect(following.status).toBe(404);
    expect(followingBody.code).toBe("pipeline_creation_refused");
    expect(workspaceScope(store, member.id).access(pipeline.project)).not.toBe("none");
    await cache.reconcileCreations();
    expect(cache.creationCards().some(row => row.receipt?.id === pipeline.id && row.status === "refused")).toBe(true);
  } finally { observer.mockRestore(); cache.dispose(); }
});

describe("a cold pinned board scope the projection queue refuses", () => {
  const queues = globalThis as typeof globalThis & { __llvFilesProjectionQueue?: FilesProjectionQueue };
  let release: (() => void) | undefined;
  let held: Promise<unknown> | undefined;
  let queue: FilesProjectionQueue;
  /* The queue runs on a clock and a deadline timer the test owns: a request waits
     until the queue has taken its build (its timer is armed then), and a deadline
     passes when the test advances the clock, never after a real delay. */
  const maxWaitMs = 30_000;
  let clock = 0;
  let armed: Array<{ callback: () => void; cancelled: boolean }> = [];
  let armWaiters: Array<{ count: number; resolve: () => void }> = [];
  const queued = (count: number) => armed.length >= count ? Promise.resolve() : new Promise<void>(resolve => { armWaiters.push({ count, resolve }); });
  const expireWaiting = () => {
    clock += maxWaitMs + 1;
    for (const entry of armed.filter(candidate => !candidate.cancelled)) { entry.cancelled = true; entry.callback(); }
  };
  let ownId: string;
  let foreignId: string;
  const pinned = (identity: string, actor?: Member) => {
    const url = `http://localhost/api/files?view=summary&path=${encodeURIComponent(identity)}`;
    return actor ? request(new URL(url).pathname + new URL(url).search, actor) : new NextRequest(url, { headers: { host: "localhost" } });
  };
  const conversationIn = (project: string, suffix: number) => {
    const registry = agentRegistry();
    const receipt = registry.beginSpawn("codex", root, { project, title: `${project} conversation` });
    registry.completeSpawn(receipt.launchId, { key: { engine: "codex", sessionId: fixtureSessionId(suffix) }, artifactPath: path.join(root, `${project}-${suffix}.jsonl`), cwd: root, accountId: null, status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
    return receipt.conversationId;
  };
  beforeEach(() => {
    ownId = conversationIn("repo-alpha", 11);
    foreignId = conversationIn("repo-beta", 12);
    scanCache.resetFilesRouteCacheForTests();
    scanCache.setFileScanRunnerForTests(async () => ({ files: [], projectCatalog: [], complete: true }));
    setFilesResponseWorkerRuntimeForTests({ launch: { executable: process.execPath, workerPath: path.join(process.cwd(), "src/lib/filesResponse.worker.ts") }, timeoutMs: 30_000 });
    // One build holds the only worker slot, so a later scope waits past its bound.
    clock = 0;
    armed = [];
    armWaiters = [];
    queue = createFilesProjectionQueue({
      maxDepth: 4,
      maxWaitMs,
      now: () => clock,
      timer: (callback) => {
        const entry = { callback, cancelled: false };
        armed.push(entry);
        for (const waiter of armWaiters) if (armed.length >= waiter.count) waiter.resolve();
        return { cancel: () => { entry.cancelled = true; } };
      },
    });
    queues.__llvFilesProjectionQueue = queue;
    held = queue.run(() => new Promise<{ timing: string }>(resolve => { release = () => resolve({ timing: "" }); }));
    delete (globalThis as { __llvFilesProjectionCache?: unknown }).__llvFilesProjectionCache;
  });
  afterEach(async () => {
    release?.();
    await held;
    queues.__llvFilesProjectionQueue = undefined;
    scanCache.setFileScanRunnerForTests(null);
    scanCache.resetFilesRouteCacheForTests();
    setFilesResponseWorkerRuntimeForTests(null);
    shutdownFilesResponseWorker("test");
  });

  test("a member's own conversation gets a 503 with no rows", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      for (const actor of [member, manager]) {
        const reply = filesGET(pinned(ownId, actor));
        await queued(armed.length + 1);
        expireWaiting();
        const response = await reply;
        expect(response.status).toBe(503);
        const text = await response.text();
        expect(JSON.parse(text)).toEqual({ error: "board unavailable" });
        expect(text).not.toContain("files");
        expect(response.headers.get("etag")).toBeNull();
      }
    } finally { warn.mockRestore(); }
  });

  test("the phone card shortcut never returns the global board to scoped or delegated callers", async () => {
    const { VIEWER_SPAWN_CAPABILITY_HEADER } = await import("@/lib/agent/spawnPolicy");
    release?.();
    await held;
    const warm = await filesGET(request("/api/files?view=summary", owner));
    expect(warm.status).toBe(200);
    await warm.arrayBuffer();
    const url = "/api/files?view=phone-cards&project=repo-alpha&status=assigned";
    for (const actor of [member, manager, owner]) {
      const probe = request(url, actor);
      if (actor === owner) probe.headers.set(VIEWER_SPAWN_CAPABILITY_HEADER, "invalid");
      const reply = await filesGET(probe);
      expect(reply.status).toBe(204);
      expect(await reply.text()).toBe("");
      expect(reply.headers.get("cache-control")).toContain("no-store");
    }
    const foreign = await filesGET(request(url.replace("repo-alpha", "repo-beta"), member));
    expect(foreign.status).toBe(403);
    expect(await foreign.text()).not.toContain("cards");
  });

  test("a catalog names the scope it was served under exactly as that member's browser does", async () => {
    const { FILES_AUTHORITY_HEADER, filesAuthorityStamp } = await import("@/lib/filesAuthority");
    const { browserCreationAuthority } = await import("@/hooks/useFiles");
    const { setTeamViewForTests } = await import("@/components/team/teamClient");
    const { setWorkspacesForTests } = await import("@/components/team/workspacesClient");
    const { GET: teamGET } = await import("@/app/api/team/route");
    release?.();
    await held;
    placeProject(store, owner, "repo-alpha-two", W1);
    try {
      const stamps = new Set<string>();
      for (const actor of [owner, manager, member]) {
        const served = await filesGET(request("/api/files?view=summary", actor));
        expect(served.status).toBe(200);
        await served.arrayBuffer();
        setTeamViewForTests(await (await teamGET(request("/api/team", actor))).json());
        setWorkspacesForTests(await (await workspacesGET(request("/api/team/workspaces", actor))).json());
        const authority = browserCreationAuthority()!;
        expect(authority.owner).toBe(actor.id);
        const stamp = filesAuthorityStamp(authority.owner, authority.signature);
        expect(served.headers.get(FILES_AUTHORITY_HEADER)).toBe(stamp);
        stamps.add(stamp);
        const again = request("/api/files?view=summary", actor);
        again.headers.set("if-none-match", served.headers.get("etag")!);
        const deferred: Array<() => Promise<void>> = [];
        const conditional = workspaceRoute("/api/files", (req: Request) => memberFiles(req, work => deferred.push(work)), true);
        const unchanged = await conditional(again);
        for (const work of deferred) await work();
        expect([200, 304]).toContain(unchanged.status);
        await unchanged.arrayBuffer();
        expect(unchanged.headers.get(FILES_AUTHORITY_HEADER)).toBe(stamp);
        // A placement change moves the stamp with the reach it names.
        if (actor === member) {
          placeProject(store, owner, "repo-alpha-two", W2);
          const moved = await filesGET(request("/api/files?view=summary", actor));
          await moved.arrayBuffer();
          expect(moved.headers.get(FILES_AUTHORITY_HEADER)).not.toBe(stamp);
        }
        /* A manager also reads a known project no workspace holds. Placing it
           into a workspace they are not in changes none of their lists and
           takes the project away, so both sides' stamps have to move. */
        if (actor === manager) {
          const scope = () => workspaceScope(store, manager.id);
          const lists = () => JSON.stringify([scope().workspaces, scope().manager]);
          const before = lists();
          expect(scope().access("repo-new")).toBe("manager");
          placeProject(store, owner, "repo-new", W2);
          try {
            expect(scope().access("repo-new")).toBe("none");
            expect(lists()).toBe(before);
            const moved = await filesGET(request("/api/files?view=summary", actor));
            await moved.arrayBuffer();
            expect(moved.headers.get(FILES_AUTHORITY_HEADER)).not.toBe(stamp);
            // The views this browser confirmed earlier no longer match the server.
            expect(filesAuthorityStamp(authority.owner, authority.signature)).not.toBe(moved.headers.get(FILES_AUTHORITY_HEADER));
            setWorkspacesForTests(await (await workspacesGET(request("/api/team/workspaces", actor))).json());
            const next = browserCreationAuthority()!;
            expect(next.signature).not.toBe(authority.signature);
            expect(filesAuthorityStamp(next.owner, next.signature)).toBe(moved.headers.get(FILES_AUTHORITY_HEADER)!);
          } finally {
            placeProject(store, owner, "repo-new", null);
          }
          expect(scope().access("repo-new")).toBe("manager");
        }
      }
      expect(stamps.size).toBe(3);
    } finally {
      setTeamViewForTests(null);
      setWorkspacesForTests(null);
    }
  }, 60_000);

  test("files refusals mark hidden and missing targets identically for board and chat", async () => {
    const read = async (response: Response) => {
      expect(response.status).toBe(403);
      expect(response.headers.get("x-llv-workspace-error")).toBe("workspace_forbidden");
      return { headers: [...response.headers], body: await response.text() };
    };
    const board = async (project: string) => read(await filesHEAD(request(`/api/files?project=${project}`, member, "HEAD")));
    expect(await board("repo-beta")).toEqual(await board("repo-missing"));
    expect(await read(await filesGET(pinned(foreignId, member)))).toEqual(await read(await filesGET(pinned("conversation_missing", member))));
  });

  test("a foreign conversation is refused before the queue is touched", async () => {
    const before = queue.diagnostics();
    const response = await filesGET(pinned(foreignId, member));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "workspace_forbidden" });
    expect(queue.diagnostics()).toEqual(before);
  });

  test("membership removed during the queue wait gives 403", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const pending = filesGET(pinned(ownId, member));
      await queued(2);
      expect(queue.diagnostics().waiting).toBe(1);
      store.removeWorkspaceMember(W1, member.id);
      expireWaiting();
      expect((await pending).status).toBe(403);
    } finally { warn.mockRestore(); }
  });

  test("no session gets the sign-in refusal before the queue", async () => {
    const before = queue.diagnostics();
    const response = await filesGET(pinned(ownId));
    expect(response.status).toBe(401);
    expect(queue.diagnostics()).toEqual(before);
  });
});

/* The board summary's lazy reads (docs/design/board-cold-load-summary.md):
   a member pages older finished tasks and reads full records only inside
   their own projects. */
test("a member pages older finished tasks of their projects only, and an id read never crosses", async () => {
  const finished = (name: string, day: number) => ({
    id: `done-${name}-${day}`, project: `repo-${name}`, text: `${name} ${day}`, status: "done" as const, placement: "unplaced" as const, assignments: [],
    doneAt: `2026-11-0${day}T00:00:00.000Z`, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: `2026-11-0${day}T00:00:00.000Z`,
  });
  saveTasks(["alpha", "beta"].flatMap(name => [1, 2, 3].map(day => finished(name, day))));
  const read = async (query: string) => (await tasksGET(request(`/api/tasks${query}`, member))).json() as Promise<{ tasks: Array<{ id: string }>; nextCursor?: string | null }>;
  const first = await read("?doneBefore=2026-11-28T00:00:00.000Z&limit=2");
  expect(first.tasks.map(task => task.id)).toEqual(["done-alpha-3", "done-alpha-2"]);
  const second = await read(`?doneBefore=2026-11-28T00:00:00.000Z&limit=2&cursor=${first.nextCursor}`);
  expect(second.tasks.map(task => task.id)).toEqual(["done-alpha-1"]);
  expect(second.nextCursor).toBeNull();
  // A foreign project's id answers nothing, as if it were not stored.
  expect((await read("?id=done-beta-1&id=done-alpha-1")).tasks.map(task => task.id)).toEqual(["done-alpha-1"]);
  // The owner pages every project.
  const all = await (await tasksGET(request("/api/tasks?doneBefore=2026-11-28T00:00:00.000Z", owner))).json() as { tasks: Array<{ id: string }> };
  expect(all.tasks.map(task => task.id)).toEqual(["done-beta-3", "done-alpha-3", "done-beta-2", "done-alpha-2", "done-beta-1", "done-alpha-1"]);
});

test("a task's links never name a lane of a project the reader cannot see, keyed or paged", async () => {
  /* The task moved between projects and the other project's lane still names it. */
  const at = "2026-11-02T00:00:00.000Z";
  const link = (number: number) => ({ repository: "owner/repo", number, kind: "issue" as const, addedAt: at, addedBy: "operator" as const });
  const lane = (name: string, number: number, taskIds: string[]) => ({ ...buildPipeline({
    id: `lane-${name}`, project: `repo-${name}`, task: name, repoDir: root, taskIds,
    srcPath: null, srcConversationId: null, now: at, stages: [], state: "draft",
  }), workLinks: [link(number)] });
  saveTasks(["bound", "foreign-only"].map(id => ({
    id, project: "repo-alpha", text: id, status: "done" as const, placement: "unplaced" as const, assignments: [],
    doneAt: at, createdAt: at, updatedAt: at,
  })));
  savePipelines([lane("alpha", 11, ["bound"]), lane("beta", 22, ["bound", "foreign-only"])]);
  type Answer = { tasks: Array<{ id: string; pipelineIds: string[] }>; workLinks?: Record<string, { links: Array<{ number: number }> }> };
  for (const query of ["?id=bound&id=foreign-only", "?project=repo-alpha&status=done&doneBefore=2026-11-28T00:00:00.000Z"]) {
    const read = async (actor: Member) => {
      const body = await (await tasksGET(request(`/api/tasks${query}`, actor))).json() as Answer;
      expect(body.tasks.map(task => task.id).sort()).toEqual(["bound", "foreign-only"]);
      return Object.fromEntries(Object.entries(body.workLinks ?? {}).map(([id, entry]) => [id, entry.links.map(row => row.number).sort()]));
    };
    expect(await read(member)).toEqual({ bound: [11] });
    expect(await read(manager)).toEqual({ bound: [11] });
    expect(await read(owner)).toEqual({ bound: [11, 22], "foreign-only": [22] });
  }
});

test("a task names only the lanes its reader can see: keyed, paged and listed", async () => {
  /* The lane of the other project still names both tasks after their move. Its
     id says that such a lane exists and which tasks it worked on. */
  const at = "2026-11-02T00:00:00.000Z";
  const lane = (name: string, taskIds: string[]) => buildPipeline({
    id: `lane-${name}`, project: `repo-${name}`, task: name, repoDir: root, taskIds,
    srcPath: null, srcConversationId: null, now: at, stages: [], state: "draft",
  });
  saveTasks(["bound", "foreign-only"].map(id => ({
    id, project: "repo-alpha", text: id, status: "done" as const, placement: "unplaced" as const, assignments: [],
    doneAt: at, createdAt: at, updatedAt: at,
  })));
  savePipelines([lane("alpha", ["bound"]), lane("beta", ["bound", "foreign-only"])]);
  type Answer = { tasks: Array<{ id: string; pipelineIds: string[] }> };
  for (const query of ["?id=bound&id=foreign-only", "?project=repo-alpha&status=done&doneBefore=2026-11-28T00:00:00.000Z", "?project=repo-alpha", ""]) {
    const read = async (actor: Member) => {
      const body = await (await tasksGET(request(`/api/tasks${query}`, actor))).json() as Answer;
      return Object.fromEntries(body.tasks.map(task => [task.id, task.pipelineIds]));
    };
    for (const actor of [member, manager]) expect(await read(actor)).toEqual({ bound: ["lane-alpha"], "foreign-only": [] });
    expect(await read(owner)).toEqual({ bound: ["lane-alpha", "lane-beta"], "foreign-only": ["lane-beta"] });
  }
});

test("a link edit answers and reads only the lanes its editor can see", async () => {
  /* The task moved to this project and the other project's lane still names it:
     that lane's issue is its project's, whoever edits the task's own links. */
  const at = "2026-11-02T00:00:00.000Z";
  const lane = { ...buildPipeline({
    id: "lane-beta", project: "repo-beta", task: "beta", repoDir: root, taskIds: ["moved"],
    srcPath: null, srcConversationId: null, now: at, stages: [], state: "draft",
  }), workLinks: [{ repository: "owner/repo", number: 22, kind: "issue" as const, addedAt: at, addedBy: "operator" as const }] };
  type Answer = { ok?: true; error?: string; code?: string; workLinks?: { links: Array<{ repository: string; number: number }> } };
  const edit = async (actor: Member, body: Record<string, unknown>) => {
    const response = await taskPATCH(request("/api/tasks/moved", actor, "PATCH", body), { params: Promise.resolve({ id: "moved" }) });
    const answer = await response.json() as Answer;
    return { status: response.status, code: answer.code ?? null, text: JSON.stringify(answer),
      links: answer.workLinks?.links.map(row => `${row.repository}#${row.number}`).sort() ?? null };
  };
  const own = "https://github.com/acme/widgets/issues/33";
  const foreign = "https://github.com/owner/repo/issues/22";
  for (const actor of [member, manager, owner]) {
    saveTasks([{ id: "moved", project: "repo-alpha", text: "moved", status: "inbox", placement: "unplaced", assignments: [], createdAt: at, updatedAt: at }]);
    savePipelines([lane]);
    const sees = actor === owner ? ["owner/repo#22"] : [];
    const attached = await edit(actor, { attachLinks: own });
    expect(attached.status).toBe(200);
    expect(attached.links).toEqual(["acme/widgets#33", ...sees]);
    /* Detaching what the other project's lane found: its owner is told why
       nothing changed, and nobody else learns that the link exists. */
    const automatic = await edit(actor, { detachLinks: foreign });
    if (actor === owner) expect(automatic).toMatchObject({ status: 409, code: "WORK_LINK_AUTO" });
    else {
      expect(automatic).toMatchObject({ status: 200, links: ["acme/widgets#33"] });
      expect(automatic.text).not.toContain("owner/repo");
    }
    const detached = await edit(actor, { detachLinks: own });
    expect(detached.status).toBe(200);
    expect(detached.links).toEqual(sees);
    expect(loadTasksForList().find(task => task.id === "moved")?.workLinks).toBeUndefined();
  }
});
