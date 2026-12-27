import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import { GET as seatGET } from "@/app/api/orchestrator/seat/route";
import { AgentRegistry, normalizeRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { SqliteAgentRegistryStore } from "@/lib/agent/sqliteRegistryStore";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { filesProjectionQueueDiagnostics } from "@/app/api/files/operatorProjection";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { replaceConversationCatalog, type ConversationCatalogEntry } from "@/lib/scanner/conversationCatalog";
import type { Member } from "@/lib/team/contract";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { createWorkspace } from "@/lib/team/workspaces";

import { GET } from "./route";

const project = "repo-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const formerProject = "repo-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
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
  return { id: receipt.conversationId, path: pathname };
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
  const peer = new SqliteAgentRegistryStore(path.join(sandbox, "state", "registry.sqlite"), {
    initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }), normalize: normalizeRegistry,
  });
  peer.mutate(file => {
    const conversation = file.conversations[seat.id]!;
    conversation.generations.at(-1)!.path = renamed;
    conversation.continuityPaths.push(seat.path);
    file.conversationAliases[alias] = seat.id;
  }, false);
  peer.close();
  for (const query of <Record<string, string>[]>[{ conversationId: seat.id }, { conversationId: alias }, { path: seat.path }, { path: renamed }]) {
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

  for (const query of ["", "path=", "path=relative.jsonl", "path=%ff", "path=/x/../y.jsonl", "conversationId=x",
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
});

test("a transcript the registry never recorded opens by its own path", async () => {
  const pathname = transcript("legacy.jsonl", seatRecords);
  const row: ConversationCatalogEntry = { path: pathname, root: "claude-projects", name: "legacy.jsonl", project, title: "Legacy",
    firstPrompt: "Catalog-only text", engine: "claude", kind: "session", fmt: "claude", mtime: 0, size: 0 };
  replaceConversationCatalog([row]);
  const body = await (await lookup({ path: pathname })).text();
  expect(JSON.parse(body)).toMatchObject({ file: { path: pathname, project, title: "Legacy", size: fs.statSync(pathname).size } });
  expect(body).not.toContain("Catalog-only text");
});

test("facts come from the end of a long transcript, and unreadable content leaves only them out", async () => {
  const filler = Array.from({ length: 4_000 }, (_, index) => user(`Earlier message ${index} ${"x".repeat(200)}`));
  const seat = oldSeat(transcript("long.jsonl", [...filler, ...seatRecords]));
  expect(fs.statSync(seat.path).size).toBeGreaterThan(1_000_000);
  const read = await (await lookup({ conversationId: seat.id })).json();
  expect(read).toMatchObject({ attention: { complete: true }, file: { model: "opus-5-6", authoritativeTurn: { state: "terminal" } } });
  expect(read.file).not.toHaveProperty("pid");
  expect(read.file).not.toHaveProperty("pendingQuestion");

  fs.appendFileSync(seat.path, '{"type":"assistant","mess');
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
  expect(await statuses()).toEqual({ codes: [403, 403, 403, 403], leaked: false });
  store.putWorkspaceMember(workspace.id, member.id, "member", owner.id, timestamp);
  expect(await statuses()).toEqual({ codes: [200, 200, 200, 200], leaked: true });
  store.removeWorkspaceMember(workspace.id, member.id);
  expect(await statuses()).toEqual({ codes: [403, 403, 403, 403], leaked: false });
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
