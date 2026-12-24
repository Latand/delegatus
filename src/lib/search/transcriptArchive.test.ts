import { afterAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { FileEntry } from "@/lib/types";

/* Every root this file touches resolves from these variables, so they are set
   before any module that reads them loads. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-transcript-archive-"));
const previousEnvironment = Object.fromEntries(["HOME", "XDG_CONFIG_HOME", "LLV_STATE_DIR", "LLV_CODEX_HOME", "TMPDIR", "LLV_VIEWER_CONTROL_URL"]
  .map((key) => [key, process.env[key]]));
process.env.HOME = path.join(sandbox, "home");
process.env.XDG_CONFIG_HOME = path.join(sandbox, "config");
process.env.LLV_CODEX_HOME = path.join(sandbox, "codex");
process.env.TMPDIR = path.join(sandbox, "tmp");
process.env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:9";
fs.mkdirSync(process.env.TMPDIR, { recursive: true });

const { statePath } = await import("@/lib/configDir");
const { sharedClaudeProjectsRoot } = await import("@/lib/accounts/claude");
const { codexSessionRoots } = await import("@/lib/accounts/codex");
const search = await import("./transcriptSearch");
const analytics = await import("./transcriptAnalytics");
const { archivedTranscriptSnapshot, clearArchivedTranscriptCacheForTests } = await import("./archivedTranscript");
const { readHistoryChunk, readTailChunk } = await import("@/lib/logRead");
const { buildFeed } = await import("@/components/feed/parse");
const { pinnedIdentityEntries } = await import("@/lib/scanner/pinRideAlong");
const { backfillTranscripts, transcriptBackfillCoverage, listTranscriptOriginals } = await import("./transcriptBackfill");

const FROZEN_NOW = Date.parse("2026-12-19T12:00:00.000Z");
let sequence = 0;
let claudeRoot = "";
let codexRoot = "";

beforeEach(() => {
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${++sequence}`, "state");
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
  claudeRoot = sharedClaudeProjectsRoot();
  codexRoot = codexSessionRoots()[0]!;
  fs.rmSync(claudeRoot, { recursive: true, force: true });
  fs.rmSync(codexRoot, { recursive: true, force: true });
  fs.rmSync(path.join(path.dirname(codexRoot), "archived_sessions"), { recursive: true, force: true });
  clearArchivedTranscriptCacheForTests();
});

afterAll(() => {
  for (const [key, value] of Object.entries(previousEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function write(pathname: string, records: unknown[]): string {
  fs.mkdirSync(path.dirname(pathname), { recursive: true });
  fs.writeFileSync(pathname, records.map((entry) => JSON.stringify(entry) + "\n").join(""));
  return pathname;
}

function source(pathname: string, engine: "claude" | "codex", project = "archive-project"): import("./transcriptSearch").TranscriptIndexSource {
  const stat = fs.statSync(pathname);
  return { path: pathname, project, engine, size: stat.size, mtimeMs: (stat.mtimeMs / 1000) * 1000 };
}

const claudeRecords = (text: string) => [
  { type: "user", sessionId: "claude-session-1", timestamp: "2026-11-01T10:00:00.000Z", message: { role: "user", content: `Find the ${text} report` } },
  { type: "assistant", sessionId: "claude-session-1", timestamp: "2026-11-01T10:00:05.000Z", message: { role: "assistant", content: [
    { type: "text", text: `Looking for the ${text} report` },
    { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls reports", description: "list" } },
  ] } },
  { type: "user", sessionId: "claude-session-1", timestamp: "2026-11-01T10:00:06.000Z", toolUseResult: { stdout: "", stderr: "missing", interrupted: false },
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: true, content: "Exit code 2\nls: cannot access 'reports'" }] } },
  { type: "assistant", sessionId: "claude-session-1", timestamp: "2026-11-01T10:00:09.000Z", message: { role: "assistant", content: [{ type: "text", text: `The ${text} report is not there` }] } },
];

const codexRecords = (text: string) => [
  { timestamp: "2026-11-02T08:00:00.000Z", type: "session_meta", payload: { id: "codex-thread-1", cwd: "/work/repo" } },
  { timestamp: "2026-11-02T08:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: `Check the ${text} build` } },
  { timestamp: "2026-11-02T08:00:02.000Z", type: "response_item", payload: { type: "custom_tool_call", call_id: "call_a", name: "exec", input: "await tools.exec_command({ cmd: 'make' })" } },
  { timestamp: "2026-11-02T08:00:04.000Z", type: "response_item", payload: { type: "custom_tool_call_output", call_id: "call_a", output: [{ type: "input_text", text: "Script failed\nmake: *** [all] Error 2" }] } },
  { timestamp: "2026-11-02T08:00:05.000Z", type: "response_item", payload: { type: "function_call", call_id: "call_b", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "make test"] }) } },
  { timestamp: "2026-11-02T08:00:07.000Z", type: "response_item", payload: { type: "function_call_output", call_id: "call_b", output: JSON.stringify({ output: "ok", metadata: { exit_code: 0 } }) } },
  { timestamp: "2026-11-02T08:00:08.000Z", type: "event_msg", payload: { type: "agent_message", message: `The ${text} build fails in make` } },
];

function openIndex(): Database {
  return new Database(statePath("transcript-search.sqlite"), { readonly: true });
}

test("a complete pass archives an original that left disk, keeps its rows searchable, and revives it when it returns", async () => {
  const kept = write(path.join(claudeRoot, "-work-repo", "kept.jsonl"), claudeRecords("cobalt"));
  const gone = write(path.join(codexRoot, "2026", "11", "02", "rollout-gone.jsonl"), codexRecords("vermilion"));
  const goneSize = fs.statSync(gone).size;
  const goneSource = source(gone, "codex");
  await search.indexTranscriptSources([source(kept, "claude"), goneSource], { complete: true });
  const bytes = fs.readFileSync(gone);
  fs.rmSync(gone);

  const pass = await search.indexTranscriptSources([source(kept, "claude")], { complete: true, now: () => FROZEN_NOW });
  expect(pass.archived).toBe(1);
  const db = openIndex();
  try {
    expect(db.query("SELECT path, original_size, original_mtime_ms, archived_at FROM transcript_archive").all()).toEqual([
      { path: gone, original_size: goneSize, original_mtime_ms: goneSource.mtimeMs, archived_at: FROZEN_NOW / 1000 },
    ]);
    expect(db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM transcript_messages WHERE transcript_path = ?").get(gone)!.n).toBe(2);
  } finally { db.close(); }
  expect(search.searchTranscripts({ query: "vermilion" }).items.map((item) => item.transcriptPath)).toEqual([gone, gone]);
  expect(search.searchTranscripts({ query: "vermilion", order: "relevance" }).items.map((item) => item.transcriptPath)).toEqual([gone]);

  // A second complete pass neither re-stamps nor deletes it.
  expect((await search.indexTranscriptSources([source(kept, "claude")], { complete: true, now: () => FROZEN_NOW + 60_000 })).archived).toBe(0);

  fs.writeFileSync(gone, bytes);
  await search.indexTranscriptSources([source(kept, "claude"), source(gone, "codex")], { complete: true });
  const revived = openIndex();
  try {
    expect(revived.query("SELECT path FROM transcript_archive").all()).toEqual([]);
  } finally { revived.close(); }
});

test("an unlisted transcript still on disk is kept unmarked, never archived", async () => {
  const outside = write(path.join(codexRoot, "2026", "11", "03", "rollout-outside.jsonl"), codexRecords("teal"));
  await search.indexTranscriptSources([source(outside, "codex")], { complete: true });
  expect((await search.indexTranscriptSources([], { complete: true })).archived).toBe(0);
  const db = openIndex();
  try {
    expect(db.query("SELECT path FROM transcript_files").all()).toEqual([{ path: outside }]);
    expect(db.query("SELECT path FROM transcript_archive").all()).toEqual([]);
  } finally { db.close(); }
});

test("an explicit purge deletes the transcript from both stores; a failed companion purge is retried", async () => {
  const target = write(path.join(claudeRoot, "-work-repo", "purged.jsonl"), claudeRecords("amber"));
  const targetSource = source(target, "claude");
  await search.indexTranscriptSources([targetSource], { complete: true });
  await analytics.indexTranscriptAnalytics([targetSource]);
  fs.rmSync(target);
  await search.indexTranscriptSources([], { complete: true, now: () => FROZEN_NOW });
  await search.requestTranscriptIndexPurge([target]);

  await expect(search.indexTranscriptSources([], { alsoPurge: () => { throw new Error("analytics store busy"); } })).rejects.toThrow("analytics store busy");
  // The message rows are gone already; the claim stays for the companion store.
  expect(search.searchTranscripts({ query: "amber" }).total).toBe(0);
  expect(fs.existsSync(`${search.transcriptPurgeRequestPath()}.applying`)).toBe(true);
  expect(analytics.transcriptAnalyticsCoverage()).toEqual([{ engine: "claude", files: 1, calls: 1, errors: 1 }]);

  const retried = await search.indexTranscriptSources([], { alsoPurge: analytics.purgeTranscriptAnalytics });
  expect(retried.purged).toBe(1);
  expect(fs.existsSync(`${search.transcriptPurgeRequestPath()}.applying`)).toBe(false);
  expect(analytics.transcriptAnalyticsCoverage()).toEqual([]);
  const db = openIndex();
  try {
    expect(db.query("SELECT COUNT(*) AS n FROM transcript_files").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM transcript_archive").get()).toEqual({ n: 0 });
  } finally { db.close(); }
});

test("a conversation whose original is gone reads back from the index in its engine's shape", async () => {
  const claude = write(path.join(claudeRoot, "-work-repo", "claude-gone.jsonl"), claudeRecords("indigo"));
  const codex = write(path.join(codexRoot, "2026", "11", "02", "rollout-codex-gone.jsonl"), codexRecords("saffron"));
  await search.indexTranscriptSources([source(claude, "claude"), source(codex, "codex")], { complete: true });
  fs.rmSync(claude);
  fs.rmSync(codex);
  await search.indexTranscriptSources([], { complete: true, now: () => FROZEN_NOW });

  const claudeChunk = await readTailChunk(claude, 0);
  expect(claudeChunk?.archived).toEqual({ archivedAt: FROZEN_NOW });
  const claudeFeed = buildFeed({ path: claude, engine: "claude", fmt: "claude", activity: "idle" } as FileEntry,
    claudeChunk!.data.split("\n").filter(Boolean), false, "");
  expect(claudeFeed.items.filter((item) => item.kind === "user" || item.kind === "prose").map((item) => [item.kind, (item as { text: string }).text, (item as { ts: unknown }).ts])).toEqual([
    ["user", "Find the indigo report", "2026-11-01T10:00:00.000Z"],
    ["prose", "Looking for the indigo report", "2026-11-01T10:00:05.000Z"],
    ["prose", "The indigo report is not there", "2026-11-01T10:00:09.000Z"],
  ]);

  const codexChunk = await readTailChunk(codex, 0);
  const codexFeed = buildFeed({ path: codex, engine: "codex", fmt: "codex", activity: "idle" } as FileEntry,
    codexChunk!.data.split("\n").filter(Boolean), false, "");
  expect(codexFeed.items.filter((item) => item.kind === "user" || item.kind === "prose").map((item) => [item.kind, (item as { text: string }).text])).toEqual([
    ["user", "Check the saffron build"],
    ["prose", "The saffron build fails in make"],
  ]);

  // Polls continue from the snapshot's own offsets and revision.
  const idle = await readTailChunk(codex, codexChunk!.offset, undefined, undefined, codexChunk!.revision);
  expect(idle).toMatchObject({ data: "", offset: codexChunk!.offset, revision: codexChunk!.revision });
  const history = await readHistoryChunk(codex, codexChunk!.size, 64 * 1024, undefined, codexChunk!.revision);
  expect(history?.data).toBe(codexChunk!.data);
  expect(await readHistoryChunk(codex, codexChunk!.size, 64 * 1024, undefined, "archive:stale")).toBeNull();

  const [entry] = pinnedIdentityEntries([claude], new Set());
  expect(entry).toMatchObject({ path: claude, engine: "claude", fmt: "claude", project: "archive-project", title: "Find the indigo report", activity: "idle" });
});

test("live originals, paths outside the transcript roots and unindexed gone paths never answer from the archive", async () => {
  const live = write(path.join(claudeRoot, "-work-repo", "live.jsonl"), claudeRecords("olive"));
  await search.indexTranscriptSources([source(live, "claude")], { complete: true });
  const chunk = await readTailChunk(live, 0);
  expect(chunk?.archived).toBeUndefined();
  expect(chunk?.data).toBe(fs.readFileSync(live, "utf8"));

  const outside = write(path.join(sandbox, `outside-${sequence}`, "elsewhere.jsonl"), claudeRecords("olive"));
  await search.indexTranscriptSources([source(outside, "claude")]);
  fs.rmSync(outside);
  expect(archivedTranscriptSnapshot(outside)).toBeNull();
  expect(await readTailChunk(outside, 0)).toBeNull();

  expect(await readTailChunk(path.join(claudeRoot, "-work-repo", "never-indexed.jsonl"), 0)).toBeNull();
  expect(pinnedIdentityEntries([path.join(claudeRoot, "-work-repo", "never-indexed.jsonl")], new Set())).toEqual([]);
});

test("tool calls are extracted from Claude and Codex records with bounded inputs and outputs", async () => {
  const claudeEvents = claudeRecords("x").flatMap((entry) => analytics.toolCallEvents(entry as Record<string, unknown>, "claude"));
  expect(claudeEvents).toEqual([
    { kind: "call", key: "toolu_1", name: "Bash", input: "ls reports", timestamp: Date.parse("2026-11-01T10:00:05.000Z") / 1000 },
    { kind: "result", key: "toolu_1", output: "Exit code 2\nls: cannot access 'reports'", isError: true, exitCode: 2, timestamp: Date.parse("2026-11-01T10:00:06.000Z") / 1000 },
  ]);
  const codexEvents = codexRecords("x").flatMap((entry) => analytics.toolCallEvents(entry as Record<string, unknown>, "codex"));
  expect(codexEvents.map(({ timestamp: _timestamp, ...event }) => event)).toEqual([
    { kind: "call", key: "call_a", name: "exec", input: "await tools.exec_command({ cmd: 'make' })" },
    { kind: "result", key: "call_a", output: "Script failed\nmake: *** [all] Error 2", isError: true, exitCode: null },
    { kind: "call", key: "call_b", name: "shell", input: "bash -lc make test" },
    { kind: "result", key: "call_b", output: "ok", isError: false, exitCode: 0 },
  ]);
  expect(analytics.toolCallEvents({ type: "event_msg", payload: { type: "exec_command_end", call_id: "c", exit_code: 127, stdout: "", stderr: "not found" } }, "codex"))
    .toEqual([{ kind: "result", key: "c", output: "not found", exitCode: 127, isError: true, timestamp: null }]);
  expect(analytics.toolCallEvents({ type: "response_item", payload: { type: "function_call_output", call_id: "d", output: "Exit code: 1\nWall time: 0.2 seconds\nOutput:\nboom" } }, "codex"))
    .toEqual([{ kind: "result", key: "d", output: "Exit code: 1\nWall time: 0.2 seconds\nOutput:\nboom", exitCode: 1, isError: true, timestamp: null }]);
  expect(analytics.toolCallEvents({ type: "response_item", payload: { type: "message", role: "user" } }, "codex")).toEqual([]);

  const long = "a".repeat(3000) + "MIDDLE" + "z".repeat(3000);
  const bounded = analytics.boundedOutput(long);
  expect(bounded).toEqual({ head: "a".repeat(2048), tail: "z".repeat(2048), bytes: 6006 });
  expect(analytics.boundedOutput("short")).toEqual({ head: "short", tail: null, bytes: 5 });
});

test("the analytics pass resumes appended transcripts, rebuilds rewritten ones and keeps rows of gone originals", async () => {
  const claude = write(path.join(claudeRoot, "-work-repo", "tools.jsonl"), claudeRecords("x"));
  const codex = write(path.join(codexRoot, "2026", "11", "02", "rollout-tools.jsonl"), codexRecords("x"));
  const sources = [source(claude, "claude"), source(codex, "codex")];
  const first = await analytics.indexTranscriptAnalytics(sources, { now: () => FROZEN_NOW });
  expect(first).toMatchObject({ filesIndexed: 2, eventsWritten: 6, failures: [] });
  const rows = () => {
    const db = new Database(analytics.transcriptAnalyticsPath(), { readonly: true });
    try {
      return db.query("SELECT transcript_path, call_key, conversation, engine, tool_name, input, output_head, exit_code, is_error FROM tool_calls ORDER BY transcript_path, call_key").all();
    } finally { db.close(); }
  };
  expect(rows()).toEqual([
    { transcript_path: codex, call_key: "call_a", conversation: "codex-thread-1", engine: "codex", tool_name: "exec", input: "await tools.exec_command({ cmd: 'make' })", output_head: "Script failed\nmake: *** [all] Error 2", exit_code: null, is_error: 1 },
    { transcript_path: codex, call_key: "call_b", conversation: "codex-thread-1", engine: "codex", tool_name: "shell", input: "bash -lc make test", output_head: "ok", exit_code: 0, is_error: 0 },
    { transcript_path: claude, call_key: "toolu_1", conversation: "claude-session-1", engine: "claude", tool_name: "Bash", input: "ls reports", output_head: "Exit code 2\nls: cannot access 'reports'", exit_code: 2, is_error: 1 },
  ].sort((a, b) => a.transcript_path.localeCompare(b.transcript_path) || a.call_key.localeCompare(b.call_key)));

  // Unchanged files are skipped; an append is read from the checkpoint only.
  expect(await analytics.indexTranscriptAnalytics(sources)).toMatchObject({ filesSkipped: 2, eventsWritten: 0 });
  fs.appendFileSync(codex, JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "call_c", name: "wait", arguments: "{}" } }) + "\n");
  const appended = await analytics.indexTranscriptAnalytics([source(codex, "codex")]);
  expect(appended).toMatchObject({ filesIndexed: 1, eventsWritten: 1 });
  expect(appended.bytesRead).toBeLessThan(200);
  expect(rows()).toHaveLength(4);

  // A rewrite to a shorter file starts over and drops what it no longer holds.
  write(claude, claudeRecords("x").slice(0, 2));
  await analytics.indexTranscriptAnalytics([source(claude, "claude")]);
  expect(rows().filter((row) => (row as { transcript_path: string }).transcript_path === claude)).toEqual([
    { transcript_path: claude, call_key: "toolu_1", conversation: "claude-session-1", engine: "claude", tool_name: "Bash", input: "ls reports", output_head: null, exit_code: null, is_error: null },
  ]);

  // The original leaves disk: its rows stay.
  fs.rmSync(codex);
  expect(await analytics.indexTranscriptAnalytics([])).toMatchObject({ filesSeen: 0 });
  expect(rows()).toHaveLength(4);
});

test("a byte budget leaves a resumable checkpoint that the next pass completes", async () => {
  const records = Array.from({ length: 40 }, (_, index) => ({ type: "response_item", payload: { type: "function_call", call_id: `call_${index}`, name: "wait", arguments: "x".repeat(200) } }));
  const codex = write(path.join(codexRoot, "2026", "11", "04", "rollout-budget.jsonl"), records);
  const first = await analytics.indexTranscriptAnalytics([source(codex, "codex")], { byteBudget: 1000 });
  expect(first.budgetExhausted).toBe(true);
  expect(first.filesPartial).toBe(1);
  expect(first.eventsWritten).toBeLessThan(40);
  const second = await analytics.indexTranscriptAnalytics([source(codex, "codex")]);
  expect(first.eventsWritten + second.eventsWritten).toBe(40);
  expect(analytics.transcriptAnalyticsCoverage()).toEqual([{ engine: "codex", files: 1, calls: 40, errors: 0 }]);
  expect(await analytics.indexTranscriptAnalytics([source(codex, "codex")])).toMatchObject({ filesSkipped: 1 });
});

test("message search and activity reads never touch the analytics store", async () => {
  const kept = write(path.join(claudeRoot, "-work-repo", "separate.jsonl"), claudeRecords("magenta"));
  await search.indexTranscriptSources([source(kept, "claude")], { complete: true });
  await analytics.indexTranscriptAnalytics([source(kept, "claude")]);
  const expected = search.searchTranscripts({ query: "magenta" });
  expect(expected.total).toBe(3);

  // Held under an exclusive write lock by another connection…
  const holder = new Database(analytics.transcriptAnalyticsPath());
  holder.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
  try {
    expect(search.searchTranscripts({ query: "magenta" })).toEqual(expected);
    expect(search.searchTranscripts({ query: "magenta", order: "relevance" }).total).toBe(1);
    expect(search.readTranscriptActivity(0, FROZEN_NOW / 1000).rows).toHaveLength(3);
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
  // …or replaced by bytes that are no database at all, search answers the same.
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(analytics.transcriptAnalyticsPath() + suffix, { force: true });
  fs.writeFileSync(analytics.transcriptAnalyticsPath(), "not a database");
  expect(search.searchTranscripts({ query: "magenta" })).toEqual(expected);
  expect(fs.readFileSync(analytics.transcriptAnalyticsPath(), "utf8")).toBe("not a database");
});

test("the backfill indexes every original into both stores, reports coverage per engine, and is idempotent", async () => {
  write(path.join(claudeRoot, "-work-repo", "one.jsonl"), claudeRecords("one"));
  write(path.join(claudeRoot, "-work-repo", "one", "subagents", "agent-a.jsonl"), claudeRecords("sub"));
  write(path.join(claudeRoot, "-work-repo", "one", "subagents", "journal.jsonl"), [{ type: "bookkeeping" }]);
  write(path.join(codexRoot, "2026", "11", "02", "rollout-one.jsonl"), codexRecords("one"));
  const archivedSessions = path.join(path.dirname(codexRoot), "archived_sessions");
  write(path.join(archivedSessions, "rollout-old.jsonl"), codexRecords("umberold"));
  const roots = { claude: [claudeRoot], codex: [codexRoot, archivedSessions] };
  const originals = await listTranscriptOriginals(roots);
  expect(originals.map((original) => original.path)).toEqual([
    path.join(archivedSessions, "rollout-old.jsonl"),
    path.join(codexRoot, "2026", "11", "02", "rollout-one.jsonl"),
    path.join(claudeRoot, "-work-repo", "one", "subagents", "agent-a.jsonl"),
    path.join(claudeRoot, "-work-repo", "one.jsonl"),
  ].sort((left, right) => left.localeCompare(right)));
  expect(originals[0]!.path).toBe(path.join(archivedSessions, "rollout-old.jsonl"));
  // An interrupted earlier run left one file part-way.
  expect((await analytics.indexTranscriptAnalytics([source(originals[0]!.path, "codex")], { byteBudget: 10 })).filesPartial).toBe(1);

  const report = await backfillTranscripts({ roots, resolveProject: () => "backfilled", batchSize: 2 });
  expect(report.failures).toEqual([]);
  const expected = [
    { engine: "claude" as const, originalsSeen: 2, bytesSeen: expect.any(Number), messagesIndexed: 2, analyticsIndexed: 2, archivedInIndex: 0 },
    { engine: "codex" as const, originalsSeen: 2, bytesSeen: expect.any(Number), messagesIndexed: 2, analyticsIndexed: 2, archivedInIndex: 0 },
  ];
  expect(report.coverage).toEqual(expected);
  expect(analytics.transcriptAnalyticsCoverage()).toEqual([
    { engine: "claude", files: 2, calls: 2, errors: 2 },
    { engine: "codex", files: 2, calls: 4, errors: 2 },
  ]);
  expect(search.searchTranscripts({ query: "umberold", project: "backfilled" }).total).toBe(2);

  const again = await backfillTranscripts({ roots, resolveProject: () => { throw new Error("known paths keep their project"); } });
  expect(again.coverage).toEqual(expected);
  expect(analytics.transcriptAnalyticsCoverage()).toEqual([
    { engine: "claude", files: 2, calls: 2, errors: 2 },
    { engine: "codex", files: 2, calls: 4, errors: 2 },
  ]);
  expect(transcriptBackfillCoverage(await listTranscriptOriginals({ claude: [claudeRoot], codex: [] }))[0]).toMatchObject({ engine: "claude", originalsSeen: 2, messagesIndexed: 2 });
});
