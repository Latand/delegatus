import { Database } from "bun:sqlite";
import { once } from "node:events";
import { statePath } from "./configDir";
import { archiveListRow } from "./pipelines/archiveList";
import { decodeArchivedLane } from "./pipelines/store";
import { parseSqliteJson } from "./sqliteReadAttribution";

async function project() {
  const keys: string[] | null = await Bun.stdin.json();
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
      const lane = decodeArchivedLane(parseSqliteJson(row.value_json, db));
      const line = JSON.stringify({ key: row.row_key, order: row.row_order, lane: lane && archiveListRow(lane) });
      if (!process.stdout.write(line + "\n")) await once(process.stdout, "drain");
      count++;
    }
    db.exec("COMMIT");
    process.stdout.write(JSON.stringify({ count }) + "\n");
  } finally { db.close(); }
}

project().catch(() => { process.exitCode = 1; });
