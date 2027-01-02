import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";

import { GET as getConversations } from "@/app/api/conversations/route";
import { GET as getLog, DELETE as deleteLog } from "@/app/api/log/route";
import { POST as deleteProject } from "@/app/api/log/project-delete/route";
import { POST as getLogs } from "@/app/api/logs/route";
import { GET as getLogStream } from "@/app/api/logs/stream/route";
import { GET as getSession } from "@/app/api/session/route";
import { POST as postSnapshot } from "@/app/api/agent/snapshot/route";
import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import { readHistoryChunk, readTailChunk } from "@/lib/logRead";
import { LogTailStreamSession, type LogTailStreamEvent } from "@/lib/logTailStream";
import { projectIdentityFromRepositoryRoot } from "@/lib/projects/identity";
import { readOpenCodeSession } from "@/lib/session/reader";
import type { Member } from "@/lib/team/contract";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { createWorkspace } from "@/lib/team/workspaces";
import { buildFeed } from "@/components/feed/parse";
import { capabilitiesFor } from "@/components/agentCapabilities";
import { deleteProjectFiles, loadProjectConversations } from "@/components/ProjectTrash";
import { resetPresenceForTest, upsertPresence } from "@/lib/view/presenceStore";
import { composeSnapshot } from "@/lib/view/snapshot";

import { fileCatalogMembership } from "./catalogMembership";
import { conversationCatalogSnapshot, loadConversationCatalogPage, replaceConversationCatalog, type ConversationCatalogPage } from "./conversationCatalog";
import { projectForCwd } from "./describe";
import { discoverFilesWithProjectCatalog, refreshConversationCatalog } from "./discover";
import { openCodeDataDirectory, openCodePath, openCodeSessionId, readOpenCodeInventory } from "./opencodeNative";
import { discoverOpenCodeSessions } from "./opencodeSessions";
import { pathAllowedWithRoots } from "./roots";
import { completedFileScan, currentFileScan, resetFilesRouteCacheForTests, setFileScanRunnerForTests } from "./scanCache";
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
let env: Record<"OPENCODE_DB" | "XDG_DATA_HOME" | "LLV_STATE_DIR" | "LLV_CLAUDE_HOME", string | undefined>;
let priorCatalog: ReturnType<typeof conversationCatalogSnapshot>;

function session(id: string, cwd: string, title: string, projectId = "global") {
  db.query(`INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, projectId, id, cwd, title, version, start, start + 1000);
}

const gitProjectId = createHash("sha1").update("git-remote:fictional.example/clay-lab").digest("hex");
const collidingProjectId = gitProjectId.slice(0, 6) + (gitProjectId[6] === "d" ? "e" : "d") + "e".repeat(33);
function deletedNativeCheckout() {
  db.query("INSERT INTO project VALUES (?, ?, 'git')").run(gitProjectId, repoA);
  const native = path.join(openCodeDataDirectory(), "worktree", gitProjectId.slice(0, 6), "kiln-notes");
  db.query("UPDATE session_v2 SET project_id = ?, directory = ? WHERE id = 'ses_clay'").run(gitProjectId, path.join(native, "notes"));
  return native;
}

function message(id: string, sessionId: string, role: string, seq: number, data: unknown) {
  db.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, sessionId, role, seq, start, start, JSON.stringify(data));
}

function part(sessionId: string, id: string, ordinal: number, data: { type: string; text: string }) {
  db.query("INSERT INTO session_part VALUES (?, ?, ?, ?, NULL, ?, ?, ?)").run(sessionId, id, ordinal, data.type, start, start, JSON.stringify(data));
}

function repo(name: string, remoteName: string | null = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")): string {
  const cwd = path.join(root, name);
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
  const origin = remoteName === null ? "" : `[remote "origin"]\nurl = https://fictional.example/${remoteName}.git\n`;
  fs.writeFileSync(path.join(cwd, ".git", "config"), `[core]\nrepositoryformatversion = 0\n${origin}`);
  return cwd;
}

function seedLocalRoot(cwd: string): string {
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
      GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_AUTHOR_DATE: new Date(start).toISOString(), GIT_COMMITTER_DATE: new Date(start).toISOString(),
    },
  }).trim();
  git("init", "--quiet", "--template=", "--initial-branch=main");
  const id = git("commit-tree", git("write-tree"), "-m", "Seed local clay");
  git("update-ref", "refs/heads/main", id);
  return id;
}

function claudeTranscript(id: string): string {
  const directory = path.join(process.env.LLV_CLAUDE_HOME!, "projects", "fictional-lab");
  fs.mkdirSync(directory, { recursive: true });
  const pathname = path.join(directory, `${id}.jsonl`);
  fs.writeFileSync(pathname, JSON.stringify({
    type: "user", cwd: repoA, sessionId: id, timestamp: new Date(start).toISOString(),
    message: { role: "user", content: `Fictional notebook ${id}` },
  }) + "\n");
  const idle = new Date(start - 15 * 60_000);
  fs.utimesSync(pathname, idle, idle);
  return pathname;
}

beforeEach(() => {
  setSystemTime(new Date(start + 2000));
  priorCatalog = conversationCatalogSnapshot();
  env = {
    OPENCODE_DB: process.env.OPENCODE_DB, XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    LLV_STATE_DIR: process.env.LLV_STATE_DIR, LLV_CLAUDE_HOME: process.env.LLV_CLAUDE_HOME,
  };
  root = fs.mkdtempSync(path.join(os.tmpdir(), "open-code-fixture-"));
  database = path.join(root, "synthetic-v2.4.5.db");
  process.env.OPENCODE_DB = database;
  process.env.XDG_DATA_HOME = path.join(root, "data");
  process.env.LLV_STATE_DIR = path.join(root, "state");
  process.env.LLV_CLAUDE_HOME = path.join(root, "claude");
  fs.mkdirSync(process.env.LLV_STATE_DIR);
  repoA = repo("Clay Lab");
  repoB = repo("Glaze Lab");
  checkout = path.join(repoA, ".worktrees", "glaze-notes");
  fs.mkdirSync(checkout, { recursive: true });
  db = new Database(database);
  db.exec(fixtureSql);
  db.query("INSERT INTO project VALUES ('global', ?, NULL)").run(root);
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
  resetPresenceForTest();
  closeAgentRegistryForTests();
  resetTeamStoreForTests();
  replaceConversationCatalog([...priorCatalog]);
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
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
  const read = await readOpenCodeSession(file.path);
  expect(read?.messages.map(({ role, text }) => [role, text])).toEqual([
    ["user", "Write a kiln checklist 🏺"],
    ["assistant", "Wait for the kiln to cool.\nCheck the temperature.\nThen record the color."],
  ]);
  const chunk = await readTailChunk(file.path, 0, undefined, () => true);
  expect(chunk?.data).not.toContain("Mismatched session part");
  const feed = buildFeed(file, chunk!.data.trimEnd().split("\n"), false, "");
  expect(feed.items.filter(item => item.kind === "user" || item.kind === "prose").map(item => item.kind)).toEqual(["user", "prose"]);
});

test("a cold native worktree needs unique Git project evidence", async () => {
  const native = deletedNativeCheckout();
  const describeClay = async () => (await discoverOpenCodeSessions()).entries
    .find(entry => openCodeSessionId(entry.path) === "ses_clay");
  const parent = projectForCwd(repoA)!;
  const grouped = (await describeClay())!;
  expect(grouped.description).toMatchObject({ project: parent, worktree: "kiln-notes", projectRoot: repoA });
  expect((await readOpenCodeSession(grouped.path))?.messages).toHaveLength(2);

  db.query("INSERT INTO project VALUES (?, ?, 'git')").run(collidingProjectId, repoB);
  expect(await describeClay()).toBeUndefined();
  expect(await readOpenCodeSession(grouped.path)).toBeNull();
  db.query("DELETE FROM project WHERE worktree = ?").run(repoB);
  expect((await describeClay())?.path).toBe(grouped.path);
  expect((await readOpenCodeSession(grouped.path))?.messages).toHaveLength(2);

  const foreign = repo(path.relative(root, native));
  const replacement = openCodePath({ id: "ses_clay", cwd: path.join(native, "notes") }, database, projectForCwd(foreign)!);
  expect(await describeClay()).toBeUndefined();
  expect(await readOpenCodeSession(grouped.path)).toBeNull();
  expect(await readOpenCodeSession(replacement)).toBeNull();
  fs.rmSync(native, { recursive: true });
  expect((await describeClay())?.path).toBe(grouped.path);
  expect((await readOpenCodeSession(grouped.path))?.messages).toHaveLength(2);
  db.query("UPDATE project SET worktree = ? WHERE id = ?").run(path.join(repoA, "unverified-subdirectory"), gitProjectId);
  expect((await describeClay())?.description.project).toStartWith("dir-");
  expect(await readOpenCodeSession(grouped.path)).toBeNull();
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
    const file = (await discoverOpenCodeSessions()).entries.find(entry => entry.description.title === "Kiln notebook")!;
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
    expect(discovered.entries.map(entry => openCodeSessionId(entry.path))).toEqual(["ses_clay", "ses_glaze", "ses_new"]);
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
  const file = (await discoverOpenCodeSessions()).entries.find(entry => entry.description.title === "Kiln notebook")!;
  expect(readOpenCodeInventory(path.join(root, "missing.db"))?.sessions).toEqual([]);
  using legacy = new Database(path.join(root, "legacy.db"));
  legacy.exec("CREATE TABLE session (id TEXT PRIMARY KEY)");
  expect(readOpenCodeInventory(legacy.filename)?.sessions).toEqual([]);
  legacy.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY)");
  expect(readOpenCodeInventory(legacy.filename)).toBeNull();
  db.exec("INSERT INTO session_message VALUES ('msg_corrupt', 'ses_clay', 'user', 3, 0, 0, '{')");
  message("msg_large", "ses_clay", "user", 4, { text: "x".repeat(200_000) });
  message("msg_empty", "ses_clay", "assistant", 5, { content: [] });
  expect((await readOpenCodeSession(file.path))?.messages).toHaveLength(2);
  const fake = openCodePath({ id: "ses_glaze", cwd: checkout }, database, file.description.project);
  expect(await readOpenCodeSession(fake)).toBeNull();
  db.query("UPDATE session_v2 SET directory = ? WHERE id = 'ses_clay'").run(repoB);
  expect(await readOpenCodeSession(file.path)).toBeNull();
  expect(pathAllowedWithRoots(database, [["claude-projects", root]])).toBe(false);
});

test("oversized messages and parts leave ordinary rows readable within a source I/O bound", () => {
  message("msg_ordinary", "ses_clay", "user", 3, { text: "Keep this note." });
  message("msg_extra", "ses_clay", "assistant", 4, { content: [] });
  part("ses_clay", "msg_extra", 0, { type: "text", text: "Keep this part." });
  part("ses_clay", "msg_extra", 2, { type: "text", text: "Keep the last part." });
  message("msg_last", "ses_clay", "user", 6, { text: "Keep the last note." });
  db.close();

  const reader = fileURLToPath(new URL("opencodeNative.ts", import.meta.url));
  const measure = () => {
    const proc = Bun.spawnSync([process.execPath, "-e", `
      import fs from "node:fs";
      const { readOpenCodeNativeSession } = await import(process.argv[1]);
      const rchar = () => fs.existsSync("/proc/self/io")
        ? Number(/^rchar:\\s+(\\d+)/m.exec(fs.readFileSync("/proc/self/io", "utf8"))?.[1])
        : null;
      const before = rchar();
      const result = readOpenCodeNativeSession(process.argv[2], "ses_clay", () => true);
      const after = rchar();
      console.log(JSON.stringify({ data: result?.value?.toString(), bytes: before === null ? null : after - before }));
    `, reader, database]);
    expect(proc.stderr.toString()).toBe("");
    expect(proc.exitCode).toBe(0);
    return JSON.parse(proc.stdout.toString()) as { data: string; bytes: number | null };
  };
  const ordinary = measure();
  db = new Database(database);
  const oversized = "🏺".repeat(262_144);
  // Each rejected value spans 1 MiB of overflow pages, with ordinary
  // messages and parts on either side.
  message("msg_oversized", "ses_clay", "user", 5, { text: oversized });
  part("ses_clay", "msg_extra", 1, { type: "text", text: oversized });
  db.close();

  const mixed = measure();
  expect(ordinary.data).toContain("Keep this note.");
  expect(ordinary.data).toContain("Keep this part.");
  expect(mixed.data).toBe(ordinary.data);
  if (process.platform === "linux") {
    expect(mixed.bytes).toBeNumber();
    expect(mixed.bytes!).toBeLessThan(128 * 1024);
    expect(mixed.bytes! - ordinary.bytes!).toBeLessThan(64 * 1024);
  }
});

test("inventory and feed metadata reads skip overflow pages for oversized titles and directories", () => {
  session("ses_oversized_directory", repoA, "A path to discard");
  session("ses_oversized_title", repoA, "A title to discard");
  db.close();
  const nativeReader = fileURLToPath(new URL("opencodeNative.ts", import.meta.url));
  const measure = () => {
    const child = Bun.spawnSync([process.execPath, "-e", `
      import fs from "node:fs";
      const { readOpenCodeInventory, readOpenCodeNativeSession } = await import(process.argv[1]);
      const rchar = () => process.platform === "linux"
        ? Number(/^rchar:\\s+(\\d+)/m.exec(fs.readFileSync("/proc/self/io", "utf8"))?.[1])
        : null;
      const filename = process.argv[2];
      const before = rchar();
      const inventory = readOpenCodeInventory(filename);
      const split = rchar();
      const feed = readOpenCodeNativeSession(filename, "ses_clay", () => true);
      const title = readOpenCodeNativeSession(filename, "ses_oversized_title", () => true);
      const directory = readOpenCodeNativeSession(filename, "ses_oversized_directory", () => true);
      const after = rchar();
      console.log(JSON.stringify({
        sessions: inventory?.sessions.map(({ id, title }) => [id, title]),
        data: feed?.value?.toString(),
        oversized: [title?.value?.length ?? null, directory?.value?.length ?? null],
        inventoryBytes: before === null ? null : split - before,
        feedBytes: split === null ? null : after - split,
      }));
    `, nativeReader, database]);
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    return JSON.parse(child.stdout.toString()) as {
      sessions: string[][]; data: string; oversized: (number | null)[]; inventoryBytes: number | null; feedBytes: number | null;
    };
  };
  const ordinary = measure();
  db = new Database(database);
  const large = "🏺".repeat(262_144);
  db.query("UPDATE session_v2 SET title = ? WHERE id = 'ses_oversized_title'").run(large);
  db.query("UPDATE session_v2 SET directory = ? WHERE id = 'ses_oversized_directory'").run(path.sep + large);
  db.close();
  const mixed = measure();
  expect(ordinary.sessions).toEqual([
    ["ses_clay", "Kiln notebook"], ["ses_glaze", "Glaze recipes"],
    ["ses_oversized_directory", "A path to discard"], ["ses_oversized_title", "A title to discard"],
  ]);
  expect(mixed.sessions).toEqual(ordinary.sessions.slice(0, 2));
  expect(ordinary.oversized).toEqual([0, 0]);
  expect(mixed.oversized).toEqual([null, null]);
  expect(ordinary.data).toContain("Write a kiln checklist");
  expect(mixed.data).toBe(ordinary.data);
  if (process.platform === "linux") {
    for (const key of ["inventoryBytes", "feedBytes"] as const) {
      expect(mixed[key]).toBeNumber();
      expect(mixed[key]!).toBeLessThan(128 * 1024);
      expect(mixed[key]! - ordinary[key]!).toBeLessThan(64 * 1024);
    }
  }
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

test("a cold mixed catalog publishes file membership beside an unsupported native database", async () => {
  const file = claudeTranscript("first");
  const unsupported = path.join(root, "unrelated.db");
  using other = new Database(unsupported);
  other.exec("CREATE TABLE unrelated (id TEXT)");
  process.env.OPENCODE_DB = unsupported;
  expect((await conversationPage()).items.map(row => row.path)).toEqual([file]);
});

test("a warm mixed catalog keeps native rows while files change and drops confirmed deletions", async () => {
  deletedNativeCheckout();
  const firstFile = claudeTranscript("first");
  await completedFileScan({ revalidate: false });
  const before = (await conversationPage()).items.map(row => row.path).sort();
  expect(before).toHaveLength(3);
  expect(before).toContain(firstFile);
  db.exec("BEGIN IMMEDIATE; DELETE FROM session_v2");
  try {
    const secondFile = claudeTranscript("second");
    const expected = [...before, secondFile].sort();
    expect((await discoverOpenCodeSessions()).membership).toBeNull();
    // Exercise the actual worker entry point with empty process memory. It
    // restores only the native rows previously saved in the project catalog.
    const worker = Bun.spawnSync([process.execPath, fileURLToPath(new URL("../fileScanner.worker.ts", import.meta.url))], {
      stdin: Buffer.from(JSON.stringify({ type: "scan", options: { persist: false, persistIndex: true } })),
    });
    const complete = worker.stdout.toString().trim().split("\n").map(line => JSON.parse(line))
      .find(frame => frame.type === "complete");
    expect(worker.exitCode).toBe(0);
    expect(complete?.snapshot).toMatchObject({ complete: true, openCodeMembership: null });
    expect(complete.snapshot.conversationCatalog.map((row: { path: string }) => row.path).sort()).toEqual(expected);
    expect((await conversationPage()).items.map(row => row.path).sort()).toEqual(expected);
    await refreshConversationCatalog();
    expect(conversationCatalogSnapshot().map(row => row.path).sort()).toEqual(expected);
  } finally {
    db.exec("ROLLBACK");
  }

  session("ses_new", repoA, "A new notebook");
  // Interrupt a refresh after its successful membership probe.
  let attempts = 0;
  setFileScanRunnerForTests(async (...args) => {
    if (attempts++ > 0) return runFileCatalogScan(...args);
    db.exec("BEGIN IMMEDIATE; DELETE FROM session_v2");
    try { return await runFileCatalogScan(...args); }
    finally {
      db.exec("ROLLBACK");
      setSystemTime(new Date(start + 41_000));
    }
  });
  setSystemTime(new Date(start + 30_000));
  expect((await conversationPage()).total).toBe(5);
  expect(attempts).toBe(2);
  setFileScanRunnerForTests(null);

  db.exec("DELETE FROM session_v2");
  setSystemTime(new Date(start + 60_000));
  expect(await discoverOpenCodeSessions()).toEqual({ entries: [], membership: "" });
  expect((await conversationPage()).items.map(row => row.engine)).toEqual(["claude", "claude"]);
});

test("an open native feed emits an empty recovery chunk after rollback", async () => {
  const { entries } = await discoverOpenCodeSessions();
  const pathname = entries.find(entry => entry.description.title === "Kiln notebook")!.path;
  let next = Promise.withResolvers<LogTailStreamEvent>();
  const stream = new LogTailStreamSession([{ id: "pane", path: pathname, offset: 0 }], {
    readTailChunk: (target, offset, budget, _allowed, revision) => readTailChunk(target, offset, budget, () => true, revision),
    onEvent: event => next.resolve(event),
    restatMs: 15,
  });
  const readEvent = () => {
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => timeout.reject(new Error("native stream did not emit a chunk")), 1_000);
    return Promise.race([next.promise, timeout.promise]).finally(() => clearTimeout(timer));
  };
  try {
    stream.start();
    const initial = (await readEvent()).chunk;
    if ("error" in initial) throw new Error(initial.error);
    expect(initial.data).toContain("Write a kiln checklist");

    next = Promise.withResolvers<LogTailStreamEvent>();
    db.exec("BEGIN IMMEDIATE; DELETE FROM session_message");
    expect(await readEvent()).toEqual({ id: "pane", chunk: { error: "path not allowed" } });

    next = Promise.withResolvers<LogTailStreamEvent>();
    db.exec("ROLLBACK");
    const recovered = await readEvent();
    expect(recovered).toEqual({
      id: "pane",
      chunk: { data: "", start: initial.offset, offset: initial.offset, size: initial.size, revision: initial.revision },
    });
  } finally {
    stream.close();
    if (db.inTransaction) db.exec("ROLLBACK");
  }
});

test("project delete submits and removes only the ordinary transcript in a mixed project", async () => {
  const { createManualProject, projectCurationSnapshot } = await import("@/lib/projects/curation");
  const created = createManualProject("Clay", repoA);
  if (!created.ok) throw new Error(created.code);
  const file = claudeTranscript("deletable");
  // Exercise companion cleanup with the database in the companion.
  const companion = file.slice(0, -".jsonl".length);
  fs.mkdirSync(companion);
  const originalDatabase = database;
  database = path.join(companion, "opencode.db");
  db.close();
  fs.renameSync(originalDatabase, database);
  process.env.OPENCODE_DB = database;
  const page = await conversationPage({ project: projectForCwd(repoA)! });
  const native = page.items.find(row => row.engine === "opencode")!;
  const project = native.project;
  expect(page.items.map(row => row.path).sort()).toEqual([file, native.path].sort());
  const bytes = fs.readFileSync(database);
  const submit = (paths: string[]) => deleteProject(new NextRequest("http://localhost/api/log/project-delete", {
    method: "POST",
    headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" },
    body: JSON.stringify({ project, paths }),
  }));
  expect((await submit([file, native.path])).status).toBe(409);
  expect((await submit([file, database])).status).toBe(409);
  expect(fs.existsSync(file)).toBe(true);

  const fetcher = (pathname: string, init?: RequestInit) => {
    const url = new URL(pathname, "http://localhost");
    if (init?.method !== "POST") return getConversations(new Request(url));
    const headers = new Headers(init.headers);
    headers.set("host", "localhost");
    headers.set("origin", "http://localhost");
    return deleteProject(new NextRequest(url, { ...init, headers, signal: init.signal ?? undefined }));
  };
  const proposal = await loadProjectConversations(project, fetcher);
  expect(proposal).toEqual({ revision: expect.any(String), paths: [file], retained: [native.path] });
  expect(projectCurationSnapshot().manualProjects).toContainEqual(created.entry);
  expect(await deleteProjectFiles(project, proposal, fetcher)).toEqual({ ok: true });
  expect(projectCurationSnapshot().manualProjects).not.toContainEqual(created.entry);
  expect(fs.statSync(repoA).isDirectory()).toBe(true);
  expect(fs.existsSync(file)).toBe(false);
  expect(fs.readFileSync(database)).toEqual(bytes);
  expect((await conversationPage({ project })).items.map(row => row.path)).toEqual([native.path]);
});

function workspaceRequests(project: string, fixtureKey = "a".repeat(32)) {
  const store = teamStore();
  const now = Date.now();
  const person = (id: string, role: Member["role"]): Member => {
    const row: Member = { id, name: id, role, status: "active", color: "teal", telegram: null,
      createdAt: new Date(start).toISOString(), createdBy: "claim", revokedAt: null };
    store.insertMember(row);
    return row;
  };
  const owner = person(`m_owner_${fixtureKey}`, "owner");
  const member = person(`m_reader_${fixtureKey}`, "member");
  const name = fixtureKey === "a".repeat(32) ? "Fixture Lab" : `Fixture Lab ${fixtureKey.slice(-6)}`;
  const { workspace } = createWorkspace(store, owner, { id: `w_${fixtureKey}`, name, projects: [project] });
  store.putWorkspaceMember(workspace.id, member.id, "member", owner.id, new Date(start).toISOString());
  const device = { surface: "desktop", browser: "chrome" } as const;
  const cookie = mintSession(store, member.id, "claim", device, now).value;
  const ownerCookie = mintSession(store, owner.id, "claim", device, now).value;
  const request = (url: string, body?: object, method = body ? "POST" : "GET", value = cookie) => new NextRequest(`http://localhost${url}`, {
    method,
    headers: { host: "localhost", origin: "http://localhost", cookie: `${MEMBER_COOKIE}=${value}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { request, ownerCookie };
}

test.each([
  ["a deleted checkout gets a different origin", "checkout", "replacement-clay", false],
  ["a deleted checkout gets a repository without origin", "checkout", null, false],
  ["a deleted checkout's recorded parent gets a repository without origin", "parent", null, false],
  ["a main checkout gets a repository without origin", "main", null, false],
  ["native IDs collide and a replacement occupies the deleted checkout", "checkout", "replacement-clay", true],
] as const)("withholds OpenCode history and both locators when %s", async (_scenario, replaced, origin, collision) => {
  const native = deletedNativeCheckout();
  const mainCheckout = replaced === "main";
  const cwd = mainCheckout ? repoA : path.join(native, "notes");
  if (mainCheckout) db.query("UPDATE session_v2 SET directory = ? WHERE id = 'ses_clay'").run(cwd);
  const original = (await completedFileScan({ revalidate: false })).snapshot.files.find(file => file.title === "Kiln notebook")!;
  expect(original.project).toBe(projectForCwd(repoA)!);
  expect(original.worktree).toBe(mainCheckout ? undefined : "kiln-notes");
  const focus = (project: string, pathname: string, sequence: number) => upsertPresence({
    schemaVersion: 1, viewSessionId: "reuse-view", deviceId: "reuse-desktop",
    device: { kind: "desktop", browser: "chrome" }, visibility: "visible", sequence, inputSequence: sequence,
    project, mode: "scheme", viewport: { width: 100, height: 100, dpr: 1 }, camera: null,
    focusedPath: pathname, selectedPaths: [], visiblePaths: [pathname],
    board: { renderedRevision: null, durableRevision: null, sync: "unavailable" },
  });
  focus(original.project, original.path, 1);
  const before = await postSnapshot(new NextRequest("http://localhost/api/agent/snapshot", {
    method: "POST", headers: { host: "localhost" }, body: JSON.stringify({ schemaVersion: 1 }),
  }));
  expect(before.status).toBe(200);
  expect(await before.text()).toContain("Write a kiln checklist");

  const target = replaced === "checkout" ? native : repoA;
  fs.rmSync(target, { recursive: true, force: true });
  const replacement = repo(path.relative(root, target), origin);
  if (origin === null) expect(seedLocalRoot(replacement)).not.toBe(gitProjectId);
  if (collision) db.query("INSERT INTO project VALUES (?, ?, 'git')").run(collidingProjectId, repoB);
  const project = projectIdentityFromRepositoryRoot(replacement)!.project;
  expect(project).not.toBe(original.project);
  const replacementPath = openCodePath({ id: "ses_clay", cwd }, database, project);
  const warmLocatorHasHistory = (await readOpenCodeSession(original.path)) !== null;
  const { request, ownerCookie } = workspaceRequests(project);
  const scan = await currentFileScan({ fresh: true });
  const paths = [original.path, replacementPath];
  const reads = [];
  for (const [index, pathname] of paths.entries()) {
    const query = new URLSearchParams({ path: pathname, project });
    const session = await getSession(request(`/api/session?${query}`));
    const log = await getLog(request(`/api/log?${query}`));
    // The focused snapshot endpoint is owner-only. Exercise each locator
    // against a view focused on the replacement project.
    focus(project, pathname, index + 2);
    const focused = await postSnapshot(request("/api/agent/snapshot", { schemaVersion: 1 }, "POST", ownerCookie));
    const payload = await focused.json();
    reads.push({
      session: session.status,
      sessionHasHistory: (await session.text()).includes("Write a kiln checklist"),
      log: log.status,
      logHasHistory: (await log.text()).includes("Write a kiln checklist"),
      snapshot: focused.status,
      returnedPaths: payload.scope?.returnedPaths,
      snapshotHasHistory: JSON.stringify(payload).includes("Write a kiln checklist"),
    });
  }
  const refused = {
    session: 403, sessionHasHistory: false, log: 403, logHasHistory: false,
    snapshot: 200, returnedPaths: [], snapshotHasHistory: false,
  };
  expect({
    warmLocatorHasHistory,
    fileRows: scan.snapshot.files.filter(file => openCodeSessionId(file.path) === "ses_clay").map(file => file.project),
    catalogRows: conversationCatalogSnapshot().filter(row => openCodeSessionId(row.path) === "ses_clay").map(row => row.project),
    reads,
  }).toEqual({ warmLocatorHasHistory: false, fileRows: [], catalogRows: [], reads: [refused, refused] });
});

test.each(["cached ID", "root commit"] as const)("keeps OpenCode history in an origin-less repository with its matching %s", async (source) => {
  const local = repo("Local Clay", null);
  const rootCommit = seedLocalRoot(local);
  const id = source === "cached ID" ? gitProjectId : rootCommit;
  if (source === "cached ID") {
    fs.writeFileSync(path.join(local, ".git", "opencode"), `${id}\n`);
  }
  db.query("INSERT INTO project VALUES (?, ?, 'git')").run(id, local);
  db.query("UPDATE session_v2 SET project_id = ?, directory = ? WHERE id = 'ses_clay'").run(id, local);
  const original = (await discoverOpenCodeSessions()).entries.find(entry => openCodeSessionId(entry.path) === "ses_clay");
  expect(original?.description.project).toBe(projectForCwd(local)!);
  expect((await readOpenCodeSession(original!.path))?.messages).toHaveLength(2);
});

test("native Git attribution rejects reused sibling worktree paths and plain directories on every reader", async () => {
  deletedNativeCheckout();
  const sibling = path.join(root, "kiln-sibling");
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, ".git"), `gitdir: ${path.join(repoA, ".git", "worktrees", "kiln-sibling")}\n`);
  db.query("UPDATE session_v2 SET directory = ? WHERE id = 'ses_clay'").run(sibling);

  const live = await discoverOpenCodeSessions();
  const original = live.entries.find(entry => openCodeSessionId(entry.path) === "ses_clay")!;
  expect(original.description).toMatchObject({ project: projectForCwd(repoA), worktree: "kiln-sibling" });
  expect((await readOpenCodeSession(original.path))?.messages).toHaveLength(2);

  const focus = (project: string, pathname: string, sequence: number) => upsertPresence({
    schemaVersion: 1, viewSessionId: "sibling-reuse-view", deviceId: "sibling-reuse-desktop",
    device: { kind: "desktop", browser: "chrome" }, visibility: "visible", sequence, inputSequence: sequence,
    project, mode: "scheme", viewport: { width: 100, height: 100, dpr: 1 }, camera: null,
    focusedPath: pathname, selectedPaths: [], visiblePaths: [pathname],
    board: { renderedRevision: null, durableRevision: null, sync: "unavailable" },
  });
  const assertUnavailable = async (project: string, locators: string[], fixtureKey: string) => {
    const scan = await currentFileScan({ fresh: true });
    const { request, ownerCookie } = workspaceRequests(project, fixtureKey);
    const reads = [];
    for (const [index, pathname] of locators.entries()) {
      const query = new URLSearchParams({ path: pathname, project });
      const sessionResponse = await getSession(request(`/api/session?${query}`));
      const logResponse = await getLog(request(`/api/log?${query}`));
      focus(project, pathname, index + 1);
      const snapshot = await postSnapshot(request("/api/agent/snapshot", { schemaVersion: 1 }, "POST", ownerCookie));
      const payload = await snapshot.json();
      reads.push({
        session: sessionResponse.status,
        sessionHasHistory: (await sessionResponse.text()).includes("Write a kiln checklist"),
        log: logResponse.status,
        logHasHistory: (await logResponse.text()).includes("Write a kiln checklist"),
        snapshot: snapshot.status,
        returnedPaths: payload.scope?.returnedPaths,
        snapshotHasHistory: JSON.stringify(payload).includes("Write a kiln checklist"),
      });
    }
    const refused = {
      session: 403, sessionHasHistory: false, log: 403, logHasHistory: false,
      snapshot: 200, returnedPaths: [], snapshotHasHistory: false,
    };
    expect({
      fileRows: scan.snapshot.files.filter(file => openCodeSessionId(file.path) === "ses_clay").map(file => file.project),
      catalogRows: conversationCatalogSnapshot().filter(row => openCodeSessionId(row.path) === "ses_clay").map(row => row.project),
      reads,
    }).toEqual({ fileRows: [], catalogRows: [], reads: locators.map(() => refused) });
  };

  fs.rmSync(sibling, { recursive: true });
  const replacement = repo("kiln-sibling");
  const replacementProject = projectForCwd(replacement)!;
  expect(replacementProject).not.toBe(original.description.project);
  const replacementLocator = openCodePath({ id: "ses_clay", cwd: sibling }, database, replacementProject);
  await assertUnavailable(replacementProject, [original.path, replacementLocator], "b".repeat(32));

  fs.rmSync(sibling, { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });
  const directoryProject = projectForCwd(sibling)!;
  expect(directoryProject).not.toBe(original.description.project);
  const directoryLocator = openCodePath({ id: "ses_clay", cwd: sibling }, database, directoryProject);
  await assertUnavailable(directoryProject, [original.path, directoryLocator], "c".repeat(32));
});

test("OpenCode sessions in a second clone and its linked worktree keep the shared repository project", async () => {
  deletedNativeCheckout();
  const clone = repo("Clay Lab clone", "clay-lab");
  db.query("UPDATE session_v2 SET directory = ? WHERE id = 'ses_clay'").run(clone);

  const describeClay = async () => (await discoverOpenCodeSessions()).entries
    .find(entry => openCodeSessionId(entry.path) === "ses_clay");
  const parent = projectForCwd(repoA)!;
  const cloned = (await describeClay())!;
  expect(cloned.description).toMatchObject({ project: parent, projectRoot: clone });
  expect((await readOpenCodeSession(cloned.path))?.messages).toHaveLength(2);

  const sibling = path.join(root, "clay-linked-worktree");
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, ".git"), `gitdir: ${path.join(clone, ".git", "worktrees", "clay-linked-worktree")}\n`);
  db.query("UPDATE session_v2 SET directory = ? WHERE id = 'ses_clay'").run(sibling);
  const linked = (await describeClay())!;
  expect(linked.description).toMatchObject({ project: parent, worktree: "clay-linked-worktree" });
  expect((await readOpenCodeSession(linked.path))?.messages).toHaveLength(2);
});

test("all Viewer read routes enforce the native session's catalog project", async () => {
  deletedNativeCheckout();
  session("ses_main", repoA, "Main kiln log", gitProjectId);
  const scan = await discoverFilesWithProjectCatalog(undefined, undefined, { persist: false, transportConversationCatalog: true });
  const visible = scan.conversationCatalog!.find(entry => entry.title === "Kiln notebook")!;
  const foreign = scan.conversationCatalog!.find(entry => entry.title === "Glaze recipes")!;
  const main = scan.conversationCatalog!.find(entry => entry.title === "Main kiln log")!;
  expect(visible.project).not.toBe(foreign.project);
  expect(visible).toMatchObject({ project: main.project, worktree: "kiln-notes" });
  const page = await conversationPage({ project: main.project });
  expect(page.items.map(entry => entry.path).sort()).toEqual([visible.path, main.path].sort());

  const { request, ownerCookie } = workspaceRequests(visible.project);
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

test("focused OpenCode snapshot uses the scoped locator, redaction and text budget", async () => {
  deletedNativeCheckout();
  const privateValue = "fictional" + "-unpublished-cookie";
  message("msg_followup", "ses_clay", "user", 3, { text: "Cookie: " + privateValue });
  const scan = await completedFileScan({ revalidate: false });
  const file = scan.snapshot.files.find(entry => entry.title === "Kiln notebook")!;
  const foreign = scan.snapshot.files.find(entry => entry.title === "Glaze recipes")!;
  upsertPresence({
    schemaVersion: 1, viewSessionId: "kiln-view", deviceId: "kiln-desktop",
    device: { kind: "desktop", browser: "chrome" }, visibility: "visible", sequence: 1, inputSequence: 1,
    project: file.project, mode: "scheme", viewport: { width: 100, height: 100, dpr: 1 }, camera: null,
    focusedPath: file.path, selectedPaths: [], visiblePaths: [file.path],
    board: { renderedRevision: null, durableRevision: null, sync: "unavailable" },
  });
  const snapshot = (body: object = {}) => postSnapshot(new NextRequest("http://localhost/api/agent/snapshot", {
    method: "POST", headers: { host: "localhost" }, body: JSON.stringify({ schemaVersion: 1, ...body }),
  }));
  const response = await snapshot();
  expect(response.status).toBe(200);
  const payload = await response.json();
  expect(payload.scope).toMatchObject({ returnedPaths: [file.path], omittedCount: 0, truncated: false });
  expect(payload.conversations).toHaveLength(1);
  expect(payload.conversations[0]).toMatchObject({
    project: file.project, title: "Kiln notebook", engine: "opencode",
    text: {
      truncated: false,
      messages: [
        { role: "user", at: new Date(start).toISOString(), text: "Write a kiln checklist 🏺" },
        { role: "assistant", at: new Date(start).toISOString(), text: "Wait for the kiln to cool. Check the temperature. Then record the color." },
        { role: "user", at: new Date(start).toISOString(), text: "Cookie: [redacted]" },
      ],
    },
  });
  expect(payload.conversations[0].text.scannedBytes).toBeGreaterThan(0);
  expect(JSON.stringify(payload)).not.toContain(privateValue);
  const bounded = await (await snapshot({ text: { lastMessages: 1, maxCharsPerConversation: 12 } })).json();
  expect(bounded.conversations[0].text).toMatchObject({ messages: [{ role: "user", text: "Cookie: [red" }], truncated: true });
  expect((await snapshot({ scope: { kind: "paths", paths: [foreign.path] } })).status).toBe(422);

  db.query("UPDATE session_v2 SET directory = ? WHERE id = 'ses_clay'").run(repoB);
  const stale = await composeSnapshot({ request: { schemaVersion: 1 }, files: [file], scannerDurationMs: 0 });
  expect(stale.conversations[0]?.text).toEqual({ messages: [], truncated: true, scannedBytes: 0, error: "unavailable" });
  expect((await (await snapshot()).json()).scope).toMatchObject({ returnedPaths: [], omittedCount: 1, truncated: true });
});

test("a workspace member can remove their empty registration and cannot remove another", async () => {
  const { createManualProject, projectCurationSnapshot } = await import("@/lib/projects/curation");
  const inside = createManualProject("Inside", path.join(root, "inside"), new Set(), { createMissingRoot: true });
  const outside = createManualProject("Outside", path.join(root, "outside"), new Set(), { createMissingRoot: true });
  if (!inside.ok || !outside.ok) throw new Error("creation failed");
  const { request } = workspaceRequests(inside.entry.project);
  const remove = async (project: string) => {
    const { revision } = await (await getConversations(request("/api/conversations?deletion=1&project=" + project))).json();
    return deleteProject(request("/api/log/project-delete", { project, paths: [], revision }));
  };
  expect((await remove(outside.entry.project)).status).toBe(403);
  expect((await remove(inside.entry.project)).status).toBe(200);
  expect(projectCurationSnapshot().manualProjects).toEqual([outside.entry]);
});

test("a registered OpenCode project retains its native conversation and refuses stale membership", async () => {
  const { createManualProject, projectCurationSnapshot } = await import("@/lib/projects/curation");
  const created = createManualProject("Clay", repoA);
  if (!created.ok) throw new Error(created.code);
  const { project } = created.entry;
  const native = (await conversationPage({ project })).items.find(row => row.engine === "opencode")!;
  const { revision } = await (await getConversations(new Request("http://localhost/api/conversations?deletion=1&project=" + project))).json();
  const post = (retained: string[]) => deleteProject(new NextRequest("http://localhost/api/log/project-delete", {
    method: "POST", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" },
    body: JSON.stringify({ project, revision, paths: [], retained }),
  }));
  expect((await post([])).status).toBe(409);
  expect(projectCurationSnapshot().manualProjects).toContainEqual(created.entry);
  expect((await post([native.path])).status).toBe(200);
  expect(projectCurationSnapshot().manualProjects).not.toContainEqual(created.entry);
  expect((await conversationPage({ project })).items.map(row => row.path)).toEqual([native.path]);
});
