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

export function reportScheduleReady(objects: ReadonlySet<string>) {
  return reportObjects.every(name => objects.has(name)) && reportIndexes.ready(objects);
}

export function installReportSchedule(db: Database, directory: string, objects: ReadonlySet<string>) {
  // A missing index is repaired in place and keeps the recorded deadlines.
  if (reportObjects.every(name => objects.has(name))) return reportIndexes.install(db, directory);
  // A partial installation is rebuildable from the lane records.
  db.exec(`DROP TRIGGER IF EXISTS pipeline_report_insert;
    DROP TRIGGER IF EXISTS pipeline_report_update;
    DROP TRIGGER IF EXISTS pipeline_report_delete;
    DROP TABLE IF EXISTS pipeline_report_wait;
    CREATE TABLE pipeline_report_wait (
      row_key TEXT PRIMARY KEY, conversation TEXT NOT NULL, report_seq INTEGER NOT NULL,
      due_at INTEGER NOT NULL DEFAULT 0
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
    ON CONFLICT(row_key) DO UPDATE SET
      due_at=CASE WHEN conversation=excluded.conversation AND report_seq=excluded.report_seq THEN due_at ELSE excluded.due_at END,
      conversation=excluded.conversation, report_seq=excluded.report_seq`;
  // changes() here belongs to the preceding insert inside this trigger.
  // An unrelated lane write preserves the outstanding wake and its deadline.
  db.exec(`CREATE TRIGGER pipeline_report_insert AFTER INSERT ON state_rows WHEN NEW.collection='pipelines'
      BEGIN ${source("NEW.row_key")}; END;
    CREATE TRIGGER pipeline_report_update AFTER UPDATE ON state_rows WHEN OLD.collection='pipelines' OR NEW.collection='pipelines'
      BEGIN
        ${source("NEW.row_key")};
        DELETE FROM pipeline_report_wait WHERE row_key=OLD.row_key AND OLD.collection='pipelines'
          AND (OLD.row_key!=NEW.row_key OR NEW.collection!='pipelines' OR changes()=0);
      END;
    CREATE TRIGGER pipeline_report_delete AFTER DELETE ON state_rows WHEN OLD.collection='pipelines'
      BEGIN DELETE FROM pipeline_report_wait WHERE row_key=OLD.row_key; END;
    ${source()}`);
}
