import { isDeepStrictEqual } from "node:util";
import type { Database } from "bun:sqlite";
import { yieldToRuntime } from "@/lib/cooperative";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mayRunStateStartupMutation } from "@/lib/stateOwnership";
import { statePath } from "@/lib/configDir";
import { procBackend } from "@/lib/proc";
import type { ExternalRelayAnswer, ExternalRelayCompletion, ExternalRelayOwner, ExternalRelayTarget } from "./protocol";
import type { OwnerBridgeContext } from "./ownerBridgeContext";
import type { OwnerTurnDiagnostic } from "./diagnostic";
import { ACTION_VERIFICATION_READS } from "./actionOutcome";
import { ExternalRelayError } from "./errors";
import { recordRelayPrincipals } from "./relayPrincipals";
import { canonicalRelayProject, requesterEntries, type RelayRunEntry, type TrustedRequesterEntry, type TrustedRequesterSettings } from "./trustedRequesters";
import type { RelayGrantStatus } from "./settingsView";

export type RelayTargetSettings = {
  id: string;
  name: string;
  username?: string;
  active?: boolean;
  answered_by: "install" | "service";
  answered_elsewhere?: boolean;
  fallback: "service" | "none";
  enabled: boolean;
  engine: "claude" | "codex" | "codex-cloud" | null;
  cloudEnvironmentId?: string | null;
  model: string | null;
  effort: string | null;
  project: string | null;
  concurrency: number;
  hardCapMinutes: number;
  /** Answers per member per hour in each chat (§B.8); absent is the default, null or 0 no limit. */
  memberLimitPerHour?: number | null;
  /** Absent is off; only the operator can enable full owner agent runs. */
  ownerTier?: boolean;
  requesters?: TrustedRequesterSettings;
};
/** The open clone request, until Telegram or the owner ends it. */
export type RelayCloneRequest = {
  request_id: string;
  create_url: string;
  expires_at: string;
  name: string;
  username: string;
  requestedAt: string;
  photo?: { kind: "candidate" | "file"; preview: string };
};
export type RelayCloneAvatarJob = {
  id: string;
  requestId: string;
  startedAt: number;
  promptTruncated?: true;
} & (
  | { state: "generating"; pid: number; identity: string | null }
  | { state: "ready"; candidates: string[]; remainingToday: number }
  | { state: "failed"; code: string; retryAfterSeconds?: number; remainingToday?: 0 }
);
export type RelayCloneSetupFailure = { failed: "engine" | "route" | "forget"; code: string };
/** Durable setup work for a clone confirmed in Telegram. */
export type RelayCloneCreated = {
  request_id: string;
  target_id: string | null;
  /** The target's name as Telegram confirmed it, else the requested one. */
  name: string;
  username: string;
  photo_failed: boolean;
  createdAt: string;
  setup?: RelayCloneSetupFailure;
  /** A routing write may have reached the service. Refresh before retrying it. */
  routeUnconfirmed?: true;
};
/** The latest finished request for the card, independent of pending setup work. */
export type RelayCloneResult =
  | (Omit<RelayCloneCreated, "setup" | "routeUnconfirmed"> & { status: "created" })
  | { request_id: string; status: "expired" | "failed"; reason?: string };
export type PairedRelay = {
  id: string;
  origin: string;
  api_base: string;
  name: string;
  description: string;
  credential: string;
  features?: string[];
  owner: ExternalRelayOwner;
  pairedAt: string;
  paused: boolean;
  limits: {
    max_response_bytes: number;
    max_wait_s: number;
    max_answer_chars: number;
  };
  targets: RelayTargetSettings[];
  cloneRequest?: RelayCloneRequest;
  cloneCreated?: RelayCloneCreated;
  cloneResult?: RelayCloneResult;
  avatarJob?: RelayCloneAvatarJob;
};
export type PendingRelay = {
  id: string;
  origin: string;
  api_base: string;
  name: string;
  description: string;
  features?: string[];
  limits: PairedRelay["limits"];
  pairing_id: string;
  poll_secret: string;
  code: string;
  verify_url: string | null;
  expires_at: string;
  poll_interval_s: number;
  owner?: ExternalRelayOwner;
  targets?: ExternalRelayTarget[];
};
export type RelayStore = {
  v: 1;
  installId: string;
  label: string;
  relays: PairedRelay[];
  pending: PendingRelay[];
};
export type RunRecord = {
  /** Written before Cloud dispatch. A confirmed failure clears it for fallback;
   * a completed turn remains fenced until its completion is accepted. */
  cloudExecution?: "uncertain" | "completed";
  /** Execution ended; retained delivery/cleanup custody owns no target slot. */
  capacityReleased?: true;
  /** The service accepted this request's completion; recovery only cleans up. */
  completionAccepted?: true;
  /** Present only on a full owner run, bound by the Viewer to its spawn receipt. */
  conversationId?: string;
  /** Durable custody survives a lost lease, cutoff, or Viewer restart. */
  ownerTurn?: { rawRequest?: unknown; context?: import("./profile").OwnerInstruction; restartRetries?: 1; restartPending?: true;
    seatHandoff?: true;
    /** A guest handoff records admission before dispatch. Older turns have no negative proof. */
    guestHandoffAttempted?: boolean;
    handoffOutcome?: { status: "accepted" | "refused" | "uncertain"; project: string | null; code: string | null };
    /** Prior ordinary attempt's uncertainty, retained for reply generation. */
    priorHandoffUncertain?: true;
    entry?: RelayRunEntry;
    leaseDeadlineAt?: number;
    handoffDeadlineAt?: number;
    delivery?: import("./protocol").OwnerDelivery;
    /** A service refusal closed this lease. Recovery may settle local custody only. */
    leaseLoss?: { at: string; delivery: "unconfirmed" | null; answerStartedAt?: string };
    /** Persisted before /complete; an absent ACK never authorizes /send. */
    completionAttempt?: { body: ExternalRelayCompletion; files: import("./attachments").StagedAttachment[] };
    lateAnswer?: { body: ExternalRelayCompletion; legatusReceipt?: string; files: import("./attachments").StagedAttachment[];
      /** Local outcome and private cause for a converted handoff. */
      failureNotice?: OwnerTurnDiagnostic;
      clientKey?: string; payload?: import("./cloneSend").CloneSendInput; firstAttemptAt?: number; nextAttemptAt?: number;
      parts?: { payload: import("./cloneSend").CloneSendInput; firstAttemptAt?: number;
        receipt?: Extract<import("./cloneSend").CloneSendResult, { kind: "sent" }> }[];
      status?: "retry" | "pending-delivery-context" | "uncertain" | "retry-expired" | "refused" };
    diagnostic?: OwnerTurnDiagnostic; continuation?: { operationId: string; retryOfOperationId?: string; deadlineAt?: string; failureReason?: string; primaryFailure?: OwnerTurnDiagnostic["primaryFailure"]; quota?: import("./ownerQuota").OwnerQuotaRetry }; clientAttemptId: string; prototype?: true;
    /** A carried switch still has to be present when a prototype decision is written. */
    prototypeGrant?: Pick<TrustedRequesterEntry, "id" | "project">;
    request?: { text: string; requestText: string | null }; bridgeReport?: OwnerBridgeContext;
    publications?: import("./ownerPublications").OwnerPublication[];
    admissionComplete?: boolean; cancel?: "interrupt" | "kill"; confirmed?: boolean;
    /** When the cutoff was first written; older rows are stamped on recovery. */
    cancelledAt?: string;
    /** Terminal local recovery; executor termination is still unproven. The
     * cutoff and evidence stay durable, without reserving execution or a chain. */
    quarantinedAt?: string;
    /** The target slot was released while this custody record is retained. */
    released?: OwnerStopRelease;
    /** The scrubbed failure reply and the request deadline it may be sent before,
     * so recovery after a restart can still answer the requester. */
    failureReply?: { answer: ExternalRelayAnswer; until: string; handoffUncertain?: true } };
  requestId: string;
  leaseId: string;
  relayId: string;
  targetId: string;
  childPid: number | null;
  childIdentity: string | null;
  ownerPid: number;
  ownerIdentity: string | null;
  runDir: string;
  startedAt: string;
};
export type RunLedger = { v: 1; runs: RunRecord[] };
/** `no_execution` confirms absence of an executor. `stop_unconfirmed` records
 * the bounded stop's release; quarantinedAt makes local recovery terminal. */
export type OwnerStopRelease = { at: string; reason: "no_execution" | "stop_unconfirmed" };
/** Released owner custody stays readable this long before the sweep drops it. */
export const OWNER_RELEASED_CUSTODY_RETENTION_MS = 24 * 60 * 60_000;
/** A cutoff still undergoing bounded stop recovery. Quarantine retains the
 * evidence and revocation without claiming that the executor has stopped. */
export function ownerStopPending(run: RunRecord): boolean {
  return !!run.ownerTurn?.cancel && !run.ownerTurn.confirmed && !run.ownerTurn.quarantinedAt;
}
/** Delivery and quarantine retention are independent of execution reservation. */
export function runHoldsConversation(run: RunRecord): boolean {
  if (!run.ownerTurn) return true;
  if (ownerStopPending(run)) return true;
  return !run.capacityReleased && !run.ownerTurn?.confirmed && !run.ownerTurn?.quarantinedAt;
}
export function runHoldsCapacity(run: RunRecord): boolean {
  return !run.capacityReleased && !run.ownerTurn?.confirmed && !run.ownerTurn?.released;
}
type RelayRequestClaim = { requestId: string; leaseId: string; ownerPid: number; ownerIdentity: string; claimedAt: number; terminalAt?: number; completion?: ExternalRelayCompletion };
export type RelayActionVerification = { deadlineAt: number; reads: number; sent?: true };
type OwnerHandoffBinding = {
  relayId: string;
  pairedAt: string;
  ownerId: string;
  targetId: string;
  requestId: string;
  grantId: string;
  grantProject: string | null;
  deadlineAt: number;
};
export type ProjectHandoffBinding = OwnerHandoffBinding & {
  project: string;
  recipient: string | null;
  downstreamKey: string;
  sender: string;
  text: string;
};
export type LegatusHandoffBinding = OwnerHandoffBinding & {
  seatProject: string;
  conversationId: string;
  seatEpoch: number;
  // Older bindings may already have emitted a message.
  dispatch?: { state: "reserved" | "started"; text: string; instructionHash: string };
};
type RelayRequestLedger = { v: 1; claims: RelayRequestClaim[]; actionVerifications?: Record<string, Record<string, RelayActionVerification>>;
  projectHandoffs?: Record<string, ProjectHandoffBinding>;
  legatusHandoffs?: Record<string, LegatusHandoffBinding> };
const RELAY_REQUEST_CLAIM_RETENTION_MS = 24 * 60 * 60_000;
export const externalRelayFile = (name: "relays" | "runs" | "requests") =>
  statePath(`external-relay/${name}.json`);
function read<T>(file: string, fallback: () => T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback();
    throw error;
  }
}
type CustodyEntry = Pick<RunRecord, "relayId" | "targetId"> & {
  ownerTurn: Pick<NonNullable<RunRecord["ownerTurn"]>, "entry" | "handoffOutcome">;
};

function custodyEntry(run: RunRecord): CustodyEntry | null {
  const turn = run.ownerTurn;
  if (!turn || turn.prototype || !run.conversationId || !(runHoldsConversation(run) || turn.quarantinedAt)) return null;
  return { relayId: run.relayId, targetId: run.targetId, ownerTurn: { entry: turn.entry, handoffOutcome: turn.handoffOutcome } };
}

function ledgerIdentity(filename: string): string {
  const stat = fs.statSync(filename, { bigint: true });
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(":");
}

function custodyDatabase(file: string, readonly = false): Database {
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) throw new Error("Relay custody requires Bun SQLite");
  return new sqlite.Database(file, readonly ? { readonly: true } : { readwrite: true, create: true });
}

const custodyIndex = "CREATE INDEX IF NOT EXISTS by_conversation ON custody(conversation)";
const custodySchema = `CREATE TABLE source(identity TEXT NOT NULL);
  CREATE TABLE custody(request TEXT PRIMARY KEY, conversation TEXT NOT NULL, entry TEXT NOT NULL);
  ${custodyIndex}`;

type CustodyChange = { requestId: string; run?: RunRecord };

function writeCustody(db: Database, { requestId, run }: CustodyChange) {
  const entry = run && custodyEntry(run);
  if (!entry) {
    db.query("DELETE FROM custody WHERE request = ?").run(requestId);
    return;
  }
  db.query(`INSERT INTO custody VALUES (?, ?, ?) ON CONFLICT(request) DO UPDATE SET
    conversation = excluded.conversation, entry = excluded.entry
    WHERE custody.conversation <> excluded.conversation OR custody.entry <> excluded.entry`)
    .run(requestId, run!.conversationId!, JSON.stringify(entry));
}

/** Writers publish the small custody projection before replacing the ledger.
 * Readers crossing the two renames use the authoritative ledger. */
function publishCustodyIndex(temp: string, file: string, ledger: RunLedger) {
  const index = temp + ".sqlite";
  try {
    fs.closeSync(fs.openSync(index, "wx", 0o600));
    const db = custodyDatabase(index);
    try {
      db.exec(custodySchema);
      db.transaction(() => {
        db.query("INSERT INTO source VALUES (?)").run(ledgerIdentity(temp));
        for (const run of ledger.runs) writeCustody(db, { requestId: run.requestId, run });
      })();
    } finally { db.close(); }
    fs.renameSync(index, file + ".custody.sqlite");
  } finally { fs.rmSync(index, { force: true }); }
}

// One legacy caller projection until that ledger is replaced by an indexed write.
let legacyCustody: { identity: string; conversation: string; entries: CustodyEntry[] } | undefined;
export function custodyForConversation(conversation: string): CustodyEntry[] {
  const file = externalRelayFile("runs");
  if (!fs.existsSync(file)) return [];
  const identity = ledgerIdentity(file);
  if (fs.existsSync(file + ".custody.sqlite")) {
    const db = custodyDatabase(file + ".custody.sqlite", true);
    try {
      if (db.query("SELECT 1 FROM source WHERE identity = ?").get(identity)) {
        return db.query<{ entry: string }, [string]>("SELECT entry FROM custody WHERE conversation = ?")
          .all(conversation).map(row => JSON.parse(row.entry) as CustodyEntry);
      }
    } finally { db.close(); }
  }
  if (legacyCustody?.identity === identity && legacyCustody.conversation === conversation) return legacyCustody.entries;
  const entries = readRunLedger().runs.flatMap(run => {
    const entry = run.conversationId === conversation && custodyEntry(run);
    return entry ? [entry] : [];
  });
  legacyCustody = { identity, conversation, entries };
  return entries;
}

function advanceCustodyIndex(file: string, before: string | null, next: string, change: CustodyChange): boolean {
  const index = file + ".custody.sqlite";
  if (!before || !fs.existsSync(index)) return false;
  const db = custodyDatabase(index);
  try {
    if (!db.query("SELECT 1 FROM pragma_table_info('custody') WHERE name = 'request'").get()
      || !db.query("SELECT 1 FROM source WHERE identity = ?").get(before)) return false;
    db.transaction(() => {
      if (mayRunStateStartupMutation(path.dirname(file))) db.exec(custodyIndex);
      writeCustody(db, change);
      db.query("UPDATE source SET identity = ?").run(next);
    })();
    return true;
  } finally { db.close(); }
}

export function writeRelayFile(file: string, data: unknown, changed?: CustodyChange): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(data) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    if (file === externalRelayFile("runs") && Array.isArray((data as RunLedger)?.runs)) {
      if (changed) advanceCustodyIndex(file, fs.existsSync(file) ? ledgerIdentity(file) : null, ledgerIdentity(temp), changed);
      else publishCustodyIndex(temp, file, data as RunLedger);
    }
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
/** Atomic cache snapshots may take the asynchronous path without holding the
 * relay settings lock. Their directory owner serializes replacements. */
export async function writeRelaySnapshot(file: string, data: unknown): Promise<void> {
  const text = JSON.stringify(data) + "\n";
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temp, text, { flag: "wx", mode: 0o600 });
    await fs.promises.rename(temp, file);
  } finally {
    await fs.promises.rm(temp, { force: true });
  }
}
// A pending pairing past its expiry can no longer be confirmed, so it and its
// poll secret leave the store on the next read or write, whether or not a
// check ever reached the service after it ran out.
const expired = (pending: PendingRelay, now: number) =>
  Date.parse(pending.expires_at) <= now;
function withoutExpired(store: RelayStore): RelayStore {
  const now = Date.now();
  return store.pending.some((item) => expired(item, now))
    ? { ...store, pending: store.pending.filter((item) => !expired(item, now)) }
    : store;
}
export function readRelayStore(): RelayStore {
  const store = readStoredRelays();
  const current = withoutExpired(store);
  if (current === store) return store;
  try {
    return updateRelayStore(value => value, 0);
  } catch (error) {
    // A concurrent writer prunes expired pairings before it writes. Hide
    // them from readers immediately without waiting on that writer.
    if (error instanceof RelayStoreBusy) return current;
    throw error;
  }
}
/** Async authority snapshot for long-lived loops; never prunes or writes relay settings. */
export async function readRelayStoreAsync(): Promise<RelayStore> {
  const file = externalRelayFile("relays");
  let store: RelayStore;
  try { store = JSON.parse(await fs.promises.readFile(file, "utf8")) as RelayStore; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { v: 1, installId: randomUUID(), label: "Delegatus", relays: [], pending: [] };
    throw error;
  }
  if (store.v !== 1 || !Array.isArray(store.relays) || !Array.isArray(store.pending)) throw new Error("invalid relay store");
  return store;
}
/** Authority reads never create settings or prune pending pairings. */
export function pairedTelegramOwner(userId: string): boolean {
  try {
    const store = JSON.parse(fs.readFileSync(externalRelayFile("relays"), "utf8")) as RelayStore;
    return store.v === 1 && Array.isArray(store.relays) && store.relays.some(relay =>
      relay?.paused === false && relay.owner?.namespace === "telegram" && relay.owner.id === userId);
  } catch { return false; }
}
function readStoredRelays(): RelayStore {
  const file = externalRelayFile("relays");
  const existed = fs.existsSync(file);
  const store = read(file, () => ({
    v: 1 as const,
    installId: randomUUID(),
    label: "Delegatus",
    relays: [],
    pending: [],
  }));
  if (
    store.v !== 1 ||
    !Array.isArray(store.relays) ||
    !Array.isArray(store.pending)
  )
    throw new Error("invalid relay store");
  if (!existed) writeRelayFile(file, store);
  return store;
}
export function updateRelayStore(
  change: (store: RelayStore) => RelayStore,
  waitMs?: number,
): RelayStore {
  const file = externalRelayFile("relays");
  return withFileLock(file, () => {
    const next = withoutExpired(change(withoutExpired(readStoredRelays())));
    writeRelayFile(file, next);
    return next;
  }, waitMs);
}
export async function updateRelayStoreAsync(change: (store: RelayStore) => RelayStore | Promise<RelayStore>): Promise<RelayStore> {
  return withRelayStoreLock(async (store, replace) => {
    const next = withoutExpired(await change(store));
    replace(next);
    return next;
  });
}

export async function withRelayStoreLock<T>(action: (store: RelayStore, replace: (next: RelayStore) => void) => T | Promise<T>,
  until = Date.now() + 5_000): Promise<T> {
  const file = externalRelayFile("relays");
  return withFileLockAsync(file, () => action(withoutExpired(readStoredRelays()), next => writeRelayFile(file, next)), until);
}
export function readRunLedger(): RunLedger {
  const ledger = read(externalRelayFile("runs"), () => ({
    v: 1 as const,
    runs: [],
  }));
  if (ledger.v !== 1 || !Array.isArray(ledger.runs))
    throw new Error("invalid run ledger");
  return ledger;
}
export function updateRunLedger(
  change: (ledger: RunLedger) => RunLedger,
  waitMs?: number,
  custodyChange?: CustodyChange,
): RunLedger {
  const file = externalRelayFile("runs");
  return withFileLock(file, () => {
    const current = readRunLedger();
    const next = change(current);
    if (next !== current) {
      recordRelayPrincipals(next.runs);
      writeRelayFile(file, next, custodyChange);
    }
    return next;
  }, waitMs);
}
/** The wait blocks the event loop, so an in-process async holder cannot
 * release during it; callers with their own retry pass a short wait. */
export function withFileLock<T>(file: string, action: () => T, waitMs = 5_000): T {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let fd: number | null = null;
  const deadline = Date.now() + waitMs;
  while (fd === null) {
    try {
      fd = fs.openSync(lock, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const stat = fs.statSync(lock, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs > 1_000) {
        try {
          const owner = JSON.parse(fs.readFileSync(lock, "utf8")) as {
            pid?: number;
            identity?: string;
          };
          if (
            !owner.pid ||
            !owner.identity ||
            procBackend.processIdentity(owner.pid) !== owner.identity
          )
            fs.rmSync(lock, { force: true });
        } catch {
          fs.rmSync(lock, { force: true });
        }
      }
      if (Date.now() >= deadline) throw new RelayStoreBusy();
      // eslint-disable-next-line no-restricted-syntax -- Legacy relay-store write lock during serving relay mutations.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    fs.writeSync(
      fd,
      JSON.stringify({
        pid: process.pid,
        identity: procBackend.processIdentity(process.pid),
      }),
    );
    return action();
  } finally {
    fs.closeSync(fd);
    fs.rmSync(lock, { force: true });
  }
}
export class RelayStoreBusy extends Error {
  constructor() { super("relay store is busy"); this.name = "RelayStoreBusy"; }
}
/** Owner custody writes tolerate overloaded hosts without blocking heartbeat
 * traffic. Admission still uses the request's original absolute deadline. */
export const OWNER_RELAY_STORE_WAIT_MS = 60_000;
export const ownerRelayStoreDeadline = () => Date.now() + OWNER_RELAY_STORE_WAIT_MS;
export async function withFileLockAsync<T>(file: string, action: () => T | Promise<T>, until: number): Promise<T> {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let fd: number | null = null;
  const deadline = until;
  let firstAttempt = true;
  while (fd === null) {
    if (!firstAttempt && Date.now() >= deadline) throw new RelayStoreBusy();
    firstAttempt = false;
    try {
      fd = fs.openSync(lock, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const stat = fs.statSync(lock, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs > 1_000) {
        try {
          const owner = JSON.parse(fs.readFileSync(lock, "utf8")) as {
            pid?: number;
            identity?: string;
          };
          if (
            !owner.pid ||
            !owner.identity ||
            procBackend.processIdentity(owner.pid) !== owner.identity
          )
            fs.rmSync(lock, { force: true });
        } catch {
          fs.rmSync(lock, { force: true });
        }
      }
      if (Date.now() >= deadline) throw new RelayStoreBusy();
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(10, Math.max(0, deadline - Date.now()))));
    }
  }
  try {
    fs.writeSync(
      fd,
      JSON.stringify({
        pid: process.pid,
        identity: procBackend.processIdentity(process.pid),
      }),
    );
    return await action();
  } finally {
    fs.closeSync(fd);
    fs.rmSync(lock, { force: true });
  }
}
async function updateRunLedgerAsync(change: (ledger: RunLedger) => RunLedger, until: number, custodyChange: CustodyChange): Promise<RunLedger> {
  const file = externalRelayFile("runs");
  return withFileLockAsync(file, async () => {
    const before = fs.existsSync(file) ? ledgerIdentity(file) : null;
    const ledger: RunLedger = before ? JSON.parse(await fs.promises.readFile(file, "utf8")) : { v: 1, runs: [] };
    if (ledger.v !== 1 || !Array.isArray(ledger.runs)) throw new Error("invalid run ledger");
    const next = change(ledger);
    if (next !== ledger) {
      recordRelayPrincipals(next.runs);
      await publishChangedRun(file, next, custodyChange, before, until);
    }
    return next;
  }, until);
}
export function reserveRun(
  record: RunRecord,
  maxConcurrent?: number,
): "added" | "duplicate" | "full" {
  let outcome: "added" | "duplicate" | "full" = "full";
  updateRunLedger((ledger) => {
    if (ledger.runs.some((run) => run.requestId === record.requestId)) {
      outcome = "duplicate";
      return ledger;
    }
    if (
      maxConcurrent !== undefined &&
      ledger.runs.filter(
        (run) =>
          run.relayId === record.relayId && run.targetId === record.targetId && runHoldsCapacity(run),
      ).length >= maxConcurrent
    )
      return ledger;
    outcome = "added";
    return { ...ledger, runs: [...ledger.runs, record] };
  }, undefined, { requestId: record.requestId, run: record });
  return outcome;
}
export function changeRun(
  requestId: string,
  change: (record: RunRecord) => RunRecord,
  waitMs?: number,
): void {
  const custodyChange: CustodyChange = { requestId };
  updateRunLedger(ledger => replaceRun(ledger, custodyChange, change), waitMs, custodyChange);
}
export function dropRun(requestId: string): void {
  updateRunLedger(ledger => dropRunFromLedger(ledger, requestId), undefined, { requestId });
}

function replaceRun(ledger: RunLedger, custodyChange: CustodyChange, change: (record: RunRecord) => RunRecord): RunLedger {
  const index = ledger.runs.findIndex(run => run.requestId === custodyChange.requestId);
  if (index < 0) return ledger;
  const updated = change(ledger.runs[index]!);
  if (updated.requestId !== custodyChange.requestId) throw new Error("relay run identity changed");
  custodyChange.run = updated;
  const runs = ledger.runs.slice();
  runs[index] = updated;
  return { ...ledger, runs };
}

function dropRunFromLedger(ledger: RunLedger, requestId: string): RunLedger {
  const runs = ledger.runs.filter(run => run.requestId !== requestId);
  return runs.length === ledger.runs.length ? ledger : { ...ledger, runs };
}
export async function reserveRunAsync(
  record: RunRecord,
  maxConcurrent: number | undefined,
  until: number,
  replaceStoppedOwner = false,
): Promise<"added" | "duplicate" | "full"> {
  let outcome: "added" | "duplicate" | "full" = "full";
  await updateRunLedgerAsync((ledger) => {
    const previous = ledger.runs.find(run => run.requestId === record.requestId);
    if (previous && !(replaceStoppedOwner && previous.ownerTurn?.confirmed && !previous.ownerTurn.leaseLoss
      && record.ownerTurn?.restartRetries === 1 && previous.relayId === record.relayId && previous.targetId === record.targetId)) {
      outcome = "duplicate";
      return ledger;
    }
    if (
      maxConcurrent !== undefined &&
      ledger.runs.filter(
        (run) =>
          run.relayId === record.relayId && run.targetId === record.targetId && runHoldsCapacity(run),
      ).length >= maxConcurrent
    )
      return ledger;
    outcome = "added";
    return { ...ledger, runs: [...ledger.runs.filter(run => run.requestId !== record.requestId), record] };
  }, until, { requestId: record.requestId, run: record });
  return outcome;
}
/** The run-ledger lock serializes both publishers. A crash before the
 * ledger rename leaves mismatched fingerprints and readers use the ledger. */
async function publishChangedRun(file: string, ledger: RunLedger, change: CustodyChange, before: string | null, until: number) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const index = file + ".custody.sqlite";
  try {
    await fs.promises.writeFile(temp, JSON.stringify(ledger) + "\n", { flag: "wx", mode: 0o600 });
    const identity = ledgerIdentity(temp);
    if (Date.now() >= until) throw new RelayStoreBusy();
    if (advanceCustodyIndex(file, before, identity, change)) {
      fs.renameSync(temp, file);
      return;
    }
    const rebuild = temp + ".sqlite";
    try {
      await fs.promises.writeFile(rebuild, "", { flag: "wx", mode: 0o600 });
      const db = custodyDatabase(rebuild);
      try {
        db.exec(custodySchema);
        for (let start = 0; start < ledger.runs.length; start += 128) {
          if (Date.now() >= until) throw new RelayStoreBusy();
          db.transaction(() => {
            for (const run of ledger.runs.slice(start, start + 128)) writeCustody(db, { requestId: run.requestId, run });
          })();
          await yieldToRuntime();
        }
        if (Date.now() >= until) throw new RelayStoreBusy();
        db.query("INSERT INTO source VALUES (?)").run(identity);
      } finally { db.close(); }
      fs.renameSync(rebuild, index);
      fs.renameSync(temp, file);
    } finally { await fs.promises.rm(rebuild, { force: true }); }
  } finally { await fs.promises.rm(temp, { force: true }); }
}

export async function changeRunAsync(
  requestId: string,
  change: (record: RunRecord) => RunRecord,
  until: number,
): Promise<void> {
  const custodyChange: CustodyChange = { requestId };
  await updateRunLedgerAsync(ledger => replaceRun(ledger, custodyChange, change), until, custodyChange);
}
export async function dropRunAsync(requestId: string, until: number): Promise<void> {
  await updateRunLedgerAsync(ledger => dropRunFromLedger(ledger, requestId), until, { requestId });
}
function readRelayRequestLedger(): RelayRequestLedger {
  const ledger = read(externalRelayFile("requests"), () => ({ v: 1 as const, claims: [] }));
  if (ledger.v !== 1 || !Array.isArray(ledger.claims)) throw new Error("invalid relay request claim ledger");
  return ledger;
}

export function readLegatusHandoff(operationId: string): LegatusHandoffBinding | undefined {
  return readRelayRequestLedger().legatusHandoffs?.[operationId];
}

function ownsRequest(ledger: RelayRequestLedger, requestId: string, leaseId: string) {
  return ledger.claims.some(claim => claim.requestId === requestId && claim.leaseId === leaseId
    && claim.ownerPid === process.pid && claim.ownerIdentity === procBackend.processIdentity(process.pid)
    && claim.terminalAt === undefined);
}

/** Both destinations compete under the same request lock, even on different leases. */
export async function bindOwnerHandoff(operationId: string, leaseId: string,
  binding: LegatusHandoffBinding | ProjectHandoffBinding): Promise<boolean> {
  const file = externalRelayFile("requests");
  let bound = false;
  await withFileLockAsync(file, () => {
    const ledger = readRelayRequestLedger();
    const now = Date.now();
    if (!ownsRequest(ledger, binding.requestId, leaseId) || now >= binding.deadlineAt) return;
    const retain = <T extends OwnerHandoffBinding>(rows?: Record<string, T>) => Object.fromEntries(
      Object.entries(rows ?? {}).filter(([, row]) => now - row.deadlineAt < RELAY_REQUEST_CLAIM_RETENTION_MS));
    const legatusHandoffs = retain(ledger.legatusHandoffs);
    const projectHandoffs = retain(ledger.projectHandoffs);
    if ([legatusHandoffs, projectHandoffs].some(rows => rows[operationId]
      || Object.values(rows).some(row => row.requestId === binding.requestId))) return;
    if ("downstreamKey" in binding) projectHandoffs[operationId] = binding;
    else legatusHandoffs[operationId] = binding;
    writeRelayFile(file, { ...ledger, legatusHandoffs, projectHandoffs });
    bound = true;
  }, binding.deadlineAt);
  return bound;
}

/** Only an explicitly unstarted reservation can cross the dispatch boundary. */
export async function startLegatusHandoff(operationId: string, leaseId: string, binding: LegatusHandoffBinding,
  current: () => boolean): Promise<boolean> {
  const file = externalRelayFile("requests");
  let started = false;
  await withFileLockAsync(file, () => {
    const ledger = readRelayRequestLedger();
    const row = ledger.legatusHandoffs?.[operationId];
    if (row?.dispatch?.state !== "reserved" || !ownsRequest(ledger, binding.requestId, leaseId)
      || !isDeepStrictEqual(row, binding) || !current() || Date.now() >= row.deadlineAt) return;
    row.dispatch.state = "started";
    writeRelayFile(file, ledger);
    started = true;
  }, binding.deadlineAt);
  return started;
}
type RequestClaimResult = { kind: "claimed"; legatusOperationId?: string; projectHandoff?: ProjectHandoffBinding & { key: string } }
  | { kind: "duplicate" } | { kind: "terminal"; completion: ExternalRelayCompletion | null };
/** Atomically claim request identity independently of the execution-slot ledger. */
export async function claimRelayRequestAsync(requestId: string, leaseId: string, until: number): Promise<RequestClaimResult> {
  const file = externalRelayFile("requests");
  const ownerPid = process.pid;
  const ownerIdentity = procBackend.processIdentity(ownerPid);
  if (!ownerIdentity) throw new Error("relay request owner identity unavailable");
  let result: RequestClaimResult = { kind: "duplicate" };
  await withFileLockAsync(file, () => {
    const now = Date.now();
    const ledger = readRelayRequestLedger();
    const claimed = (): RequestClaimResult => {
      const project = Object.entries(ledger.projectHandoffs ?? {}).find(([, row]) => row.requestId === requestId
        && now - row.deadlineAt < RELAY_REQUEST_CLAIM_RETENTION_MS);
      if (project) return { kind: "claimed", projectHandoff: { key: project[0], ...project[1] } };
      const prior = Object.entries(ledger.legatusHandoffs ?? {}).find(([, row]) => row.requestId === requestId
        && now - row.deadlineAt < RELAY_REQUEST_CLAIM_RETENTION_MS);
      return prior ? { kind: "claimed", legatusOperationId: prior[0] } : { kind: "claimed" };
    };
    // A claim whose owner process is gone can be claimed again at any time, so
    // past the retention window it fences nothing and leaves with the tombstones.
    const claims = ledger.claims.filter(claim => claim.terminalAt === undefined
      ? now - claim.claimedAt < RELAY_REQUEST_CLAIM_RETENTION_MS || procBackend.processIdentity(claim.ownerPid) === claim.ownerIdentity
      : now - claim.terminalAt < RELAY_REQUEST_CLAIM_RETENTION_MS);
    const existing = claims.find(claim => claim.requestId === requestId && claim.leaseId === leaseId);
    if (existing) {
      if (existing.terminalAt !== undefined) {
        result = { kind: "terminal", completion: existing.completion ?? null };
        writeRelayFile(file, { ...ledger, claims });
        return;
      }
      if (procBackend.processIdentity(existing.ownerPid) === existing.ownerIdentity) {
        writeRelayFile(file, { ...ledger, claims });
        return;
      }
      const recovered = claims.filter(claim => claim.requestId !== requestId || claim.leaseId !== leaseId);
      writeRelayFile(file, { ...ledger, claims: [...recovered, { requestId, leaseId, ownerPid, ownerIdentity, claimedAt: now }] });
      result = claimed();
      return;
    }
    const actionVerifications = Object.fromEntries(Object.entries(ledger.actionVerifications ?? {}).flatMap(([key, values]) => {
      const retained = Object.fromEntries(Object.entries(values).filter(([, value]) => !value || !Number.isFinite(value.deadlineAt) || now - value.deadlineAt < RELAY_REQUEST_CLAIM_RETENTION_MS));
      return Object.keys(retained).length ? [[key, retained]] : [];
    }));
    writeRelayFile(file, { ...ledger, actionVerifications, claims: [...claims, { requestId, leaseId, ownerPid, ownerIdentity, claimedAt: now }] });
    result = claimed();
  }, until);
  return result;
}
/** Keep a terminal tombstone after delivery, or release a claim whose delivery was definitely refused. */
export async function settleRelayRequestClaimAsync(
  requestId: string,
  leaseId: string,
  ownerPid: number,
  ownerIdentity: string,
  disposition: "terminal" | "release",
  completion: ExternalRelayCompletion | null,
  until: number,
): Promise<void> {
  const file = externalRelayFile("requests");
  await withFileLockAsync(file, () => {
    const ledger = readRelayRequestLedger();
    const claims = ledger.claims.flatMap(claim => {
      if (claim.requestId !== requestId || claim.leaseId !== leaseId || claim.ownerPid !== ownerPid || claim.ownerIdentity !== ownerIdentity || claim.terminalAt !== undefined) return [claim];
      return disposition === "terminal" ? [{ ...claim, terminalAt: Date.now(), ...(completion ? { completion } : {}) }] : [];
    });
    writeRelayFile(file, { ...ledger, claims });
  }, until);
}

/** The existing request ledger owns verification bounds, independently of
 * process ownership and completion delivery. It stores no action outcome. */
export async function reserveRelayActionVerificationAsync(requestId: string, leaseId: string, callId: string,
  proposedDeadline: number, consume: boolean | "send", now = Date.now()): Promise<RelayActionVerification & { allowed: boolean; recovering?: boolean }> {
  if (!Number.isFinite(proposedDeadline) || !Number.isFinite(now)) throw new ExternalRelayError("invalid_verification_bound", 409);
  const file = externalRelayFile("requests");
  let result!: RelayActionVerification & { allowed: boolean; recovering?: boolean };
  await withFileLockAsync(file, () => {
    const ledger = readRelayRequestLedger();
    if (!ledger.claims.some(claim => claim.requestId === requestId && claim.leaseId === leaseId && claim.terminalAt === undefined &&
      claim.ownerPid === process.pid && claim.ownerIdentity === procBackend.processIdentity(process.pid)))
      throw new ExternalRelayError("verification_claim_unavailable", 409);
    const all = ledger.actionVerifications ?? {};
    const bucket = Object.hasOwn(all, requestId) ? all[requestId]! : {};
    const hadSaved = Object.hasOwn(bucket, callId);
    const saved = hadSaved ? bucket[callId] : undefined;
    if (hadSaved && (!saved || !Number.isFinite(saved.deadlineAt) || !Number.isInteger(saved.reads) || saved.reads < 0 || saved.reads > ACTION_VERIFICATION_READS || saved.sent !== undefined && saved.sent !== true))
      throw new ExternalRelayError("invalid_verification_bound", 409);
    if (!saved && Object.keys(bucket).length >= 16) throw new ExternalRelayError("verification_bound_exhausted", 409);
    const deadlineAt = Math.min(proposedDeadline, saved?.deadlineAt ?? proposedDeadline);
    const reads = saved?.reads ?? 0;
    const allowed = now < deadlineAt && (consume !== true || reads < ACTION_VERIFICATION_READS);
    // Persist possible emission before the first POST. Older records were
    // created only after uncertainty, so their presence also requires recovery.
    const state = { deadlineAt, reads: reads + Number(consume === true && allowed),
      ...(saved?.sent || consume === "send" ? { sent: true as const } : {}) };
    writeRelayFile(file, { ...ledger, actionVerifications: { ...all, [requestId]: { ...bucket, [callId]: state } } });
    result = { ...state, allowed, ...(consume === "send" ? { recovering: hadSaved } : {}) };
  }, Math.min(proposedDeadline, Date.now() + 5000));
  return result;
}
/** New targets use Cloud; existing settings are retained when targets refresh. */
export const RELAY_DEFAULT_MODEL = "gpt-6.1-sol";

export function newTargetSettings(
  target: ExternalRelayTarget,
): RelayTargetSettings {
  return {
    id: target.target_id,
    name: target.name,
    ...(target.username !== undefined ? { username: target.username } : {}),
    ...(target.active !== undefined ? { active: target.active } : {}),
    answered_by: target.answered_by,
    answered_elsewhere: target.answered_elsewhere,
    fallback: target.fallback,
    enabled: true,
    engine: "codex-cloud",
    model: RELAY_DEFAULT_MODEL,
    effort: null,
    project: null,
    concurrency: 1,
    hardCapMinutes: 30,
  };
}
/**
 * The service's list, in its order, over the stored settings: a target it
 * still lists keeps the operator's settings and takes the service's name,
 * `answered_by` and `fallback`; a new one uses the Cloud default; one it no
 * longer lists is dropped.
 */
export function mergeRelayTargets(
  stored: RelayTargetSettings[],
  remote: ExternalRelayTarget[],
): RelayTargetSettings[] {
  const byId = new Map(stored.map((target) => [target.id, target]));
  return remote.map((target) => {
    const kept = byId.get(target.target_id);
    return kept
      ? {
          ...kept,
          name: target.name,
          ...(target.username !== undefined ? { username: target.username } : {}),
          ...(target.active !== undefined ? { active: target.active } : {}),
          answered_by: target.answered_by,
          answered_elsewhere: target.answered_elsewhere,
          fallback: target.fallback,
        }
      : newTargetSettings(target);
  });
}
export function publicRelay(relay: PairedRelay) {
  const { credential: _credential, avatarJob: _avatarJob, ...publicRecord } = relay;
  const targets = relay.targets.map(target => {
    const entries = requesterEntries(relay, target);
    const project = canonicalRelayProject(target.project);
    const active = relay.paused === false && target.enabled === true && target.answered_by === "install"
      && entries.some(entry => canonicalRelayProject(entry.project) === project);
    const grantStatus: RelayGrantStatus = active ? "active" : entries.length ? "suspended" : "none";
    const { ownerTier: _ownerTier, requesters: _requesters, ...settings } = target;
    return { ...settings, grantStatus };
  });
  return { ...publicRecord, targets };
}
export function publicPending(
  pending: PendingRelay,
): Omit<PendingRelay, "poll_secret"> {
  const { poll_secret: _secret, ...publicRecord } = pending;
  return publicRecord;
}
