/*
 * The startup import of decisions that existed before the projection
 * triggers: docs/design/operator-decisions-table.md §3.5.
 *
 * Sources, in order:
 *   task        A, the rounds kept inside task rows;
 *   seat        B, the seats' decision collection;
 *   snapshot    the 15-minute snapshot files of B and its history, taken
 *               until this release deploys; they hold rounds B has evicted;
 *   legatus-log C, the Legatus log;
 *   transcript  best-effort recovery of evicted seat rounds from the
 *               decision messages their seats received (below).
 * The first four run the projection of §3.4 (src/lib/decisions/schema.ts)
 * under the same identity and dedup keys as the live triggers, so a re-run,
 * an answer already projected live, a round present in several snapshots and
 * a Legatus answer that is still current in A or B insert nothing. Another
 * answer to the same question adds a revision; nothing is ever overwritten,
 * and the latest answer is the one with the latest answer time.
 *
 * Each page of source rows (or each snapshot file) commits in one SQLite
 * transaction together with its cursor in `operator_decision_imports`, so a
 * failure leaves the cursor at the last committed page and the next startup
 * resumes there. A row amended or removed while the import runs keeps its
 * earlier answer through the cutover triggers of schema.ts, so the order in
 * which pages meet live writes loses nothing.
 *
 * State ownership (AGENTS.md, src/lib/stateOwnership.ts): only the Viewer or
 * the runtime host may run it against the operator's directory. Every
 * transaction checks, once admitted to the SQLite lock and again just before
 * its commit, the startup owner, the caller's `assertActive` (the Viewer's
 * startup authority, which a release fence revokes) and the hot-state release
 * authority every collection write checks. A page or a version reset that
 * queued behind another writer while the release changed therefore commits
 * nothing. A sandbox (a test, the dry run's copy) is admitted as every
 * sandbox is. Snapshot files and the transcript search index are opened
 * read-only and never written.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Database } from "bun:sqlite";
import { statePath } from "@/lib/configDir";
import { canonicalProject } from "@/lib/projects/aliases";
import { assertStateWriteAuthority, initializeStateCollectionsAsync, stateTransactionAsync } from "@/lib/state/sqliteStateStore";
import { assertStateStartupMutation } from "@/lib/stateOwnership";
import { carryLegatusLog } from "./legatusLog";
import {
  MIGRATED_SOURCES, decisionRowsSql, legatusImportRounds, projectionStatements, revisionRowsSql, roundCensusSql,
  seatImportRounds, snapshotImportRounds, taskImportRounds,
} from "./schema";

/** A corrected import ships as the next version (§3.5, rollback). */
export const OPERATOR_DECISION_IMPORT_VERSION = 1;
export const OPERATOR_DECISION_IMPORT_PAGE = 64;
/** Where the pre-deploy snapshot job writes; LLV_DECISION_SNAPSHOT_DIR overrides it. */
export const DECISION_SNAPSHOT_DIR_ENV = "LLV_DECISION_SNAPSHOT_DIR";
export function defaultDecisionSnapshotDir(env: NodeJS.ProcessEnv = process.env): string {
  return env[DECISION_SNAPSHOT_DIR_ENV] || path.join(os.homedir(), ".local", "share", "delegatus-decision-snapshots", "snapshots");
}

export type OperatorDecisionImportSource = keyof typeof MIGRATED_SOURCES;
export const OPERATOR_DECISION_IMPORT_SOURCES: readonly OperatorDecisionImportSource[] = ["task", "seat", "snapshot", "legatus-log", "transcript"];

export interface OperatorDecisionCounts { candidates: number; inserted: number; present: number }
export interface OperatorDecisionSourceReport {
  source: OperatorDecisionImportSource;
  /** Totals recorded for this import version, across every resumed run. */
  scanned: number;
  heads: number;
  revisions: number;
  excluded: Record<string, number>;
  completed: boolean;
  /** This run only: what the source offered and what was already there. */
  run: { pages: number; scanned: number; decisions: OperatorDecisionCounts; revisions: OperatorDecisionCounts };
  /** Set when the source did no work or stopped early: already complete,
      recorded by a newer import, no snapshot files, no transcript index, or
      a snapshot file that could not be read now (the last two are retried at
      the next start, from the same cursor). */
  skipped?: "complete" | "newer-version" | "no-snapshots" | "no-transcript-index" | "snapshot-unreadable";
}
export interface OperatorDecisionImportReport {
  version: number;
  /** Rows a version change moved to `operator_decision_import_archive`
      before importing again; each one stays readable there. */
  rolledBack: { revisions: number; decisions: number } | null;
  sources: OperatorDecisionSourceReport[];
}

export interface OperatorDecisionImportOptions {
  /** Defaults to this installation's state.sqlite. */
  filename?: string;
  version?: number;
  pageSize?: number;
  now?: () => Date;
  /** Snapshot directory; a missing directory imports nothing. */
  snapshotDir?: string;
  /** Transcript search index; defaults to the one beside `filename`. */
  transcriptIndex?: string;
  /** Index messages read per chunk, between event-loop yields. */
  transcriptChunk?: number;
  /** Throws when the caller lost authority. Called between pages and inside
      every transaction, at admission and just before commit. */
  assertActive?: () => void;
  /** Test seam: runs before each page is queued for the SQLite lock, outside
      any transaction. */
  beforePage?: (source: OperatorDecisionImportSource, page: number) => void | Promise<void>;
  /** Test seam: runs inside each page's transaction just before it commits. */
  beforeCommit?: (source: OperatorDecisionImportSource, page: number) => void;
}

interface ImportRow { source: string; version: number; cursor: string | null; scanned: number; heads: number; revisions: number; excluded_json: string; completed_at: string | null }
interface PageWork { cursor: string; scanned: number; decisions: OperatorDecisionCounts; revisions: OperatorDecisionCounts; excluded: Record<string, number>; done: boolean }
type RangeSource = "task" | "seat" | "legatus-log";
type Bindable = string | number | null;

const RANGE_SOURCES: Record<RangeSource, { keys: string; rounds: string }> = {
  task: {
    keys: `SELECT row_key AS key FROM state_rows WHERE collection = 'tasks' AND row_key >= 't:' AND row_key < 't;' AND row_key > ?1
      ORDER BY row_key LIMIT ?2`,
    rounds: taskImportRounds,
  },
  seat: {
    keys: "SELECT row_key AS key FROM state_rows WHERE collection = 'seat-decisions' AND row_key > ?1 ORDER BY row_key LIMIT ?2",
    rounds: seatImportRounds,
  },
  "legatus-log": {
    keys: "SELECT review_id AS key FROM legatus_decision_log WHERE review_id > ?1 ORDER BY review_id LIMIT ?2",
    rounds: legatusImportRounds,
  },
};

/** Values for the numbered parameters ?1..?N a statement names. */
function bound(sql: string, values: readonly Bindable[]): Bindable[] {
  const highest = Math.max(0, ...[...sql.matchAll(/\?(\d+)/g)].map(match => Number(match[1])));
  return Array.from({ length: highest }, (_, index) => values[index] ?? null);
}

function readImportRows(db: Database): Map<string, ImportRow> {
  return new Map(db.query<ImportRow, []>("SELECT * FROM operator_decision_imports").all().map(row => [row.source, row]));
}

function add(into: Record<string, number>, reason: string, count: number): void {
  if (count > 0) into[reason] = (into[reason] ?? 0) + count;
}

function emptyCounts(): OperatorDecisionCounts { return { candidates: 0, inserted: 0, present: 0 }; }

function addCounts(into: OperatorDecisionCounts, from: OperatorDecisionCounts): void {
  into.candidates += from.candidates; into.inserted += from.inserted; into.present += from.present;
}

/** Runs a rounds source through the projection; `values` bind ?1 and ?2, the
    record time binds ?3. */
function project(db: Database, source: OperatorDecisionImportSource, rounds: string, values: readonly Bindable[], recordedAt: string) {
  const decisions = emptyCounts(), revisions = emptyCounts();
  const params = [values[0] ?? null, values[1] ?? null, recordedAt];
  const decisionCount = `SELECT count(DISTINCT decision_key) AS n FROM (${decisionRowsSql(rounds)})`;
  const revisionCount = `SELECT count(DISTINCT revision_key) AS n FROM (${revisionRowsSql(rounds, "'candidate'", "?3")})`;
  const census = roundCensusSql(rounds);
  decisions.candidates = db.query<{ n: number }, Bindable[]>(decisionCount).get(...bound(decisionCount, params))!.n;
  revisions.candidates = db.query<{ n: number }, Bindable[]>(revisionCount).get(...bound(revisionCount, params))!.n;
  const [insertDecisions, insertRevisions] = projectionStatements(rounds, `'${MIGRATED_SOURCES[source]}'`, "?3");
  decisions.inserted = db.query<never, Bindable[]>(insertDecisions).run(...bound(insertDecisions, params)).changes;
  revisions.inserted = db.query<never, Bindable[]>(insertRevisions).run(...bound(insertRevisions, params)).changes;
  decisions.present = decisions.candidates - decisions.inserted;
  revisions.present = revisions.candidates - revisions.inserted;
  const counts = db.query<{ malformed: number; closures: number }, Bindable[]>(census).get(...bound(census, params))!;
  return { decisions, revisions, census: counts };
}

/** Counted reasons a page's rows yield no decision. */
function rangeExclusions(db: Database, source: RangeSource, after: string, through: string, census: { malformed: number; closures: number }): Record<string, number> {
  const excluded: Record<string, number> = {};
  if (source === "legatus-log") {
    add(excluded, "unparsable", census.malformed);
    return excluded;
  }
  add(excluded, "closure", census.closures);
  if (source === "seat") {
    add(excluded, "malformed", census.malformed);
    return excluded;
  }
  const rows = db.query<{ malformedRows: number; replicaRounds: number }, [string, string]>(`SELECT
      coalesce(sum(CASE WHEN json_valid(value_json) THEN 0 ELSE 1 END), 0) AS malformedRows,
      coalesce(sum(CASE WHEN json_valid(value_json) THEN CASE json_type(value_json, '$.prototypeReviewReplica.rounds')
        WHEN 'array' THEN json_array_length(value_json, '$.prototypeReviewReplica.rounds') ELSE 0 END ELSE 0 END), 0) AS replicaRounds
    FROM state_rows WHERE collection = 'tasks' AND row_key >= 't:' AND row_key < 't;' AND row_key > ?1 AND row_key <= ?2`).get(after, through)!;
  add(excluded, "malformed-row", rows.malformedRows);
  add(excluded, "malformed-round", census.malformed);
  add(excluded, "replica-round", rows.replicaRounds);
  return excluded;
}

const REVISION_JSON = `json_object('revision_key', revision_key, 'decision_id', decision_id, 'source', source,
  'form_revision', form_revision, 'answered_by', answered_by, 'answered_via', answered_via, 'outcome', outcome,
  'choice_json', choice_json, 'chose_recommended', chose_recommended, 'comment', comment, 'form_comment', form_comment,
  'quote', quote, 'message_ref', message_ref, 'message_conversation_id', message_conversation_id,
  'cited_rule_id', cited_rule_id, 'answered_at', answered_at, 'recorded_at', recorded_at,
  'answered_by_conversation_id', answered_by_conversation_id, 'cited_rule_hash', cited_rule_hash)`;
const DECISION_JSON = `json_object('id', id, 'decision_key', decision_key, 'kind', kind, 'project', project,
  'review_id', review_id, 'task_id', task_id, 'question_id', question_id, 'question', question,
  'options_json', options_json, 'recommendation', recommendation, 'asked_in', asked_in, 'asked_at', asked_at,
  'superseded_by', superseded_by, 'form_title', form_title, 'question_index', question_index)`;
/** Decision heads that hold no revision except imported ones. */
const IMPORTED_ONLY = `NOT EXISTS (SELECT 1 FROM operator_decision_revisions r
  WHERE r.decision_id = operator_decisions.id AND r.source NOT GLOB 'migrated-*')`;

/** §3.5 rollback: a newer version deletes only what an import wrote, after
    copying each row it deletes to `operator_decision_import_archive` in the
    same transaction. A source row deleted since the earlier import (a task,
    an evicted seat round, a log row past its retention) cannot be imported
    again, and its answer stays readable in the archive. Live revisions (form,
    chat, adoption) are refused by the append-only trigger and never selected
    here. */
function rollBack(db: Database, archivedVersion: number, archivedAt: string): { revisions: number; decisions: number } {
  db.query(`INSERT OR IGNORE INTO operator_decision_import_archive(archived_version, kind, row_key, row_json, archived_at)
    SELECT ?1, 'revision', revision_key, ${REVISION_JSON}, ?2 FROM operator_decision_revisions WHERE source GLOB 'migrated-*'`).run(archivedVersion, archivedAt);
  db.query(`INSERT OR IGNORE INTO operator_decision_import_archive(archived_version, kind, row_key, row_json, archived_at)
    SELECT ?1, 'decision', id, ${DECISION_JSON}, ?2 FROM operator_decisions WHERE ${IMPORTED_ONLY}`).run(archivedVersion, archivedAt);
  const revisions = db.query("DELETE FROM operator_decision_revisions WHERE source GLOB 'migrated-*'").run().changes;
  const decisions = db.query(`DELETE FROM operator_decisions WHERE NOT EXISTS (
    SELECT 1 FROM operator_decision_revisions r WHERE r.decision_id = operator_decisions.id)`).run().changes;
  db.query("DELETE FROM operator_decision_imports").run();
  return { revisions, decisions };
}

/** Writes a page's cursor and totals; returns the stored row. */
function commitPage(db: Database, source: OperatorDecisionImportSource, version: number, current: ImportRow | null, work: PageWork, now: () => Date): ImportRow {
  const excluded: Record<string, number> = JSON.parse(current?.excluded_json ?? "{}");
  for (const [reason, count] of Object.entries(work.excluded)) add(excluded, reason, count);
  const row: ImportRow = {
    source, version, cursor: work.cursor,
    scanned: (current?.scanned ?? 0) + work.scanned,
    heads: (current?.heads ?? 0) + work.decisions.inserted,
    revisions: (current?.revisions ?? 0) + work.revisions.inserted,
    excluded_json: JSON.stringify(excluded),
    completed_at: work.done ? now().toISOString() : null,
  };
  db.query(`INSERT INTO operator_decision_imports(source, version, cursor, scanned, heads, revisions, excluded_json, completed_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT(source) DO UPDATE SET version = excluded.version, cursor = excluded.cursor,
      scanned = excluded.scanned, heads = excluded.heads, revisions = excluded.revisions,
      excluded_json = excluded.excluded_json, completed_at = excluded.completed_at`)
    .run(row.source, row.version, row.cursor, row.scanned, row.heads, row.revisions, row.excluded_json, row.completed_at);
  return row;
}

interface SourceContext {
  options: OperatorDecisionImportOptions; version: number; pageSize: number; now: () => Date; filename: string;
  tx: <T>(operation: (db: Database) => T) => Promise<T>;
}

/** One page of work inside its transaction, or null when nothing is left. */
type PageStep = (db: Database, current: ImportRow | null) => PageWork | null;

/** A state transaction that commits only while this process still owns the
    startup step and the release: checked once SQLite admitted it, which may
    be long after the caller queued it, and again just before COMMIT. A
    refusal rolls the whole transaction back, cursor included. */
function fencedTransaction(filename: string, assertActive: (() => void) | undefined) {
  const admit = () => {
    assertStateStartupMutation(path.dirname(filename), "operator decisions import");
    assertActive?.();
    assertStateWriteAuthority(filename);
  };
  return <T>(operation: (db: Database) => T) => stateTransactionAsync(filename, "operator-decisions.import",
    db => { admit(); return operation(db); }, undefined, commit => { admit(); commit(); });
}

export async function importOperatorDecisions(options: OperatorDecisionImportOptions = {}): Promise<OperatorDecisionImportReport> {
  const filename = options.filename ?? statePath("state.sqlite");
  assertStateStartupMutation(path.dirname(filename), "operator decisions import");
  const version = options.version ?? OPERATOR_DECISION_IMPORT_VERSION;
  const pageSize = options.pageSize ?? OPERATOR_DECISION_IMPORT_PAGE;
  if (!Number.isInteger(version) || version < 1 || !Number.isInteger(pageSize) || pageSize < 1) throw new Error("operator decisions import: invalid version or page size");
  const now = options.now ?? (() => new Date());
  const tx = fencedTransaction(filename, options.assertActive);
  options.assertActive?.();
  // Opening through the store installs the schema a fresh copy lacks; the
  // Viewer's own stores have already done so by the time this step runs.
  await initializeStateCollectionsAsync(filename, []);

  options.assertActive?.();
  const rolledBack = await tx(db => {
    const rows = [...readImportRows(db).values()];
    // A newer import owns the table; this older release leaves it alone.
    if (rows.some(row => row.version > version)) return null;
    const older = rows.filter(row => row.version < version);
    return older.length ? rollBack(db, Math.max(...older.map(row => row.version)), now().toISOString()) : null;
  });
  const context: SourceContext = { options, version, pageSize, now, tx, filename };
  const sources: OperatorDecisionSourceReport[] = [];
  for (const source of OPERATOR_DECISION_IMPORT_SOURCES) {
    options.assertActive?.();
    sources.push(await importSource(context, source));
  }
  options.assertActive?.();
  await tx(db => carryLegatusLog(db, now().toISOString()));
  return { version, rolledBack, sources };
}

async function importSource(context: SourceContext, source: OperatorDecisionImportSource): Promise<OperatorDecisionSourceReport> {
  const { options, version, tx } = context;
  const run: OperatorDecisionSourceReport["run"] = { pages: 0, scanned: 0, decisions: emptyCounts(), revisions: emptyCounts() };
  let held: ImportRow | null = await tx(db => readImportRows(db).get(source) ?? null);
  if (held && held.version > version) return report(source, held, run, "newer-version");
  // Snapshot files keep arriving until the deploy; every start looks for
  // files after the cursor. The other sources finish once.
  if (held?.completed_at && source !== "snapshot") return report(source, held, run, "complete");

  let step: PageStep;
  if (source === "snapshot") {
    const directory = options.snapshotDir ?? defaultDecisionSnapshotDir();
    const files = snapshotFiles(directory);
    if (!files.length) return report(source, held ?? emptyRow(source, version), run, "no-snapshots");
    step = snapshotStep(context, directory, files);
  } else if (source === "transcript") {
    // The index is read only when evicted rounds remain to be looked up.
    const pending = await tx(db => Boolean(db.query<{ found: number }, [string]>(`SELECT 1 AS found FROM state_rows
      WHERE collection = 'seat-decision-history' AND row_key > ?1 LIMIT 1`).get(held?.cursor ?? "")));
    const prepared = pending ? await transcriptStep(context) : finishedStep(held?.cursor ?? "");
    if (!prepared) return report(source, held ?? emptyRow(source, version), run, "no-transcript-index");
    step = prepared;
  } else step = rangeStep(context, source);

  for (;;) {
    options.assertActive?.();
    const page = run.pages;
    await options.beforePage?.(source, page);
    let result: { row: ImportRow | null; work: PageWork | null };
    try {
      result = await tx(db => {
        const current = readImportRows(db).get(source) ?? null;
        if (current && current.version !== version) return { row: current, work: null };
        const work = step(db, current);
        if (!work) return { row: current, work: null };
        const row = commitPage(db, source, version, current, work, context.now);
        options.beforeCommit?.(source, page);
        return { row, work };
      });
    } catch (error) {
      // The file stays where the cursor points; the next start reads it again.
      if (!(error instanceof SnapshotReadError)) throw error;
      console.warn(`[operator decisions] snapshot ${error.file} unreadable, retried at the next start: ${error.code}`);
      return report(source, held ?? emptyRow(source, version), run, "snapshot-unreadable");
    }
    held = result.row;
    if (!result.work) break;
    // Counted only once the page committed.
    run.pages += 1;
    run.scanned += result.work.scanned;
    addCounts(run.decisions, result.work.decisions);
    addCounts(run.revisions, result.work.revisions);
    if (result.work.done) break;
    // Yield between pages: the import shares the Viewer's event loop.
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  return report(source, held ?? emptyRow(source, version), run);
}

function rangeStep(context: SourceContext, source: RangeSource): PageStep {
  return (db, current) => {
    if (current?.completed_at) return null;
    const after = current?.cursor ?? "";
    const keys = db.query<{ key: string }, [string, number]>(RANGE_SOURCES[source].keys).all(after, context.pageSize).map(row => row.key);
    const through = keys.at(-1) ?? after;
    const done = keys.length < context.pageSize;
    let excluded: Record<string, number> = {};
    let decisions = emptyCounts(), revisions = emptyCounts();
    if (keys.length) {
      const projected = project(db, source, RANGE_SOURCES[source].rounds, [after, through], context.now().toISOString());
      ({ decisions, revisions } = projected);
      excluded = rangeExclusions(db, source, after, through, projected.census);
    }
    if (done && source === "seat") {
      // Their answers are gone from B; the snapshot and transcript sources
      // recover what they can.
      add(excluded, "evicted", db.query<{ n: number }, []>("SELECT count(*) AS n FROM state_rows WHERE collection = 'seat-decision-history'").get()!.n);
    }
    return { cursor: through, scanned: keys.length, decisions, revisions, excluded, done };
  };
}

/* Snapshot files: {takenAt, sha256, counts, decided, collections:
   {"seat-decisions": [{rowKey, rowRevision, value}], "seat-decision-history": [...]}},
   where `value` is the round's `state_rows.value_json`, parsed (the snapshot
   job writes the object) or as its text. One file per page, in name order
   (the names carry the UTC time). The rounds go through the same projection
   as B, so identity and dedup keys are B's. */
const SNAPSHOT_FILE = /^seat-decisions-.+\.json$/;

function snapshotFiles(directory: string): string[] {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
  return entries.filter(entry => entry.isFile() && SNAPSHOT_FILE.test(entry.name)).map(entry => entry.name).sort();
}

/** A snapshot file that exists but cannot be read now (permissions, I/O, a
    descriptor limit). The cursor stays before it and the next start retries. */
export class SnapshotReadError extends Error {
  constructor(readonly file: string, readonly code: string) {
    super(`snapshot ${file} could not be read: ${code}`);
  }
}

/** The round objects a snapshot file holds and the entries that were not
    rounds; null when the file was read and is not a snapshot (it is counted
    and passed). A read failure throws SnapshotReadError. The writer renames a
    complete file into place, so a file that does not parse is malformed,
    never one still being written. */
export function readSnapshotRounds(file: string): { rounds: unknown[]; malformed: number } | null {
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); }
  catch (error) { throw new SnapshotReadError(path.basename(file), (error as NodeJS.ErrnoException).code ?? "read-failed"); }
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { return null; }
  const entries = (parsed as { collections?: Record<string, unknown> } | null)?.collections?.["seat-decisions"];
  if (!Array.isArray(entries)) return null;
  const rounds: unknown[] = [];
  let malformed = 0;
  for (const entry of entries) {
    const value = (entry as { value?: unknown } | null)?.value;
    let round: unknown = value;
    if (typeof value === "string") {
      try { round = JSON.parse(value); } catch { round = null; }
    }
    if (round && typeof round === "object" && !Array.isArray(round)) rounds.push(round);
    else malformed += 1;
  }
  return { rounds, malformed };
}

/** Transcript recovery writes `transcript-<n>` keys because the message has
    no question ids. Once an authoritative row of the same round exists (a
    snapshot taken later, or read on a later start), the recovered rows go:
    both are imported rows, and the authoritative one carries the real
    question ids and options. Returns the revisions removed. */
function replaceRecoveredRounds(db: Database): number {
  const removed = db.query(`DELETE FROM operator_decision_revisions WHERE source = '${MIGRATED_SOURCES.transcript}' AND decision_id IN (
    SELECT recovered.id FROM operator_decisions recovered WHERE recovered.question_id GLOB 'transcript-*' AND EXISTS (
      SELECT 1 FROM operator_decisions real WHERE real.review_id = recovered.review_id AND real.question_id NOT GLOB 'transcript-*'))`).run().changes;
  if (removed) {
    db.query(`DELETE FROM operator_decisions WHERE question_id GLOB 'transcript-*' AND NOT EXISTS (
      SELECT 1 FROM operator_decision_revisions r WHERE r.decision_id = operator_decisions.id)`).run();
  }
  return removed;
}

function snapshotStep(context: SourceContext, directory: string, files: readonly string[]): PageStep {
  return (db, current) => {
    const after = current?.cursor ?? "";
    const name = files.find(file => file > after);
    if (!name) {
      if (current?.completed_at) return null;
      return { cursor: after, scanned: 0, decisions: emptyCounts(), revisions: emptyCounts(), excluded: {}, done: true };
    }
    const excluded: Record<string, number> = {};
    const content = readSnapshotRounds(path.join(directory, name));
    if (!content) {
      add(excluded, "malformed-file", 1);
      return { cursor: name, scanned: 0, decisions: emptyCounts(), revisions: emptyCounts(), excluded, done: false };
    }
    add(excluded, "malformed", content.malformed);
    const projected = project(db, "snapshot", snapshotImportRounds, [JSON.stringify(content.rounds)], context.now().toISOString());
    add(excluded, "closure", projected.census.closures);
    add(excluded, "malformed", projected.census.malformed);
    add(excluded, "replaced-transcript-revision", replaceRecoveredRounds(db));
    return { cursor: name, scanned: content.rounds.length + content.malformed, decisions: projected.decisions, revisions: projected.revisions, excluded, done: false };
  };
}

/*
 * Transcript recovery (best effort, provenance `migrated-transcript`).
 *
 * `seat-decision-history` keeps only {id, project, taskId, createdAt,
 * recordKey} of a seat round B evicted. Its answer survives, if at all, in
 * the decision message the seat received:
 *   "<Operator|Legatus|Seat> decision\nAsked: <title>, HH:MM UTC\nRound: <title>\n\nAnswers:…
 *    \n\nComment:\n…\n\nEnd of prototype review decision."
 * That text carries no round id, so the id is joined to a title through the
 * seat's agenda line "- prototype <id> | seat form | asked … | … | <title>".
 * A round is recovered only when its agenda lines give exactly one title and
 * exactly one distinct decision message carries that exact title, the
 * round's HH:MM, a time at or after the round's createdAt, and comes from a
 * transcript of the round's project. Zero or several candidates are skipped
 * and counted; nothing is guessed. Two lines of one transcript are two
 * messages; only copies with the same text and timestamp in different
 * transcripts are one (distinctMessage below). The question ids are unknown, so the rows
 * use `transcript-<n>` (the question's position), options are recorded only
 * as chosen, and each revision keeps the transcript path and line in
 * `message_ref`. A round a snapshot, the Legatus log or the live trigger
 * already recorded is left alone, and a snapshot of the round read later
 * replaces the recovered rows (replaceRecoveredRounds above).
 *
 * The transcript search index (transcript-search.sqlite) is opened
 * read-only; transcripts themselves are never opened or written.
 */
export interface TranscriptDecisionAnswer {
  position: number;
  question: string;
  selected: Array<{ label: string; recommended: boolean }>;
  skipped: boolean;
  other: boolean;
  note: string | null;
}
export interface TranscriptDecisionMessage {
  author: "operator" | "legatus" | "seat";
  deadline: boolean;
  title: string;
  askedAt: string;
  form: "answered" | "skipped" | "reservation";
  answers: TranscriptDecisionAnswer[];
  comment: string;
  /** The exact decision text, from its header to its end line. */
  block: string;
}

const DECISION_BLOCK = /(?:(The operator's answer deadline passed; Legatus took the recommended answers\.)\n)?(Operator|Legatus|Seat) decision(?: \(amended\)\nThis replaces the decision of [^\n]* on the same round\.)?\nAsked: ([^\n]*), (\d\d:\d\d) UTC\nRound: ([^\n]*)\n\nAnswers:([^\n]*)\n([\s\S]*?)\n\nComment:\n([\s\S]*?)\n\nEnd of prototype review decision\./g;
const normalizeTitle = (title: string) => title.replace(/\s+/g, " ").trim();

/** Every complete seat-form decision message in a transcript message body. */
export function parseDecisionMessages(body: string): TranscriptDecisionMessage[] {
  const found: TranscriptDecisionMessage[] = [];
  for (const match of body.matchAll(DECISION_BLOCK)) {
    const [block, deadline, header, title, askedAt, roundTitle, summary, answerText, comment] = match;
    if (normalizeTitle(title!) !== normalizeTitle(roundTitle!)) continue;
    const answers = parseAnswers(answerText!);
    if (!answers) continue;
    found.push({
      author: header === "Legatus" ? "legatus" : header === "Seat" ? "seat" : "operator",
      deadline: Boolean(deadline), title: normalizeTitle(title!), askedAt: askedAt!,
      form: summary!.startsWith(" skipped") ? "skipped" : summary!.startsWith(" recommended with reservation") ? "reservation" : "answered",
      answers, comment: comment!, block: block!,
    });
  }
  return found;
}

/** The answers section as prototypeDecisionText writes it; null when any
    line does not fit, so a damaged or truncated message is never read. */
function parseAnswers(text: string): TranscriptDecisionAnswer[] | null {
  const answers: TranscriptDecisionAnswer[] = [];
  let current: TranscriptDecisionAnswer | null = null;
  let note: string[] | null = null;
  const close = () => {
    if (current && note) current.note = note.join("\n");
    note = null;
  };
  for (const line of text.split("\n")) {
    const next = new RegExp(`^${answers.length + 1}\\. (.*)$`).exec(line);
    if (next) {
      close();
      current = { position: answers.length + 1, question: next[1]!.replace(/ \(several allowed\)$/, ""), selected: [], skipped: false, other: false, note: null };
      answers.push(current);
      continue;
    }
    if (!current) return null;
    if (note) { note.push(line); continue; }
    if (/^ {3}Skipped by the (?:operator|legatus|seat): /.test(line)) { current.skipped = true; continue; }
    if (line === "   Other: see the comment") { current.other = true; continue; }
    if (/^ {3}(?:Owner's|Legatus's|Seat's) custom note:$/.test(line)) { note = []; continue; }
    const option = /^ {3}[a-z]\) (.*?)( \(recommended\))?$/.exec(line);
    if (option) { current.selected.push({ label: option[1]!, recommended: Boolean(option[2]) }); continue; }
    return null;
  }
  close();
  return answers.length ? answers : null;
}

const AGENDA_LINE = /(?:^|\n)- \S+ (pr_[a-f0-9]{32}) \| seat form \| asked [^|\n]*\| [^|\n]*\| ([^\n]+)/g;

/** Agenda titles by round id, from one message body. */
export function parseAgendaTitles(body: string): Array<{ id: string; title: string }> {
  return [...body.matchAll(AGENDA_LINE)].map(match => ({ id: match[1]!, title: normalizeTitle(match[2]!) }));
}

export interface IndexedDecision { message: TranscriptDecisionMessage; project: string; path: string; line: number; timestamp: number }
interface TranscriptEvidence { titles: Map<string, Set<string>>; decisions: Map<string, IndexedDecision[]> }

/** bun:sqlite as the rest of the server loads it: no static runtime import
    the Next build would have to resolve. */
function sqliteDatabase(): typeof import("bun:sqlite").Database {
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) throw new Error("the operator decisions import requires the Bun runtime");
  return sqlite.Database;
}

/** Reads agenda titles and decision messages from the index in id chunks,
    yielding to the event loop between chunks. Null when there is no index. */
async function readTranscriptEvidence(indexPath: string, chunk: number, assertActive?: () => void): Promise<TranscriptEvidence | null> {
  if (!fs.existsSync(indexPath)) return null;
  const db = new (sqliteDatabase())(indexPath, { readonly: true });
  try {
    const titles = new Map<string, Set<string>>();
    const decisions = new Map<string, IndexedDecision[]>();
    const highest = db.query<{ id: number | null }, []>("SELECT max(id) AS id FROM transcript_messages").get()?.id ?? 0;
    const page = db.query<{ path: string; line: number; timestamp: number | null; speaker: string; body: string; project: string }, [number, number]>(`
      SELECT m.transcript_path AS path, m.line_number AS line, m.timestamp AS timestamp, m.speaker AS speaker, m.body AS body, f.project AS project
      FROM transcript_messages m JOIN transcript_files f ON f.path = m.transcript_path
      WHERE m.id > ?1 AND m.id <= ?2
        AND (instr(m.body, ' | seat form | ') > 0 OR instr(m.body, char(10) || 'Asked: ') > 0)`);
    for (let after = 0; after < highest; after += chunk) {
      assertActive?.();
      for (const row of page.all(after, after + chunk)) {
        for (const { id, title } of parseAgendaTitles(row.body)) {
          const set = titles.get(id) ?? new Set<string>();
          set.add(title);
          titles.set(id, set);
        }
        // A seat receives the decision as a user turn; an agent's echo of it is no answer.
        if (row.speaker !== "user" || row.timestamp === null) continue;
        for (const message of parseDecisionMessages(row.body)) {
          const list = decisions.get(message.title) ?? [];
          list.push({ message, project: row.project, path: row.path, line: row.line, timestamp: row.timestamp });
          decisions.set(message.title, list);
        }
      }
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    return { titles, decisions };
  } finally { db.close(); }
}

export type TranscriptSkipReason = "no-title" | "ambiguous-title" | "no-message" | "project-mismatch" | "ambiguous-message";

/** What the transcript evidence says about one evicted round. Index times are seconds. */
export function matchTranscriptDecision(round: { id: string; project: string; createdAt: string },
  titles: ReadonlySet<string> | undefined, decisions: ReadonlyMap<string, readonly IndexedDecision[]>):
  { reason: TranscriptSkipReason } | { found: IndexedDecision } {
  if (!titles?.size) return { reason: "no-title" };
  if (titles.size > 1) return { reason: "ambiguous-title" };
  const [title] = [...titles];
  const created = Date.parse(round.createdAt);
  if (!Number.isFinite(created)) return { reason: "no-message" };
  const timed = (decisions.get(title!) ?? []).filter(item => item.message.askedAt === new Date(created).toISOString().slice(11, 16)
    && item.timestamp >= Math.floor(created / 1000));
  const local = timed.filter(item => canonicalProject(item.project) === canonicalProject(round.project));
  if (!local.length) return { reason: timed.length ? "project-mismatch" : "no-message" };
  return distinctMessage(local);
}

/**
 * The one message among the candidates, or ambiguity. The index has no
 * message id, so a message is one transcript line: two lines of the same
 * transcript are two messages even with identical text. Copies of one
 * message in several transcripts (a resumed session replays its history
 * with the original timestamps) share their exact text and their timestamp;
 * only those collapse into one, the first path in code-unit order standing
 * for it.
 */
function distinctMessage(candidates: readonly IndexedDecision[]): { reason: "ambiguous-message" } | { found: IndexedDecision } {
  const messages = new Map<string, IndexedDecision[]>();
  for (const item of candidates) {
    const identity = `${item.timestamp}\u0000${item.message.block}`;
    messages.set(identity, [...(messages.get(identity) ?? []), item]);
  }
  if (messages.size !== 1) return { reason: "ambiguous-message" };
  const [copies] = [...messages.values()];
  const paths = new Set(copies!.map(item => item.path));
  if (paths.size !== copies!.length) return { reason: "ambiguous-message" };
  // Code-unit order: stable whatever the process locale.
  return { found: [...copies!].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line))[0]! };
}

function insertTranscriptDecision(db: Database, round: { id: string; project: string; createdAt: string; taskId: string | null },
  found: IndexedDecision, recordedAt: string): { decisions: OperatorDecisionCounts; revisions: OperatorDecisionCounts } {
  const decisions = emptyCounts(), revisions = emptyCounts();
  const { message } = found;
  const answeredAt = new Date(found.timestamp * 1000).toISOString();
  const answeredVia = message.deadline ? "deadline" : message.author === "legatus" ? "legatus" : message.author === "seat" ? "autonomy" : "unknown";
  const insertDecision = db.query<never, Bindable[]>(`INSERT OR IGNORE INTO operator_decisions(id, decision_key, kind, project, review_id, task_id,
    question_id, question, options_json, recommendation, asked_in, asked_at) VALUES (?1, ?1, 'form', ?2, ?3, ?4, ?5, ?6, NULL, ?7, NULL, ?8)`);
  const insertRevision = db.query<never, Bindable[]>(`INSERT OR IGNORE INTO operator_decision_revisions(revision_key, decision_id, source,
    form_revision, answered_by, answered_via, outcome, choice_json, chose_recommended, comment, form_comment, quote, message_ref,
    message_conversation_id, cited_rule_id, answered_at, recorded_at)
    VALUES (?1, ?2, '${MIGRATED_SOURCES.transcript}', NULL, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, ?10, NULL, NULL, ?11, ?12)`);
  for (const answer of message.answers) {
    const key = `form:${round.id}/transcript-${answer.position}`;
    // Only chosen options are visible in the message: a recommendation is
    // known only when a chosen option carried the mark.
    const recommendation = answer.selected.find(option => option.recommended)?.label ?? null;
    const outcome = message.form === "reservation" ? "reservation" : message.form === "skipped" ? "form-skipped"
      : answer.skipped ? "skipped" : answer.other || (answer.note !== null && !answer.selected.length) ? "other" : "chosen";
    const choseRecommended = recommendation === null || outcome === "skipped" ? null
      : outcome === "other" ? 0 : answer.selected.every(option => option.recommended) ? 1 : 0;
    decisions.candidates += 1; revisions.candidates += 1;
    decisions.inserted += insertDecision.run(key, round.project, round.id, round.taskId, `transcript-${answer.position}`, answer.question,
      recommendation, round.createdAt).changes;
    revisions.inserted += insertRevision.run(`${key}@${answeredAt}`, key, message.author, answeredVia, outcome,
      JSON.stringify(answer.selected.map(option => option.label)), choseRecommended, answer.note || null,
      message.comment || null, `${found.path}:${found.line}`, answeredAt, recordedAt).changes;
  }
  decisions.present = decisions.candidates - decisions.inserted;
  revisions.present = revisions.candidates - revisions.inserted;
  return { decisions, revisions };
}

async function transcriptStep(context: SourceContext): Promise<PageStep | null> {
  const indexPath = context.options.transcriptIndex ?? path.join(path.dirname(context.filename), "transcript-search.sqlite");
  const evidence = await readTranscriptEvidence(indexPath, context.options.transcriptChunk ?? 5_000, context.options.assertActive);
  if (!evidence) return null;
  return (db, current) => {
    if (current?.completed_at) return null;
    const after = current?.cursor ?? "";
    const rows = db.query<{ key: string; value: string }, [string, number]>(`SELECT row_key AS key, value_json AS value FROM state_rows
      WHERE collection = 'seat-decision-history' AND row_key > ?1 ORDER BY row_key LIMIT ?2`).all(after, context.pageSize);
    const excluded: Record<string, number> = {};
    const decisions = emptyCounts(), revisions = emptyCounts();
    const recorded = db.query<{ found: number }, [string]>("SELECT 1 AS found FROM operator_decisions WHERE review_id = ?1 LIMIT 1");
    const recordedAt = context.now().toISOString();
    for (const row of rows) {
      let round: { id: string; project: string; createdAt: string; taskId: string | null } | null = null;
      try {
        const value = JSON.parse(row.value) as Record<string, unknown>;
        if (typeof value.id === "string" && typeof value.project === "string" && typeof value.createdAt === "string") {
          round = { id: value.id, project: value.project, createdAt: value.createdAt, taskId: typeof value.taskId === "string" ? value.taskId : null };
        }
      } catch { round = null; }
      if (!round) { add(excluded, "malformed", 1); continue; }
      if (recorded.get(round.id)) { add(excluded, "already-recorded", 1); continue; }
      const match = matchTranscriptDecision(round, evidence.titles.get(round.id), evidence.decisions);
      if ("reason" in match) { add(excluded, match.reason, 1); continue; }
      const inserted = insertTranscriptDecision(db, round, match.found, recordedAt);
      addCounts(decisions, inserted.decisions);
      addCounts(revisions, inserted.revisions);
    }
    return { cursor: rows.at(-1)?.key ?? after, scanned: rows.length, decisions, revisions, excluded, done: rows.length < context.pageSize };
  };
}

/** A source with nothing left records its completion once. */
function finishedStep(cursor: string): PageStep {
  return (_db, current) => current?.completed_at ? null
    : { cursor, scanned: 0, decisions: emptyCounts(), revisions: emptyCounts(), excluded: {}, done: true };
}

function emptyRow(source: OperatorDecisionImportSource, version: number): ImportRow {
  return { source, version, cursor: null, scanned: 0, heads: 0, revisions: 0, excluded_json: "{}", completed_at: null };
}

function report(source: OperatorDecisionImportSource, row: ImportRow, run: OperatorDecisionSourceReport["run"], skipped?: OperatorDecisionSourceReport["skipped"]): OperatorDecisionSourceReport {
  return {
    source, scanned: row.scanned, heads: row.heads, revisions: row.revisions,
    excluded: JSON.parse(row.excluded_json) as Record<string, number>,
    completed: row.completed_at !== null, run, ...(skipped ? { skipped } : {}),
  };
}
