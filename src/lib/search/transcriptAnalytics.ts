import fs from "node:fs";
import path from "node:path";

import type { Database as BunDatabase } from "bun:sqlite";

import { statePath } from "@/lib/configDir";
import { performanceSpans } from "@/lib/performanceSpans";
import { observeSqlite } from "@/lib/sqliteReadAttribution";
import type { TranscriptIndexSource } from "./transcriptSearch";

/**
 * Tool-call analytics: one row per tool call an agent made, with its command
 * or arguments, a short output, and whether it failed. It answers «where did
 * agents err», so it keeps the parts of a transcript message search drops.
 *
 * The store is its own SQLite file (`transcript-analytics.sqlite`), written by
 * its own pass after the message index has committed. Message search never
 * opens, attaches or joins it, so neither its size nor its write lock can
 * reach a search query.
 */
export const TRANSCRIPT_ANALYTICS_FILE = "transcript-analytics.sqlite";

/** Bounds for what one call keeps. */
export const ANALYTICS_INPUT_BYTES = 4 * 1024;
export const ANALYTICS_OUTPUT_EDGE_BYTES = 2 * 1024;
/** Calls committed per transaction; each commit also moves the checkpoint. */
const BATCH_CALLS = 2_000;
/** Only lines carrying one of these can hold a call, a result or the
    conversation id; every other line is skipped before JSON parsing. */
const MARKERS = [
  "\"tool_use\"", "\"tool_result\"", "_call\"", "_call_output\"", "exec_command_end", "patch_apply_end", "session_meta",
].map((marker) => Buffer.from(marker));

type Database = BunDatabase;
type Engine = "claude" | "codex";

export type ToolCallEvent =
  | { kind: "call"; key: string; name: string; input: string; timestamp: number | null }
  | { kind: "result"; key: string; output: string | null; isError: boolean | null; exitCode: number | null; timestamp: number | null };

export interface AnalyticsSource {
  path: string;
  project: string;
  engine: TranscriptIndexSource["engine"];
}

export interface AnalyticsPassOptions {
  /** Stop starting new reads once this many bytes were read in this pass;
      the checkpoint resumes there next time. */
  byteBudget?: number;
  now?: () => number;
  /** Called after each file, for progress reporting. */
  onFile?: (result: AnalyticsFileResult) => void;
}

export interface AnalyticsFileResult {
  path: string;
  engine: Engine;
  state: "skipped" | "indexed" | "partial" | "failed" | "missing";
  calls: number;
  error?: string;
}

export interface AnalyticsPassResult {
  filesSeen: number;
  filesIndexed: number;
  filesSkipped: number;
  filesMissing: number;
  /** Files left part-way because the byte budget ran out. */
  filesPartial: number;
  /** Calls and results written (a call and its result are two events). */
  eventsWritten: number;
  bytesRead: number;
  failures: Array<{ path: string; error: string }>;
  budgetExhausted: boolean;
}

function sqliteDatabase(): typeof import("bun:sqlite").Database {
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) throw new Error("Transcript analytics requires the Bun runtime");
  return sqlite.Database;
}

export function transcriptAnalyticsPath(): string {
  return statePath(TRANSCRIPT_ANALYTICS_FILE);
}

export function openTranscriptAnalyticsDatabase(): Database {
  const filename = transcriptAnalyticsPath();
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const Database = sqliteDatabase();
  const db = observeSqlite(new Database(filename, { create: true, strict: true }), "transcript-analytics");
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS analytics_files (
        path TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        engine TEXT NOT NULL,
        conversation TEXT,
        identity TEXT NOT NULL,
        consumed INTEGER NOT NULL,
        file_size INTEGER NOT NULL,
        mtime_ms REAL NOT NULL,
        line_number INTEGER NOT NULL,
        calls_count INTEGER NOT NULL,
        indexed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tool_calls (
        id INTEGER PRIMARY KEY,
        transcript_path TEXT NOT NULL REFERENCES analytics_files(path) ON DELETE CASCADE,
        call_key TEXT NOT NULL,
        conversation TEXT,
        engine TEXT NOT NULL,
        timestamp INTEGER,
        tool_name TEXT NOT NULL,
        input TEXT,
        input_bytes INTEGER,
        output_head TEXT,
        output_tail TEXT,
        output_bytes INTEGER,
        exit_code INTEGER,
        is_error INTEGER,
        line_number INTEGER NOT NULL,
        result_line_number INTEGER,
        UNIQUE(transcript_path, call_key)
      );
    `);
    for (const candidate of [filename, `${filename}-wal`, `${filename}-shm`]) {
      try { fs.chmodSync(candidate, 0o600); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function unixTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? Math.floor(millis / 1_000) : null;
}

/** Text of a tool output in any of the shapes the engines write. */
function outputText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = value.map((part) => {
      const item = record(part);
      if (!item) return typeof part === "string" ? part : "";
      if (typeof item.text === "string") return item.text;
      if (item.type === "image" || item.type === "input_image") return "[image]";
      return "";
    }).filter(Boolean);
    return parts.length ? parts.join("\n") : null;
  }
  const object = record(value);
  if (object) {
    if (object.content !== undefined) return outputText(object.content);
    return JSON.stringify(object);
  }
  return null;
}

function commandText(input: unknown): string {
  const object = record(input);
  if (object) {
    if (typeof object.command === "string") return object.command;
    if (Array.isArray(object.command) && object.command.every((part) => typeof part === "string")) return (object.command as string[]).join(" ");
    if (typeof object.cmd === "string") return object.cmd;
  }
  if (typeof input === "string") return input;
  return input === undefined ? "" : JSON.stringify(input);
}

/** Codex function arguments are a JSON string; a shell call keeps its command. */
function codexArguments(value: unknown): string {
  if (typeof value !== "string") return commandText(value);
  try {
    const parsed = JSON.parse(value) as unknown;
    const object = record(parsed);
    if (object && (typeof object.command === "string" || Array.isArray(object.command) || typeof object.cmd === "string")) return commandText(object);
  } catch { /* free-form input */ }
  return value;
}

const EXIT_PATTERNS = [/^Exit code:? (-?\d+)/m, /Process exited with code (-?\d+)/, /exit(?:ed with)? (?:code|status) (-?\d+)/i];

function exitCodeIn(text: string): number | null {
  const head = text.slice(0, 4096);
  for (const pattern of EXIT_PATTERNS) {
    const match = pattern.exec(head);
    if (match) return Number(match[1]);
  }
  return null;
}

/** A Codex tool output: the plain text, any exit status it reports, and
    whether it says the call failed. */
function codexResult(raw: unknown): { output: string | null; exitCode: number | null; isError: boolean | null } {
  let output = outputText(raw);
  let exitCode: number | null = null;
  let isError: boolean | null = null;
  const object = record(raw);
  if (object && object.success === false) isError = true;
  if (output && output.startsWith("{")) {
    try {
      const parsed = record(JSON.parse(output));
      const metadata = record(parsed?.metadata);
      if (parsed && typeof parsed.output === "string") output = parsed.output;
      if (metadata && typeof metadata.exit_code === "number") exitCode = metadata.exit_code;
    } catch { /* plain text that starts with a brace */ }
  }
  if (output && exitCode === null) exitCode = exitCodeIn(output);
  if (exitCode !== null) isError = exitCode !== 0;
  else if (output && /^Script (failed|terminated)/.test(output)) isError = true;
  else if (output && /^Script completed/.test(output)) isError ??= false;
  return { output, exitCode, isError };
}

/** The conversation a transcript line names, when it names one. */
export function conversationIdOf(parsed: Record<string, unknown>, engine: Engine): string | null {
  if (engine === "claude") return typeof parsed.sessionId === "string" ? parsed.sessionId : null;
  if (parsed.type === "session_meta") {
    const id = record(parsed.payload)?.id;
    return typeof id === "string" ? id : null;
  }
  return null;
}

/**
 * Tool calls and tool results in one transcript record. Claude writes calls
 * as `tool_use` parts of an assistant message and results as `tool_result`
 * parts of the next user message; Codex writes `function_call`,
 * `custom_tool_call` and `local_shell_call` response items, their `*_output`
 * items, and `exec_command_end` / `patch_apply_end` events with the status.
 */
export function toolCallEvents(parsed: Record<string, unknown>, engine: Engine): ToolCallEvent[] {
  const timestamp = unixTimestamp(parsed.timestamp);
  const events: ToolCallEvent[] = [];
  if (engine === "claude") {
    const content = record(parsed.message)?.content;
    if (!Array.isArray(content)) return events;
    const result = record(parsed.toolUseResult);
    for (const value of content) {
      const part = record(value);
      if (!part) continue;
      if (parsed.type === "assistant" && part.type === "tool_use" && typeof part.id === "string") {
        events.push({ kind: "call", key: part.id, name: typeof part.name === "string" ? part.name : "unknown", input: commandText(part.input), timestamp });
      } else if (parsed.type === "user" && part.type === "tool_result" && typeof part.tool_use_id === "string") {
        const output = outputText(part.content);
        let exitCode = output ? exitCodeIn(output) : null;
        let isError: boolean | null = part.is_error === true ? true : part.is_error === false ? false : null;
        if (result?.interrupted === true) isError = true;
        // A shell result that is not an error exited cleanly.
        if (exitCode === null && result && "stdout" in result && isError !== true) exitCode = 0;
        if (exitCode !== null && isError === null) isError = exitCode !== 0;
        events.push({ kind: "result", key: part.tool_use_id, output, isError: isError ?? false, exitCode, timestamp });
      }
    }
    return events;
  }
  const payload = record(parsed.payload);
  if (!payload) return events;
  const key = typeof payload.call_id === "string" ? payload.call_id : typeof payload.id === "string" ? payload.id : null;
  if (!key) return events;
  if (parsed.type === "response_item") {
    if (payload.type === "function_call") {
      events.push({ kind: "call", key, name: typeof payload.name === "string" ? payload.name : "unknown", input: codexArguments(payload.arguments), timestamp });
    } else if (payload.type === "custom_tool_call") {
      events.push({ kind: "call", key, name: typeof payload.name === "string" ? payload.name : "unknown", input: commandText(payload.input), timestamp });
    } else if (payload.type === "local_shell_call") {
      events.push({ kind: "call", key, name: "local_shell", input: commandText(record(payload.action)), timestamp });
    } else if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
      events.push({ kind: "result", key, ...codexResult(payload.output), timestamp });
    }
  } else if (parsed.type === "event_msg") {
    if (payload.type === "exec_command_end" && typeof payload.exit_code === "number") {
      const output = typeof payload.aggregated_output === "string" ? payload.aggregated_output
        : [payload.stdout, payload.stderr].filter((part): part is string => typeof part === "string" && part.length > 0).join("\n") || null;
      events.push({ kind: "result", key, output, exitCode: payload.exit_code, isError: payload.exit_code !== 0, timestamp });
    } else if (payload.type === "patch_apply_end" && typeof payload.success === "boolean") {
      const output = [payload.stdout, payload.stderr].filter((part): part is string => typeof part === "string" && part.length > 0).join("\n") || null;
      events.push({ kind: "result", key, output, exitCode: null, isError: !payload.success, timestamp });
    }
  }
  return events;
}

/** The first `bytes` of a string, cut on a character boundary. */
function headBytes(text: string, bytes: number): string {
  const buffer = Buffer.from(text);
  if (buffer.length <= bytes) return text;
  let end = bytes;
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1;
  return buffer.toString("utf8", 0, end);
}

function tailBytes(text: string, bytes: number): string {
  const buffer = Buffer.from(text);
  if (buffer.length <= bytes) return text;
  let start = buffer.length - bytes;
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1;
  return buffer.toString("utf8", start);
}

/** A bounded output: the whole text when short, else its first and last 2 KB. */
export function boundedOutput(text: string | null): { head: string | null; tail: string | null; bytes: number | null } {
  if (text === null) return { head: null, tail: null, bytes: null };
  const bytes = Buffer.byteLength(text);
  if (bytes <= ANALYTICS_OUTPUT_EDGE_BYTES * 2) return { head: text, tail: null, bytes };
  return { head: headBytes(text, ANALYTICS_OUTPUT_EDGE_BYTES), tail: tailBytes(text, ANALYTICS_OUTPUT_EDGE_BYTES), bytes };
}

function fileIdentity(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
}

function relevant(line: Buffer): boolean {
  return MARKERS.some((marker) => line.indexOf(marker) >= 0);
}

async function* completeLines(pathname: string, file: fs.promises.FileHandle, start: number, end: number): AsyncGenerator<{ bytes: Buffer; next: number }> {
  if (start >= end) return;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let position = start;
  for await (const chunk of fs.createReadStream(pathname, { fd: file, autoClose: false, start, end: end - 1, highWaterMark: 1024 * 1024 })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let from = 0;
    while (true) {
      const newline = bytes.indexOf(0x0a, from);
      if (newline < 0) break;
      const tail = bytes.subarray(from, newline);
      const line = pendingBytes ? Buffer.concat([...pending, tail], pendingBytes + tail.length) : tail;
      pending = [];
      pendingBytes = 0;
      yield { bytes: line, next: position + newline + 1 };
      from = newline + 1;
    }
    if (from < bytes.length) {
      pending.push(bytes.subarray(from));
      pendingBytes += bytes.length - from;
    }
    position += bytes.length;
  }
  // A trailing line without its newline is still being written: the next
  // pass reads it whole.
}

interface FileRow {
  identity: string;
  consumed: number;
  file_size: number;
  mtime_ms: number;
  line_number: number;
  calls_count: number;
  conversation: string | null;
}

function prepared(db: Database) {
  return {
    file: db.query<FileRow, [string]>(
      "SELECT identity, consumed, file_size, mtime_ms, line_number, calls_count, conversation FROM analytics_files WHERE path = ?",
    ),
    upsertFile: db.query(`
      INSERT INTO analytics_files(path, project, engine, conversation, identity, consumed, file_size, mtime_ms, line_number, calls_count, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT COUNT(*) FROM tool_calls WHERE transcript_path = ?), ?)
      ON CONFLICT(path) DO UPDATE SET project = excluded.project, engine = excluded.engine,
        conversation = excluded.conversation, identity = excluded.identity, consumed = excluded.consumed,
        file_size = excluded.file_size, mtime_ms = excluded.mtime_ms, line_number = excluded.line_number,
        calls_count = (SELECT COUNT(*) FROM tool_calls WHERE transcript_path = excluded.path), indexed_at = excluded.indexed_at
    `),
    call: db.query(`
      INSERT INTO tool_calls(transcript_path, call_key, conversation, engine, timestamp, tool_name, input, input_bytes, line_number)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(transcript_path, call_key) DO UPDATE SET conversation = excluded.conversation,
        timestamp = COALESCE(tool_calls.timestamp, excluded.timestamp), tool_name = excluded.tool_name,
        input = excluded.input, input_bytes = excluded.input_bytes, line_number = excluded.line_number
    `),
    result: db.query(`
      INSERT INTO tool_calls(transcript_path, call_key, conversation, engine, timestamp, tool_name, output_head, output_tail, output_bytes, exit_code, is_error, line_number, result_line_number)
      VALUES (?, ?, ?, ?, ?, 'unknown', ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(transcript_path, call_key) DO UPDATE SET
        output_head = COALESCE(excluded.output_head, tool_calls.output_head),
        output_tail = CASE WHEN excluded.output_head IS NULL THEN tool_calls.output_tail ELSE excluded.output_tail END,
        output_bytes = COALESCE(excluded.output_bytes, tool_calls.output_bytes),
        exit_code = COALESCE(excluded.exit_code, tool_calls.exit_code),
        is_error = CASE WHEN excluded.is_error = 1 OR tool_calls.is_error IS NULL THEN excluded.is_error ELSE tool_calls.is_error END,
        result_line_number = excluded.result_line_number
    `),
    clear: db.query("DELETE FROM tool_calls WHERE transcript_path = ?"),
  };
}

/**
 * Reads each Claude and Codex source from its analytics checkpoint and writes
 * its tool calls. A file is read from where the last pass committed; a
 * rewritten or truncated file (another inode, or shorter than the checkpoint)
 * is read again from the start. Rows of originals that left disk are kept.
 * Safe to run from two processes at once: each batch commits only when the
 * checkpoint it started from is still the stored one.
 */
export async function indexTranscriptAnalytics(
  sources: readonly AnalyticsSource[],
  options: AnalyticsPassOptions = {},
): Promise<AnalyticsPassResult> {
  const now = options.now ?? Date.now;
  const result: AnalyticsPassResult = {
    filesSeen: 0, filesIndexed: 0, filesSkipped: 0, filesMissing: 0, filesPartial: 0,
    eventsWritten: 0, bytesRead: 0, failures: [], budgetExhausted: false,
  };
  const db = openTranscriptAnalyticsDatabase();
  try {
    const statements = prepared(db);
    for (const source of sources) {
      if (source.engine !== "claude" && source.engine !== "codex") continue;
      const engine: Engine = source.engine;
      result.filesSeen += 1;
      if (options.byteBudget !== undefined && result.bytesRead >= options.byteBudget) {
        result.budgetExhausted = true;
        result.filesPartial += 1;
        options.onFile?.({ path: source.path, engine, state: "partial", calls: 0 });
        continue;
      }
      let file: fs.promises.FileHandle | undefined;
      try {
        try {
          file = await fs.promises.open(source.path, "r");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            result.filesMissing += 1;
            options.onFile?.({ path: source.path, engine, state: "missing", calls: 0 });
            continue;
          }
          throw error;
        }
        const stat = await file.stat();
        const identity = fileIdentity(stat);
        const saved = statements.file.get(source.path);
        if (saved && saved.identity === identity && saved.file_size === stat.size && saved.mtime_ms === stat.mtimeMs) {
          result.filesSkipped += 1;
          options.onFile?.({ path: source.path, engine, state: "skipped", calls: 0 });
          continue;
        }
        const resume = saved && saved.identity === identity && saved.consumed <= stat.size ? saved : null;
        let consumed = resume?.consumed ?? 0;
        let lineNumber = resume?.line_number ?? 1;
        let conversation = resume?.conversation ?? null;
        let expected: number | null = saved ? saved.consumed : null;
        let expectedIdentity: string | null = saved?.identity ?? null;
        let rebuild = !resume;
        let batch: Array<{ event: ToolCallEvent; line: number }> = [];
        let calls = 0;
        let lost = false;
        /* `file_size` records the size only once the file was read through;
           a part-way checkpoint stores -1 so the next pass continues it. */
        const commit = (through: number, nextLine: number, finished: boolean) => performanceSpans.sync("transcript.analytics", () => {
          db.exec("BEGIN IMMEDIATE");
          try {
            const current = statements.file.get(source.path);
            // Another writer moved this file's checkpoint: leave it to them.
            if ((current?.consumed ?? null) !== expected || (current?.identity ?? null) !== expectedIdentity) {
              db.exec("ROLLBACK");
              return false;
            }
            if (rebuild) statements.clear.run(source.path);
            // The file row first: the call rows reference it.
            statements.upsertFile.run(source.path, source.project, engine, conversation, identity, through, finished ? stat.size : -1, stat.mtimeMs, nextLine, source.path, Math.floor(now() / 1_000));
            for (const { event, line } of batch) {
              if (event.kind === "call") {
                statements.call.run(source.path, event.key, conversation, engine, event.timestamp, event.name,
                  headBytes(event.input, ANALYTICS_INPUT_BYTES), Buffer.byteLength(event.input), line);
              } else {
                const output = boundedOutput(event.output);
                statements.result.run(source.path, event.key, conversation, engine, event.timestamp,
                  output.head, output.tail, output.bytes, event.exitCode,
                  event.isError === null ? null : event.isError ? 1 : 0, line, line);
              }
            }
            // Keep the file's count in step with its rows.
            statements.upsertFile.run(source.path, source.project, engine, conversation, identity, through, finished ? stat.size : -1, stat.mtimeMs, nextLine, source.path, Math.floor(now() / 1_000));
            db.exec("COMMIT");
          } catch (error) {
            try { db.exec("ROLLBACK"); } catch { /* not open */ }
            throw error;
          }
          calls += batch.length;
          batch = [];
          rebuild = false;
          expected = through;
          expectedIdentity = identity;
          return true;
        });
        let budgetHit = false;
        for await (const line of completeLines(source.path, file, consumed, stat.size)) {
          result.bytesRead += line.next - consumed;
          const number = lineNumber;
          consumed = line.next;
          lineNumber += 1;
          if (!line.bytes.length || !relevant(line.bytes)) continue;
          let parsed: Record<string, unknown> | null = null;
          try { parsed = record(JSON.parse(line.bytes.toString("utf8"))); } catch { parsed = null; }
          if (!parsed) continue;
          conversation ??= conversationIdOf(parsed, engine);
          for (const event of toolCallEvents(parsed, engine)) batch.push({ event, line: number });
          if (batch.length >= BATCH_CALLS) {
            if (!commit(consumed, lineNumber, false)) { lost = true; break; }
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          if (options.byteBudget !== undefined && result.bytesRead >= options.byteBudget) { budgetHit = true; break; }
        }
        if (!lost && !commit(consumed, lineNumber, !budgetHit)) lost = true;
        result.eventsWritten += calls;
        if (budgetHit && consumed < stat.size) {
          result.budgetExhausted = true;
          result.filesPartial += 1;
          options.onFile?.({ path: source.path, engine, state: "partial", calls });
        } else {
          result.filesIndexed += 1;
          options.onFile?.({ path: source.path, engine, state: lost ? "skipped" : "indexed", calls });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.failures.push({ path: source.path, error: message });
        options.onFile?.({ path: source.path, engine, state: "failed", calls: 0, error: message });
      } finally {
        await file?.close();
      }
    }
    return result;
  } finally {
    db.close();
  }
}

/** Deletes every analytics row of these transcripts (the deliberate purge). */
export function purgeTranscriptAnalytics(paths: readonly string[]): void {
  if (!paths.length || !fs.existsSync(transcriptAnalyticsPath())) return;
  const db = openTranscriptAnalyticsDatabase();
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const calls = db.query("DELETE FROM tool_calls WHERE transcript_path = ?");
      const files = db.query("DELETE FROM analytics_files WHERE path = ?");
      for (const pathname of paths) { calls.run(pathname); files.run(pathname); }
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* not open */ }
      throw error;
    }
  } finally {
    db.close();
  }
}

export interface AnalyticsCoverage {
  engine: string;
  files: number;
  calls: number;
  errors: number;
}

/** Per-engine totals of the store, read-only; empty when it does not exist. */
export function transcriptAnalyticsCoverage(): AnalyticsCoverage[] {
  const filename = transcriptAnalyticsPath();
  if (!fs.existsSync(filename)) return [];
  const Database = sqliteDatabase();
  const db = observeSqlite(new Database(filename, { readonly: true, strict: true }), "transcript-analytics");
  try {
    db.exec("PRAGMA busy_timeout = 1000; PRAGMA query_only = ON;");
    const files = new Map(db.query<{ engine: string; files: number }, []>(
      "SELECT engine, COUNT(*) AS files FROM analytics_files GROUP BY engine",
    ).all().map((row) => [row.engine, row.files]));
    const calls = db.query<{ engine: string; calls: number; errors: number }, []>(
      "SELECT engine, COUNT(*) AS calls, SUM(is_error = 1) AS errors FROM tool_calls GROUP BY engine",
    ).all();
    const engines = new Set([...files.keys(), ...calls.map((row) => row.engine)]);
    return [...engines].sort().map((engine) => {
      const row = calls.find((candidate) => candidate.engine === engine);
      return { engine, files: files.get(engine) ?? 0, calls: row?.calls ?? 0, errors: row?.errors ?? 0 };
    });
  } finally {
    db.close();
  }
}

/* The Viewer's live pass. It starts after the message index committed and is
   never awaited by it: one pass at a time, the newest inventory waiting, each
   pass bounded in bytes so a large first backfill moves forward over several
   scans instead of holding the process. */
const LIVE_PASS_BYTES = 64 * 1024 * 1024;

interface LiveState {
  running: Promise<void> | null;
  pending: readonly AnalyticsSource[] | null;
}

const host = globalThis as typeof globalThis & { __llvTranscriptAnalytics?: LiveState };

function liveState(): LiveState {
  return host.__llvTranscriptAnalytics ??= { running: null, pending: null };
}

export function scheduleTranscriptAnalytics(
  sources: readonly AnalyticsSource[],
  run: (sources: readonly AnalyticsSource[]) => Promise<unknown> = (input) =>
    performanceSpans.wait("transcript.analytics", () => indexTranscriptAnalytics(input, { byteBudget: LIVE_PASS_BYTES })),
): Promise<void> {
  const state = liveState();
  state.pending = sources;
  if (state.running) return state.running;
  const loop = (async () => {
    while (state.pending) {
      const next = state.pending;
      state.pending = null;
      try {
        await run(next);
      } catch (error) {
        console.error(`[transcript analytics] pass failed: ${error instanceof Error ? error.message : String(error)}; the next scan retries`);
      }
    }
  })();
  state.running = loop.finally(() => { if (state.running === tracked) state.running = null; });
  const tracked = state.running;
  return tracked;
}
