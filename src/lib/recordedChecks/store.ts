import fs from "node:fs";
import path from "node:path";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { statePath } from "@/lib/configDir";
import { stateLockAttempt, waitForStateLock } from "@/lib/state/lockWait";
import { sameAttemptInode } from "@/lib/runtime/attemptTempPaths";
import { declaredIndexes } from "@/lib/state/declaredIndexes";
import { hotStateSqliteWriterReady } from "@/lib/state/hotStateAuthority";
import { descriptorSchema, terminalSchema, reportSchema, identitySchema, writeEnvelope, digest, custodyClock, ENVELOPE_BYTES, CUSTODY_CLEANUP_MS } from "./wire";
import { wakeRecordedChecks } from "./signal";
import { captureProcessIdentity, processIdentityStatus, processIdentityMayRun, sameRecordedProcessIdentity, systemBootEpoch, type ProcessIdentity } from "@/lib/processIdentity";
import { assertStateStartupMutation } from "@/lib/stateOwnership";
import { trackSqliteMemory } from "@/lib/sqliteMemoryDiagnostics";

const bindingSchema = z.object({ project: z.string(), pipeline: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/), stage: z.string(), attempt: z.number().int().positive(),
  launch: z.string(), conversation: z.string(), session: z.string(), runtimeFence: z.string(),
  endpoint: z.string(), host: z.object({ pid: z.number(), startIdentity: z.string(), bootEpoch: z.string() }).strict() }).strict();
export type Binding = z.infer<typeof bindingSchema>;
export const resultSchema = z.object({ state: z.enum(["terminal", "unknown"]), reason: z.string().max(1024),
  terminal: terminalSchema.nullable(), complete: z.boolean(), visited: z.number().int().nonnegative(), completed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  evidence: z.array(z.object({ file: z.string(), sha256: z.string(), bytes: z.number() }).strict()), evidenceDigest: z.string(),
  evidenceCount: z.number().int().nonnegative(),
  revision: z.number().int().positive(), digest: z.string(), history: z.array(z.object({ at: z.number(), reason: z.string().max(1024) }).strict()).max(8),
}).strict();
export type CheckResult = z.infer<typeof resultSchema>;
const notificationSchema = z.object({ key: z.string(), conversation: z.string(), path: z.string(), text: z.string(),
  seatEpoch: z.number().int().nonnegative().nullable().optional(),
  noDispatch: z.boolean().default(false),
  operation: z.string().nullable(), state: z.enum(["reserved", "uncertain", "delivered", "failed"]), reason: z.string().nullable() }).strict();
export const rowSchema = z.object({ id: z.string().regex(/^[a-f0-9]{64}$/), request: z.string(), binding: bindingSchema,
  log: z.string(), descriptor: descriptorSchema, revision: z.number().int().positive(), admission: z.enum(["preparing", "accepted", "refused"]),
  reason: z.string().max(1024), result: resultSchema.nullable(), notification: notificationSchema.nullable(),
  observerFault: z.string().max(1024).nullable().default(null),
  observation: z.object({ owner: identitySchema, epoch: z.number().int().positive().nullable(), releaseRevision: z.string().nullable() }).strict().nullable().default(null),
  custody: z.array(reportSchema).max(4).default([]),
  // Producer reports are compressed after retention. Keep their native owners
  // independently of the aggregate close, which can omit an outer command.
  terminalOwners: z.array(identitySchema).max(8).optional(),
  acknowledgement: z.object({ actor: z.string(), resultRevision: z.number(), resultDigest: z.string(), evidenceDigest: z.string(),
    disposition: z.enum(["adopt-retained", "expired-with-lane"]), at: z.number() }).strict().nullable(),
}).strict();
export type CheckRow = z.infer<typeof rowSchema>;
/** Releasing admission capacity never acknowledges or retires evidence. Unknown
 * native identity is still an owner; an elapsed deadline alone proves nothing. */
export function custodyCapacityReleased(row: CheckRow): boolean {
  const terminal = row.result?.terminal;
  if (terminal?.dispatch === "not-started"
    || terminal?.report?.phase === "close" && terminal.report.cleanup === "confirmed") return true;
  const owners = [row.binding.host, row.descriptor.recorder, row.descriptor.wrapper,
    ...row.custody.flatMap(report => [report.supervisor, report.command]),
    terminal?.report?.supervisor, terminal?.report?.command, ...(row.terminalOwners ?? []),
    ...(terminal?.reports ?? []).flatMap(report => [report.supervisor, report.command])];
  return owners.every(owner => !owner || !processIdentityMayRun(owner));
}
export class RecordedCheckCapacityError extends Error {
  constructor(readonly holders: ReturnType<RecordedCheckStore["capacity"]>) {
    super("recorded check custody capacity is full");
  }
}
/** Scoped to this admitted run. An absent receipt proves no native absence. */
export function recordedExecutionState(row: CheckRow | null): "active" | "completed" | "not-started" | "unknown" {
  if (row?.result?.terminal?.dispatch === "not-started") return "not-started";
  if (!row || row.admission !== "accepted") return "unknown";
  const terminal = row.result?.terminal;
  if (terminal?.report?.phase === "close" && terminal.report.cleanup === "confirmed") return "completed";
  if (row.result?.state === "unknown" || row.descriptor.recorder.bootEpoch !== systemBootEpoch()
    || custodyClock() >= row.descriptor.deadlineUptimeMs + CUSTODY_CLEANUP_MS) return "unknown";
  const owners = [row.binding.host, row.descriptor.recorder, row.descriptor.wrapper];
  return owners.every(owner => owner && processIdentityStatus(owner) === "alive" && processIdentityMayRun(owner)) ? "active" : "unknown";
}
function requiresOwner(row: CheckRow, now: number) {
  return !custodyCapacityReleased(row) && row.admission !== "refused" && row.descriptor.recorder.bootEpoch === systemBootEpoch()
    && now <= row.descriptor.deadlineUptimeMs + CUSTODY_CLEANUP_MS
    && row.result?.terminal?.dispatch !== "not-started"
    && !(row.result?.terminal?.report?.cleanup === "confirmed" && row.result.terminal.report.phase === "close");
}
const indexes = declaredIndexes([
  "CREATE INDEX IF NOT EXISTS recorded_checks_host ON recorded_checks(conversation,deadline) WHERE acknowledged=0",
  "CREATE INDEX IF NOT EXISTS recorded_checks_launch ON recorded_checks(launch) WHERE acknowledged=0",
  "CREATE INDEX IF NOT EXISTS recorded_checks_backlog_launch ON recorded_checks(launch)",
  "CREATE INDEX IF NOT EXISTS recorded_check_slots_launch ON recorded_check_slots(launch)",
  "CREATE INDEX IF NOT EXISTS recorded_checks_session ON recorded_checks(session) WHERE acknowledged=0",
  "CREATE INDEX IF NOT EXISTS recorded_checks_owner ON recorded_checks(owner) WHERE acknowledged=0",
  "CREATE INDEX IF NOT EXISTS recorded_checks_pending ON recorded_checks(id)",
  "CREATE INDEX IF NOT EXISTS recorded_checks_pending_recipient ON recorded_checks(json_extract(value,'$.notification.conversation'),id) WHERE json_extract(value,'$.notification.noDispatch')=1",
  "CREATE INDEX IF NOT EXISTS recorded_check_events_revision ON recorded_check_events(revision)",
  "CREATE INDEX IF NOT EXISTS recorded_checks_history_launch ON recorded_checks_history(json_extract(value,'$.binding.launch'))",
  "CREATE INDEX IF NOT EXISTS recorded_checks_history_pipeline ON recorded_checks_history(pipeline,id)",
  "CREATE INDEX IF NOT EXISTS recorded_check_roots_directory ON recorded_check_roots(directory,id) WHERE held=1",
  "CREATE INDEX IF NOT EXISTS recorded_check_roots_identity ON recorded_check_roots(directory,identity,id)",
]);

/** A keyed ledger in the existing state DB. History never enters active scans. */
export class RecordedCheckStore {
  private db: Database;
  private releaseMemoryTracking: (() => void) | undefined;
  constructor(readonly filename = statePath("state.sqlite"), create = true) {
    if (create) fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
    if (!sqlite) throw new Error("Recorded checks require Bun");
    this.db = new sqlite.Database(filename, create ? { create: true } : { readonly: true });
    this.releaseMemoryTracking = trackSqliteMemory(this.db);
    try {
      this.db.exec("PRAGMA busy_timeout=0");
      if (create) {
        if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recorded_checks'").get())
          assertStateStartupMutation(path.dirname(filename), "recorded check ledger initialization");
        if (!hotStateSqliteWriterReady(path.dirname(filename))) throw new Error("recorded check initialization lost release authority");
        indexes.assertRepairAuthority(this.db, path.dirname(filename));
        this.db.exec("PRAGMA journal_mode=WAL");
        this.db.exec(`CREATE TABLE IF NOT EXISTS recorded_checks(id TEXT PRIMARY KEY, request TEXT UNIQUE NOT NULL,
          conversation TEXT NOT NULL, launch TEXT NOT NULL, session TEXT NOT NULL, owner TEXT NOT NULL, deadline REAL NOT NULL, acknowledged INTEGER NOT NULL, value TEXT NOT NULL)`);
        // Seed once on upgrade. Reopening a store must never reacquire a slot
        // released by another writer while its receipt remains unacknowledged.
        if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recorded_check_slots'").get()) {
          this.db.transaction(() => {
            if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recorded_check_slots'").get()) {
              this.db.exec("CREATE TABLE recorded_check_slots(id TEXT PRIMARY KEY,launch TEXT NOT NULL)");
              this.db.exec("INSERT INTO recorded_check_slots SELECT id,launch FROM recorded_checks");
            }
          }).immediate();
        }
        this.db.exec("CREATE TABLE IF NOT EXISTS recorded_check_roots(directory TEXT NOT NULL,id TEXT NOT NULL,identity TEXT NOT NULL,retirement TEXT,held INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(directory,id))");
        this.db.exec("CREATE TABLE IF NOT EXISTS recorded_checks_history(id TEXT PRIMARY KEY,request TEXT UNIQUE NOT NULL,pipeline TEXT NOT NULL,value TEXT NOT NULL)");
        this.db.exec("CREATE TABLE IF NOT EXISTS recorded_check_evidence(run TEXT NOT NULL,revision INTEGER NOT NULL,ordinal INTEGER NOT NULL,file TEXT NOT NULL,sha256 TEXT NOT NULL,bytes INTEGER NOT NULL,PRIMARY KEY(run,revision,ordinal))");
        this.db.exec("CREATE TABLE IF NOT EXISTS recorded_checks_revision(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL)");
        this.db.exec("CREATE TABLE IF NOT EXISTS recorded_check_events(id TEXT PRIMARY KEY,revision INTEGER NOT NULL)");
        this.db.exec("INSERT OR IGNORE INTO recorded_checks_revision VALUES(1,0)");
        indexes.install(this.db, path.dirname(filename));
        fs.chmodSync(filename, 0o600);
      }
    } catch (error) { this.db.close(); this.releaseMemoryTracking(); this.releaseMemoryTracking = undefined; throw error; }
  }
  get(id: string): CheckRow | null {
    const row = this.db.query<{ value: string }, [string, string]>("SELECT value FROM recorded_checks WHERE id=? UNION ALL SELECT value FROM recorded_checks_history WHERE id=? LIMIT 1").get(id, id);
    return row ? rowSchema.parse(JSON.parse(row.value)) : null;
  }
  /** Exact creation identity, including acknowledged history. A missing or
   * unparsable check supplies no binding; overflow cannot establish consensus. */
  rootBindings(directory: string, identity: string) {
    const roots = this.db.query<{ id: string }, [string, string]>(
      "SELECT id FROM recorded_check_roots WHERE directory=? AND identity=? ORDER BY id LIMIT 33").all(directory, identity);
    const bindings: Array<{ pipelineId: string; launchId: string }> = [];
    for (const root of roots.slice(0, 32)) {
      try {
        const row = this.get(root.id);
        if (row?.descriptor.manifest.roots.some(root => root.directory === directory && root.identity === identity))
          bindings.push({ pipelineId: row.binding.pipeline, launchId: row.binding.launch });
      } catch { /* Invalid rows bind nothing, just like a missing check. */ }
    }
    return { bindings, read: roots.length, overflow: roots.length > 32 };
  }
  byRequest(request: string): CheckRow | null {
    const row = this.db.query<{ value: string }, [string, string]>("SELECT value FROM recorded_checks WHERE request=? UNION ALL SELECT value FROM recorded_checks_history WHERE request=? LIMIT 1").get(request, request);
    return row ? rowSchema.parse(JSON.parse(row.value)) : null;
  }
  page(after = "", limit = 32): CheckRow[] {
    return this.db.query<{ value: string }, [string, number]>("SELECT value FROM recorded_checks WHERE id>? ORDER BY id LIMIT ?")
      .all(after, Math.max(1, Math.min(32, limit))).map(row => rowSchema.parse(JSON.parse(row.value)));
  }
  pendingForRecipient(recipient: string, after = "", limit = 32): CheckRow[] {
    return this.db.query<{ value: string }, [string, string, number]>(
      "SELECT value FROM recorded_checks WHERE id>? AND json_extract(value,'$.notification.conversation')=? AND json_extract(value,'$.notification.noDispatch')=1 ORDER BY id LIMIT ?",
    ).all(after, recipient, Math.max(1, Math.min(32, limit))).map(row => rowSchema.parse(JSON.parse(row.value)));
  }
  version() { return this.db.query<{ revision: number }, []>("SELECT revision FROM recorded_checks_revision WHERE id=1").get()?.revision ?? 0; }
  changed(after: number) {
    return this.db.query<{ id: string; revision: number }, [number]>("SELECT id,revision FROM recorded_check_events WHERE revision>? ORDER BY revision LIMIT 32").all(after);
  }
  hasLedger() { return !!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recorded_checks'").get(); }
  capacity() {
    return this.db.query<{ value: string }, []>("SELECT value FROM recorded_check_slots JOIN recorded_checks USING(id) ORDER BY id LIMIT 128")
      .all().map(raw => {
        const row = rowSchema.parse(JSON.parse(raw.value));
        return { id: row.id, project: row.binding.project, pipeline: row.binding.pipeline, stage: row.binding.stage, launch: row.binding.launch,
          state: custodyCapacityReleased(row) ? row.result?.terminal ? "settled" : "abandoned" : "live-or-unverified" };
      });
  }
  private releaseCapacity() {
    const rows = this.db.query<{ value: string }, []>("SELECT value FROM recorded_check_slots JOIN recorded_checks USING(id) LIMIT 128").all();
    const remove = this.db.query("DELETE FROM recorded_check_slots WHERE id=?");
    for (const raw of rows) {
      const row = rowSchema.parse(JSON.parse(raw.value));
      if (custodyCapacityReleased(row)) remove.run(row.id);
    }
  }
  evidencePage(id: string, revision: number, cursor: number) {
    return this.db.transaction(() => {
      const row = this.get(id);
      if (row?.result?.revision !== revision) throw new Error("recorded evidence revision changed during read");
      return this.db.query<{ file: string; sha256: string; bytes: number }, [string, number, number]>(
        "SELECT file,sha256,bytes FROM recorded_check_evidence WHERE run=? AND revision=? AND ordinal>=? ORDER BY ordinal LIMIT 16",
      ).all(id, revision, cursor);
    })();
  }
  put(row: CheckRow, expected: number | null, authority: () => void = () => {}) {
    if (row.result?.terminal?.reports.length) {
      const owners = [...(row.terminalOwners ?? []),
        ...row.result.terminal.reports.flatMap(report => [report.supervisor, report.command])]
        .filter((owner): owner is NonNullable<typeof owner> => owner !== null);
      row = { ...row, terminalOwners: [...new Map(owners.map(owner => [digest(owner), owner])).values()] };
    }
    rowSchema.parse(row);
    const value = JSON.stringify(row.result ? { ...row, result: { ...row.result, evidence: [],
      terminal: row.result.terminal ? { ...row.result.terminal, reports: [] } : null } } : row);
    if (Buffer.byteLength(value) > ENVELOPE_BYTES) throw new Error("recorded check metadata exceeds its bound");
    if (expected === null && Buffer.byteLength(value) > 24 * 1024)
      throw new Error("recorded check registration leaves no bounded result metadata capacity");
    return this.db.transaction(() => {
      if (!hotStateSqliteWriterReady(path.dirname(this.filename))) throw new Error("recorded check writes lost release authority");
      authority();
      const current = this.get(row.id);
      if ((current?.revision ?? null) !== expected) throw new Error("recorded check revision changed");
      if (current && (digest(current.binding) !== digest(row.binding) || current.descriptor.descriptorDigest !== row.descriptor.descriptorDigest
        || current.request !== row.request || current.log !== row.log)) throw new Error("recorded check immutable identity changed");
      const notificationIdentity = (value: CheckRow["notification"]) => value && digest([value.key, value.conversation, value.path, value.text, value.seatEpoch]);
      if (row.notification?.noDispatch && (row.notification.operation || row.notification.state !== "reserved"))
        throw new Error("recorded completion refusal has dispatch evidence");
      if (current?.notification?.operation && current.notification.operation !== row.notification?.operation)
        throw new Error("recorded completion operation changed");
      if (current?.notification?.state === "uncertain" && row.notification?.noDispatch)
        throw new Error("uncertain recorded completion cannot become undispatched");
      if (current?.notification && (current.notification.state === "delivered" || current.notification.state === "failed")
        && row.notification?.state !== current.notification.state) throw new Error("recorded completion terminal state changed");
      if (current?.notification && notificationIdentity(current.notification) !== notificationIdentity(row.notification)) {
        const before = current.notification, after = row.notification;
        if (!before.noDispatch || before.operation || before.state !== "reserved" || !after
          || after.noDispatch || after.operation || after.state !== "reserved" || after.key !== before.key || after.text !== before.text)
          throw new Error("recorded check completion reservation changed");
      }
      if (current?.acknowledgement && (digest(current.acknowledgement) !== digest(row.acknowledgement)
        || digest(current.result) !== digest(row.result))) throw new Error("recorded check acknowledged result changed");
      if (!current) {
        const count = (sql: string, args: string[] = []) => this.db.query<{ count: number }, string[]>(sql).get(...args)!.count;
        if (count("SELECT count(*) AS count FROM recorded_check_slots") >= 128
          || count("SELECT count(*) AS count FROM recorded_check_slots WHERE launch=?", [row.binding.launch]) >= 4) this.releaseCapacity();
        if (!custodyCapacityReleased(row) && (count("SELECT count(*) AS count FROM recorded_check_slots") >= 128
          || count("SELECT count(*) AS count FROM recorded_check_slots WHERE launch=?", [row.binding.launch]) >= 4))
          throw new RecordedCheckCapacityError(this.capacity());
      }
      if (row.result && current?.result?.revision !== row.result.revision) {
        if (row.result.evidence.length !== row.result.evidenceCount || digest(row.result.evidence) !== row.result.evidenceDigest)
          throw new Error("recorded evidence index does not match its result");
        const insert = this.db.query("INSERT INTO recorded_check_evidence VALUES(?,?,?,?,?,?)");
        for (const [index, entry] of row.result.evidence.entries())
          insert.run(row.id, row.result.revision, index, entry.file, entry.sha256, entry.bytes);
        this.db.query("DELETE FROM recorded_check_evidence WHERE run=? AND revision<>?").run(row.id, row.result.revision);
      }
      const deliveryPending = !row.notification || row.notification.state === "reserved" || row.notification.state === "uncertain";
      if (row.acknowledgement) {
        // Evidence custody enters history immediately. A pending completion
        // keeps its bounded delivery row until its own settlement.
        this.db.query("INSERT INTO recorded_checks_history VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value").run(row.id, row.request, row.binding.pipeline, value);
      }
      if (row.acknowledgement && !deliveryPending) this.db.query("DELETE FROM recorded_checks WHERE id=?").run(row.id);
      else this.db.query("INSERT INTO recorded_checks VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,acknowledged=excluded.acknowledged")
          .run(row.id, row.request, row.binding.conversation, row.binding.launch, row.binding.session,
            digest(row.binding.host), row.descriptor.manifest.deadline, Number(!!row.acknowledgement), value);
      if (custodyCapacityReleased(row)) this.db.query("DELETE FROM recorded_check_slots WHERE id=?").run(row.id);
      else if (!current) this.db.query("INSERT INTO recorded_check_slots VALUES(?,?)").run(row.id, row.binding.launch);
      if (!current) for (const root of row.descriptor.manifest.roots) this.db.query("INSERT INTO recorded_check_roots(directory,id,identity) VALUES(?,?,?)").run(root.directory, row.id, root.identity);
      if (row.acknowledgement) for (const root of row.descriptor.manifest.roots)
        this.db.query("UPDATE recorded_check_roots SET held=0 WHERE directory=? AND id=?").run(root.directory, row.id);
      this.db.exec("UPDATE recorded_checks_revision SET revision=revision+1 WHERE id=1");
      // One cursor row per active obligation; full settlement removes it.
      // Coalesced filesystem hints cannot erase another run's committed event.
      if (row.acknowledgement && !deliveryPending) this.db.query("DELETE FROM recorded_check_events WHERE id=?").run(row.id);
      else this.db.query("INSERT INTO recorded_check_events VALUES(?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision").run(row.id, this.version());
    })();
  }
  async write(row: CheckRow, expected: number | null, authority?: () => void, waitMs?: number) {
    await waitForStateLock("recorded-check.write", () => stateLockAttempt("recorded-check.write", () => this.put(row, expected, authority)), { waitMs });
    this.changedHint(row);
  }
  /** Admission changes only its own fields in the latest row. Observation and
   * notification writes may have committed while source hashing was awaited. */
  async update(id: string, change: (current: CheckRow) => CheckRow, authority: () => void, waitMs?: number) {
    const row = await waitForStateLock("recorded-check.update", () => stateLockAttempt("recorded-check.update", () => this.db.transaction(() => {
      const current = this.get(id);
      if (!current) throw new Error("recorded check reservation disappeared");
      const updated = change(current);
      this.put(updated, current.revision, authority);
      return updated;
    }).immediate()), { waitMs });
    this.changedHint(row);
    return row;
  }
  private changedHint(row: CheckRow) {
    wakeRecordedChecks(row.id, false);
    // WAL filesystem events may precede COMMIT. This single bounded hint is
    // renamed only after commit; its reader always re-reads the indexed row.
    try { writeEnvelope(`${this.filename}.recorded-check-event`, { id: row.id, revision: row.revision }); }
    catch { console.error("[recorded checks] post-commit event hint unavailable"); }
  }
  hostHeld(conversation: string, now = custodyClock()): boolean {
    const rows = this.db.query<{ value: string }, [string]>("SELECT value FROM recorded_checks WHERE acknowledged=0 AND conversation=?").all(conversation);
    return rows.some(raw => {
      const row = rowSchema.parse(JSON.parse(raw.value));
      return requiresOwner(row, now);
    });
  }
  launchHeld(launch: string) {
    return !!this.db.query("SELECT 1 FROM recorded_checks WHERE acknowledged=0 AND launch=? LIMIT 1").get(launch);
  }
  sessionHeld(session: string, expected: ProcessIdentity) {
    const rows = this.db.query<{ value: string }, [string]>("SELECT value FROM recorded_checks WHERE acknowledged=0 AND session=?").all(session);
    return rows.some(raw => {
      const row = rowSchema.parse(JSON.parse(raw.value));
      return sameRecordedProcessIdentity(row.binding.host, expected) && requiresOwner(row, custodyClock());
    });
  }
  ownerHeld(expected: ProcessIdentity) {
    if (!expected.startIdentity || !expected.bootEpoch) return false;
    const owner = digest({ pid: expected.pid, startIdentity: expected.startIdentity, bootEpoch: expected.bootEpoch });
    const rows = this.db.query<{ value: string }, [string]>("SELECT value FROM recorded_checks WHERE acknowledged=0 AND owner=?").all(owner);
    return rows.some(raw => requiresOwner(rowSchema.parse(JSON.parse(raw.value)), custodyClock()));
  }
  /** Retained timing is available after acknowledgement and archival too. */
  forAttempt(launch: string): CheckRow[] {
    return this.db.query<{ value: string }, [string, string]>(
      "SELECT id,value FROM recorded_checks WHERE launch=? UNION ALL SELECT id,value FROM recorded_checks_history history WHERE json_extract(value,'$.binding.launch')=? AND NOT EXISTS (SELECT 1 FROM recorded_checks live WHERE live.id=history.id) ORDER BY id LIMIT 256")
      .all(launch, launch).map(row => rowSchema.parse(JSON.parse(row.value)));
  }
  forLaunch(launch: string): CheckRow[] {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM recorded_checks WHERE acknowledged=0 AND launch=? ORDER BY id")
      .all(launch).map(row => rowSchema.parse(JSON.parse(row.value)));
  }
  forHost(conversation: string): CheckRow[] {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM recorded_checks WHERE acknowledged=0 AND conversation=?")
      .all(conversation).map(row => rowSchema.parse(JSON.parse(row.value)));
  }
  rootHeld(directory: string): boolean {
    return !!this.db.query("SELECT 1 FROM recorded_check_roots WHERE directory=? AND held=1 LIMIT 1").get(directory);
  }
  heldRootRuns(directory: string): CheckRow[] {
    return this.db.query<{ id: string }, [string]>("SELECT id FROM recorded_check_roots WHERE directory=? AND held=1 ORDER BY id LIMIT 8")
      .all(directory).map(row => {
        const run = this.get(row.id);
        if (!run) throw new Error("recorded root has no custody row");
        return run;
      });
  }
  /** Every directory a recorded check names as a root. */
  rootDirectories(): string[] {
    return this.db.query<{ directory: string }, []>("SELECT DISTINCT directory FROM recorded_check_roots").all().map(row => row.directory);
  }
  hasRoot(directory: string) { return !!this.db.query("SELECT 1 FROM recorded_check_roots WHERE directory=? LIMIT 1").get(directory); }
  rootRetirement(directory: string, identity: string): unknown {
    const row = this.db.query<{ retirement: string | null }, [string, string]>("SELECT retirement FROM recorded_check_roots WHERE directory=? AND identity=? ORDER BY id LIMIT 1").get(directory, identity);
    return row?.retirement ? JSON.parse(row.retirement) : null;
  }
  retirement(directory: string, identity: string, journal: string, state: "admitted" | "completed" | "missing-unexplained", detail: string) {
    // One canonical tombstone per physical root. Successive checks may share
    // that root; retired history never makes this cleanup scan grow with them.
    // The exact identity first; otherwise the same inode of this directory,
    // recorded before a reboot or remount renumbered its device.
    const query = this.db.query<{ id: string; retirement: string | null }, [string, string]>("SELECT id,retirement FROM recorded_check_roots WHERE directory=? AND identity=? ORDER BY id LIMIT 1");
    const earlier = () => this.db.query<{ identity: string }, [string]>("SELECT identity FROM recorded_check_roots WHERE directory=? ORDER BY id LIMIT 32")
      .all(directory).find(row => sameAttemptInode(row.identity, identity))?.identity;
    const root = query.get(directory, identity) ?? query.get(directory, earlier() ?? identity);
    if (!root) return;
    if (this.rootHeld(directory)) throw new Error("recorded root acquired a new evidence hold");
    const row = this.get(root.id);
    if (!row?.acknowledgement) throw new Error("recorded root has no acknowledged custody receipt");
    const previous = root.retirement ? JSON.parse(root.retirement) as { intent?: unknown } : null;
    const outcome = { at: Date.now(), state, reason: detail.slice(0, 1024), identity, journal,
      sweeper: captureProcessIdentity(process.pid), allAcknowledgedAtRevision: this.version(),
      resultRevision: row.acknowledgement.resultRevision, acknowledgement: row.acknowledgement.at };
    this.db.query("UPDATE recorded_check_roots SET retirement=? WHERE directory=? AND id=?").run(JSON.stringify({
      intent: state === "admitted" ? outcome : previous?.intent ?? null, outcome,
    }), directory, root.id);
  }
  close() { this.db.close(); this.releaseMemoryTracking?.(); this.releaseMemoryTracking = undefined; }
}

type RecordedReader = { identity: string; store: RecordedCheckStore };
// Custody questions come per conversation, per attempt and per temp directory,
// thousands in one retention pass or startup adoption, all on the event loop.
// A fresh connection parses the whole state schema before its first statement
// (about 1.2 ms on a production copy), so one read-only connection per process
// answers them and keeps its statements prepared. It lives on `process` because
// compiled bundles each carry their own copy of this module. The inode in its
// identity reopens it after the file is replaced or the state directory moves.
const recordedReaderOwner = process as typeof process & { __llvRecordedCheckReader?: RecordedReader };
function dropRecordedReader() {
  const held = recordedReaderOwner.__llvRecordedCheckReader;
  recordedReaderOwner.__llvRecordedCheckReader = undefined;
  held?.store.close();
}

/** Missing table means legacy, unverified custody. Corruption refuses retirement. */
export function readRecorded<T>(read: (store: RecordedCheckStore) => T, absent: T): T {
  const filename = statePath("state.sqlite");
  let identity: string;
  try {
    const stat = fs.statSync(filename, { bigint: true });
    identity = `${filename}:${stat.dev}:${stat.ino}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    dropRecordedReader();
    return absent;
  }
  let store = recordedReaderOwner.__llvRecordedCheckReader?.identity === identity
    ? recordedReaderOwner.__llvRecordedCheckReader.store : undefined;
  try {
    if (!store) {
      dropRecordedReader();
      store = new RecordedCheckStore(filename, false);
      recordedReaderOwner.__llvRecordedCheckReader = { identity, store };
    }
    return read(store);
  } catch (error) {
    const legacy = error instanceof Error && /no such table: recorded_check(?:s(?:\b|_)|_roots\b)/.test(error.message) && !!store && !store.hasLedger();
    // Keep the inode-bound reader on a verified legacy schema. Reopening
    // SQLite can emit a WAL attribute event inside the scratch mutation
    // fence. Each call still queries the table, so its creation is visible.
    if (legacy) return absent;
    dropRecordedReader();
    throw error;
  }
}
export const recordedHostHeld = (conversation: string) => readRecorded(store => store.hostHeld(conversation), false);
export const recordedSessionHeld = (session: string, expected: ProcessIdentity) => readRecorded(store => store.sessionHeld(session, expected), false);
export const recordedOwnerHeld = (expected: ProcessIdentity) => readRecorded(store => store.ownerHeld(expected), false);
export const recordedLaunchHeld = (launch: string) => readRecorded(store => store.launchHeld(launch), false);
export const recordedRootDirectories = () => readRecorded(store => store.rootDirectories(), [] as string[]);
export const recordedRootHeld = (directory: string) => readRecorded(store => store.rootHeld(directory), false);
/** Called under attempt-sweep admission, with short CAS writes only. The
 * caller's lane revision is checked inside each write after lock admission. */
export async function expireRecordedRootHolds(directory: string, pipelineId: string, now: number, current: () => boolean,
  prepareRoots: (row: CheckRow) => () => boolean, remaining?: () => number) {
  if (!recordedRootHeld(directory)) return;
  const store = await openRecordedChecks(undefined, remaining?.());
  try {
    const rows = store.heldRootRuns(directory);
    if (rows.some(row => row.binding.pipeline !== pipelineId)) throw new Error("recorded root lane binding mismatch");
    for (const row of rows) {
      if (row.acknowledgement) continue;
      // Acknowledgement releases every manifest root. Persist their retention
      // prerequisites outside the state transaction, then recheck after admission.
      const rootsCurrent = prepareRoots(row);
      await store.write({ ...row, revision: row.revision + 1, acknowledgement: {
        actor: "retention", disposition: "expired-with-lane", at: now,
        resultRevision: row.result?.revision ?? 0, resultDigest: row.result?.digest ?? "", evidenceDigest: row.result?.evidenceDigest ?? "",
      } }, row.revision, () => {
        if (!current() || !rootsCurrent()) throw new Error("lane or root binding changed before retention acknowledgement");
      }, remaining?.());
    }
  } finally { store.close(); }
}
export async function recordRootRetirement(directory: string, identity: string, journal: string, state: "admitted" | "completed" | "missing-unexplained", reason: string, remaining?: () => number) {
  if (!readRecorded(store => store.hasRoot(directory), false)) return;
  const store = await openRecordedChecks(undefined, remaining?.());
  try { await waitForStateLock("recorded-check.retirement", () => stateLockAttempt("recorded-check.retirement", () => store.retirement(directory, identity, journal, state, reason)), { waitMs: remaining?.() }); }
  finally { store.close(); }
}
export function openRecordedChecks(filename = statePath("state.sqlite"), waitMs?: number) {
  return waitForStateLock("recorded-check.open", () => stateLockAttempt("recorded-check.open", () => new RecordedCheckStore(filename)), { waitMs });
}
export const recordedAttemptReceipts = (launch: string) => readRecorded(store => store.forLaunch(launch).map(row => ({
  id: row.id, admission: row.admission, deadline: row.descriptor.manifest.deadline, reason: row.reason,
  pending: row.result?.terminal?.dispatch !== "not-started"
    && (!row.result?.terminal || row.result.terminal.report?.cleanup !== "confirmed"), resultRevision: row.result?.revision ?? null,
  complete: row.result?.complete === true,
  verified: row.result?.complete === true && row.result.failed === 0 && row.result.terminal?.wrapperExit === 0
    && row.result.terminal.report?.commandExit === 0 && row.result.terminal.cancellation === null,
})), []);
