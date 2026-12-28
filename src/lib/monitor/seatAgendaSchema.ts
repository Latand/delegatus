export const SEAT_AGENDA_VERSION_PREFIX = "seat-agenda:";

/** The two form writers already share state_rows. Project their waiting
 * rounds in the same transaction as the form, including after a restart. */
function waitingForm(row: "OLD" | "NEW" | "candidate"): string {
  const latest = `json_extract(${row}.value_json, '$.prototypeReviews[#-1]')`;
  return `CASE ${row}.collection
    WHEN 'seat-decisions' THEN CASE WHEN json_extract(${row}.value_json, '$.decision') IS NULL
      THEN ${row}.value_json END
    WHEN 'tasks' THEN CASE WHEN substr(${row}.row_key, 1, 2) = 't:'
      AND json_type(${row}.value_json, '$.prototypeReviews[#-1]') = 'object'
      AND json_extract(${latest}, '$.decision') IS NULL
      AND (json_extract(${row}.value_json, '$.status') IS NOT 'done'
        OR julianday(json_extract(${latest}, '$.createdAt')) >
          julianday(coalesce(json_extract(${row}.value_json, '$.doneAt'), json_extract(${row}.value_json, '$.updatedAt'))))
      THEN ${latest} END
    END`;
}

const current = waitingForm("NEW");
const previous = waitingForm("OLD");
const id = (form: string) => `json_extract((${form}), '$.id')`;
const reopenedEpisode = (form: string) => `CASE
  WHEN OLD.collection = 'tasks' AND json_extract(OLD.value_json, '$.status') = 'done'
    THEN ${id(form)} || ':' || coalesce(json_extract(OLD.value_json, '$.doneAt'), json_extract(OLD.value_json, '$.updatedAt'))
  ELSE ${id(form)} END`;
const insert = `INSERT INTO seat_agenda(id, kind, target, source_project, ref, task_id, text)
  SELECT 'legatus-question:' || ${id(current)}, 'legatus-question', '', json_extract(NEW.value_json, '$.project'),
    ${id(current)}, json_extract((${current}), '$.taskId'), ''
  WHERE ${id(current)} IS NOT NULL ON CONFLICT(id) DO NOTHING;`;
const insertUpdated = `INSERT INTO seat_agenda(id, kind, target, source_project, ref, task_id, text)
  SELECT 'legatus-question:' || ${reopenedEpisode(current)}, 'legatus-question', '', json_extract(NEW.value_json, '$.project'),
    ${id(current)}, json_extract((${current}), '$.taskId'), ''
  WHERE ${id(current)} IS NOT NULL ON CONFLICT(id) DO NOTHING;`;
const retire = `UPDATE seat_agenda SET pending = 0
  WHERE ref = ${id(previous)} AND kind = 'legatus-question' AND pending = 1`;

const existing = waitingForm("candidate");
const questionForm = (form: string) => `json_array_length(${form}, '$.questions') > 0
    AND json_array_length(${form}, '$.variants') = 0
    AND json_extract(${form}, '$.nativeAssociation') IS NULL`;

/** Match the current stored form by key before applying the candidate limit.
 * The reader still checks live authority, dismissals and approval policy. */
export const agendaQuestionCandidateSql = `EXISTS (
  SELECT 1 FROM state_rows AS candidate
  WHERE candidate.collection = CASE WHEN agenda.task_id IS NULL THEN 'seat-decisions' ELSE 'tasks' END
    AND candidate.row_key = coalesce('t:' || agenda.task_id, agenda.ref)
    AND ${id(existing)} = agenda.ref
    AND ${questionForm(`(${existing})`)}
)`;

export const requeueWaitingLegatusFormsSql = `INSERT INTO seat_agenda(id, kind, target, source_project, ref, task_id, text)
  SELECT 'legatus-question:' || ${id(existing)} || ':' || ?1, 'legatus-question', '', json_extract(candidate.value_json, '$.project'),
    ${id(existing)}, json_extract((${existing}), '$.taskId'), ''
  FROM state_rows AS candidate
  WHERE candidate.collection IN ('seat-decisions', 'tasks') AND ${id(existing)} IS NOT NULL
    AND ${questionForm(`(${existing})`)}
  ON CONFLICT(id) DO NOTHING`;

export const retireSupersededLegatusFormsSql = `UPDATE seat_agenda SET pending = 0
  WHERE target = '' AND kind = 'legatus-question' AND pending = 1
    AND id != 'legatus-question:' || ref || ':' || ?1
    AND EXISTS (SELECT 1 FROM seat_agenda AS current WHERE current.id = 'legatus-question:' || seat_agenda.ref || ':' || ?1)`;

const legatusOutboxTable = `CREATE TABLE IF NOT EXISTS legatus_outbox (
  operation TEXT PRIMARY KEY, client_key TEXT NOT NULL, text TEXT, failure TEXT
)`;

// Keep the reservation fact in the registry's own database. The agenda
// database can acknowledge it after commit, even if the owner was compacted.
export const legatusReservationSchema = [
  `CREATE TABLE IF NOT EXISTS registry_legatus_reservations (operation TEXT PRIMARY KEY)`,
  `CREATE TRIGGER IF NOT EXISTS registry_legatus_reserve AFTER INSERT ON registry_rows
    WHEN NEW.collection = 'deliveryOperationOwners' AND NEW.row_key GLOB 'legatus_*'
    BEGIN INSERT OR IGNORE INTO registry_legatus_reservations VALUES (NEW.row_key); END`,
];

export const seatAgendaSchema = [
  legatusOutboxTable,
  `CREATE TABLE IF NOT EXISTS legatus_direct_agenda (id TEXT PRIMARY KEY)`,
  `CREATE INDEX IF NOT EXISTS legatus_outbox_ready ON legatus_outbox(operation) WHERE text IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS seat_agenda (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, target TEXT NOT NULL,
    source_project TEXT NOT NULL, ref TEXT NOT NULL, task_id TEXT, text TEXT NOT NULL,
    sender TEXT, urgent INTEGER NOT NULL DEFAULT 0, pending INTEGER NOT NULL DEFAULT 1
  )`,
  `CREATE INDEX IF NOT EXISTS seat_agenda_pending ON seat_agenda(target, urgent DESC, seq) WHERE pending = 1`,
  `CREATE INDEX IF NOT EXISTS seat_agenda_pending_form_ref ON seat_agenda(ref, kind) WHERE pending = 1`,
  `CREATE INDEX IF NOT EXISTS seat_revocation_identity ON state_rows(json_extract(value_json, '$.value.conversationId'), json_extract(value_json, '$.value.seatEpoch'))
    WHERE collection = 'orchestrator_seats' AND row_key GLOB 'revocation:*'`,
  `CREATE TABLE IF NOT EXISTS legatus_relay (
    seq INTEGER PRIMARY KEY, operation TEXT NOT NULL UNIQUE, sender TEXT NOT NULL, sender_epoch INTEGER NOT NULL,
    project TEXT NOT NULL, recipient TEXT NOT NULL, recipient_epoch INTEGER NOT NULL, digest TEXT NOT NULL,
    urgent INTEGER NOT NULL, outstanding INTEGER NOT NULL DEFAULT 1
  )`,
  `CREATE INDEX IF NOT EXISTS legatus_relay_predecessor ON legatus_relay(sender, project, recipient_epoch, seq) WHERE outstanding = 1`,
  `CREATE INDEX IF NOT EXISTS legatus_agenda_route ON seat_agenda(sender, target, seq)
    WHERE kind = 'legatus-message' AND pending IN (1, 2)`,
  `CREATE INDEX IF NOT EXISTS legatus_agenda_handoff ON seat_agenda(sender, target, seq) WHERE kind = 'legatus-message' AND urgent = 1 AND pending IN (1, 2)`,
  `CREATE TABLE IF NOT EXISTS legatus_agenda_reconciliation (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), generation TEXT NOT NULL)`,
  // The pause generation belongs to exactly one pause, even across a
  // same-clock resume. A suspension is persisted *before* signalling the
  // host. Wait for the engine's positive stop evidence on that attempt.
  `CREATE TRIGGER IF NOT EXISTS seat_agenda_pause AFTER UPDATE OF value_json ON state_rows
    WHEN NEW.collection = 'pipelines' AND json_valid(NEW.value_json)
      AND json_extract(NEW.value_json, '$.state') = 'paused'
      AND json_type(NEW.value_json, '$.controlGeneration') = 'text'
      AND (json_extract(OLD.value_json, '$.state') IS NOT 'paused' OR EXISTS (
        SELECT 1 FROM json_each(OLD.value_json, '$.runs') AS run
        WHERE json_extract(run.value, '$.stageId') = json_extract(OLD.value_json, '$.cursor.stageId')
          AND json_type(run.value, '$.attempts[#-1].suspension') = 'object'
          AND json_extract(run.value, '$.attempts[#-1].suspension.stoppedAt') IS NULL
      ))
      AND json_type(NEW.value_json, '$.pause.reason') = 'text'
      AND json_extract(NEW.value_json, '$.project') NOT IN ('', 'project_unresolved')
      AND json_extract(NEW.value_json, '$.project') NOT LIKE 'legatus:%'
    BEGIN
      INSERT INTO seat_agenda(id, kind, target, source_project, ref, text)
      SELECT 'pause:' || json_extract(NEW.value_json, '$.controlGeneration'), 'confirmed-stop',
        json_extract(NEW.value_json, '$.project'), json_extract(NEW.value_json, '$.project'),
        NEW.row_key, json_extract(NEW.value_json, '$.pause.reason')
      WHERE NOT EXISTS (
        SELECT 1 FROM json_each(NEW.value_json, '$.runs') AS run
        WHERE json_extract(run.value, '$.stageId') = json_extract(NEW.value_json, '$.cursor.stageId')
          AND json_type(run.value, '$.attempts[#-1].suspension') = 'object'
          AND json_extract(run.value, '$.attempts[#-1].suspension.stoppedAt') IS NULL
      ) ON CONFLICT(id) DO NOTHING;
    END`,
  `CREATE TRIGGER IF NOT EXISTS seat_agenda_form_insert AFTER INSERT ON state_rows
    WHEN NEW.collection IN ('tasks', 'seat-decisions')
    BEGIN ${insert} END`,
  `CREATE TRIGGER IF NOT EXISTS seat_agenda_form_update_episode AFTER UPDATE OF value_json ON state_rows
    WHEN NEW.collection IN ('tasks', 'seat-decisions') AND ${id(previous)} IS NOT ${id(current)}
    BEGIN ${retire}; ${insertUpdated} END`,
  `CREATE TRIGGER IF NOT EXISTS seat_agenda_form_delete AFTER DELETE ON state_rows
    WHEN OLD.collection IN ('tasks', 'seat-decisions')
    BEGIN ${retire}; END`,
];
