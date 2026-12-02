import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { statePath } from "@/lib/configDir";
import { initializeStateCollectionsAsync, sharedStateReadonlyDatabase, stateTransactionAsync } from "@/lib/state/sqliteStateStore";
import { detectorPolicy, type IncidentMessage, type Observation } from "./legatusDetectors";

export interface LegatusIncident {
  problem: string; episode: number; since: number; observed: number;
  opening_detail: string | null; opened: number | null; closed: number | null; detail: string; lane: string | null;
  seat_epoch: number | null;
}

const filename = () => statePath("state.sqlite");
const open = "opened IS NOT NULL AND closed IS NULL";
const incidentByKey = "SELECT * FROM legatus_incidents WHERE problem = ?";
export function incidentRef(row: Pick<LegatusIncident, "problem" | "episode">): string {
  return `legatus-incident:${row.problem}:${row.episode}`;
}

function reader(file: string) {
  if (!existsSync(file)) return null;
  const db = sharedStateReadonlyDatabase(file);
  return db.query("SELECT 1 FROM sqlite_master WHERE name='legatus_incidents'").get() ? db : null;
}

export function activeIncidentVolumes(file = filename()): string[] {
  return reader(file)?.query<{ disk_volume: string }, []>(
    "SELECT disk_volume FROM legatus_incident_measurements WHERE disk_volume IS NOT NULL").all().map(row => row.disk_volume) ?? [];
}

export function visibleLegatusIncident(file = filename()): (LegatusIncident & { message?: IncidentMessage }) | null {
  const result = reader(file)?.query<LegatusIncident & { stored_message: string | null }, []>(
    `SELECT i.*, m.message AS stored_message FROM legatus_incidents i
     LEFT JOIN legatus_incident_measurements m USING(problem) WHERE ${open} ORDER BY opened, problem LIMIT 1`).get();
  if (!result) return null;
  const { stored_message, ...row } = result;
  return stored_message ? { ...row, message: JSON.parse(stored_message) as IncidentMessage } : row;
}

export function nextIncidentLane(now: number, file = filename()): LegatusIncident | null {
  return reader(file)?.query<LegatusIncident, [number]>(`SELECT * FROM legatus_incidents WHERE ${open} AND lane IS NULL AND retry_at <= ?
    ORDER BY retry_at, opened, problem LIMIT 1`).get(now) ?? null;
}

export function incidentLaneDue(row: LegatusIncident, file = filename()): boolean {
  const current = reader(file)?.query<LegatusIncident, [string]>(incidentByKey).get(row.problem);
  return !!current && current.episode === row.episode && current.opened !== null && current.closed === null && current.lane === null;
}

export async function recordIncidentLane(row: LegatusIncident, lane: string | null, retryAt: number, file = filename()) {
  await stateTransactionAsync(file, "legatus-incident-lane", db => {
    db.query("UPDATE legatus_incidents SET lane=?, retry_at=? WHERE problem=? AND episode=? AND lane IS NULL")
      .run(lane, retryAt, row.problem, row.episode);
  });
}

function problemKey(signal: Observation) {
  return createHash("sha256").update(JSON.stringify([signal.kind, signal.subject])).digest("hex").slice(0, 32);
}

function observe(db: Database, signal: Observation) {
  const problem = problemKey(signal);
  const prior = db.query<LegatusIncident, [string]>(incidentByKey).get(problem);
  if (prior && (signal.at < prior.observed || prior.closed !== null && signal.at <= prior.closed)) return;
  if (signal.text === null) {
    if (!prior || prior.closed !== null) return;
    db.query("DELETE FROM legatus_incident_measurements WHERE problem=?").run(problem);
    db.query("UPDATE legatus_incidents SET closed=?, observed=? WHERE problem=?").run(signal.at, signal.at, problem);
    db.query("UPDATE seat_agenda SET pending=0 WHERE id=? AND pending=1").run(incidentRef(prior));
    return;
  }
  const continued = prior && prior.closed === null && (signal.seatEpoch ?? null) === prior.seat_epoch;
  if (!continued && prior && prior.closed === null) {
    db.query("UPDATE legatus_incidents SET closed=? WHERE problem=?").run(signal.at, problem);
    db.query("UPDATE seat_agenda SET pending=0 WHERE id=? AND pending=1").run(incidentRef(prior));
  }
  const policy = detectorPolicy[signal.kind];
  const uninterrupted = continued && signal.at - prior.observed <= policy.maxGapMs;
  const since = Math.min(signal.since ?? signal.at, uninterrupted ? prior.since : signal.at);
  const episode = continued ? prior.episode : (prior?.episode ?? 0) + 1;
  const opened = continued && prior.opened !== null ? prior.opened : signal.at - since >= policy.minMs ? signal.at : null;
  db.query(`INSERT INTO legatus_incidents(problem,episode,since,observed,opened,detail,opening_detail,seat_project,seat_epoch) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(problem) DO UPDATE SET episode=excluded.episode,since=excluded.since,observed=excluded.observed,
    opening_detail=CASE WHEN legatus_incidents.closed IS NULL THEN coalesce(legatus_incidents.opening_detail,excluded.opening_detail) ELSE excluded.opening_detail END,
    opened=excluded.opened,detail=excluded.detail,closed=NULL,seat_project=excluded.seat_project,seat_epoch=excluded.seat_epoch,
    lane=CASE WHEN legatus_incidents.closed IS NULL THEN legatus_incidents.lane END,
    retry_at=CASE WHEN legatus_incidents.closed IS NULL THEN legatus_incidents.retry_at ELSE 0 END`)
    .run(problem, episode, since, signal.at, opened, signal.text, opened === null ? null : signal.text,
      signal.kind === "seat" ? signal.subject : null, signal.seatEpoch ?? null);
  if (signal.message) {
    db.query(`INSERT OR REPLACE INTO legatus_incident_measurements(problem,message,disk_volume) VALUES (?,?,?)`)
      .run(problem, JSON.stringify(signal.message), signal.kind === "disk" ? signal.subject : null);
  }
  if (opened !== null) {
    const ref = incidentRef({ problem, episode });
    db.query(`INSERT INTO seat_agenda(id,kind,target,source_project,ref,text)
      VALUES (?,'legatus-incident','','',?,?) ON CONFLICT(id) DO UPDATE SET text=excluded.text WHERE seat_agenda.pending=1`)
      .run(ref, ref, signal.text);
  }
}

// A retired seat leaves the tick roster. Recheck its recorded epoch against
// the authoritative slots in the same transaction that closes the incident.
const retiredSeats = `SELECT seat_project FROM legatus_incidents WHERE seat_project IS NOT NULL AND closed IS NULL
  AND EXISTS (SELECT 1 FROM state_rows WHERE collection='orchestrator_seats' AND row_key='meta')
  AND NOT EXISTS (SELECT 1 FROM state_rows WHERE collection='orchestrator_seats' AND row_key='seat:' || seat_project
    AND json_extract(value_json,'$.value.seatEpoch')=seat_epoch) LIMIT 32`;
export async function closeRetiredSeatIncidents(now: number, current: () => boolean, file = filename()) {
  if (!current() || !reader(file)?.query(retiredSeats).get()) return;
  await stateTransactionAsync(file, "legatus-retired-seats", db => {
    if (!current()) return;
    for (const row of db.query<{ seat_project: string }, []>(retiredSeats).all()) {
      observe(db, { kind: "seat", subject: row.seat_project, at: now, text: null });
    }
  });
}

/** Candidates, recovery and the wake outbox share a commit. Writer admission
 * rechecks the serving clock after any contention. */
export async function recordIncidentObservations(signals: readonly (Observation | null)[],
  current = () => true, file = filename()) {
  const measured = signals.filter((row): row is Observation => row !== null);
  if (!measured.length || !current()) return;
  const db = reader(file);
  // An ordinary healthy sweep never reserves the shared SQLite writer.
  const active = db?.query("SELECT 1 FROM legatus_incidents WHERE problem=? AND closed IS NULL");
  if (measured.every(row => row.text === null && !active?.get(problemKey(row)))) return;
  if (!db) await initializeStateCollectionsAsync(file, []);
  await stateTransactionAsync(file, "legatus-incidents", db => {
    if (!current()) return;
    for (const signal of measured) observe(db, signal);
  });
}
