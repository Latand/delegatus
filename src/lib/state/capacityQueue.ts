// The ready queue consists of local tasks waiting for capacity and lanes
// waiting for provisioning or a stage start. Index their queue age at write
// time so an empty check and a busy check each seek at most one row.
const field = (path: string) => `json_extract(value_json,'$.${path}')`;
const eligible = `collection IN ('tasks','pipelines') AND json_valid(value_json) AND ${field("project")} IS NOT NULL AND (
  (collection='tasks' AND row_key GLOB 't:*' AND ${field("machine")} IS NULL
    AND ${field("status")} != 'done' AND ${field("hold.kind")} IN ('worker','resource'))
  OR (collection='pipelines' AND ${field("hiddenAt")} IS NULL AND ${field("closedAt")} IS NULL
    AND ${field("dismissedAt")} IS NULL AND (${field("state")}='provisioning'
      OR (${field("state")}='running' AND ${field("cursor.state")}='pending'))))`;
const age = `coalesce(${field("hold.since")},${field("createdAt")})`;
export const capacityQueueIndex = `CREATE INDEX IF NOT EXISTS legatus_capacity_queue
  ON state_rows(${age},row_key) WHERE ${eligible}`;
export const oldestCapacityWorkSql = `SELECT ${field("project")} AS project,
  CASE WHEN collection='pipelines' THEN ${field("repoDir")} END AS diskRoot
  FROM state_rows INDEXED BY legatus_capacity_queue WHERE ${eligible} ORDER BY ${age},row_key LIMIT 1`;
