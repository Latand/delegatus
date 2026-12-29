import type { Database } from "bun:sqlite";
import { declaredIndexes } from "./declaredIndexes";

// Keep the report deadline separate from the ordinary generation ack. A
// pass already reading the transcript must never clear a later terminal wake.
// Report sequences start at one. Zero indexes a current conversation for
// turn-end wakes only. Its deadline stays beyond the clock until signalled.
export const WAIT_FOR_TURN_END = Number.MAX_SAFE_INTEGER;
const reportObjects = ["pipeline_report_wait", "pipeline_report_insert", "pipeline_report_update", "pipeline_report_delete"];
const reportIndexes = declaredIndexes([
  "CREATE INDEX IF NOT EXISTS pipeline_report_conversation ON pipeline_report_wait(conversation)",
  "CREATE INDEX IF NOT EXISTS pipeline_report_due ON pipeline_report_wait(due_at,row_key)",
]);

// The previous insert/update triggers only indexed turns with a report.
// Inspect both definitions even if a partial upgrade left all names present.
function currentTriggers(db: Database, objects: ReadonlySet<string>) {
  return reportObjects.every(name => objects.has(name)) && !!db.query(`SELECT count(*) FROM sqlite_master
    WHERE type='trigger' AND name IN ('pipeline_report_insert','pipeline_report_update')
      AND instr(sql,'launch_id')>0 AND instr(sql,'${WAIT_FOR_TURN_END}')>0
    HAVING count(*)=2`).get();
}

export function reportScheduleReady(db: Database, objects: ReadonlySet<string>) {
  return reportIndexes.ready(objects) && currentTriggers(db, objects);
}

export function installReportSchedule(db: Database, directory: string, objects: ReadonlySet<string>) {
  if (currentTriggers(db, objects)) return reportIndexes.install(db, directory);
  db.exec(`DROP TRIGGER IF EXISTS pipeline_report_insert;
    DROP TRIGGER IF EXISTS pipeline_report_update;
    DROP TRIGGER IF EXISTS pipeline_report_delete`);
  // The empty launch key is the current conversation. Terminal lanes retain
  // one derived receipt per launch until reopening, removal or archival.
  if (objects.has("pipeline_report_wait")) {
    const upgrade = !db.query("SELECT 1 FROM pragma_table_info('pipeline_report_wait') WHERE name='launch_id'").get();
    db.exec(`CREATE TEMP TABLE old_report_wait AS SELECT * FROM pipeline_report_wait ${upgrade ? "" : "WHERE launch_id=''"};
      ${upgrade ? "DROP TABLE pipeline_report_wait" : "DELETE FROM pipeline_report_wait WHERE launch_id=''"}`);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS pipeline_report_wait (
      row_key TEXT NOT NULL, conversation TEXT, report_seq INTEGER NOT NULL DEFAULT 0,
      due_at INTEGER NOT NULL DEFAULT ${WAIT_FOR_TURN_END}, launch_id TEXT NOT NULL DEFAULT '',
      git_retired INTEGER NOT NULL DEFAULT 0, closed_conversation TEXT,
      PRIMARY KEY(row_key,launch_id)
    )`);
  reportIndexes.install(db, directory);
  const source = (key?: string) => `INSERT INTO pipeline_report_wait(row_key,conversation,report_seq,due_at)
    SELECT p.row_key, json_extract(a.value,'$.conversationId'), COALESCE(json_extract(a.value,'$.report.seq'),0),
      CASE WHEN json_type(a.value,'$.report.seq')='integer' THEN 0 ELSE ${WAIT_FOR_TURN_END} END
    FROM state_rows p, json_each(p.value_json,'$.runs') r,
      json_each(CASE WHEN r.type='object' THEN r.value ELSE '{}' END,'$.attempts') a
    WHERE p.collection='pipelines' ${key ? "AND p.row_key=" + key : ""}
      AND json_valid(p.value_json) AND json_extract(p.value_json,'$.state')='running'
      AND json_extract(p.value_json,'$.hiddenAt') IS NULL
      AND r.type='object' AND json_extract(r.value,'$.stageId')=json_extract(p.value_json,'$.cursor.stageId')
      AND a.type='object' AND json_extract(a.value,'$.state')='running'
      AND json_type(a.value,'$.conversationId')='text'
      AND json_extract(a.value,'$.completedAt') IS NULL
      AND json_extract(a.value,'$.verdict') IS NULL
      AND a.key=(SELECT MAX(t.key) FROM json_each(r.value,'$.attempts') t
        WHERE t.type='object' AND json_extract(t.value,'$.historical') IS NOT 1)
    ON CONFLICT(row_key,launch_id) DO UPDATE SET
      due_at=CASE WHEN conversation=excluded.conversation AND (report_seq=excluded.report_seq OR due_at<0)
        THEN due_at ELSE excluded.due_at END,
      conversation=excluded.conversation, report_seq=excluded.report_seq`;
  // changes() here belongs to the preceding insert inside this trigger.
  // An unrelated lane write preserves the outstanding wake and its deadline.
  db.exec(`CREATE TRIGGER pipeline_report_insert AFTER INSERT ON state_rows WHEN NEW.collection='pipelines'
      BEGIN ${source("NEW.row_key")}; END;
    CREATE TRIGGER pipeline_report_update AFTER UPDATE ON state_rows WHEN OLD.collection='pipelines' OR NEW.collection='pipelines'
      BEGIN
        ${source("NEW.row_key")};
        DELETE FROM pipeline_report_wait WHERE row_key=OLD.row_key AND OLD.collection='pipelines'
          AND (OLD.row_key!=NEW.row_key OR NEW.collection!='pipelines' OR (launch_id='' AND changes()=0)
            OR (launch_id!='' AND CASE WHEN json_valid(NEW.value_json)
              THEN json_extract(NEW.value_json,'$.state') NOT IN ('closed','completed') ELSE 1 END));
      END;
    CREATE TRIGGER pipeline_report_delete AFTER DELETE ON state_rows WHEN OLD.collection='pipelines'
      BEGIN DELETE FROM pipeline_report_wait WHERE row_key=OLD.row_key; END;
    ${source()}`);
  if (objects.has("pipeline_report_wait")) {
    // Legacy urgent wakes shared -1. Serve that cohort before new arrivals.
    db.exec(`UPDATE pipeline_report_wait AS w SET due_at=CASE WHEN old.due_at=-1 THEN -${WAIT_FOR_TURN_END} ELSE old.due_at END
      FROM old_report_wait old WHERE w.launch_id='' AND w.row_key=old.row_key
        AND w.conversation=old.conversation AND w.report_seq=old.report_seq;
      DROP TABLE old_report_wait`);
  }
}
