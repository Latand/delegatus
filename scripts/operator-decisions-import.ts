#!/usr/bin/env bun
/* Dry run of the operator decisions import: docs/design/operator-decisions-table.md §3.5.

   bun scripts/operator-decisions-import.ts --dry-run --source <state.sqlite>
     [--snapshots <dir>] [--transcript-index <transcript-search.sqlite>]

   It opens the named database read-only, copies it with VACUUM INTO into a
   fresh mkdtemp directory, points LLV_STATE_DIR there, runs the import
   against the copy and prints, per source, the rows scanned, the decisions
   and revisions that would be inserted, those already present, and the
   exclusions by reason, for all five sources (task, seat, snapshot,
   legatus-log, transcript). Snapshot files and the transcript index beside
   the source are read in place, read-only. The output is counts only, never
   decision text. It claims no state owner, writes nothing outside its
   scratch directory and deletes the copy when it ends. Only --dry-run exists: the real import is
   the Viewer's startup step. */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface DryRunArgs {
  source: string;
  /** Snapshot directory; defaults to the snapshot job's (LLV_DECISION_SNAPSHOT_DIR overrides it). */
  snapshots?: string;
  /** Transcript search index, read-only; defaults to the one beside --source. */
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

/** Copy the source database into `scratch` and import the copy. The caller
    owns `scratch` and has pointed the state directory there. Snapshot files
    and the transcript index are read in place, read-only. */
export async function dryRunInto(args: DryRunArgs, scratch: string) {
  const { source } = args;
  if (!fs.statSync(source).isFile()) throw Error(`not a database file: ${source}`);
  const copy = path.join(scratch, "state.sqlite");
  const db = new Database(source, { readonly: true });
  try { db.run("VACUUM INTO ?", [copy]); } finally { db.close(); }
  const { importOperatorDecisions } = await import("../src/lib/decisions/import");
  const { closeStateWriterConnections, resetStateReadonlyReaderForTests } = await import("../src/lib/state/sqliteStateStore");
  try {
    return await importOperatorDecisions({ filename: copy, snapshotDir: args.snapshots,
      transcriptIndex: args.transcriptIndex ?? path.join(path.dirname(source), "transcript-search.sqlite") });
  }
  finally {
    closeStateWriterConnections();
    resetStateReadonlyReaderForTests();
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
