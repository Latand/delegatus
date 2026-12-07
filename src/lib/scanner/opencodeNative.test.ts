import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import { GET as getLog, DELETE as deleteLog } from "@/app/api/log/route";
import { POST as getLogs } from "@/app/api/logs/route";
import { GET as getLogStream } from "@/app/api/logs/stream/route";
import { GET as getSession } from "@/app/api/session/route";
import { readHistoryChunk, readTailChunk } from "@/lib/logRead";
import { readOpenCodeSession } from "@/lib/session/reader";
import type { Member } from "@/lib/team/contract";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { createWorkspace } from "@/lib/team/workspaces";
import { buildFeed } from "@/components/feed/parse";
import { capabilitiesFor } from "@/components/agentCapabilities";

import { conversationCatalogSnapshot, loadConversationCatalogPage, replaceConversationCatalog } from "./conversationCatalog";
import { projectForCwd } from "./describe";
import { discoverFilesWithProjectCatalog } from "./discover";
import { listOpenCodeSessions, openCodePath } from "./opencodeNative";
import { discoverOpenCodeSessions } from "./opencodeSessions";
import { pathAllowedWithRoots } from "./roots";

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
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
  const file = (await discoverOpenCodeSessions()).find(entry => entry.description.title === "Kiln notebook")!;
  const first = await readTailChunk(file.path, 0, undefined, () => true);
  expect(first?.data).toContain("Write a kiln checklist");
  db.exec("BEGIN");
  message("msg_pending", "ses_clay", "user", 3, { text: "After commit." });
  expect(readOpenCodeSession(file.path)?.messages.every(row => row.text !== "After commit.")).toBe(true);
  db.exec("COMMIT");
  const bytes = [database, `${database}-wal`, `${database}-shm`].map(filename => fs.readFileSync(filename));
  const update = await readTailChunk(file.path, first!.offset, undefined, () => true, first!.revision);
  expect(update).toMatchObject({ reset: true, start: 0 });
  expect(update?.data).toContain("After commit.");
  expect(await readHistoryChunk(file.path, first!.offset, undefined, () => true, first!.revision)).toBeNull();
  for (const [index, filename] of [database, `${database}-wal`, `${database}-shm`].entries()) {
    expect(fs.readFileSync(filename).equals(bytes[index]!)).toBe(true);
  }
});

test("missing, unsupported, incomplete and oversized native data stay isolated", async () => {
  const file = (await discoverOpenCodeSessions()).find(entry => entry.description.title === "Kiln notebook")!;
  expect(listOpenCodeSessions(path.join(root, "missing.db"))).toEqual([]);
  using legacy = new Database(path.join(root, "legacy.db"));
  legacy.exec("CREATE TABLE session (id TEXT PRIMARY KEY)");
  expect(listOpenCodeSessions(legacy.filename)).toEqual([]);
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
