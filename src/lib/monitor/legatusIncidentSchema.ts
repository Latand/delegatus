export const legatusIncidentSchema = [
  `CREATE TABLE IF NOT EXISTS legatus_incidents (
    problem TEXT PRIMARY KEY, episode INTEGER NOT NULL, since INTEGER NOT NULL, observed INTEGER NOT NULL,
    opened INTEGER, closed INTEGER, opening_detail TEXT, detail TEXT NOT NULL, lane TEXT, retry_at INTEGER NOT NULL DEFAULT 0,
    seat_project TEXT, seat_epoch INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS legatus_incident_measurements (
    problem TEXT PRIMARY KEY, message TEXT NOT NULL, disk_volume TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS legatus_incident_volumes ON legatus_incident_measurements(disk_volume)
    WHERE disk_volume IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS legatus_incidents_open ON legatus_incidents(opened, problem)
    WHERE opened IS NOT NULL AND closed IS NULL`,
  `CREATE INDEX IF NOT EXISTS legatus_incidents_due ON legatus_incidents(retry_at, opened, problem)
    WHERE opened IS NOT NULL AND closed IS NULL AND lane IS NULL`,
  `CREATE INDEX IF NOT EXISTS legatus_incident_seats ON legatus_incidents(seat_project, seat_epoch)
    WHERE seat_project IS NOT NULL AND closed IS NULL`,
];
