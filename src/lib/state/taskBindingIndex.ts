import type { Database } from "bun:sqlite";

// The task list indexes cover scalar headers. Each assignment can contribute
// several identities, using the same vocabulary as pipeline_owner_refs.
const tracked = (row: string) => `${row}.collection='tasks' AND ${row}.row_key GLOB 't:*'`;
const populate = (single: boolean) => {
  const where = `${tracked("r")}${single ? " AND r.row_key=NEW.row_key AND NEW.collection='tasks'" : ""}`;
  return `INSERT INTO task_binding_refs(row_key,kind,identity)
    SELECT r.row_key,json_extract(r.value_json,'$.origin.kind'),json_extract(r.value_json,'$.origin.key')
    FROM state_rows r WHERE ${where} AND json_valid(r.value_json)
      AND json_extract(r.value_json,'$.origin.kind') IN ('pipeline','launch') AND json_type(r.value_json,'$.origin.key')='text'
    UNION
    SELECT r.row_key,CASE field.key WHEN 'path' THEN 'agentPath' ELSE field.key END,field.value
    FROM state_rows r CROSS JOIN json_each(CASE WHEN json_valid(r.value_json) THEN r.value_json END,'$.assignments') a
      CROSS JOIN json_each(CASE WHEN a.type='object' THEN a.value END) field
    WHERE ${where} AND field.key IN ('conversationId','launchId','clientAttemptId','path') AND field.type='text' AND field.value!='';`;
};

const remove = `DELETE FROM task_binding_refs WHERE row_key=OLD.row_key AND ${tracked("OLD")};`;
// Task updates reinsert even unchanged identities. A change of project or
// assignment state can make a previously rejected match eligible. Include
// historical attempts and leave alias and precedence checks to adoption.
const unboundOwners = `SELECT o.row_key FROM pipeline_owner_refs o INDEXED BY pipeline_owner_lookup
  CROSS JOIN pipeline_tick_work w ON w.row_key=o.row_key
  WHERE o.kind=NEW.kind AND o.identity=NEW.identity AND o.collection='pipelines'
    AND NOT EXISTS (SELECT 1 FROM pipeline_task_membership m WHERE m.collection=o.collection AND m.row_key=o.row_key)`;
const triggers = [
  `CREATE TRIGGER task_binding_insert_v2 AFTER INSERT ON state_rows WHEN ${tracked("NEW")}
    BEGIN ${populate(true)} END`,
  `CREATE TRIGGER task_binding_update AFTER UPDATE OF collection,row_key,value_json ON state_rows
    WHEN (${tracked("OLD")}) OR (${tracked("NEW")})
    BEGIN ${remove} ${populate(true)} END`,
  `CREATE TRIGGER task_binding_delete AFTER DELETE ON state_rows WHEN ${tracked("OLD")}
    BEGIN ${remove} END`,
  // A parked lane may otherwise sleep through the new fallback. Advance its
  // generation so an in-flight acknowledgment cannot erase this wake.
  `CREATE TRIGGER task_binding_wake AFTER INSERT ON task_binding_refs
    WHEN NEW.kind='pipeline' AND EXISTS (SELECT 1 FROM pipeline_tick_work WHERE row_key=NEW.identity)
      AND NOT EXISTS (SELECT 1 FROM pipeline_task_membership WHERE collection='pipelines' AND row_key=NEW.identity)
    BEGIN
      UPDATE pipeline_tick_clock SET revision=revision+1 WHERE id=1;
      UPDATE pipeline_tick_work SET dirty=1,due_at=0,generation=(SELECT revision FROM pipeline_tick_clock WHERE id=1)
        WHERE row_key=NEW.identity;
    END`,
  `CREATE TRIGGER task_binding_assignment_wake AFTER INSERT ON task_binding_refs
    WHEN NEW.kind IN ('conversationId','launchId','agentPath') AND EXISTS (${unboundOwners})
    BEGIN
      UPDATE pipeline_tick_clock SET revision=revision+1 WHERE id=1;
      UPDATE pipeline_tick_work SET dirty=1,due_at=0,generation=(SELECT revision FROM pipeline_tick_clock WHERE id=1)
        WHERE row_key IN (${unboundOwners});
    END`,
];

export function taskBindingIndexReady(names: ReadonlySet<string>): boolean {
  return names.has("task_binding_refs") && names.has("task_binding_lookup")
    && triggers.every(sql => names.has(sql.split(" ")[2]!));
}

/** Backfill once under the state schema fence. Imports and live writes then
 * maintain the same projection in the transaction that changes the task. */
export function installTaskBindingIndex(db: Database, names: ReadonlySet<string>): void {
  if (taskBindingIndexReady(names)) return;
  db.exec("DROP TRIGGER IF EXISTS task_binding_insert");
  for (const sql of triggers) db.exec(`DROP TRIGGER IF EXISTS ${sql.split(" ")[2]}`);
  db.exec("DROP TABLE IF EXISTS task_binding_refs");
  db.exec(`CREATE TABLE task_binding_refs (row_key TEXT NOT NULL, kind TEXT NOT NULL, identity TEXT NOT NULL,
    PRIMARY KEY(row_key,kind,identity)) WITHOUT ROWID`);
  db.exec("CREATE INDEX task_binding_lookup ON task_binding_refs(kind,identity,row_key)");
  db.exec(populate(false));
  for (const sql of triggers) db.exec(sql);
}
