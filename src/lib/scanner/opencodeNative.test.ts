import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import { GET as getConversations } from "@/app/api/conversations/route";
import { GET as getLog, DELETE as deleteLog } from "@/app/api/log/route";
import { POST as getLogs } from "@/app/api/logs/route";
import { GET as getLogStream } from "@/app/api/logs/stream/route";
import { GET as getSession } from "@/app/api/session/route";
import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import { readHistoryChunk, readTailChunk } from "@/lib/logRead";
import { readOpenCodeSession } from "@/lib/session/reader";
import type { Member } from "@/lib/team/contract";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { createWorkspace } from "@/lib/team/workspaces";
import { buildFeed } from "@/components/feed/parse";
import { capabilitiesFor } from "@/components/agentCapabilities";

import { fileCatalogMembership } from "./catalogMembership";
import { conversationCatalogSnapshot, loadConversationCatalogPage, replaceConversationCatalog, type ConversationCatalogPage } from "./conversationCatalog";
import { projectForCwd } from "./describe";
import { discoverFilesWithProjectCatalog, refreshConversationCatalog } from "./discover";
import { openCodePath, openCodeSessionId, readOpenCodeInventory } from "./opencodeNative";
import { discoverOpenCodeSessions } from "./opencodeSessions";
import { pathAllowedWithRoots } from "./roots";
import { completedFileScan, resetFilesRouteCacheForTests, setFileScanRunnerForTests } from "./scanCache";
import { runFileCatalogScan } from "./scanCoordinator";

const fixtureSql = fs.readFileSync(new URL("fixtures/opencode-v2.4.5.sql", import.meta.url), "utf8");
const start = Date.parse("2026-02-01T12:00:00.000Z");
const version = "2.4.5";
let root: string;
let database: string;
let repoA: string;
let repoB: string;
let checkout: string;
let db: Database;
let env: { source: string | undefined; state: string | undefined };
let priorCatalog: ReturnType<typeof conversationCatalogSnapshot>;

function session(id: string, cwd: string, title: string) {
  db.query(`INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated)
    VALUES (?, 'fictional-lab', ?, ?, ?, ?, ?, ?)`).run(id, id, cwd, title, version, start, start + 1000);
}

function message(id: string, sessionId: string, role: string, seq: number, data: unknown) {
  db.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, sessionId, role, seq, start, start, JSON.stringify(data));
}

function part(sessionId: string, id: string, ordinal: number, data: { type: string; text: string }) {
  db.query("INSERT INTO session_part VALUES (?, ?, ?, ?, NULL, ?, ?, ?)").run(sessionId, id, ordinal, data.type, start, start, JSON.stringify(data));
}

function repo(name: string): string {
  const cwd = path.join(root, name);
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(cwd, ".git", "config"), "[core]\nrepositoryformatversion = 0\n");
  return cwd;
}

beforeEach(() => {
  setSystemTime(new Date(start + 2000));
  priorCatalog = conversationCatalogSnapshot();
  env = { source: process.env.OPENCODE_DB, state: process.env.LLV_STATE_DIR };
  root = fs.mkdtempSync(path.join(os.tmpdir(), "open-code-fixture-"));
  database = path.join(root, "synthetic-v2.4.5.db");
  process.env.OPENCODE_DB = database;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  fs.mkdirSync(process.env.LLV_STATE_DIR);
  repoA = repo("Clay Lab");
  repoB = repo("Glaze Lab");
  checkout = path.join(repoA, ".worktrees", "glaze-notes");
  fs.mkdirSync(checkout, { recursive: true });
  db = new Database(database);
  db.exec(fixtureSql);
  db.exec("INSERT INTO project VALUES ('fictional-lab')");
  session("ses_clay", checkout, "Kiln notebook");
  session("ses_glaze", repoB, "Glaze recipes");
  // Identical timestamps and deliberately scrambled inserts exercise native seq/ordinal order.
  message("msg_response", "ses_clay", "assistant", 2, {
    agent: "fictional-clerk", model: { providerID: "fictional", id: "model" }, time: { created: start },
    content: [{ type: "text", text: "Then record the color." }],
  });
  part("ses_clay", "msg_response", 2, { type: "reasoning", text: "Internal scratch." });
  part("ses_clay", "msg_response", 1, { type: "text", text: "Check the temperature." });
  part("ses_clay", "msg_response", 0, { type: "text", text: "Wait for the kiln to cool." });
  part("ses_glaze", "msg_response", 3, { type: "text", text: "Mismatched session part." });
  message("msg_prompt", "ses_clay", "user", 1, { text: "Write a kiln checklist 🏺", time: { created: start } });
  message("msg_foreign", "ses_glaze", "user", 1, { text: "A separate glaze recipe." });
});

afterEach(() => {
  setSystemTime();
  db.close();
  setFileScanRunnerForTests(null);
  resetFilesRouteCacheForTests();
  closeAgentRegistryForTests();
  resetTeamStoreForTests();
  replaceConversationCatalog([...priorCatalog]);
  if (env.source === undefined) delete process.env.OPENCODE_DB;
  else process.env.OPENCODE_DB = env.source;
  if (env.state === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = env.state;
  fs.rmSync(root, { recursive: true, force: true });
});

test("v2.4.5 discovery, canonical grouping and normalized text reach the feed reader", async () => {
  const scan = () => discoverFilesWithProjectCatalog(undefined, undefined, { persist: false, transportConversationCatalog: true });
  const live = await scan();
  const file = live.files.find(entry => entry.title === "Kiln notebook")!;
  expect(file).toMatchObject({
    root: "opencode-sessions", engine: "opencode", project: projectForCwd(repoA), worktree: "glaze-notes", proc: null, pid: null,
  });
  expect(Object.values(capabilitiesFor({ ...file, proc: "running", pid: 123 }, null).controls)
    .every(control => control.state === "hidden")).toBe(true);
  fs.rmdirSync(checkout);
  const deleted = await scan();
  expect(deleted.conversationCatalog?.find(entry => entry.path === file.path)).toMatchObject({ project: file.project, worktree: file.worktree });
  const page = await loadConversationCatalogPage(deleted.conversationCatalog!, { project: file.project });
  expect(page.items.map(entry => entry.path)).toEqual([file.path]);
  const read = readOpenCodeSession(file.path);
  expect(read?.messages.map(({ role, text }) => [role, text])).toEqual([
    ["user", "Write a kiln checklist 🏺"],
    ["assistant", "Wait for the kiln to cool.\nCheck the temperature.\nThen record the color."],
  ]);
  const chunk = await readTailChunk(file.path, 0, undefined, () => true);
  expect(chunk?.data).not.toContain("Mismatched session part");
  const feed = buildFeed(file, chunk!.data.trimEnd().split("\n"), false, "");
  expect(feed.items.filter(item => item.kind === "user" || item.kind === "prose").map(item => item.kind)).toEqual(["user", "prose"]);
});

test("active WAL reads expose committed rows without modifying the source or its sidecars", async () => {
  db.close();
  // A separate process matches OpenCode's ownership of the WAL. SQLite
  // shares one SHM mapping when connections coexist in the same process.
  let acknowledgement = Promise.withResolvers<void>();
  const writer = Bun.spawn([process.execPath, "-e", `
    import { Database } from "bun:sqlite";
    const db = new Database(process.argv[1]);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; PRAGMA cache_size = 8");
    db.query("SELECT id FROM session_v2 LIMIT 1").get();
    process.on("message", sql => {
      db.exec(sql);
      process.send(true);
    });
    process.send(true);
  `, database], { ipc: () => acknowledgement.resolve(), stderr: "inherit" });
  const done = writer.exited.then(code => { throw new Error(`WAL writer exited during fixture work (${code})`); });
  void done.catch(() => {});
  async function write(sql: string) {
    acknowledgement = Promise.withResolvers<void>();
    writer.send(sql);
    await Promise.race([acknowledgement.promise, done]);
  }
  const files = [database, `${database}-wal`, `${database}-shm`];
  const sourceBytes = () => files.map(filename => fs.readFileSync(filename));
  try {
    await Promise.race([acknowledgement.promise, done]);
    const initialBytes = sourceBytes();
    const before = await fileCatalogMembership();
    const file = (await discoverOpenCodeSessions())!.find(entry => entry.description.title === "Kiln notebook")!;
    const first = await readTailChunk(file.path, 0, undefined, () => true);
    expect(first?.data).toContain("Write a kiln checklist");
    expect(sourceBytes()).toEqual(initialBytes);
    await write(`
      BEGIN;
      INSERT INTO session_v2
        SELECT 'ses_new', project_id, slug, directory, path, 'New session', version, time_created, time_updated
        FROM session_v2 WHERE id = 'ses_clay';
      INSERT INTO session_message VALUES ('msg_committed', 'ses_clay', 'user', 3, ${start}, ${start}, '{"text":"After commit."}');
      COMMIT;
    `);
    const committedWalSize = fs.statSync(files[1]!).size;
    await write(`
      BEGIN;
      INSERT INTO session_v2
        SELECT 'ses_pending', project_id, slug, directory, path, 'Pending', version, time_created, time_updated
        FROM session_v2 WHERE id = 'ses_clay';
      INSERT INTO session_message VALUES ('msg_pending', 'ses_clay', 'user', 4, ${start}, ${start}, '{"text":"Still uncommitted."}');
      WITH RECURSIVE seq(n) AS (VALUES(5) UNION ALL SELECT n+1 FROM seq WHERE n<32)
        INSERT INTO session_message SELECT 'msg_spill_' || n, 'ses_clay', 'user', n, ${start}, ${start},
          json_object('text', 'Pending spill ' || hex(zeroblob(8192))) FROM seq;
    `);
    const bytes = sourceBytes();
    expect(bytes[1]!.length).toBeGreaterThan(committedWalSize);
    const after = await fileCatalogMembership();
    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
    const discovered = await discoverOpenCodeSessions();
    expect(discovered?.map(entry => openCodeSessionId(entry.path))).toEqual(["ses_clay", "ses_glaze", "ses_new"]);
    const update = await readTailChunk(file.path, first!.offset, undefined, () => true, first!.revision);
    expect(update).toMatchObject({ reset: true, start: 0 });
    expect(update?.data).toContain("After commit.");
    expect(update?.data).not.toContain("Still uncommitted.");
    expect(update?.data).not.toContain("Pending spill");
    expect(await readHistoryChunk(file.path, first!.offset, undefined, () => true, first!.revision)).toBeNull();
    expect(sourceBytes()).toEqual(bytes);
    await write(`
      ROLLBACK;
      INSERT INTO session_message VALUES ('msg_append', 'ses_clay', 'user', 4, ${start}, ${start}, '{"text":"Another message."}');
    `);
    expect(await fileCatalogMembership()).toBe(after);
  } finally {
    writer.kill();
    await writer.exited;
  }
});

test("missing, unsupported, incomplete and oversized native data stay isolated", async () => {
  const file = (await discoverOpenCodeSessions())!.find(entry => entry.description.title === "Kiln notebook")!;
  expect(readOpenCodeInventory(path.join(root, "missing.db"))?.sessions).toEqual([]);
  using legacy = new Database(path.join(root, "legacy.db"));
  legacy.exec("CREATE TABLE session (id TEXT PRIMARY KEY)");
  expect(readOpenCodeInventory(legacy.filename)?.sessions).toEqual([]);
  legacy.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY)");
  expect(readOpenCodeInventory(legacy.filename)).toBeNull();
  db.exec("INSERT INTO session_message VALUES ('msg_corrupt', 'ses_clay', 'user', 3, 0, 0, '{')");
  message("msg_large", "ses_clay", "user", 4, { text: "x".repeat(200_000) });
  message("msg_empty", "ses_clay", "assistant", 5, { content: [] });
  expect(readOpenCodeSession(file.path)?.messages).toHaveLength(2);
  const fake = openCodePath({ id: "ses_glaze", cwd: checkout }, database, file.description.project);
  expect(readOpenCodeSession(fake)).toBeNull();
  db.query("UPDATE session_v2 SET directory = ? WHERE id = 'ses_clay'").run(repoB);
  expect(readOpenCodeSession(file.path)).toBeNull();
  expect(pathAllowedWithRoots(database, [["claude-projects", root]])).toBe(false);
});

async function conversationPage(query: Record<string, string> = {}): Promise<ConversationCatalogPage> {
  const response = await getConversations(new Request(`http://localhost/api/conversations?${new URLSearchParams(query)}`));
  expect(response.status).toBe(200);
  return response.json();
}

test("warm first pages reconcile native membership while cursor pages keep their ordering", async () => {
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
  await completedFileScan({ revalidate: false });
  const initial = await conversationPage({ limit: "10" });
  expect(initial.items.map(row => row.title).sort()).toEqual(["Glaze recipes", "Kiln notebook"]);
  const first = await conversationPage({ limit: "1" });
  expect(first.items.map(row => row.path)).toEqual([initial.items[0]!.path]);
  expect(first.nextCursor).toBeString();

  session("ses_new", repoA, "A new notebook");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  setSystemTime(new Date(start + 30_000));
  expect((await conversationPage()).items.map(row => row.title).sort())
    .toEqual(["A new notebook", "Glaze recipes", "Kiln notebook"]);

  const last = initial.items[1]!;
  db.query("DELETE FROM session_v2 WHERE id = ?").run(openCodeSessionId(last.path));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  setSystemTime(new Date(start + 60_000));
  expect((await conversationPage()).items.map(row => row.title).sort()).toEqual(["A new notebook", first.items[0]!.title].sort());
  const continued = await conversationPage({ limit: "1", cursor: first.nextCursor! });
  expect(continued.total).toBe(2);
  expect(continued.items.map(row => row.path)).toEqual([last.path]);
});

test("an incomplete native scan retains the completed catalog until deletion is confirmed", async () => {
  await completedFileScan({ revalidate: false });
  const before = conversationCatalogSnapshot();
  expect(before.map(row => row.title).sort()).toEqual(["Glaze recipes", "Kiln notebook"]);
  db.exec("BEGIN IMMEDIATE; DELETE FROM session_v2");
  try {
    expect(await discoverOpenCodeSessions()).toBeNull();
    await refreshConversationCatalog();
    expect(conversationCatalogSnapshot()).toBe(before);
    expect((await conversationPage()).total).toBe(2);
  } finally {
    db.exec("ROLLBACK");
  }

  session("ses_new", repoA, "A new notebook");
  // Interrupt a refresh after its successful membership probe.
  setFileScanRunnerForTests(async (...args) => {
    db.exec("BEGIN IMMEDIATE; DELETE FROM session_v2");
    try { return await runFileCatalogScan(...args); }
    finally { db.exec("ROLLBACK"); }
  });
  expect((await conversationPage()).total).toBe(2);
  expect(conversationCatalogSnapshot()).toBe(before);
  setFileScanRunnerForTests(null);
  setSystemTime(new Date(start + 30_000));
  expect((await conversationPage()).total).toBe(3);

  db.exec("DELETE FROM session_v2");
  setSystemTime(new Date(start + 60_000));
  expect(await discoverOpenCodeSessions()).toEqual([]);
  expect((await conversationPage()).total).toBe(0);
  expect(conversationCatalogSnapshot()).toEqual([]);
});

test("all Viewer read routes enforce the native session's catalog project", async () => {
  const scan = await discoverFilesWithProjectCatalog(undefined, undefined, { persist: false, transportConversationCatalog: true });
  const visible = scan.conversationCatalog!.find(entry => entry.title === "Kiln notebook")!;
  const foreign = scan.conversationCatalog!.find(entry => entry.title === "Glaze recipes")!;
  expect(visible.project).not.toBe(foreign.project);

  const store = teamStore();
  const now = Date.now();
  const person = (id: string, role: Member["role"]): Member => {
    const row: Member = { id, name: id, role, status: "active", color: "teal", telegram: null,
      createdAt: new Date(start).toISOString(), createdBy: "claim", revokedAt: null };
    store.insertMember(row);
    return row;
  };
  const owner = person("m_owner", "owner");
  const member = person("m_reader", "member");
  const { workspace } = createWorkspace(store, owner, { id: `w_${"a".repeat(32)}`, name: "Clay Lab", projects: [visible.project] });
  store.putWorkspaceMember(workspace.id, member.id, "member", owner.id, new Date(start).toISOString());
  const device = { surface: "desktop", browser: "chrome" } as const;
  const cookie = mintSession(store, member.id, "claim", device, now).value;
  const ownerCookie = mintSession(store, owner.id, "claim", device, now).value;
  const request = (url: string, body?: unknown, method = body ? "POST" : "GET", value = cookie) => new NextRequest(`http://localhost${url}`, {
    method,
    headers: { host: "localhost", origin: "http://localhost", cookie: `${MEMBER_COOKIE}=${value}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const reads = (pathname: string) => {
    const query = new URLSearchParams({ path: pathname, project: visible.project });
    const subs = [{ id: "pane", path: pathname, offset: 0 }];
    return [
      getSession(request(`/api/session?${query}`)),
      getLog(request(`/api/log?${query}`)),
      getLog(request(`/api/log?${query}&before=300`)),
      getLogs(request("/api/logs", { reqs: subs })),
      getLogStream(request(`/api/logs/stream?${new URLSearchParams({ subs: JSON.stringify(subs), project: visible.project })}`)),
    ];
  };
  for (const response of await Promise.all(reads(foreign.path))) expect(response.status).toBe(403);
  const [sessionResponse, tail, history, batch, stream] = await Promise.all(reads(visible.path));
  for (const response of [sessionResponse, tail, history, batch, stream]) expect(response?.status).toBe(200);
  expect(await sessionResponse!.text()).toContain("Write a kiln checklist");
  expect(await tail!.text()).toContain("Write a kiln checklist");
  expect(await history!.text()).toContain("Write a kiln checklist");
  expect(await batch!.text()).toContain("Write a kiln checklist");
  const reader = stream!.body!.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("Write a kiln checklist");
  } finally {
    await reader.cancel();
  }
  expect((await deleteLog(request(`/api/log?path=${encodeURIComponent(visible.path)}`, undefined, "DELETE", ownerCookie))).status).toBe(403);
  expect((await getLog(request(`/api/log?path=${encodeURIComponent(database)}`, undefined, "GET", ownerCookie))).status).toBe(403);
  // The catalog still gives this locator its former project. The native row
  // has moved, so a member of that former project can no longer use the locator.
  db.query("UPDATE session_v2 SET directory = ? WHERE id = 'ses_clay'").run(repoB);
  expect((await getSession(request(`/api/session?path=${encodeURIComponent(visible.path)}`))).status).toBe(404);
  expect((await getLog(request(`/api/log?path=${encodeURIComponent(visible.path)}`))).status).toBe(403);
});
