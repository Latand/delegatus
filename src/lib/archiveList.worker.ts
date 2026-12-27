import { Database } from "bun:sqlite";
import fs from "node:fs";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { statePath } from "./configDir";
import { archiveListRow } from "./pipelines/archiveList";
import type { ArchiveRequest } from "./pipelines/archiveReader";
import { projectRetirement } from "./pipelines/retirementEvidence";
import { decodeArchivedLane, compactPipelineRecord } from "./pipelines/store";
import { parseSqliteJson } from "./sqliteReadAttribution";

async function project({ keys, request }: { keys: string[] | null; request: ArchiveRequest }) {
  const db = new Database(statePath("state.sqlite"), { readonly: true });
  try {
    db.exec("BEGIN");
    type Row = { row_key: string; row_order: number; value_json: string };
    const source = "SELECT row_key,row_order,value_json FROM state_rows WHERE collection='pipelines_archive'";
    const one = db.query<Row, [string]>(source + " AND row_key=?");
    function* selected(ids: string[]) {
      for (const id of ids) {
        const row = one.get(id);
        if (row) yield row;
      }
    }
    let count = 0;
    for (const row of keys ? selected(keys) : db.query<Row, []>(source).iterate()) {
      let raw: unknown;
      try { raw = parseSqliteJson(row.value_json, db); }
      catch {
        process.stdout.write(JSON.stringify({ error: "corrupt pipelines_archive SQLite row: " + row.row_key }) + "\n");
        return;
      }
      const payload = () => {
        switch (request.kind) {
          case "ownership": return { value: compactPipelineRecord(raw, "pipelines_archive") };
          case "retirement": return { value: projectRetirement(raw, request.now, request.idleMs) };
          case "branch": return { value: null };
          case "list": {
            const lane = decodeArchivedLane(raw);
            return { lane: lane && archiveListRow(lane) };
          }
        }
      };
      let line: string;
      try { line = JSON.stringify({ key: row.row_key, order: row.row_order, ...payload() }); }
      catch (error) {
        // A row the projection refuses is an answer about data; this process is sound.
        process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) + "\n");
        return;
      }
      if (!process.stdout.write(line + "\n")) await once(process.stdout, "drain");
      count++;
    }
    db.exec("COMMIT");
    return count;
  } finally { db.close(); }
}

async function serve() {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const count = await project(JSON.parse(line));
    if (count === undefined) return;
    if (!process.stdout.write(JSON.stringify({ count }) + "\n")) await once(process.stdout, "drain");
  }
}

serve().catch(error => {
  // The Viewer keeps the end of this with the exit code. Write it before exit.
  fs.writeSync(2, `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
