import type { Database } from "bun:sqlite";
import type { SpawnReceipt } from "./registry";

const authErrors = ["authentication failed", "authentication_failed", "authentication required", "requires authentication",
  "auth_required", "unauthorized", "oauth session expired", "invalid authentication credentials"];
const field = (name: string) => `json_extract(value_json,'$.${name}')`;
const subject = `json_array(${field("engine")},${field("accountId")})`;
const started = field("hostSetupStartedAt");
const state = field("state");
const eligible = `collection='receipts' AND ${field("transport")}='structured' AND ${started} IS NOT NULL AND (
  ${state}='completed' OR (${state}='failed' AND ${field("key")} IS NULL AND
  (${authErrors.map(word => `instr(lower(${field("error")}),'${word}')>0`).join(" OR ")})))`;
export const hostStartIndex = `CREATE INDEX IF NOT EXISTS registry_host_start_health ON registry_rows(${subject},${started} DESC,row_key DESC) WHERE ${eligible}`;

export interface HostStartReading { subject: string; engine: string; accountId: string | null; failed: boolean; at: number }

/** Seek once per engine/account and select its most recent conclusive startup. */
export function recordedHostStarts(db: Database): HostStartReading[] {
  const starts = "registry_rows INDEXED BY registry_host_start_health";
  return db.query<{ subject: string; observed: string; state: string; engine: string; accountId: string | null }, []>(`
    WITH RECURSIVE subjects(k) AS (
      SELECT (SELECT ${subject} FROM ${starts} WHERE ${eligible} ORDER BY ${subject} LIMIT 1)
      UNION ALL SELECT (SELECT ${subject} FROM ${starts} WHERE ${eligible} AND ${subject}>k ORDER BY ${subject} LIMIT 1)
        FROM subjects WHERE k IS NOT NULL
    )
    SELECT k AS subject,coalesce(${field("failureReporting.failedAt")},${started}) AS observed,
      ${state} AS state,${field("engine")} AS engine,${field("accountId")} AS accountId
    FROM subjects JOIN registry_rows ON collection='receipts' AND row_key=(
      SELECT row_key FROM ${starts} WHERE ${eligible} AND ${subject}=k ORDER BY ${started} DESC,row_key DESC LIMIT 1)
    WHERE k IS NOT NULL`).all().map(row => ({ subject: row.subject, engine: row.engine, accountId: row.accountId,
      failed: row.state === "failed", at: Date.parse(row.observed) }));
}

export function hostStartsFromReceipts(receipts: readonly SpawnReceipt[]): HostStartReading[] {
  const latest = new Map<string, SpawnReceipt>();
  for (const receipt of receipts) {
    if (receipt.transport !== "structured" || !receipt.hostSetupStartedAt) continue;
    if (receipt.state !== "completed" && !(receipt.state === "failed" && !receipt.key &&
      authErrors.some(word => receipt.error?.toLowerCase().includes(word)))) continue;
    const key = JSON.stringify([receipt.engine, receipt.accountId]);
    const prior = latest.get(key);
    if (!prior || receipt.hostSetupStartedAt > prior.hostSetupStartedAt! ||
      (receipt.hostSetupStartedAt === prior.hostSetupStartedAt && receipt.launchId > prior.launchId)) latest.set(key, receipt);
  }
  return [...latest].map(([subject, receipt]) => ({ subject, engine: receipt.engine, accountId: receipt.accountId,
    failed: receipt.state === "failed", at: Date.parse(receipt.failureReporting?.failedAt ?? receipt.hostSetupStartedAt!) }));
}
