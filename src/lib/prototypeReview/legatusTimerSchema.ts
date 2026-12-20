/*
 * State schema for the answer timer and «It's mine» (build plan, slice 5).
 * A leaf module: the state store reads it at open, so it imports nothing.
 */
export const FORM_DEADLINES_COLLECTION = "form-deadlines";

export const legatusTimerSchema = [
  /* The clock's one seek for the nearest running deadline, and retention's for closed ones. */
  `CREATE INDEX IF NOT EXISTS form_deadline_due ON state_rows(json_extract(value_json, '$.state'), json_extract(value_json, '$.due'))
    WHERE collection = '${FORM_DEADLINES_COLLECTION}'`,
  /* The operator's «It's mine» on a Legatus decision log row. The row keeps
     Legatus as its author; the mark records that the operator adopted it. */
  `CREATE TABLE IF NOT EXISTS legatus_decision_marks (
    review_id TEXT PRIMARY KEY, mine_at TEXT NOT NULL, mine_by TEXT NOT NULL
  )`,
];
