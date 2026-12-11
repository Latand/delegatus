#!/usr/bin/env bun
/* Dry run of the operator decisions import: docs/design/operator-decisions-table.md §3.5.

   bun scripts/operator-decisions-import.ts --dry-run --source <state.sqlite>
     [--snapshots <dir>] [--transcript-index <transcript-search.sqlite>]

   It copies the named database into a fresh mkdtemp directory, compacts that
   copy with VACUUM INTO, points LLV_STATE_DIR there, runs the import against
   the copy and prints, per source, the rows scanned, the decisions and
   revisions that would be inserted, those already present, and the
   exclusions by reason, for all five sources (task, seat, snapshot,
   legatus-log, transcript). The output is counts only, never decision text.
   It claims no state owner and deletes its scratch directory when it ends.

   Nothing outside the scratch directory is written. SQLite is never pointed
   at the source: any connection to a WAL database, a read-only one included,
   creates or updates its -wal and -shm files. The source file and its -wal
   (or a hot -journal) are copied as plain files instead, and the copy is retried until neither
   changed while it was taken, so it holds every committed transaction up to
   that moment. The transcript index beside the source is copied the same
   way; snapshot files are plain JSON, read in place. Only --dry-run exists:
   the real import is the Viewer's startup step. */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface DryRunArgs {
  source: string;
  /** Snapshot directory; defaults to the snapshot job's (LLV_DECISION_SNAPSHOT_DIR overrides it). */
  snapshots?: string;
  /** Transcript search index; defaults to the one beside --source. Copied, never opened in place. */
  transcriptIndex?: string;
}

export function parseArgs(argv: readonly string[]): DryRunArgs {
  let dryRun = false;
  const args: DryRunArgs = { source: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i], value = argv[i + 1];
    if (flag === "--dry-run") dryRun = true;
    else if (flag === "--source" && value) { args.source = path.resolve(value); i += 1; }
    else if (flag === "--snapshots" && value) { args.snapshots = path.resolve(value); i += 1; }
    else if (flag === "--transcript-index" && value) { args.transcriptIndex = path.resolve(value); i += 1; }
    else throw Error(`unknown or incomplete argument: ${flag}`);
  }
  if (!dryRun) throw Error("only --dry-run is supported; the import itself runs at Viewer startup");
  if (!args.source) throw Error("--source <state.sqlite> is required");
  return args;
}

const COPY_ATTEMPTS = 20;

/** Size, inode and nanosecond mtime of a file, or null when it is absent. */
function fileState(file: string): string | null {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** The files SQLite reads beside a database to see its committed state. */
const SIDECARS = ["-wal", "-journal"] as const;

/**
 * Copies a SQLite database and its -wal (or a hot rollback -journal) into
 * `directory` as plain files and returns the copy's path. A copy taken while
 * a writer appended to the WAL or a checkpoint rewrote the database is
 * discarded and taken again, so the files are one consistent moment. Opening
 * the copy recovers its committed WAL frames (or rolls back the journal)
 * there. The -shm is never read: SQLite rebuilds it from the WAL.
 */
export function copyDatabaseFiles(source: string, directory: string): string {
  const name = path.basename(source);
  const target = path.join(directory, name);
  const state = () => JSON.stringify([fileState(source), ...SIDECARS.map(suffix => fileState(`${source}${suffix}`))]);
  for (let attempt = 0; attempt < COPY_ATTEMPTS; attempt += 1) {
    if (fileState(source) === null) throw Error(`not a database file: ${source}`);
    const before = state();
    for (const suffix of SIDECARS) fs.rmSync(`${target}${suffix}`, { force: true });
    fs.copyFileSync(source, target);
    for (const suffix of SIDECARS) {
      try { fs.copyFileSync(`${source}${suffix}`, `${target}${suffix}`); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    if (state() === before) return target;
  }
  throw Error(`${name} kept changing while it was copied; run the dry run again`);
}

/** Copy the source database into `scratch` and import the copy. The caller
    owns `scratch` and has pointed the state directory there. */
export async function dryRunInto(args: DryRunArgs, scratch: string) {
  const { source } = args;
  if (!fs.statSync(source).isFile()) throw Error(`not a database file: ${source}`);
  const raw = fs.mkdtempSync(path.join(scratch, "raw-"));
  const copy = path.join(scratch, "state.sqlite");
  const db = new Database(copyDatabaseFiles(source, fs.mkdtempSync(path.join(raw, "state-"))));
  try { db.run("VACUUM INTO ?", [copy]); } finally { db.close(); }
  const indexSource = args.transcriptIndex ?? path.join(path.dirname(source), "transcript-search.sqlite");
  let transcriptIndex = path.join(raw, "absent-transcript-index.sqlite");
  if (fs.existsSync(indexSource)) {
    transcriptIndex = copyDatabaseFiles(indexSource, fs.mkdtempSync(path.join(raw, "index-")));
    // Fold the copied WAL into the copy, so the import's read-only open needs no sidecar.
    const index = new Database(transcriptIndex);
    try { index.exec("PRAGMA journal_mode = DELETE"); } finally { index.close(); }
  }
  const { importOperatorDecisions } = await import("../src/lib/decisions/import");
  const { closeStateWriterConnections, resetStateReadonlyReaderForTests } = await import("../src/lib/state/sqliteStateStore");
  try {
    return await importOperatorDecisions({ filename: copy, snapshotDir: args.snapshots, transcriptIndex });
  }
  finally {
    closeStateWriterConnections();
    resetStateReadonlyReaderForTests();
    fs.rmSync(raw, { recursive: true, force: true });
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "operator-decisions-dry-run-"));
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = scratch;
  try {
    const report = await dryRunInto(args, scratch);
    for (const source of report.sources) {
      console.log(JSON.stringify({
        source: source.source, scanned: source.run.scanned,
        decisions: { wouldInsert: source.run.decisions.inserted, alreadyPresent: source.run.decisions.present },
        revisions: { wouldInsert: source.run.revisions.inserted, alreadyPresent: source.run.revisions.present },
        excluded: source.excluded, completed: source.completed, ...(source.skipped ? { skipped: source.skipped } : {}),
      }));
    }
    return 0;
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(code => process.exit(code), error => {
    console.error(`operator-decisions-import: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
