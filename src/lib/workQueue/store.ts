import type { Database, SQLQueryBindings } from "bun:sqlite";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { cpuAdmissionFile } from "@/lib/runtime/cpuAdmission";
import { instanceCpuAdmissionFile } from "@/lib/runtime/cpuAdmissionScope";
import { yieldToRuntime } from "@/lib/cooperative";
import { WORK_PRIORITIES } from "./input";

const priorityEvents = "(transition='requested' OR (transition IN ('amended','reordered')"
  + " AND json_extract(detail,'$.priorityChanged')=1))";
const cancelledRunning = "status='running' AND json_extract(reason,'$.code')='cancelled'";
const pendingTarget = "status IN ('queued','admitted') AND (pipeline_id IS NOT NULL OR task_ids<>'[]')";

const SCHEMA = `CREATE TABLE IF NOT EXISTS work_entries (
  id TEXT PRIMARY KEY,                 -- "wq_" + 12 lowercase hex
  seq INTEGER UNIQUE NOT NULL,         -- creation order
  install TEXT NOT NULL,               -- installation id of the writing Viewer
  project TEXT NOT NULL,               -- canonical project key
  task_ids TEXT NOT NULL,              -- JSON array of board task ids, may be empty
  kind TEXT NOT NULL CHECK (kind IN ('stage','launch','publication')),
  pipeline_id TEXT, stage_id TEXT,     -- required for kind stage and publication
  attempt INTEGER, launch_id TEXT,     -- filled when an attempt or launch binds
  capability_digest TEXT,              -- sha256 of the bound launch's LLV_SPAWN_CAPABILITY
  scope_unit TEXT, scope_boot TEXT,    -- the bound host's cgroup scope and boot
  manifest_ref TEXT NOT NULL,          -- evidence copy of the manifest
  manifest_sha256 TEXT NOT NULL,
  manifest_summary TEXT NOT NULL,      -- at most 500 characters: steps, files, modes
  tree TEXT,                           -- git tree the manifest runs on, when one exists
  estimate_ms INTEGER NOT NULL,
  limit_ms INTEGER NOT NULL,           -- hard limit, estimate_ms <= limit_ms <= 4 h
  start_window_ms INTEGER NOT NULL,    -- default 15 min from the go to the start
  cpu_set TEXT, workers INTEGER,       -- requested CPU list ("16-23") and worker cap
  priority TEXT NOT NULL CHECK (priority IN ('incident','operator-request','normal','low')),
  priority_reason TEXT,                -- at most 200 characters
  rank REAL NOT NULL,                  -- order inside the class; requested_at by default
  placed_before TEXT, placed_after TEXT, -- explicit adjacency, while both neighbours remain adjacent
  requested_at INTEGER NOT NULL,
  requested_by TEXT NOT NULL,          -- JSON {role, conversationId, project}
  supersedes TEXT,                     -- the entry this one replaces after expiry or refusal
  status TEXT NOT NULL CHECK (status IN ('queued','admitted','running','settled','refused','expired')),
  go_at INTEGER, go_by TEXT, go_reason TEXT,
  admit_by INTEGER,                    -- go_at + start_window_ms
  started_at INTEGER, ends_by INTEGER, -- started_at + limit_ms
  receipt TEXT,                        -- JSON, §1.5
  reason TEXT,                         -- JSON {code, text} for refused and expired
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS work_entries_live ON work_entries(status, priority, rank, seq)
  WHERE status IN ('queued','admitted','running');
CREATE UNIQUE INDEX IF NOT EXISTS work_entries_bound_capability ON work_entries(capability_digest)
  WHERE status IN ('admitted','running') AND capability_digest IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_entries_bound_scope ON work_entries(scope_unit)
  WHERE status IN ('admitted','running') AND scope_unit IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS work_entries_one_live_stage ON work_entries(pipeline_id, stage_id)
  WHERE status IN ('queued','admitted','running') AND pipeline_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_entries_queued_rank ON work_entries(priority, rank, seq, estimate_ms, id)
  WHERE status='queued';
CREATE INDEX IF NOT EXISTS work_entries_queued_fifo ON work_entries(priority, requested_at, seq)
  WHERE status='queued' AND placed_before IS NULL AND placed_after IS NULL;

CREATE TABLE IF NOT EXISTS work_runs (                -- one row per heavy command bound to an entry
  entry TEXT,                          -- NULL for an allowed unmanaged caller (§3.6)
  ticket TEXT NOT NULL PRIMARY KEY,    -- the gate-slot queue key
  owner TEXT NOT NULL,                 -- JSON process identity of the gate-slot shell
  caller TEXT NOT NULL,                -- JSON {via: capability|scope|publication|unmanaged, project?, pipeline?, stage?}
  run_id TEXT, log TEXT,               -- recorder run id and log, when recorded
  command_digest TEXT NOT NULL,
  bound_at INTEGER NOT NULL, deadline_at INTEGER NOT NULL,
  exit INTEGER, released_at INTEGER
);
CREATE INDEX IF NOT EXISTS work_runs_entry ON work_runs(entry);
CREATE INDEX IF NOT EXISTS work_runs_live ON work_runs(entry) WHERE released_at IS NULL;

CREATE TABLE IF NOT EXISTS work_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entry TEXT, at INTEGER NOT NULL, actor TEXT NOT NULL,
  transition TEXT NOT NULL,            -- requested, amended, reordered, admitted, started, run-bound,
                                       -- run-released, settled, refused, expired, unadmitted-run, stale
  detail TEXT NOT NULL,                -- JSON, bounded to 1 KB
  note TEXT                            -- reorder or extension reason
);
CREATE TABLE IF NOT EXISTS work_consumers (install TEXT PRIMARY KEY, event_seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS work_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode IN ('manual','auto')),
  enforcement TEXT NOT NULL CHECK (enforcement IN ('off','observe','enforce')),
  unmanaged TEXT NOT NULL CHECK (unmanaged IN ('allow','refuse')),
  concurrency INTEGER NOT NULL CHECK (concurrency BETWEEN 1 AND 4),
  changed_at INTEGER, changed_by TEXT
);

CREATE INDEX IF NOT EXISTS work_entries_finished ON work_entries(updated_at, seq)
  WHERE status IN ('settled','refused','expired');
CREATE INDEX IF NOT EXISTS work_entries_admit_deadline ON work_entries(admit_by, seq) WHERE status='admitted';
CREATE INDEX IF NOT EXISTS work_entries_run_deadline ON work_entries(ends_by, seq) WHERE status='running';
CREATE INDEX IF NOT EXISTS work_entries_cancelled ON work_entries(seq) WHERE ${cancelledRunning};
CREATE INDEX IF NOT EXISTS work_entries_pending_target ON work_entries(install, seq) WHERE ${pendingTarget};
CREATE INDEX IF NOT EXISTS work_entries_stage_history ON work_entries(install, pipeline_id, stage_id, seq)
  WHERE pipeline_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_events_entry ON work_events(entry);
CREATE INDEX IF NOT EXISTS work_events_cancel_actor ON work_events(entry, seq) WHERE transition='cancelled';
CREATE INDEX IF NOT EXISTS work_events_priority_actor ON work_events(entry, seq) WHERE ${priorityEvents};
CREATE INDEX IF NOT EXISTS work_events_settings ON work_events(seq) WHERE entry IS NULL AND transition='settings';
CREATE INDEX IF NOT EXISTS work_events_settings_age ON work_events(at, seq) WHERE entry IS NULL AND transition='settings';
CREATE UNIQUE INDEX IF NOT EXISTS work_events_request ON work_events(json_extract(detail, '$.key'))
  WHERE json_extract(detail, '$.key') IS NOT NULL;
INSERT OR IGNORE INTO work_settings(id, mode, enforcement, unmanaged, concurrency)
  VALUES (1, 'manual', 'off', 'allow', 1);
`;

export type WorkPriority = typeof WORK_PRIORITIES[number];
type LiveStatus = "queued" | "admitted" | "running";
type WorkStatus = LiveStatus | "settled" | "refused" | "expired";
export type WorkActor = { role: "stage" | "seat" | "legatus" | "operator" | "agent" | "engine" | "expiry"; conversationId: string | null; project: string | null };
type RefusalCode = "withdrawn" | "cancelled" | "refused" | "superseded" | "task-done" | "lane-closed";
type RefusalReason = { code: RefusalCode; text: string };
type Reason = RefusalReason | { code: "start-window" | "hard-limit"; text: string };

export const WORK_LIMIT_MS = 4 * 60 * 60_000;
export const WORK_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const WORK_START_WINDOW_MS = 15 * 60_000;
export const newWorkEntryId = () => "wq_" + randomBytes(6).toString("hex");

export class WorkQueueError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) {
    super(message);
  }
}

export function workQueueFile(isolatedStateDir?: string | null): string {
  return path.join(path.dirname(cpuAdmissionFile(isolatedStateDir)), "work-queue.sqlite");
}

export function instanceWorkQueueFile(): string {
  return path.join(path.dirname(instanceCpuAdmissionFile()), "work-queue.sqlite");
}

type Binding = {
  attempt: number | null;
  launchId: string | null;
  capabilityDigest: string | null;
  scopeUnit: string | null;
  scopeBoot: string | null;
};
type Manifest = { manifestRef: string; manifestSha256: string; manifestSummary: string; tree: string | null };
type Resources = { estimateMs: number; limitMs: number; cpuSet: string | null; workers: number | null };

export type WorkRequest = Manifest & Resources & {
  id: string;
  install: string;
  project: string;
  taskIds: string[];
  kind: "stage" | "launch" | "publication";
  pipelineId: string | null;
  stageId: string | null;
  startWindowMs: number;
  priority: WorkPriority;
  priorityReason: string | null;
  supersedes: string | null;
};

type WorkRunReceipt = { runId: string | null; log: string | null; exit: number | null; releasedAt: number | null; commandDigest: string };
type WorkReceipt = {
  exit: number | null;
  signal: string | null;
  releasedAt: number;
  by: "stage" | "engine" | "expiry" | "legatus" | "operator";
  runs: WorkRunReceipt[];
  summary: string | null;
  thermal: { policy: unknown; reading: unknown } | null;
};

export type WorkEntry = WorkRequest & Binding & {
  seq: number;
  rank: number;
  requestedAt: number;
  requestedBy: WorkActor;
  status: WorkStatus;
  goAt: number | null;
  goBy: WorkActor | null;
  goReason: string | null;
  admitBy: number | null;
  startedAt: number | null;
  endsBy: number | null;
  receipt: WorkReceipt | null;
  reason: Reason | null;
  revision: number;
  updatedAt: number;
};

type JsonFields = "taskIds" | "requestedBy" | "goBy" | "receipt" | "reason";
type WorkRow = Omit<WorkEntry, JsonFields> & { taskIds: string; requestedBy: string }
  & Record<Exclude<JsonFields, "taskIds" | "requestedBy">, string | null>;
const columns = {
  id: "id", seq: "seq", install: "install", project: "project", taskIds: "task_ids", kind: "kind",
  pipelineId: "pipeline_id", stageId: "stage_id", attempt: "attempt", launchId: "launch_id",
  capabilityDigest: "capability_digest", scopeUnit: "scope_unit", scopeBoot: "scope_boot",
  manifestRef: "manifest_ref", manifestSha256: "manifest_sha256", manifestSummary: "manifest_summary", tree: "tree",
  estimateMs: "estimate_ms", limitMs: "limit_ms", startWindowMs: "start_window_ms", cpuSet: "cpu_set", workers: "workers",
  priority: "priority", priorityReason: "priority_reason", rank: "rank", requestedAt: "requested_at",
  requestedBy: "requested_by", supersedes: "supersedes", status: "status", goAt: "go_at", goBy: "go_by",
  goReason: "go_reason", admitBy: "admit_by", startedAt: "started_at", endsBy: "ends_by", receipt: "receipt",
  reason: "reason", revision: "revision", updatedAt: "updated_at",
} satisfies Record<keyof WorkEntry, string>;
const selectEntry = Object.entries(columns).map(([field, column]) => column + " AS " + field).join(", ");
const live = "status IN ('queued','admitted','running')";
const due = "((status='admitted' AND admit_by <= $now) OR (status='running' AND ends_by <= $now))";
const finished = "status IN ('settled','refused','expired')";

function decode(row: WorkRow): WorkEntry {
  return { ...row, taskIds: JSON.parse(row.taskIds), requestedBy: JSON.parse(row.requestedBy),
    goBy: row.goBy && JSON.parse(row.goBy), receipt: row.receipt && JSON.parse(row.receipt),
    reason: row.reason && JSON.parse(row.reason) };
}

function encode(fields: Partial<WorkEntry>): [string, SQLQueryBindings][] {
  return (Object.entries(fields) as [keyof WorkEntry, WorkEntry[keyof WorkEntry]][]).map(([key, value]) =>
    [columns[key], value !== null && typeof value === "object" ? JSON.stringify(value) : value]);
}

type SettingsValues = { mode: "manual" | "auto"; enforcement: "off" | "observe" | "enforce"; unmanaged: "allow" | "refuse"; concurrency: number };
export type WorkSettings = SettingsValues & { revision: number; changedAt: number | null; changedBy: WorkActor | null };
export type WorkSelection = { install?: string; projects?: readonly string[]; pipelineId?: string; stageId?: string; conversationId?: string; launchId?: string; entryId?: string };
type Scheduled = { entry: WorkEntry; position: number; etaStartAt: number; etaEndAt: number; basis: string };
type WorkRead = { settings: WorkSettings; concurrencyAvailable: boolean; active: WorkEntry[]; queued: Scheduled[]; settled: WorkEntry[];
  priorityActors: Map<string, WorkActor> };
export type MutationReceipt = { entryId: string; revision: number; status: WorkStatus; endsBy: number | null; deadlineAt: number | null; cpuSet: string | null }
  | { revision: number; settings: SettingsValues };
type WorkOperation = { key: string; digest: string };

const defaults: WorkSettings = { mode: "manual", enforcement: "off", unmanaged: "allow", concurrency: 1,
  revision: 0, changedAt: null, changedBy: null };
const expiryActor: WorkActor = { role: "expiry", conversationId: null, project: null };
const engineActor: WorkActor = { role: "engine", conversationId: null, project: null };
export const WORK_QUEUE_READ_BATCH_SIZE = 128;
const WORK_QUEUE_READ_BUDGET_MS = 5_000;

export function queuedRankQuery(resume: boolean, match: string) {
  return "SELECT id, rank, seq, estimate_ms AS estimateMs, (1" + match + ") AS matched"
    + " FROM work_entries INDEXED BY work_entries_queued_rank WHERE status='queued' AND priority=$priority"
    + (resume ? " AND (rank,seq)>($rank,$seq)" : "") + " ORDER BY rank,seq LIMIT " + WORK_QUEUE_READ_BATCH_SIZE;
}

const history = {
  finished: { index: "work_entries_finished", time: "updated_at", where: finished },
  admitted: { index: "work_entries_admit_deadline", time: "admit_by", where: "status='admitted'" },
  running: { index: "work_entries_run_deadline", time: "ends_by", where: "status='running'" },
} as const;
type HistoryKind = keyof typeof history;
const activeSource = "(SELECT * FROM work_entries INDEXED BY " + history.admitted.index + " WHERE status='admitted' AND admit_by>$now"
  + " UNION ALL SELECT * FROM work_entries INDEXED BY " + history.running.index + " WHERE status='running' AND ends_by>$now)";

export const maintenanceQueries = {
  admitted: "SELECT " + selectEntry + " FROM work_entries INDEXED BY work_entries_admit_deadline"
    + " WHERE status='admitted' AND admit_by<=? ORDER BY admit_by,seq LIMIT ?",
  running: "SELECT " + selectEntry + " FROM work_entries INDEXED BY work_entries_run_deadline"
    + " WHERE status='running' AND ends_by<=? ORDER BY ends_by,seq LIMIT ?",
  cancelled: "SELECT " + selectEntry + " FROM work_entries INDEXED BY work_entries_cancelled WHERE "
    + cancelledRunning + " AND seq>? ORDER BY seq LIMIT ?",
  targets: "SELECT " + selectEntry + " FROM work_entries INDEXED BY work_entries_pending_target WHERE "
    + pendingTarget + " AND install=? AND seq>? ORDER BY seq LIMIT ?",
} as const;

export function recentHistoryQuery(kind: HistoryKind, resume: boolean, match: string) {
  const { index, time, where } = history[kind];
  return "SELECT id, " + time + " AS at, seq, (1" + match + ") AS matched FROM work_entries INDEXED BY " + index
    + " WHERE " + where + (resume ? " AND (" + time + ",seq)<($at,$seq)" : kind === "finished" ? "" : " AND " + time + "<=$now")
    + " ORDER BY " + time + " DESC,seq DESC LIMIT " + WORK_QUEUE_READ_BATCH_SIZE;
}

function checkReadBudget(deadline: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (performance.now() >= deadline)
    throw new WorkQueueError("queue-read-timeout", "The WORK queue read exceeded its time budget.", 503);
}

function selected(filter: WorkSelection) {
  const values: Record<string, SQLQueryBindings> = {};
  const clauses: string[] = [];
  for (const [key, value] of Object.entries(filter)) {
    if (value === undefined) continue;
    if (key === "projects") {
      values.projects = JSON.stringify(value);
      clauses.push("project IN (SELECT value FROM json_each($projects))");
      continue;
    }
    if (key === "launchId" && !filter.conversationId) continue;
    values[key] = value;
    if (key === "conversationId") clauses.push("(json_extract(requested_by, '$.conversationId') = $conversationId"
      + (filter.launchId ? " OR launch_id = $launchId)" : ")"));
    else if (key !== "launchId") clauses.push((key === "entryId" ? "id" : columns[key as keyof WorkEntry]) + " = $" + key);
  }
  return { sql: clauses.length ? " AND " + clauses.join(" AND ") : "", values };
}

function expiryReason(entry: WorkEntry, now: number): { reason: Reason; at: number } | null {
  if (entry.status === "admitted" && entry.admitBy !== null && entry.admitBy <= now)
    return { reason: { code: "start-window", text: "The admission start window ended." }, at: entry.admitBy };
  if (entry.status === "running" && entry.endsBy !== null && entry.endsBy <= now)
    return { reason: { code: "hard-limit", text: "The running time limit ended." }, at: entry.endsBy };
  return null;
}

function timing(input: { estimateMs: number; limitMs: number }) {
  if (!Number.isSafeInteger(input.estimateMs) || !Number.isSafeInteger(input.limitMs)
    || input.estimateMs <= 0 || input.limitMs < input.estimateMs || input.limitMs > WORK_LIMIT_MS)
    throw new WorkQueueError("invalid-time", "Estimate and limit must be positive, with estimate ≤ limit ≤ 4 hours.", 400);
}

function checkRevision(actual: number, expected: number) {
  if (actual !== expected) throw new WorkQueueError("revision-conflict", "The queue item changed. Read its current revision and retry.");
}

function initializeQueue(sqlite: typeof import("bun:sqlite"), filename: string) {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = filename + "." + randomUUID() + ".tmp";
  fs.closeSync(fs.openSync(temporary, "wx", 0o600));
  try {
    const db = new sqlite.Database(temporary, { strict: true });
    try {
      db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
      db.transaction(() => db.exec(SCHEMA + "PRAGMA user_version=1;")).immediate();
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally { db.close(); }
    // Publish only a complete database. A peer can win first use without
    // having its database replaced or its sidecars removed by this writer.
    try { fs.linkSync(temporary, filename); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  } finally {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) fs.rmSync(temporary + suffix, { force: true });
  }
}

export class WorkQueueStore {
  private db: Database;
  constructor(readonly filename = instanceWorkQueueFile(), options: { readonly?: boolean } = {}) {
    const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
    if (!sqlite) throw new Error("The WORK queue requires the Bun runtime.");
    if (!options.readonly && !fs.existsSync(filename)) initializeQueue(sqlite, filename);
    this.db = new sqlite.Database(filename, options.readonly ? { readonly: true, strict: true } : { readwrite: true, strict: true });
    try {
      this.db.exec("PRAGMA busy_timeout=0");
      const version = this.db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
      if (version !== 1) throw new Error("The WORK queue schema is unavailable.");
      if (!options.readonly) this.db.exec("PRAGMA synchronous=FULL");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  private raw(id: string): WorkEntry | null {
    const row = this.db.query<WorkRow, [string]>("SELECT " + selectEntry + " FROM work_entries WHERE id=?").get(id);
    return row && decode(row);
  }

  private view(entry: WorkEntry, now: number): WorkEntry {
    const expiry = expiryReason(entry, now);
    return expiry ? { ...entry, status: "expired", reason: expiry.reason, updatedAt: expiry.at,
      receipt: this.receipt(entry.id, expiryActor, expiry.at, {}) } : entry;
  }

  get(id: string, now: number): WorkEntry | null {
    const entry = this.raw(id);
    return entry && this.view(entry, now);
  }

  settings(): WorkSettings {
    const row = this.db.query<Omit<WorkSettings, "changedBy"> & { changedBy: string | null }, []>(
      "SELECT mode, enforcement, unmanaged, concurrency, changed_at AS changedAt, changed_by AS changedBy,"
      + " COALESCE((SELECT MAX(seq) FROM work_events WHERE entry IS NULL AND transition='settings'), 0) AS revision FROM work_settings").get();
    return row ? { ...row, changedBy: row.changedBy && JSON.parse(row.changedBy) } : defaults;
  }

  private event(entry: string | null, at: number, actor: WorkActor, transition: string, detail: object = {}, note: string | null = null) {
    return Number(this.db.query("INSERT INTO work_events(entry, at, actor, transition, detail, note) VALUES (?,?,?,?,?,?)")
      .run(entry, at, JSON.stringify(actor), transition, JSON.stringify(detail), note).lastInsertRowid);
  }

  replay(operation: WorkOperation, authorize: (answer: MutationReceipt) => void): MutationReceipt | null {
    const row = this.db.query<{ detail: string }, [string]>(
        "SELECT detail FROM work_events WHERE json_extract(detail, '$.key') = ? AND json_extract(detail, '$.key') IS NOT NULL").get(operation.key);
    if (!row) return null;
    const previous = JSON.parse(row.detail) as WorkOperation & { answer: MutationReceipt };
    if (previous.digest !== operation.digest) throw new WorkQueueError("request-conflict", "The request key already identifies another operation.");
    authorize(previous.answer);
    return previous.answer;
  }

  /** Route retries share the transition's transaction and retention. */
  perform(operation: WorkOperation, run: () => MutationReceipt, authorizeReplay: (answer: MutationReceipt) => void,
    rollback?: () => void): MutationReceipt {
    return this.db.transaction(() => {
      const previous = this.replay(operation, authorizeReplay);
      if (previous) return previous;
      try {
        const answer = run();
        const last = this.db.query<{ seq: number; detail: string }, []>("SELECT seq, detail FROM work_events ORDER BY seq DESC LIMIT 1").get()!;
        const detail = JSON.stringify({ ...JSON.parse(last.detail), ...operation, answer });
        if (Buffer.byteLength(detail) > 1024) throw new WorkQueueError("event-too-large", "Queue event exceeds its storage bound.");
        this.db.query("UPDATE work_events SET detail=? WHERE seq=?").run(detail, last.seq);
        return answer;
      } catch (error) {
        // The writer transaction still excludes another request reusing these
        // bytes. A failure at COMMIT leaves any published manifest for replay.
        rollback?.();
        throw error;
      }
    }).immediate();
  }

  hasLivePipelineEntry(pipelineId: string, now: number, stageId?: string): boolean {
    return this.db.query("SELECT 1 FROM work_entries WHERE " + live
      + " AND pipeline_id IS NOT NULL AND pipeline_id=$pipelineId" + (stageId === undefined ? "" : " AND stage_id=$stageId")
      + " AND NOT " + due + " LIMIT 1")
      .get({ pipelineId, now, ...(stageId !== undefined && { stageId }) }) !== null;
  }

  enqueue(input: WorkRequest, actor: WorkActor, now: number, targetLaunchId: string | null = null): WorkEntry {
    return this.db.transaction(() => {
      timing(input);
      if ((input.kind !== "launch" && (!input.pipelineId || !input.stageId))
        || (input.kind === "launch" && (input.pipelineId || input.stageId)))
        throw new WorkQueueError("invalid-target", "A stage or publication needs its pipeline and stage.", 400);
      if (input.startWindowMs <= 0 || input.startWindowMs > WORK_LIMIT_MS)
        throw new WorkQueueError("invalid-time", "Start window exceeds its bound.", 400);
      if (input.pipelineId) {
        const row = this.db.query<WorkRow, [string, string]>("SELECT " + selectEntry + " FROM work_entries WHERE " + live
          + " AND pipeline_id=? AND stage_id=?").get(input.pipelineId, input.stageId!);
        if (row) {
          const previous = decode(row);
          const expiry = expiryReason(previous, now);
          if (!expiry) throw new WorkQueueError("stage-already-queued", "This stage already has a live WORK entry.");
          this.expireEntry(previous, expiry);
          input = { ...input, supersedes: input.supersedes ?? (previous.project === input.project ? previous.id : null) };
        } else if (!input.supersedes) {
          const previous = this.db.query<{ id: string; status: WorkStatus }, [string, string, string, string]>(
            "SELECT id, status FROM work_entries WHERE install=? AND pipeline_id=? AND stage_id=? AND project=? ORDER BY seq DESC LIMIT 1")
            .get(input.install, input.pipelineId, input.stageId!, input.project);
          if (previous && ["refused", "expired"].includes(previous.status)) input = { ...input, supersedes: previous.id };
        }
      }
      if (input.supersedes) {
        const prior = this.raw(input.supersedes);
        if (!prior || !["refused", "expired"].includes(prior.status) || prior.install !== input.install || prior.project !== input.project
          || prior.kind !== input.kind || prior.pipelineId !== input.pipelineId || prior.stageId !== input.stageId
          || input.kind === "launch" && prior.requestedBy.conversationId !== actor.conversationId)
          throw new WorkQueueError("invalid-supersedes", "The replaced entry must be an expired or refused entry for this work.");
      }
      const seq = this.event(input.id, now, actor, "requested");
      const entry: WorkEntry = { ...input, seq, rank: this.fifoRank({ id: input.id, requestedAt: now, seq }, input.priority),
        requestedAt: now, requestedBy: actor, status: "queued",
        attempt: null, launchId: targetLaunchId, capabilityDigest: null, scopeUnit: null, scopeBoot: null, goAt: null,
        goBy: null, goReason: null, admitBy: null, startedAt: null, endsBy: null, receipt: null, reason: null,
        revision: 1, updatedAt: now };
      const fields = encode(entry);
      this.db.query("INSERT INTO work_entries(" + fields.map(([name]) => name).join(",") + ") VALUES ("
        + fields.map(() => "?").join(",") + ")").run(...fields.map(([, value]) => value));
      return entry;
    }).immediate();
  }

  private change(entry: WorkEntry, patch: Partial<WorkEntry>, actor: WorkActor, now: number, transition: string,
    detail: object = {}, note?: string) {
    const next = { ...patch, revision: entry.revision + 1, updatedAt: now };
    const fields = encode(next);
    const result = this.db.query("UPDATE work_entries SET " + fields.map(([name]) => name + "=?").join(",")
      + " WHERE id=? AND revision=?").run(...fields.map(([, value]) => value), entry.id, entry.revision);
    if (result.changes !== 1) throw new WorkQueueError("revision-conflict", "The queue item changed. Read its current revision and retry.");
    this.event(entry.id, now, actor, transition, detail, note);
    return { ...entry, ...next };
  }

  private transition(id: string, revision: number, now: number, states: LiveStatus[], apply: (entry: WorkEntry) => WorkEntry) {
    return this.db.transaction(() => {
      const entry = this.raw(id);
      if (!entry) throw new WorkQueueError("entry-not-found", "WORK entry is unavailable.", 404);
      checkRevision(entry.revision, revision);
      if (expiryReason(entry, now)) throw new WorkQueueError("entry-expired", "The WORK entry has expired.");
      if (!states.some(state => entry.status === state)) throw new WorkQueueError("invalid-transition", "The entry is " + entry.status + ".");
      return apply(entry);
    }).immediate();
  }

  amend(id: string, revision: number, actor: WorkActor, now: number,
    patch: Partial<Manifest & Resources & { priority: WorkPriority; priorityReason: string | null }>) {
    return this.transition(id, revision, now, ["queued"], entry => {
      timing({ ...entry, ...patch });
      if (patch.priority && WORK_PRIORITIES.indexOf(patch.priority) < WORK_PRIORITIES.indexOf(entry.priority))
        throw new WorkQueueError("priority-increase", "An amendment can only lower its priority.");
      let rank = entry.rank;
      if (patch.priority && patch.priority !== entry.priority) {
        rank = this.fifoRank(entry, patch.priority);
        this.setPlacement(id);
      }
      const priorityChanged = patch.priority !== undefined && patch.priority !== entry.priority;
      return this.change(entry, { ...patch, rank, ...(priorityChanged && { priorityReason: patch.priorityReason ?? null }) },
        actor, now, "amended", { priorityChanged });
    });
  }

  reorder(id: string, revision: number, actor: WorkActor, now: number,
    input: { priority?: WorkPriority; before?: string; after?: string; reason: string }, allows: (entry: WorkEntry) => boolean) {
    return this.transition(id, revision, now, ["queued"], entry => {
      const referenceId = input.before ?? input.after;
      const reference = referenceId ? this.raw(referenceId) : null;
      if (referenceId && (!reference || reference.id === id || reference.status !== "queued"
        || !allows(reference) || input.priority && input.priority !== reference.priority))
        throw new WorkQueueError("invalid-neighbour", "The reorder neighbour is unavailable in the requested class.");
      const priority = input.priority ?? reference?.priority ?? entry.priority;
      const rank = reference ? this.neighbourRank(id, reference, Boolean(input.before))
        : priority === entry.priority ? entry.rank : this.fifoRank(entry, priority);
      if (reference || priority !== entry.priority) this.setPlacement(id, input.before, input.after);
      const priorityChanged = priority !== entry.priority;
      return this.change(entry, { priority, rank, ...(priorityChanged && { priorityReason: input.reason }) },
        actor, now, "reordered", { priorityChanged }, input.reason);
    });
  }

  private fifoRank(entry: Pick<WorkEntry, "id" | "requestedAt" | "seq">, priority: WorkPriority): number {
    type Placement = { id: string; rank: number; seq: number; placedBefore: string | null; placedAfter: string | null };
    const projection = "id,rank,seq,placed_before AS placedBefore,placed_after AS placedAfter";
    let successor = this.db.query<Placement, [string, number, number]>("SELECT " + projection
      + " FROM work_entries WHERE status='queued' AND priority=? AND placed_before IS NULL AND placed_after IS NULL AND (requested_at,seq)>(?,?)"
      + " ORDER BY requested_at,seq LIMIT 1").get(priority, entry.requestedAt, entry.seq);
    if (successor) {
      // Start at the next FIFO request. Walk past any explicit neighbour
      // pairs crossing the insertion point so that the new row splits none.
      const previous = this.db.query<Placement, [string, number, number]>("SELECT " + projection
        + " FROM work_entries WHERE status='queued' AND priority=? AND (rank,seq)<(?,?) ORDER BY rank DESC,seq DESC LIMIT 1");
      for (;;) {
        const left = previous.get(priority, successor.rank, successor.seq);
        if (!left || (left.placedBefore !== successor.id && successor.placedAfter !== left.id)) break;
        successor = left;
      }
      return this.neighbourRank(entry.id, { ...successor, priority }, true);
    }
    const last = this.db.query<{ rank: number; seq: number }, [string]>("SELECT rank,seq FROM work_entries WHERE status='queued'"
      + " AND priority=? ORDER BY rank DESC, seq DESC LIMIT 1").get(priority);
    return last ? Math.max(last.rank + (last.seq < entry.seq ? 0 : 1), entry.requestedAt) : entry.requestedAt;
  }

  private setPlacement(id: string, before?: string, after?: string) {
    this.db.query("UPDATE work_entries SET placed_before=?, placed_after=? WHERE id=?").run(before ?? null, after ?? null, id);
  }

  private neighbourRank(id: string, reference: Pick<WorkEntry, "id" | "priority" | "rank" | "seq">, before: boolean): number {
    const compare = before ? "<" : ">";
    const order = before ? "DESC" : "ASC";
    const neighbour = this.db.query<{ rank: number }, [string, string, number, number]>(
      "SELECT rank FROM work_entries WHERE status='queued' AND priority=? AND id<>? AND (rank,seq)" + compare
      + "(?,?) ORDER BY rank " + order + ", seq " + order + " LIMIT 1")
      .get(reference.priority, id, reference.rank, reference.seq);
    const rank = neighbour ? (neighbour.rank + reference.rank) / 2 : reference.rank + (before ? -1 : 1);
    if (rank !== reference.rank && rank !== neighbour?.rank) return rank;
    // Same-millisecond requests and repeated midpoint moves can exhaust rank
    // spacing. Compact only the destination class, retaining its exact order.
    this.db.query("WITH ordered AS MATERIALIZED (SELECT id, row_number() OVER (ORDER BY rank,seq) AS n"
      + " FROM work_entries WHERE status='queued' AND priority=?)"
      + " UPDATE work_entries SET rank=(SELECT n FROM ordered WHERE ordered.id=work_entries.id)"
      + " WHERE id IN (SELECT id FROM ordered)").run(reference.priority);
    return this.raw(reference.id)!.rank + (before ? -0.5 : 0.5);
  }

  private activeCount(now: number) {
    return this.db.query<{ count: number }, { now: number }>(
      "SELECT (SELECT COUNT(*) FROM work_entries WHERE status='admitted' AND admit_by>$now)"
      + " + (SELECT COUNT(*) FROM work_entries WHERE status='running' AND ends_by>$now) AS count").get({ now })!.count;
  }

  admit(id: string, revision: number, actor: WorkActor, now: number,
    input: { reason?: string; force?: boolean; binding?: Binding }) {
    return this.transition(id, revision, now, ["queued"], entry => {
      if (!(input.force && actor.role === "operator") && this.activeCount(now) >= this.settings().concurrency)
        throw new WorkQueueError("concurrency", "The WORK queue has no admission capacity.");
      const binding = input.binding;
      if (binding?.capabilityDigest) this.assertAvailableCapability(binding.capabilityDigest, id, now);
      return this.change(entry, { ...binding, status: "admitted", goAt: now, goBy: actor, goReason: input.reason ?? null,
        admitBy: now + entry.startWindowMs }, actor, now, "admitted");
    });
  }

  private assertAvailableCapability(digest: string, id: string, now: number) {
    const row = this.db.query<WorkRow, [string, string]>("SELECT " + selectEntry
      + " FROM work_entries WHERE capability_digest=? AND status IN ('admitted','running') AND id<>?").get(digest, id);
    if (!row) return;
    const entry = decode(row);
    const expiry = expiryReason(entry, now);
    if (!expiry) throw new WorkQueueError("launch-already-bound", "The launch already has a live WORK entry.");
    this.expireEntry(entry, expiry);
  }

  start(id: string, revision: number, actor: WorkActor, now: number, binding: Binding) {
    return this.transition(id, revision, now, ["admitted"], entry => {
      for (const field of ["attempt", "launchId", "capabilityDigest", "scopeUnit", "scopeBoot"] as const)
        if (entry[field] !== null && entry[field] !== binding[field])
          throw new WorkQueueError("binding-conflict", "This entry is bound to another launch.");
      if (binding.capabilityDigest) this.assertAvailableCapability(binding.capabilityDigest, id, now);
      return this.change(entry, { ...binding, status: "running", startedAt: now, endsBy: now + entry.limitMs }, actor, now, "started");
    });
  }

  refuse(id: string, revision: number, actor: WorkActor, now: number, reason: RefusalReason) {
    return this.transition(id, revision, now, ["queued", "admitted"], entry =>
      this.change(entry, { status: "refused", reason }, actor, now, "refused", { code: reason.code }));
  }

  private receipt(id: string, actor: WorkActor, now: number, input: Partial<Pick<WorkReceipt, "exit" | "signal" | "summary" | "thermal">>): WorkReceipt {
    const runs = this.db.query<WorkRunReceipt, [string]>("SELECT run_id AS runId, log, exit, released_at AS releasedAt,"
      + " command_digest AS commandDigest FROM work_runs WHERE entry=? ORDER BY bound_at, ticket").all(id);
    const by = actor.role === "seat" || actor.role === "agent" ? "stage" : actor.role;
    return { exit: input.exit ?? runs.find(run => run.exit !== null && run.exit !== 0)?.exit
      ?? (runs.length && runs.every(run => run.exit === 0) ? 0 : null),
    signal: input.signal ?? null, releasedAt: now, by, runs, summary: input.summary ?? null, thermal: input.thermal ?? null };
  }

  private settle(entry: WorkEntry, actor: WorkActor, now: number, input: Partial<Pick<WorkReceipt, "exit" | "signal" | "summary" | "thermal">>) {
    if (this.db.query("SELECT 1 FROM work_runs WHERE entry=? AND released_at IS NULL LIMIT 1").get(entry.id))
      throw new WorkQueueError("runs-live", "The entry still has a live run.");
    return this.change(entry, { status: "settled", receipt: this.receipt(entry.id, actor, now, input) }, actor, now, "settled");
  }

  release(id: string, revision: number, actor: WorkActor, now: number,
    input: Partial<Pick<WorkReceipt, "exit" | "signal" | "summary" | "thermal">> & { runIds?: string[] } = {}) {
    return this.transition(id, revision, now, ["running"], entry => {
      for (const runId of input.runIds ?? [])
        if (!this.db.query("SELECT 1 FROM work_runs WHERE entry=? AND run_id=?").get(id, runId))
          throw new WorkQueueError("foreign-run", "Receipt run is not bound to this entry.");
      return this.settle(entry, actor, now, input);
    });
  }

  cancel(id: string, revision: number, actor: WorkActor, now: number, text: string) {
    const reason = { code: "cancelled" as const, text };
    return this.transition(id, revision, now, ["queued", "admitted", "running"], entry => {
      if (entry.status !== "running") return this.change(entry, { status: "refused", reason }, actor, now, "refused", { code: reason.code });
      if (entry.reason?.code === "cancelled") throw new WorkQueueError("already-cancelled", "The running entry is already cancelled.");
      if (this.db.query("SELECT 1 FROM work_runs WHERE entry=? AND released_at IS NULL LIMIT 1").get(id))
        return this.change(entry, { reason }, actor, now, "cancelled");
      return this.change(entry, { status: "settled", reason, receipt: this.receipt(id, actor, now, { summary: text }) },
        actor, now, "settled", { code: reason.code });
    });
  }

  extend(id: string, revision: number, actor: WorkActor, now: number, extraMs: number, reason: string) {
    return this.transition(id, revision, now, ["running"], entry => {
      if (entry.reason?.code === "cancelled" || this.db.query("SELECT 1 FROM work_events WHERE entry=? AND transition='extended' LIMIT 1").get(id))
        throw new WorkQueueError("extension-unavailable", "The entry is cancelled or has already used its extension.");
      if (!Number.isSafeInteger(extraMs) || extraMs <= 0 || extraMs > entry.limitMs / 2 || entry.limitMs + extraMs > WORK_LIMIT_MS)
        throw new WorkQueueError("invalid-extension", "The extension must be at most half the limit and keep the total within four hours.", 400);
      return this.change(entry, { limitMs: entry.limitMs + extraMs, endsBy: entry.endsBy! + extraMs }, actor, now,
        "extended", { extraMs }, reason);
    });
  }

  updateSettings(revision: number, actor: WorkActor, now: number, patch: Partial<SettingsValues>, formId?: string): WorkSettings {
    return this.db.transaction(() => {
      const previous = this.settings();
      checkRevision(previous.revision, revision);
      const next = { ...previous, ...patch, changedAt: now, changedBy: actor };
      this.db.query("UPDATE work_settings SET mode=?, enforcement=?, unmanaged=?, concurrency=?, changed_at=?, changed_by=? WHERE id=1")
        .run(next.mode, next.enforcement, next.unmanaged, next.concurrency, now, JSON.stringify(actor));
      next.revision = this.event(null, now, actor, "settings", { formId, patch });
      return next;
    }).immediate();
  }

  private expireEntry(entry: WorkEntry, { reason, at }: NonNullable<ReturnType<typeof expiryReason>>) {
    return this.change(entry, { status: "expired", reason, receipt: this.receipt(entry.id, expiryActor, at, {}) },
      expiryActor, at, "expired", { code: reason.code });
  }

  /** Reconcile one page while the caller holds pipeline mutation admission. */
  reconcileTargets(install: string, after: number, now: number,
    refusals: (entries: WorkEntry[]) => ReadonlyMap<string, RefusalReason>): number {
    const limit = 50;
    return this.db.transaction(() => {
      const entries = this.db.query<WorkRow, [string, number, number]>(maintenanceQueries.targets)
        .all(install, after, limit).map(decode);
      const reasons = refusals(entries);
      for (const entry of entries) {
        const reason = reasons.get(entry.id);
        if (reason && !expiryReason(entry, now))
          this.change(entry, { status: "refused", reason }, engineActor, now, "refused", { code: reason.code });
      }
      return entries.length === limit ? entries.at(-1)!.seq : 0;
    }).immediate();
  }

  /** A bounded maintenance pass; readers project the same expiry without writing. */
  maintain(now: number, batch = 50, cursor?: { cancelledAfter: number }) {
    const limit = Math.max(1, Math.min(50, Math.trunc(batch)));
    const { result, next } = this.db.transaction(() => {
      const expired = [maintenanceQueries.admitted, maintenanceQueries.running].flatMap(query =>
        this.db.query<WorkRow, [number, number]>(query).all(now, limit))
        .map(row => {
          const entry = decode(row);
          return { entry, expiry: expiryReason(entry, now)! };
        }).sort((a, b) => a.expiry.at - b.expiry.at || a.entry.seq - b.entry.seq).slice(0, limit);
      for (const { entry, expiry } of expired) this.expireEntry(entry, expiry);
      const cancelled = this.db.query<WorkRow, [number, number]>(maintenanceQueries.cancelled)
        .all(cursor?.cancelledAfter ?? 0, limit);
      const liveRun = this.db.query("SELECT 1 FROM work_runs WHERE entry=? AND released_at IS NULL LIMIT 1");
      const actor = this.db.query<{ actor: string }, [string]>("SELECT actor FROM work_events WHERE entry=?"
        + " AND transition='cancelled' ORDER BY seq DESC LIMIT 1");
      let settled = 0;
      for (const row of cancelled) {
        const entry = decode(row);
        if (expiryReason(entry, now) || liveRun.get(entry.id)) continue;
        this.settle(entry, JSON.parse(actor.get(entry.id)!.actor), now, { summary: entry.reason?.text });
        settled++;
      }
      const remove = this.db.query<{ id: string }, [number, number]>("SELECT id FROM work_entries WHERE " + finished
        + " AND updated_at<=? ORDER BY updated_at, seq LIMIT ?").all(now - WORK_RETENTION_MS, limit);
      for (const { id } of remove) {
        this.db.query("DELETE FROM work_runs WHERE entry=?").run(id);
        this.db.query("DELETE FROM work_events WHERE entry=?").run(id);
        this.db.query("DELETE FROM work_entries WHERE id=?").run(id);
      }
      this.db.query("DELETE FROM work_events WHERE seq IN (SELECT seq FROM work_events WHERE entry IS NULL AND transition='settings'"
        + " AND at<=? AND seq<>(SELECT MAX(seq) FROM work_events WHERE entry IS NULL AND transition='settings') ORDER BY at,seq LIMIT ?)")
        .run(now - WORK_RETENTION_MS, limit);
      return { result: { expired: expired.length, settled, removed: remove.length },
        next: cancelled.length === limit ? cancelled.at(-1)!.seq : 0 };
    }).immediate();
    if (cursor) cursor.cancelledAfter = next;
    return result;
  }

  async read(now: number, filter: WorkSelection = {}, settled = 0, signal?: AbortSignal): Promise<WorkRead> {
    // The route owns this connection through the last page. One WAL snapshot
    // keeps every page's rank, timing and selection consistent across yields.
    const deadline = performance.now() + WORK_QUEUE_READ_BUDGET_MS;
    this.db.exec("BEGIN");
    try {
      checkReadBudget(deadline, signal);
      const settings = this.settings();
      const { sql, values } = selected(filter);
      const bindings = { ...values, now };
      const active = this.db.query<WorkRow, Record<string, SQLQueryBindings>>("SELECT " + selectEntry
        + " FROM " + activeSource + " WHERE 1" + sql
        + " ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, started_at, go_at, seq LIMIT 50").all(bindings).map(decode);
      const terminal = filter.entryId ? this.db.query<WorkRow, Record<string, SQLQueryBindings>>(
        "SELECT " + selectEntry + " FROM work_entries WHERE id=$entryId AND (" + finished + " OR " + due + ")" + sql)
        .all(bindings).map(row => this.view(decode(row), now))
        : await this.recentHistory(sql, values, now, Math.max(0, Math.min(20, settled)), deadline, signal);
      const activeCount = this.activeCount(now);
      const selectedEntry = !filter.entryId || this.db.query("SELECT 1 FROM work_entries WHERE status='queued'" + sql).get(values);
      const queued = filter.projects?.length === 0 || !selectedEntry ? []
        : await this.schedule(sql, values, activeCount, settings, now, 50 - active.length, deadline, signal);
      checkReadBudget(deadline, signal);
      const priorityActors = this.priorityActors([...active, ...queued.map(row => row.entry), ...terminal]);
      this.db.exec("COMMIT");
      return { settings, concurrencyAvailable: activeCount < settings.concurrency, active, settled: terminal, queued, priorityActors };
    } catch (error) {
      if (this.db.inTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private async recentHistory(match: string, values: Record<string, SQLQueryBindings>, now: number,
    limit: number, deadline: number, signal?: AbortSignal): Promise<WorkEntry[]> {
    if (!limit) return [];
    type HistoryRow = { id: string; at: number; seq: number; matched: number };
    const candidates: HistoryRow[] = [];
    // At most the first 'limit' matching rows of each stream can appear in
    // the merged result. Page on the index before applying sparse scopes.
    for (const kind of Object.keys(history) as HistoryKind[]) {
      const first = this.db.query<HistoryRow, Record<string, SQLQueryBindings>>(recentHistoryQuery(kind, false, match));
      const next = this.db.query<HistoryRow, Record<string, SQLQueryBindings>>(recentHistoryQuery(kind, true, match));
      let cursor: HistoryRow | undefined;
      let found = 0;
      while (found < limit) {
        checkReadBudget(deadline, signal);
        const batch: HistoryRow[] = cursor ? next.all({ ...values, at: cursor.at, seq: cursor.seq })
          : first.all(kind === "finished" ? values : { ...values, now });
        for (const row of batch) {
          if (!row.matched) continue;
          candidates.push(row);
          if (++found === limit) break;
        }
        if (found === limit || batch.length < WORK_QUEUE_READ_BATCH_SIZE) break;
        cursor = batch.at(-1)!;
        await yieldToRuntime(signal);
      }
    }
    return candidates.sort((a, b) => b.at - a.at || b.seq - a.seq).slice(0, limit)
      .map(row => this.view(this.raw(row.id)!, now));
  }

  private priorityActors(entries: WorkEntry[]): Map<string, WorkActor> {
    if (!entries.length) return new Map();
    const latest = this.db.query<{ actor: string }, [string]>("SELECT actor FROM work_events INDEXED BY work_events_priority_actor"
      + " WHERE entry=? AND " + priorityEvents + " ORDER BY seq DESC LIMIT 1");
    return new Map(entries.map(entry => {
      const found = latest.get(entry.id);
      return [entry.id, found ? JSON.parse(found.actor) as WorkActor : entry.requestedBy];
    }));
  }

  private async schedule(match: string, values: Record<string, SQLQueryBindings>, activeCount: number, settings: WorkSettings,
    now: number, limit: number, deadline: number, signal?: AbortSignal): Promise<Scheduled[]> {
    if (!limit) return [];
    const occupied = this.db.query<{ ready: number }, { now: number }>("SELECT CASE status WHEN 'running'"
      + " THEN min(ends_by, started_at + estimate_ms) ELSE admit_by + estimate_ms END AS ready"
      + " FROM " + activeSource + " ORDER BY ready DESC LIMIT 4").all({ now });
    const lanes = occupied.map(row => Math.max(now, row.ready)).slice(0, settings.concurrency);
    while (lanes.length < settings.concurrency) lanes.push(now);
    const schedule: Scheduled[] = [];
    let position = activeCount;
    const basis = settings.mode === "manual" ? "Uses queue estimates. Each start also waits for a go at an unknown time."
      : "Uses queue estimates and the machine's configured concurrency.";
    type RankRow = { id: string; rank: number; seq: number; estimateMs: number; matched: number };
    const first = this.db.query<RankRow, Record<string, SQLQueryBindings>>(queuedRankQuery(false, match));
    const next = this.db.query<RankRow, Record<string, SQLQueryBindings>>(queuedRankQuery(true, match));
    for (const priority of WORK_PRIORITIES) {
      let cursor: RankRow | undefined;
      for (;;) {
        checkReadBudget(deadline, signal);
        const bindings = { ...values, priority };
        const batch: RankRow[] = cursor ? next.all({ ...bindings, rank: cursor.rank, seq: cursor.seq }) : first.all(bindings);
        for (const row of batch) {
          position++;
          const etaStartAt = Math.min(...lanes);
          const etaEndAt = etaStartAt + row.estimateMs;
          lanes[lanes.indexOf(etaStartAt)] = etaEndAt;
          if (row.matched) schedule.push({ entry: this.raw(row.id)!, position, etaStartAt, etaEndAt, basis });
          if (schedule.length === limit || (row.matched && values.entryId)) return schedule;
        }
        if (batch.length < WORK_QUEUE_READ_BATCH_SIZE) break;
        cursor = batch.at(-1)!;
        await yieldToRuntime(signal);
      }
    }
    return schedule;
  }
}

export function readWorkQueue<T>(read: (store: WorkQueueStore | null) => T, filename = instanceWorkQueueFile()): T {
  if (!fs.existsSync(filename)) return read(null);
  const store = new WorkQueueStore(filename, { readonly: true });
  try { return read(store); }
  finally { store.close(); }
}

export async function readWorkQueueAsync<T>(read: (store: WorkQueueStore | null) => Promise<T>, filename = instanceWorkQueueFile()): Promise<T> {
  if (!fs.existsSync(filename)) return read(null);
  const store = new WorkQueueStore(filename, { readonly: true });
  try { return await read(store); }
  finally { store.close(); }
}

export function workMutationReceipt(entry: WorkEntry): MutationReceipt {
  const { id, revision, status, endsBy, cpuSet } = entry;
  return { entryId: id, revision, status, endsBy, deadlineAt: endsBy, cpuSet };
}

export function emptyWorkQueue(): WorkRead {
  return { settings: { ...defaults }, concurrencyAvailable: true, active: [], queued: [], settled: [], priorityActors: new Map() };
}
