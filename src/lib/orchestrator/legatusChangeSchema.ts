/** The changes Legatus made on its standing authority
 * (docs/design/legatus/authority.md). One row per logical call: admitted
 * before the effect, settled once by its outcome, `undone` when reversed. */
export const legatusChangeSchema = [
  `CREATE TABLE IF NOT EXISTS legatus_changes (
    id TEXT PRIMARY KEY, at TEXT NOT NULL, phase TEXT NOT NULL,
    project TEXT, spans_json TEXT, tool TEXT NOT NULL, action TEXT, subject_json TEXT NOT NULL,
    reason TEXT NOT NULL, designation_json TEXT NOT NULL, request_digest TEXT NOT NULL, token_digest TEXT,
    before_json TEXT, after_json TEXT, outcome TEXT, settled_at TEXT, undone_json TEXT, undoes TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS legatus_changes_order ON legatus_changes(at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS legatus_changes_open ON legatus_changes(at) WHERE phase = 'admitted'`,
];

export const legatusChangeSchemaNames = ["legatus_changes", "legatus_changes_order", "legatus_changes_open"];
