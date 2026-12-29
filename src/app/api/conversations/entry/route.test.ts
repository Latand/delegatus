import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import { GET as logGET } from "@/app/api/log/route";
import { POST as logsPOST } from "@/app/api/logs/route";
import { GET as logStreamGET } from "@/app/api/logs/stream/route";
import { GET as seatGET } from "@/app/api/orchestrator/seat/route";
import { GET as sessionGET } from "@/app/api/session/route";
import { AgentRegistry, normalizeRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { SqliteAgentRegistryStore } from "@/lib/agent/sqliteRegistryStore";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, readOrchestratorSeatFile } from "@/lib/orchestrator/seats";
import { mutateOrchestratorSeatStore } from "@/lib/orchestrator/seatStore";
import { filesProjectionQueueDiagnostics } from "@/app/api/files/operatorProjection";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { overlayAttentionDismissals, dismissAttention } from "@/lib/attention/dismissals";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { replaceConversationCatalog } from "@/lib/scanner/conversationCatalog";
import { projectForCwd } from "@/lib/scanner/describe";
import { hydrateTranscriptFacts } from "@/lib/scanner/transcriptFacts";
import { pendingQuestionFor } from "@/lib/scanner/questions";
import { projectCatalogSnapshotFromRaw } from "@/lib/scanner/projectCatalog";
import type { FileEntry } from "@/lib/types";
import type { Member } from "@/lib/team/contract";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { createWorkspace } from "@/lib/team/workspaces";

import { installStatementRecorder } from "@/lib/state/statementRecorder.fixture";
import { teamGate } from "@/lib/team/gate";

import { GET } from "./route";

const recorder = installStatementRecorder();
afterAll(() => recorder.restore());

const project = "repo-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const formerProject = "repo-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const otherProject = "repo-cccccccccccccccccccccccccccccccc";
const timestamp = "2026-01-01T00:00:00.000Z";
const previousState = process.env.LLV_STATE_DIR;
const previousClaude = process.env.LLV_CLAUDE_HOME;
let sandbox: string;
let transcriptRoot: string;
let registry: AgentRegistry;

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "conversation-entry-"));
  process.env.LLV_STATE_DIR = path.join(sandbox, "state");
  process.env.LLV_CLAUDE_HOME = path.join(sandbox, "claude");
  registry = new AgentRegistry(path.join(sandbox, "state", "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  setAgentRegistryForTests(registry);
  transcriptRoot = path.join(sandbox, "claude", "projects", "fixture");
  fs.mkdirSync(transcriptRoot, { recursive: true });
  replaceConversationCatalog([]);
});

afterEach(() => {
  setAgentRegistryForTests(null);
  registry.close();
  resetTeamStoreForTests();
  replaceConversationCatalog([]);
  if (previousState === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousState;
  if (previousClaude === undefined) delete process.env.LLV_CLAUDE_HOME;
  else process.env.LLV_CLAUDE_HOME = previousClaude;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const user = (content: string) => ({ type: "user", message: { role: "user", content }, timestamp });
const assistant = (content: unknown[], stop_reason = "end_turn") => ({
  type: "assistant", timestamp, message: { role: "assistant", model: "claude-opus-5-6", content, stop_reason,
    usage: { input_tokens: 1_000, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
});

function transcript(name: string, records: object[]): string {
  const pathname = path.join(transcriptRoot, name);
  fs.writeFileSync(pathname, records.map(record => JSON.stringify(record) + "\n").join(""));
  fs.utimesSync(pathname, new Date(timestamp), new Date(timestamp));
  return pathname;
}

const seatRecords = [user("Run the project"), assistant([{ type: "text", text: "Ready." }])];

/** Edits the stored registry the way a peer process would. */
function peerEdit(edit: (file: ReturnType<typeof normalizeRegistry>) => void) {
  const peer = new SqliteAgentRegistryStore(path.join(sandbox, "state", "registry.sqlite"), {
    initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }), normalize: normalizeRegistry,
  });
  peer.mutate(edit, false);
  peer.close();
}

function conversationMovesTo(id: string, target: string) {
  peerEdit(file => {
    const conversation = file.conversations[id as `conversation_${string}`]!;
    conversation.projectOwnership = { ...conversation.projectOwnership, project: target } as typeof conversation.projectOwnership;
    for (const generation of conversation.generations) if (generation.launchProfile) generation.launchProfile.project = target;
  });
}

const tails = (paths: string[], headers?: HeadersInit) => logsPOST(new NextRequest("http://localhost/api/logs", { method: "POST",
  headers: { ...headers as Record<string, string>, "content-type": "application/json" },
  body: JSON.stringify({ reqs: paths.map((pathname, index) => ({ id: `pane-${index}`, path: pathname, offset: 0 })) }) })) as Promise<Response>;
const session = (pathname: string, headers?: HeadersInit) =>
  sessionGET(new NextRequest(`http://localhost/api/session?${new URLSearchParams({ path: pathname })}`, { headers })) as Promise<Response>;
const seatStatus = (key: string, headers?: HeadersInit) =>
  seatGET(new NextRequest(`http://localhost/api/orchestrator/seat?project=${key}`, { headers })) as Promise<Response>;

/** Runs `change` once, in the instant this file is opened for reading. */
function whenOpened(pathname: string, change: () => void) {
  const open = fs.promises.open.bind(fs.promises);
  let done = false;
  const spy = spyOn(fs.promises, "open").mockImplementation(((...args: Parameters<typeof fs.promises.open>) => {
    if (args[0] === pathname && !done) { done = true; change(); }
    return open(...args);
  }) as typeof fs.promises.open);
  return { spy, happened: () => done };
}

/** One ordinary scan's catalog pass over these files. */
const catalogPass = (paths: string[]) => projectCatalogSnapshotFromRaw(paths.map(pathname => (
  { rootName: "claude-projects" as const, root: path.dirname(transcriptRoot), path: pathname, st: fs.statSync(pathname) })));

/** The stored catalog, as another release would find and rewrite it. */
function catalogRows<T>(visit: (db: Database) => T): T {
  const db = new Database(path.join(sandbox, "state", "state.sqlite"));
  try { return visit(db); } finally { db.close(); }
}
const catalogRevision = () => catalogRows(db => db.query<{ revision: number }, []>("SELECT revision FROM state_collections WHERE collection = 'project_catalog'").get()!.revision);

/** Puts this test's own process behind a conversation, as its live agent. */
function hosted(id: string) {
  peerEdit(file => {
    const generation = file.conversations[id as `conversation_${string}`]!.generations.at(-1)!;
    const [recorded, entry] = Object.entries(file.entries).find(([, item]) => item.artifactPath === generation.path)!;
    delete file.entries[recorded];
    file.entries[`claude:${generation.id}`] = { ...entry, key: { engine: "claude", sessionId: generation.id }, status: "live", paneAgent: captureProcessIdentity(process.pid) };
  });
}

const ask = (id: string, question = "Ship it?") => ({
  ...assistant([{ type: "tool_use", id, name: "AskUserQuestion", input: { questions: [{ question, header: "Release", multiSelect: false, options: [{ label: "Yes" }, { label: "No" }] }] } }], "tool_use"),
  timestamp: "2026-01-01T00:01:00.000Z",
});
/** Complete records that say nothing about turns, models or questions. */
const inert = (bytes: number) => Array.from({ length: Math.ceil(bytes / 1_024) }, (_, index) => ({ type: "progress", index, detail: "x".repeat(960) }));

/** The board's own reading of the same file at the same moment. */
function boardReading(opened: FileEntry): FileEntry {
  const row: FileEntry = { ...opened };
  hydrateTranscriptFacts(row);
  row.pendingQuestion = pendingQuestionFor(row);
  delete row.attentionDismissal;
  overlayAttentionDismissals([row]);
  return row;
}

/** Every byte this process reads out of one file, by how it was read. */
function fileReads(pathname: string) {
  const { ino } = fs.statSync(pathname);
  const read = { async: 0, sync: 0 };
  const sync = fs.readSync.bind(fs);
  const open = fs.promises.open.bind(fs.promises);
  const spies = [
    spyOn(fs, "readSync").mockImplementation(((fd: number, ...rest: unknown[]) => {
      const bytes = (sync as (...args: unknown[]) => number)(fd, ...rest);
      if (fs.fstatSync(fd).ino === ino) read.sync += bytes;
      return bytes;
    }) as typeof fs.readSync),
    spyOn(fs.promises, "open").mockImplementation((async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await open(...args);
      if (args[0] !== pathname) return handle;
      const bytes = handle.read.bind(handle) as (...rest: unknown[]) => Promise<{ bytesRead: number }>;
      handle.read = (async (...rest: unknown[]) => {
        const result = await bytes(...rest);
        read.async += result.bytesRead;
        return result;
      }) as typeof handle.read;
      return handle;
    }) as typeof fs.promises.open),
  ];
  return { read, restore: () => spies.forEach(spy => spy.mockRestore()) };
}

/** A seat recorded long ago: its project was renamed since, and the path kept
    with the designation no longer exists. */
function oldSeat(pathname = transcript("current.jsonl", seatRecords)) {
  const receipt = registry.beginSpawn("claude", sandbox, { project: formerProject, title: "Current seat" });
  registry.completeSpawn(receipt.launchId, {
    key: { engine: "claude", sessionId: "fixture-current" },
    artifactPath: pathname, cwd: sandbox, accountId: null, status: "idle", host: null,
    claimEpoch: 0, claimOwner: null, pendingAction: "spawn",
  });
  const seat = { project: formerProject, clientRequestId: "designate-fixture", conversationId: receipt.conversationId, now: timestamp };
  beginOrchestratorSeatIntent({ ...seat, mandate: "Run the project", mode: "existing" });
  completeOrchestratorSeatIntent({ ...seat, path: path.join(transcriptRoot, "activation.jsonl"), preparedAuthCredentialBaseline: null });
  expect(persistProjectAliases([{ source: formerProject, target: project, displayName: "Fixture" }])).toBe(true);
  return { id: receipt.conversationId, path: pathname, launch: `spawn:${receipt.launchId}` };
}

const lookup = (query: string | Record<string, string>, headers?: HeadersInit) =>
  GET(new NextRequest(`http://localhost/api/conversations/entry?${typeof query === "string" ? query : new URLSearchParams(query)}`, { headers })) as Promise<Response>;
const identity = (key: string, headers?: HeadersInit) =>
  seatGET(new NextRequest(`http://localhost/api/orchestrator/seat?view=identity&project=${key}`, { headers })) as Promise<Response>;

function team() {
  const store = teamStore();
  const owner: Member = { id: "fixture-owner", name: "Owner", role: "owner", status: "active", color: "teal",
    telegram: null, createdAt: timestamp, createdBy: "claim", revokedAt: null };
  const member: Member = { ...owner, id: "fixture-reader", name: "Reader", role: "member" };
  store.insertMember(owner);
  store.insertMember(member);
  const cookie = mintSession(store, member.id, "claim", { surface: "desktop", browser: "chrome" }).value;
  return { store, owner, member, headers: { cookie: `${MEMBER_COOKIE}=${cookie}`, "if-none-match": "*" } };
}

test("a cold server opens an old seat of a renamed project without listing anything", async () => {
  const seat = oldSeat();
  for (let index = 0; index < 50; index += 1) transcript(`unrelated-${index}.jsonl`, seatRecords);
  const before = filesProjectionQueueDiagnostics();
  const listed = [spyOn(fs.promises, "readdir"), spyOn(fs, "readdirSync")];
  try {
    for (const key of [formerProject, project]) {
      const response = await identity(key);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toMatchObject({ project, state: "ready", seat: { conversationId: seat.id, path: seat.path } });
    }
    const response = await lookup({ conversationId: seat.id });
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(Buffer.byteLength(body)).toBeLessThan(4_096);
    expect(JSON.parse(body)).toMatchObject({ attention: { complete: true }, file: {
      conversationId: seat.id, path: seat.path, project, generation: 1, title: "Current seat", engine: "claude",
      model: "opus-5-6", authoritativeTurn: { state: "terminal" },
    } });
    const directories = listed.flatMap(spy => spy.mock.calls.map(([directory]) => String(directory)));
    expect(directories.filter(directory => directory.startsWith(path.dirname(transcriptRoot)))).toEqual([]);
  } finally {
    listed.forEach(spy => spy.mockRestore());
  }
  expect(filesProjectionQueueDiagnostics()).toEqual(before);
});

test("an alias and a former path reach the current transcript after a rename", async () => {
  const seat = oldSeat();
  const renamed = path.join(transcriptRoot, "renamed.jsonl");
  fs.renameSync(seat.path, renamed);
  const alias = "conversation_retired_alias";
  peerEdit(file => {
    const conversation = file.conversations[seat.id]!;
    conversation.generations.at(-1)!.path = renamed;
    conversation.continuityPaths.push(seat.path);
    file.conversationAliases[alias] = seat.id;
  });
  for (const query of <Record<string, string>[]>[{ conversationId: seat.id }, { conversationId: alias }, { conversationId: seat.launch }, { path: seat.path }, { path: renamed }]) {
    const response = await lookup(query);
    expect({ query, status: response.status, ...await response.json() }).toMatchObject({ query, status: 200, file: { conversationId: seat.id, path: renamed } });
  }
});

test("a missing record, a missing file and a linked file are told apart from a malformed request", async () => {
  const seat = oldSeat();
  expect((await lookup({ conversationId: "conversation_absent" })).status).toBe(404);
  expect((await lookup({ path: path.join(transcriptRoot, "absent.jsonl") })).status).toBe(404);
  const outside = path.join(sandbox, "outside.jsonl");
  fs.copyFileSync(seat.path, outside);
  for (const [name, target] of [["inside-link.jsonl", seat.path], ["outside-link.jsonl", outside]] as const) {
    fs.symlinkSync(target, path.join(transcriptRoot, name));
    expect((await lookup({ path: path.join(transcriptRoot, name) })).status).toBe(404);
  }
  expect((await lookup({ path: outside })).status).toBe(404);
  fs.rmSync(seat.path);
  expect((await lookup({ conversationId: seat.id })).status).toBe(404);

  for (const query of ["", "path=", "path=relative.jsonl", "path=%ff", "path=/x/../y.jsonl", "conversationId=x", "conversationId=spawn:", "conversationId=spawn:../file",
    "conversationId=conversation_a&conversationId=conversation_b", "conversationId=conversation_a&project=other",
    "path=/file.jsonl&conversationId=conversation_a", `conversationId=conversation_${"a".repeat(4_096)}`]) {
    const response = await lookup(query);
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  }
});

test("a launch without a transcript is pending", async () => {
  const receipt = registry.beginSpawn("claude", sandbox, { project, title: "Starting" });
  expect((await lookup({ conversationId: receipt.conversationId })).status).toBe(409);
  expect((await lookup({ conversationId: `spawn:${receipt.launchId}` })).status).toBe(409);
  expect((await lookup({ conversationId: "spawn:absent" })).status).toBe(404);
});

test("a transcript the registry never recorded opens by its own path", async () => {
  const pathname = transcript("legacy.jsonl", seatRecords);
  const opened = await (await lookup({ path: pathname })).json();
  expect(opened).toMatchObject({ attention: { complete: true }, file: { path: pathname, title: "Run the project", size: fs.statSync(pathname).size, model: "opus-5-6" } });

  // Its working directory names its project, before and after a catalog pass.
  const placed = transcript("placed.jsonl", seatRecords.map(record => ({ ...record, cwd: sandbox })));
  const before = await (await lookup({ path: placed })).json();
  await catalogPass([placed]);
  const after = await (await lookup({ path: placed })).json();
  expect(before.file.project).toBe(projectForCwd(sandbox));
  expect(after.file).toEqual(before.file);
});

test("facts come from the end of a long transcript, and unreadable content leaves only them out", async () => {
  const filler = Array.from({ length: 4_000 }, (_, index) => user(`Earlier message ${index} ${"x".repeat(200)}`));
  const seat = oldSeat(transcript("long.jsonl", [...filler, ...seatRecords]));
  expect(fs.statSync(seat.path).size).toBeGreaterThan(1_000_000);
  const read = await (await lookup({ conversationId: seat.id })).json();
  expect(read).toMatchObject({ attention: { complete: true }, file: { model: "opus-5-6", authoritativeTurn: { state: "terminal" } } });
  expect(read.file).not.toHaveProperty("pid");
  expect(read.file).not.toHaveProperty("pendingQuestion");

  // A record the agent is still writing leaves the ones before it readable.
  fs.appendFileSync(seat.path, '{"type":"assistant","mess');
  expect(await (await lookup({ conversationId: seat.id })).json()).toMatchObject({ attention: { complete: true }, file: { model: "opus-5-6" } });
  fs.utimesSync(seat.path, new Date(timestamp), new Date(timestamp));
  const torn = await lookup({ conversationId: seat.id });
  expect(torn.status).toBe(200);
  const partial = await torn.json();
  expect(partial).toMatchObject({ attention: { complete: false }, file: { conversationId: seat.id, path: seat.path } });
  expect(partial.file).not.toHaveProperty("model");
});

test("a member reads the entry only while a workspace grants its project", async () => {
  const seat = oldSeat();
  const { store, owner, member, headers } = team();
  const { workspace } = createWorkspace(store, owner, { id: `w_${"a".repeat(32)}`, name: "Fixture", projects: [project] });
  const { workspace: other } = createWorkspace(store, owner, { id: `w_${"b".repeat(32)}`, name: "Other", projects: [] });
  store.putWorkspaceMember(other.id, member.id, "member", owner.id, timestamp);
  const reads = [
    () => lookup({ conversationId: seat.launch }, headers),
    () => lookup({ conversationId: seat.id }, headers),
    () => lookup({ path: seat.path }, headers),
    () => identity(project, headers),
    () => identity(formerProject, headers),
  ];
  const statuses = async () => {
    const answers = await Promise.all(reads.map(read => read()));
    const bodies = await Promise.all(answers.map(answer => answer.text()));
    return { codes: answers.map(answer => answer.status), leaked: bodies.some(body => body.includes(seat.path) || body.includes("Current seat")) };
  };
  expect(await statuses()).toEqual({ codes: [403, 403, 403, 403, 403], leaked: false });
  store.putWorkspaceMember(workspace.id, member.id, "member", owner.id, timestamp);
  expect(await statuses()).toEqual({ codes: [200, 200, 200, 200, 200], leaked: true });
  store.removeWorkspaceMember(workspace.id, member.id);
  expect(await statuses()).toEqual({ codes: [403, 403, 403, 403, 403], leaked: false });
  // A member learns nothing about identities they cannot reach.
  expect((await lookup({ conversationId: "conversation_absent" }, headers)).status).toBe(403);
});

test("access removed while the file is being read withholds the answer", async () => {
  const seat = oldSeat();
  const { store, owner, member, headers } = team();
  const { workspace } = createWorkspace(store, owner, { id: `w_${"a".repeat(32)}`, name: "Fixture", projects: [project] });
  store.putWorkspaceMember(workspace.id, member.id, "member", owner.id, timestamp);
  const open = fs.promises.open.bind(fs.promises);
  let removed = false;
  const reading = spyOn(fs.promises, "open").mockImplementation(((...args: Parameters<typeof fs.promises.open>) => {
    if (args[0] === seat.path && !removed) {
      removed = true;
      store.removeWorkspaceMember(workspace.id, member.id);
    }
    return open(...args);
  }) as typeof fs.promises.open);
  try {
    const response = await lookup({ conversationId: seat.id }, headers);
    expect(removed).toBe(true);
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain(seat.path);
  } finally {
    reading.mockRestore();
  }
});

test("the identity view answers a vacant seat and refuses anything but one durable key", async () => {
  expect(await (await identity(project)).json()).toEqual({ project, seat: null, pending: null, exists: false, state: "vacant" });
  for (const key of ["Fixture", "", `${project}&scope=all`]) expect((await identity(key)).status).toBe(400);
});

test("a transcript that moves to another workspace while it is read gives its first chunk to nobody", async () => {
  const seat = oldSeat();
  const kept = transcript("kept.jsonl", [{ ...user("Still readable"), cwd: sandbox }]);
  replaceConversationCatalog([{ path: kept, root: "claude-projects", name: "kept.jsonl", project: projectForCwd(sandbox)!, title: "Kept",
    firstPrompt: "", engine: "claude", kind: "session", fmt: "claude", mtime: 0, size: 0 }]);
  const { store, owner, member, headers } = team();
  const { workspace } = createWorkspace(store, owner, { id: `w_${"a".repeat(32)}`, name: "Fixture", projects: [project, projectForCwd(sandbox)!] });
  createWorkspace(store, owner, { id: `w_${"b".repeat(32)}`, name: "Other", projects: [otherProject] });
  store.putWorkspaceMember(workspace.id, member.id, "member", owner.id, timestamp);
  expect(await (await tails([seat.path, kept], headers)).json()).toMatchObject({ chunks: { "pane-0": { data: expect.stringContaining("Ready.") }, "pane-1": { data: expect.stringContaining("Still readable") } } });

  const moving = whenOpened(seat.path, () => conversationMovesTo(seat.id, otherProject));
  try {
    const response = await tails([seat.path, kept], headers);
    expect(moving.happened()).toBe(true);
    const body = await response.text();
    expect(body).not.toContain("Ready.");
    expect(body).not.toContain("Run the project");
    // The other pane of the same request keeps its feed.
    expect(JSON.parse(body)).toEqual({ chunks: { "pane-0": { error: "path not allowed" }, "pane-1": expect.objectContaining({ data: expect.stringContaining("Still readable") }) } });
  } finally { moving.spy.mockRestore(); }
  expect((await session(seat.path, headers)).status).toBe(403);
});

const readers = ["stream", "stream restored", "poll", "poll restored", "tail restored", "history restored", "session", "session restored"];
for (const grant of ["header", "catalog", "registry"]) test.each(readers)(`%s binds a ${grant} grant to the file actually read`, async transport => {
  const stream = transport.startsWith("stream");
  const local = (message: string) => [{ ...user(message), cwd: sandbox }];
  const moving = transcript("moving.jsonl", local("Allowed"));
  const kept = transcript("kept.jsonl", local("Still readable"));
  const seat = grant === "registry" ? oldSeat(moving) : null;
  if (grant === "catalog") {
    await catalogPass([moving, kept]);
    replaceConversationCatalog([moving, kept].map(file => ({ path: file, root: "claude-projects", name: path.basename(file),
      project: projectForCwd(sandbox)!, title: "Current", firstPrompt: "", engine: "claude", kind: "session", fmt: "claude",
      mtime: fs.statSync(file).mtimeMs / 1000, size: fs.statSync(file).size })));
  }
  const other = path.join(sandbox, "elsewhere");
  fs.mkdirSync(other);
  const replacement = transcript("replacement.jsonl", [{ ...user("Private"), cwd: other }, { ...user("Private"), cwd: other }]);
  const { store, owner, member, headers } = team();
  const { workspace } = createWorkspace(store, owner, { id: `w_${"a".repeat(32)}`, name: "Fixture", projects: [projectForCwd(sandbox), ...(seat ? [project] : [])] });
  createWorkspace(store, owner, { id: `w_${"b".repeat(32)}`, name: "Other", projects: [projectForCwd(other)] });
  store.putWorkspaceMember(workspace.id, member.id, "member", owner.id, timestamp);
  expect(await (await tails([moving], headers)).text()).toContain("Allowed");
  const readSession = () => seat
    ? sessionGET(new NextRequest(`http://localhost/api/session?conversationId=${seat.id}`, { headers }))
    : session(moving, headers);
  expect(await (await readSession()).text()).toContain("Allowed");
  const stop = new AbortController();
  const open = fs.promises.open.bind(fs.promises);
  let armed = !stream;
  let swapped = false;
  const spy = spyOn(fs.promises, "open").mockImplementation((async (...args: Parameters<typeof fs.promises.open>) => {
    if (!armed || args[0] !== moving || args[1] !== "r" || swapped) return open(...args);
    swapped = true;
    fs.renameSync(moving, moving + ".saved");
    fs.renameSync(replacement, moving);
    const handle = await open(...args);
    // Restore the allowed pathname before the reader gets its descriptor.
    if (transport.endsWith("restored")) {
      fs.renameSync(moving, replacement);
      fs.renameSync(moving + ".saved", moving);
    }
    return handle;
  }) as typeof fs.promises.open);
  try {
    let heard = "";
    if (transport.startsWith("poll")) heard = await (await tails([moving, kept], headers)).text();
    else if (transport.startsWith("session")) {
      const response = await readSession();
      expect(response.status).toBe(403);
      heard = await response.text();
      expect(await (await session(kept, headers)).text()).toContain("Still readable");
    } else if (!stream) {
      const query = new URLSearchParams({ path: moving });
      if (transport.startsWith("history")) query.set("before", "1024");
      const response = await logGET(new NextRequest(`http://localhost/api/log?${query}`, { headers }));
      heard = await response.text();
      expect(response.status).toBe(403);
    } else {
      const subs = JSON.stringify([{ id: "moving", path: moving }, { id: "kept", path: kept }]);
      const response = await logStreamGET(new NextRequest(`http://localhost/api/logs/stream?${new URLSearchParams({ subs })}`, { headers, signal: stop.signal })) as Response;
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const receive = async () => {
        const next = await reader.read();
        expect(next.done).toBe(false);
        return new TextDecoder().decode(next.value);
      };
      const first = await receive() + await receive();
      expect(first).toContain("Allowed");
      expect(first).toContain("Still readable");
      armed = true;
      fs.appendFileSync(moving, JSON.stringify(local("Another line")[0]) + "\n");
      fs.appendFileSync(kept, JSON.stringify(local("Still readable")[0]) + "\n");
      heard = await receive() + await receive();
      await reader.cancel();
    }
    expect(swapped).toBe(true);
    expect(heard).not.toContain("Private");
    if (transport === "session" && grant === "header") expect(JSON.parse(heard).code).toBe("workspace_forbidden");
    else expect(heard).toContain("path not allowed");
    if (stream || transport.startsWith("poll")) expect(heard).toContain("Still readable");
  } finally { stop.abort(); spy.mockRestore(); }
});

test("the stream refuses a transcript that moved after its subscription and keeps the others", async () => {
  const seat = oldSeat();
  const { store, owner, member, headers } = team();
  const { workspace } = createWorkspace(store, owner, { id: `w_${"a".repeat(32)}`, name: "Fixture", projects: [project] });
  createWorkspace(store, owner, { id: `w_${"b".repeat(32)}`, name: "Other", projects: [otherProject] });
  store.putWorkspaceMember(workspace.id, member.id, "member", owner.id, timestamp);
  const moving = whenOpened(seat.path, () => conversationMovesTo(seat.id, otherProject));
  const stop = new AbortController();
  try {
    const subs = JSON.stringify([{ id: "seat", path: seat.path, offset: 0 }]);
    const response = await logStreamGET(new NextRequest(`http://localhost/api/logs/stream?${new URLSearchParams({ subs })}`, { headers, signal: stop.signal })) as Response;
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    let heard = "";
    while (!heard.includes("chunk") && !heard.includes("error")) heard += new TextDecoder().decode((await reader.read()).value);
    expect(moving.happened()).toBe(true);
    expect(heard).toContain("path not allowed");
    expect(heard).not.toContain("Ready.");
    await reader.cancel();
  } finally { stop.abort(); moving.spy.mockRestore(); }
});

test("a seat whose conversation belongs to another workspace names it to nobody but its readers", async () => {
  const seat = oldSeat();
  const { store, owner, member, headers } = team();
  const { workspace } = createWorkspace(store, owner, { id: `w_${"a".repeat(32)}`, name: "Fixture", projects: [project] });
  createWorkspace(store, owner, { id: `w_${"b".repeat(32)}`, name: "Other", projects: [otherProject] });
  store.putWorkspaceMember(workspace.id, member.id, "member", owner.id, timestamp);
  conversationMovesTo(seat.id, otherProject);
  for (const key of [project, formerProject]) {
    for (const read of [identity, seatStatus]) {
      const response = await read(key, headers);
      const body = await response.text();
      expect(response.status).toBe(403);
      expect(body).not.toContain(seat.id);
      expect(body).not.toContain(seat.path);
      expect(body).not.toContain(otherProject);
    }
  }
});

test("discovery opens only a designation that still stands", async () => {
  const seat = oldSeat();
  const successor = registry.beginSpawn("claude", sandbox, { project, title: "Next seat" }).conversationId;
  const answer = async (key = project) => {
    const response = await identity(key);
    return { status: response.status, ...await response.json() };
  };
  expect(await answer()).toMatchObject({ status: 200, state: "ready", exists: true, seat: { conversationId: seat.id } });

  peerEdit(file => { file.conversations[seat.id]!.supersededBy = { conversationId: successor, at: timestamp, reason: "manual" }; });
  expect(await answer()).toMatchObject({ status: 200, state: "revoked", exists: false, seat: null });
  expect(await (await seatStatus(project)).json()).toMatchObject({ grant: "revoked" });
  peerEdit(file => { file.conversations[seat.id]!.supersededBy = null; });
  expect(await answer()).toMatchObject({ state: "ready" });

  // A revocation written under a former id of the conversation, at the very epoch the seat holds.
  const retired = "conversation_retired_alias";
  peerEdit(file => { file.conversationAliases[retired] = seat.id; });
  const epoch = readOrchestratorSeatFile().seats[project]!.seatEpoch;
  const revoke = (seatEpoch: number) => mutateOrchestratorSeatStore(file => {
    file.revocations.push({ project, conversationId: retired, seatEpoch, revokedAt: timestamp, successorConversationId: null, triggeredBy: null });
    return { write: true, result: null };
  }, () => {});
  if (epoch > 1) revoke(epoch - 1);
  expect(await answer()).toMatchObject({ state: "ready" });
  revoke(epoch);
  for (const key of [project, formerProject]) expect(await answer(key)).toMatchObject({ status: 200, state: "revoked", seat: null });
});

test("unreadable seat or registry evidence is unavailable", async () => {
  const seat = oldSeat();
  const database = path.join(process.env.LLV_STATE_DIR!, "state.sqlite");
  const db = new Database(database);
  db.exec("DROP INDEX capacity_worker_seat");
  db.close();
  const response = await identity(project);
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain(seat.id);
});

test("a slot replaced while its conversation is read is never answered", async () => {
  const seat = oldSeat();
  const next = registry.beginSpawn("claude", sandbox, { project, title: "Next seat" });
  const nextPath = transcript("next.jsonl", seatRecords);
  registry.completeSpawn(next.launchId, { key: { engine: "claude", sessionId: "fixture-next" }, artifactPath: nextPath, cwd: sandbox,
    accountId: null, status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
  const read = registry.conversationEntry.bind(registry);
  let rotated = false;
  const reading = spyOn(registry, "conversationEntry").mockImplementation(reference => {
    const answer = read(reference);
    if (!rotated) {
      rotated = true;
      const designation = { project, clientRequestId: "designate-next", conversationId: next.conversationId, now: timestamp };
      beginOrchestratorSeatIntent({ ...designation, mandate: "Run the project", mode: "existing" });
      completeOrchestratorSeatIntent({ ...designation, path: nextPath, preparedAuthCredentialBaseline: null });
    }
    return answer;
  });
  try {
    const body = await (await identity(project)).json();
    expect(rotated).toBe(true);
    expect(body).toMatchObject({ state: "ready", seat: { conversationId: next.conversationId, path: nextPath } });
    expect(JSON.stringify(body)).not.toContain(seat.id);
  } finally { reading.mockRestore(); }
});

test("a manager opens an unplaced seat before any catalog exists, until the manager role is gone", async () => {
  const seat = oldSeat();
  const { store, owner, member, headers } = team();
  const { workspace: led } = createWorkspace(store, owner, { id: `w_${"a".repeat(32)}`, name: "Led", projects: [] });
  const { workspace: joined } = createWorkspace(store, owner, { id: `w_${"b".repeat(32)}`, name: "Joined", projects: [] });
  store.putWorkspaceMember(led.id, member.id, "manager", owner.id, timestamp);
  store.putWorkspaceMember(joined.id, member.id, "member", owner.id, timestamp);
  const reads = [() => identity(project, headers), () => identity(formerProject, headers), () => seatStatus(project, headers),
    () => lookup({ conversationId: seat.id }, headers), () => tails([seat.path], headers), () => session(seat.path, headers)];
  const statuses = async () => {
    const codes: number[] = [];
    for (const read of reads) codes.push((await read()).status);
    return codes;
  };
  expect(await statuses()).toEqual([200, 200, 200, 200, 200, 200]);
  expect(await (await tails([seat.path], headers)).json()).toMatchObject({ chunks: { "pane-0": { data: expect.stringContaining("Ready.") } } });
  store.putWorkspaceMember(led.id, member.id, "member", owner.id, timestamp);
  expect(await statuses()).toEqual([403, 403, 403, 403, 403, 403]);
});

/** Fills the stores with rows that have nothing to do with the fixture seat. */
function addUnrelated(from: number, to: number) {
  const state = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  const members = new Database(path.join(process.env.LLV_STATE_DIR!, "team", "team.sqlite"));
  const mandate = "m".repeat(200);
  const digest = createHash("sha256").update(mandate).digest("hex");
  const row = state.prepare(`INSERT OR IGNORE INTO state_rows(collection, row_key, value_json, row_order, row_revision, controller_active)
    VALUES ('orchestrator_seats', ?, ?, ?, 1, 1)`);
  const put = (key: string, value: unknown, order: number) => row.run(key, JSON.stringify({ key, value }), order);
  state.transaction(() => {
    put(`text:${digest}`, mandate, 1_000);
    for (let index = from; index < to; index += 1) {
      const name = `repo-${index.toString(16).padStart(32, "0")}`;
      const seat = { project: name, conversationId: `conversation_unrelated_${index}`, path: null, seatEpoch: 1_000 + index, state: "active",
        mandateText: digest, designatedAt: timestamp, activatedAt: timestamp, intent: { clientRequestId: `unrelated-${index}`, mode: "existing" } };
      put(`seat:${name}`, seat, 2_000 + index);
      put(`revocation:${String(1_000_000 + index).padStart(12, "0")}`, { project: name, conversationId: `conversation_former_${index}`, seatEpoch: index + 1, revokedAt: timestamp }, 100_000 + index);
    }
  })();
  members.transaction(() => {
    const space = members.prepare("INSERT INTO workspaces(id, name, name_key, color, created_at, created_by, updated_at) VALUES (?, ?, ?, 'teal', ?, 'fixture-owner', ?)");
    const placed = members.prepare("INSERT INTO workspace_projects(project, workspace_id, added_at, added_by) VALUES (?, ?, ?, 'fixture-owner')");
    for (let index = from; index < to; index += 1) {
      const id = `w_${index.toString(16).padStart(32, "0")}`;
      space.run(id, `Unrelated ${index}`, `unrelated ${index}`, timestamp, timestamp);
      placed.run(`repo-${index.toString(16).padStart(32, "0")}`, id, timestamp);
    }
  })();
  state.close();
  members.close();
}

test("opening one seat reads the same rows however much else the installation holds", async () => {
  const seat = oldSeat();
  const { store, owner, member, headers } = team();
  const { workspace } = createWorkspace(store, owner, { id: `w_${"a".repeat(32)}`, name: "Fixture", projects: [formerProject] });
  store.putWorkspaceMember(workspace.id, member.id, "member", owner.id, timestamp);
  const gated = async (url: string, read: () => Promise<Response>) => {
    expect(teamGate(new NextRequest(`http://localhost${url}`, { headers }), { bearerAuthenticated: false })).toBeNull();
    const response = await read();
    expect(response.status).toBe(200);
    return response.text();
  };
  const open = async () => {
    const found = JSON.parse(await gated("/api/orchestrator/seat", () => identity(project, headers)));
    expect(found.seat.conversationId).toBe(seat.id);
    await gated("/api/conversations/entry", () => lookup({ conversationId: seat.id }, headers));
    await gated("/api/conversations/entry", () => lookup({ conversationId: seat.launch }, headers));
    expect(await gated("/api/logs", () => tails([seat.path], headers))).toContain("Ready.");
    await gated("/api/session", () => session(seat.path, headers));
  };
  // The first open of a process also builds each store's one-time state.
  await open();
  const seen: { statements: number; rows: number }[] = [];
  let held = 0;
  for (const size of [10, 1_000, 20_000]) {
    addUnrelated(held, size);
    held = size;
    const { statements } = await recorder.measure(open);
    const work = statements.filter(statement => ["state.sqlite", "team.sqlite", "registry.sqlite"].includes(statement.database));
    /* The team's own members, one conversation's generations, and the registry
       view's already selected row are the only things read end to end. */
    const walked = work.flatMap(statement => statement.scans.filter(scan => !/^SCAN (members|sqlite_master|r|g VIRTUAL TABLE .*)$/.test(scan)).map(scan => [scan, statement.sql]));
    expect(walked).toEqual([]);
    expect(work.filter(statement => /unrelated|"tasks/.test(statement.args))).toEqual([]);
    seen.push({ statements: work.length, rows: work.reduce((sum, statement) => sum + statement.rows, 0) });
  }
  expect(seen[1]).toEqual(seen[0]!);
  expect(seen[2]).toEqual(seen[0]!);
}, 60_000);

test("a transcript replaced by one of the same size and time is read again", async () => {
  const records = (model: string, question: string) => {
    const asked = ask("toolu_1", question);
    return [seatRecords[0]!, { ...asked, message: { ...asked.message, model } }];
  };
  const seat = oldSeat(transcript("current.jsonl", records("claude-opus-5-6", "Ship it?")));
  hosted(seat.id);
  const read = async () => (await (await lookup({ conversationId: seat.id })).json()).file as FileEntry;
  const board = async () => {
    await catalogPass([seat.path]);
    return boardReading(await read());
  };
  const before = fs.statSync(seat.path);
  for (const reading of [await read(), await board(), await read()]) {
    expect(reading).toMatchObject({ model: "opus-5-6", pendingQuestion: { questions: [{ question: "Ship it?" }] } });
  }
  fs.renameSync(transcript("replacement.jsonl", records("claude-opus-9-9", "Stop it?")), seat.path);
  const after = fs.statSync(seat.path);
  expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);
  for (const reading of [await read(), await board(), await read()]) {
    expect(reading).toMatchObject({ model: "opus-9-9", pendingQuestion: { questions: [{ question: "Stop it?" }] } });
  }
});

test("a cold open reads at most 64 KiB of the head and of the tail, and nothing while the server waits", async () => {
  const seat = oldSeat(transcript("long.jsonl", [user("Run the project"), ...inert(400_000), ...seatRecords]));
  const cold = fileReads(seat.path);
  try {
    expect((await lookup({ conversationId: seat.id })).status).toBe(200);
    expect(cold.read.sync).toBe(0);
    expect(cold.read.async).toBeGreaterThan(0);
    expect(cold.read.async).toBeLessThanOrEqual(2 * 65_536);
  } finally { cold.restore(); }

  await catalogPass([seat.path]);
  const warm = fileReads(seat.path);
  try {
    expect(await (await lookup({ conversationId: seat.id })).json()).toMatchObject({ attention: { complete: true }, file: { model: "opus-5-6", title: "Current seat" } });
    expect(warm.read).toEqual({ async: 0, sync: 0 });
  } finally { warm.restore(); }
});

test("a question beyond the open's own window waits for the catalog, and an older release's row is a miss", async () => {
  // 96 KiB from the end: inside the board's 128 KiB tail and outside the 64 KiB one.
  const seat = oldSeat(transcript("current.jsonl", [...seatRecords, ask("toolu_far"), ...inert(96 * 1_024)]));
  hosted(seat.id);
  const opened = async () => await (await lookup({ conversationId: seat.id })).json() as { attention: { complete: boolean }; file: FileEntry };
  const unresolved = await opened();
  expect(unresolved.attention).toEqual({ complete: false });
  expect(unresolved.file.pendingQuestion ?? null).toBeNull();
  expect(unresolved.file).toMatchObject({ conversationId: seat.id, path: seat.path, title: "Current seat", generation: 1, engine: "claude" });

  const described = async () => {
    await catalogPass([seat.path]);
    const { attention, file } = await opened();
    expect(attention).toEqual({ complete: true });
    expect(file.pendingQuestion).toMatchObject({ kind: "question", toolUseId: "toolu_far" });
    const board = boardReading(file);
    for (const field of ["pendingQuestion", "authoritativeTurn", "model", "launchModel", "effort", "activity", "activityReason", "lastTurn", "ctx"] as const) {
      expect({ [field]: file[field] ?? null }).toEqual({ [field]: board[field] ?? null });
    }
  };
  await described();
  const written = catalogRevision();
  await catalogPass([seat.path]);
  expect(catalogRevision()).toBe(written);

  // A release from before this change takes the inventory over with its own fields.
  catalogRows(db => db.run(`UPDATE state_rows SET value_json = json_set(json_remove(value_json, '$.value.facts', '$.value.binding'), '$.value.summaryVersion', 4)
    WHERE collection = 'project_catalog' AND row_key LIKE 'f:%'`));
  catalogRows(db => db.run("UPDATE state_collections SET revision = revision + 1 WHERE collection = 'project_catalog'"));
  expect((await opened()).attention).toEqual({ complete: false });
  await described();
});

test("a question the operator dismissed stays withheld while its dismissal cannot be read", async () => {
  const seat = oldSeat(transcript("current.jsonl", [...seatRecords, ask("toolu_dismissed")]));
  hosted(seat.id);
  const opened = async () => await (await lookup({ conversationId: seat.id })).json() as { attention: { complete: boolean }; file: FileEntry };
  const target = { kind: "conversation" as const, conversationId: seat.id, reasonId: "question:toolu_dismissed" };
  const asked = await opened();
  expect(asked).toMatchObject({ attention: { complete: true }, file: { pendingQuestion: { toolUseId: "toolu_dismissed" } } });
  expect(asked.file.attentionDismissal ?? null).toBeNull();
  await dismissAttention(target, { kind: "operator" });
  const dismissed = await opened();
  expect(dismissed.attention).toEqual({ complete: true });
  expect(dismissed.file.attentionDismissal).toEqual(boardReading(dismissed.file).attentionDismissal!);

  // The stored dismissals are rewritten by a writer this build cannot read.
  const broken = (value: string) => catalogRows(db => {
    db.run("UPDATE state_collections SET schema_version = ? WHERE collection = 'attention_dismissals'", [value]);
  });
  broken("99");
  const unresolved = await opened();
  expect(unresolved.attention).toEqual({ complete: false });
  expect(unresolved.file).not.toHaveProperty("attentionDismissal");
  broken("1");
  expect((await opened()).file.attentionDismissal).toEqual(dismissed.file.attentionDismissal!);
});
