import { pipelineControllerIndexCurrent } from "./pipelineControllerIndex";
import { reserveOffLoop } from "./reservation";
import { currentOperationLease, trackLeasedOperation } from "@/lib/operationLease";
import { noteWriterAdmitted } from "./admissionWitness";
import { forgetStateStamps } from "./stateStamp";
import { createHash, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { projectAliasSnapshot } from "@/lib/projects/aliases";
import { withFileTransactionAttempt } from "./fileTransaction";
import { activeWorkers, identities } from "./workerIdentity";
export { activeWorkers } from "./workerIdentity";
import { effectiveWorkerLimit, readWorkerLimits, projectWorkerLimit } from "@/lib/operator/workerLimit";
import { initializeStateCollectionsAsync, sharedStateReadonlyDatabase, stateTransactionAsync } from "./sqliteStateStore";
import { isWorkerHold, type WorkerGrant, type WorkerHold, type WorkerKind } from "./workerPolicy";

export interface WorkerRequest {
  project: string;
  directory?: string;
  owner: string;
  generation: string;
  kind: WorkerKind;
  readOnly?: boolean;
  origin?: WorkerGrant["origin"];
  now?: string;
  since?: string;
  binding?: string;
  conversation?: string;
  /** A dispatch can only consume its own live reservation. */
  expected?: string;
  dispatch?: boolean;
  /** The same owner's predecessor grant this generation takes over in one
   *  write. Only an explicitly abandoned predecessor names one: it never
   *  produces a release proof, so waiting on it would hold the owner forever. */
  supersedes?: string;
}
export type Decision = { grant: WorkerGrant; hold?: never } | { grant?: never; hold: WorkerHold };
const filename = () => statePath("state.sqlite");
const digest = (id: string) => createHash("sha256").update(id).digest("hex");
const projectRevision = (db: Database) =>
  db.query<{ revision: number }, []>("SELECT revision FROM worker_active_clock WHERE id=1").get()?.revision ?? 0;

export function workerSnapshot() {
  const rows = activeWorkers();
  const { resolve } = identities(rows);
  const byProject = new Map<string, number>();
  for (const row of rows) {
    const key = resolve(row.project);
    byProject.set(key, (byProject.get(key) ?? 0) + 1);
  }
  const settings = readWorkerLimits();
  if (settings.unreadable) throw new Error("worker limit store is unreadable");
  return { byProject, machine: rows.length, settings, resolve,
    effective: (key: string) => effectiveWorkerLimit(key, settings, resolve),
    override: (key: string) => projectWorkerLimit(key, settings, resolve),
    running: (key: string) => byProject.get(resolve(key)) ?? 0 };
}

export function workerOccupancy() {
  const { byProject, machine } = workerSnapshot();
  return { byProject, machine };
}

/** Startup imports execution without rewriting historical attempts. Find
 * only the imported generation, never a later occupant of this lane. */
export function currentWorkerGrant(owner: string, generation: string) {
  const file = filename();
  if (!fs.existsSync(file)) return;
  const db = sharedStateReadonlyDatabase(file);
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='worker_active'").get()) return;
  const row = db.query<{ grant_id: string }, [string, string]>(
    "SELECT grant_id FROM worker_active WHERE owner=? AND generation=?").get(owner, digest(generation));
  return row ? workerGrant(row.grant_id) : undefined;
}

export function workerGrant(id: string): WorkerGrant | undefined {
  const row = sharedStateReadonlyDatabase(filename()).query<{ facts: string }, [string]>(
    "SELECT facts FROM worker_grants WHERE id=?").get(id);
  return row ? JSON.parse(row.facts) : undefined;
}

export const workerCandidatesSql = `SELECT * FROM worker_active WHERE project IN (SELECT value FROM json_each(?))
  OR owner=? OR binding=? OR conversation=?`;

export async function acquireWorker(request: WorkerRequest): Promise<Decision> {
  const now = request.now ?? new Date().toISOString();
  try {
    // A lost reply can still mean a committed reservation. Keep retries on
    // the same owner and generation and never dispatch without the answer.
    noteWriterAdmitted();
    return await trackLeasedOperation("worker.reserve", () =>
      reserveOffLoop(filename(), { ...request, now }, currentOperationLease()?.abort.signal));
  } catch (error) {
    console.warn("[worker admission] reservation unavailable", error instanceof Error ? error.message : "unknown");
    return { hold: { kind: "worker", reason: "unavailable", running: null, limit: null,
      since: request.since ?? now, retryAfter: new Date(Date.parse(now) + 5000).toISOString() } };
  } finally { forgetStateStamps(); }
}

/** Runs on the reservation thread, including all path discovery, admission
 * retries, file-lock durability and the single SQLite check and commit. */
export async function reserveOnThread(request: WorkerRequest, cancelled: Int32Array): Promise<Decision> {
  const now = request.now!;
  const wait = (reason: WorkerHold["reason"], running: number | null = null, limit: number | null = null): Decision =>
    ({ hold: { kind: "worker", reason, since: request.since ?? now,
      retryAfter: new Date(Date.parse(now) + 5000).toISOString(), running, limit } });
  try {
    if (!request.project || !request.owner || !request.generation) return wait("unavailable");
    const file = filename();
    if (!fs.existsSync(file) || !sharedStateReadonlyDatabase(file).query(
      "SELECT 1 FROM sqlite_master WHERE name='worker_cloud_upgrade'").get()) await initializeStateCollectionsAsync(file, []);
    const generation = digest(request.generation);
    for (let attempt = 0; attempt < 4; attempt++) {
      if (Atomics.load(cancelled, 0)) return wait("unavailable");
      const reader = sharedStateReadonlyDatabase(file);
      const revision = projectRevision(reader);
      const prepared = reader.query<{ project: string; directory: string | null }, []>(
        "SELECT DISTINCT project,directory FROM worker_active").all();
      const { resolve, aliases } = identities([...prepared, { project: request.project, directory: request.directory ?? null }]);
      const project = resolve(request.project);
      const settings = readWorkerLimits();
      if (settings.unreadable) return wait("unavailable");
      const keys = [...new Set([project, ...prepared.map(row => row.project).filter(key => resolve(key) === project)])];
      const result = await stateTransactionAsync<Decision | null>(file, "worker_active", db => {
        // A newly occupied key can bring an unseen directory proof. Refresh
        // before grouping it, without filesystem discovery under the writer.
        if (projectRevision(db) !== revision
          || aliases !== JSON.stringify(projectAliasSnapshot({ strict: true }).aliases)) return null;
        // A rollback can reinstall its index while leaving our tables in place.
        if (!pipelineControllerIndexCurrent(db)
          || request.origin !== "adoption" && db.query("SELECT 1 FROM worker_cloud_upgrade WHERE id=1").get()) {
          return wait("unavailable");
        }
        const rows = db.query<ReturnType<typeof activeWorkers>[number], [string, string, string | null, string | null]>(workerCandidatesSql).all(JSON.stringify(keys), request.owner,
            request.binding ?? null, request.conversation ?? null);
        const { value: limit, source } = effectiveWorkerLimit(project, settings, resolve);
        const counted = rows.filter(row => resolve(row.project) === project);
        const before = counted.length;
        const found = rows.find(row => row.owner === request.owner);
        const replaced = found && request.supersedes && found.grant_id === request.supersedes
          && found.generation !== generation && counted.includes(found) ? found : undefined;
        const prior = replaced ? undefined : found;
        const binding = request.binding;
        const conversation = request.conversation;
        if (request.expected && prior?.grant_id !== request.expected
          || conversation && rows.some(row => row.conversation === conversation && row !== found)
          || binding && rows.some(row => row.binding === binding && row !== found)
          || prior && (prior.generation !== generation || prior.kind !== request.kind || !counted.includes(prior)
            || conversation && prior.conversation && prior.conversation !== conversation
            || binding && prior.binding && binding !== prior.binding)) return wait("predecessor", before, limit);
        if (prior) {
          if (!prior.dispatched && before > limit) {
            db.query("DELETE FROM worker_active WHERE grant_id=?").run(prior.grant_id);
            return wait("capacity", before - 1, limit);
          }
          if (binding && !prior.binding || conversation && !prior.conversation || request.dispatch && !prior.dispatched) {
            db.query("UPDATE worker_active SET binding=coalesce(binding,?), conversation=coalesce(conversation,?), dispatched=max(dispatched,?) WHERE grant_id=?")
              .run(binding ?? null, conversation ?? null, Number(!!request.dispatch), prior.grant_id);
          }
          const facts = db.query<{ facts: string }, [string]>("SELECT facts FROM worker_grants WHERE id=?").get(prior.grant_id);
          if (!facts) throw new Error("missing worker grant");
          return { grant: JSON.parse(facts.facts) };
        }
        // A takeover keeps the predecessor's slot if capacity refuses it.
        const others = replaced ? counted.filter(row => row !== replaced) : counted;
        if (others.length >= limit && request.origin !== "adoption") return wait("capacity", before, limit);
        const helpers = others.filter(row => row.kind === "helper").length + Number(request.kind === "helper");
        const grant: WorkerGrant = {
          version: 1, at: now, id: randomUUID(), generation, project, kind: request.kind, readOnly: !!request.readOnly,
          origin: request.origin ?? "start", limit, source,
          before: others.length, delta: 1, after: others.length + 1, helpers, stages: others.length + 1 - helpers,
          readOnlyStages: others.filter(row => row.kind !== "helper" && row.readonly).length
            + Number(request.kind !== "helper" && !!request.readOnly),
          retained: others.filter(row => row.dispatched).length,
          ...(replaced ? { replaces: replaced.grant_id } : {}),
        };
        if (replaced) db.query("DELETE FROM worker_active WHERE grant_id=?").run(replaced.grant_id);
        db.query("INSERT INTO worker_grants(id,owner,generation,facts) VALUES (?,?,?,?)")
          .run(grant.id, request.owner, generation, JSON.stringify(grant));
        db.query(`INSERT INTO worker_active(owner,generation,project,directory,grant_id,kind,readonly,binding,conversation,dispatched)
          VALUES (?,?,?,?,?,?,?,?,?,?)`).run(request.owner, generation, project, request.directory ?? null, grant.id,
          grant.kind, Number(grant.readOnly), binding ?? null, conversation ?? null, Number(!!request.dispatch));
        return { grant };
      }, undefined, commit => withFileTransactionAttempt(statePath("worker-limit.json"), "worker limit is changing", () => {
        if (JSON.stringify(readWorkerLimits()) !== JSON.stringify(settings)) throw new Error("worker limit changed");
        if (Atomics.load(cancelled, 0)) throw new Error("worker reservation cancelled");
        commit();
      }));
      if (result) return result;
    }
  } catch (error) {
    console.warn("[worker admission] recovery required", error instanceof Error ? error.name : "unknown");
  }
  return wait("unavailable");
}

// Bun counts the worker_active_clock trigger write in `changes`, so a
// released row reports more than one change.
export async function releaseWorker(id: string, proof: "unstarted" | "no-dispatch" | "verified-exit", current?: () => boolean) {
  return stateTransactionAsync(filename(), "worker_active", db => (!current || current()) && db.query(
    "DELETE FROM worker_active WHERE grant_id=? AND (dispatched=0 OR ? <> 'unstarted')").run(id, proof).changes > 0);
}

export function workerWait(owner: string, generation: string) {
  const file = filename();
  if (!fs.existsSync(file)) return;
  const db = sharedStateReadonlyDatabase(file);
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='worker_wait'").get()) return;
  const row = db.query<{ detail: string }, [string, string]>(
    "SELECT detail FROM worker_wait WHERE owner=? AND generation=?").get(owner, digest(generation));
  if (!row) return;
  const hold = JSON.parse(row.detail);
  if (!isWorkerHold(hold)) throw new Error("invalid worker wait");
  return hold;
}

export async function rememberWorkerWait(owner: string, generation: string, hold?: WorkerHold) {
  // A missing reservation thread can fail before the first schema open.
  const file = filename();
  if (!fs.existsSync(file) || !sharedStateReadonlyDatabase(file).query(
    "SELECT 1 FROM sqlite_master WHERE name='worker_wait'").get()) await initializeStateCollectionsAsync(file, []);
  await stateTransactionAsync(file, "worker_wait", db => {
    if (!hold) {
      db.query("DELETE FROM worker_wait WHERE owner=? AND generation=?").run(owner, digest(generation));
      return;
    }
    db.query(`INSERT INTO worker_wait(owner,generation,detail) VALUES (?,?,?)
      ON CONFLICT(owner) DO UPDATE SET generation=excluded.generation, detail=excluded.detail`)
      .run(owner, digest(generation), JSON.stringify(hold));
  });
}
