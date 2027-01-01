import { validFormPage } from "./seatTickForms";
import crypto from "node:crypto";
import fs from "node:fs";
import { initializeStateCollections, SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { seatTickSignalVersion, seatTickWakeCommit, visibleAgendaVersions } from "./seatTick";
import type { SeatChildrenAnchor } from "@/lib/agent/registry";
import { emptySeatTickState, SEAT_TICK_RETIRED_WAKE_LIMIT, type SeatTickChildInput, type SeatTickProjectState, type SeatTickOutstandingWake, type SeatTickRetiredWake, type SeatTickRetirementReason } from "./types";
import { emptyLedgerCursor, type LedgerCursor, type LedgerOutcome } from "./seatTickChildLedger";

type Base = { key: string; schemaVersion: 1; project: string };
/** Which seat record its revocations were last read from: a record that has
    not changed is not read again, and one that could not be read keeps saying
    so until it changes. */
type OwnerScan = { identity: string; gap: boolean };
export type AccountingProject = Base & { kind: "project"; revision: number; sequence: number; /** Written by older versions only; nothing reads it. */ catchUpPollThrough?: number | null; ownerScan?: OwnerScan; state: SeatTickProjectState; migration: "ready" | "pending" | "unknown"; gap: string | null };
/** A seat that owns children: the active one and every predecessor the seat
    file records. `after` is where its discovery sweep stands, and `pollKey`
    its ticket in the owner queue, so discovery can move the ticket without a
    scan. */
export type AccountingOwner = Base & { kind: "owner"; conversationId: string; epoch: number; after: SeatChildrenAnchor | null; pollKey: string; bootstrap?: { after: SeatChildrenAnchor | null } };
/** A discovered child. `pollKey` is its one ticket in the poll queue and
    `runningKey` its ticket in the running window while it runs; each is the
    row's own pointer, so a ticket moves in one keyed transaction. */
export type AccountingChild = Base & { kind: "child"; identity: string; rowKey: string; owner: string; launchId: string; input: SeatTickChildInput; generationIndex: number; runningKey: string | null; pollKey: string | null;
  /** Latest generation whose terminal placement was proven by its ledger. */
  resolvedGeneration?: string | null;
  /** The seat epoch whose landed wake last took an outcome of this child
      (#1749). Kept on the CHILD rather than on the outcome because an outcome
      identity is one turn of one ledger generation: a fresh cursor over the
      same conversation mints a new owed outcome for a result that was consumed
      under a seat two rotations ago, which is how the same child reached one
      wake twice, as failed and as finished. */
  harvestedEpoch?: number };
export type AccountingSource = Base & { kind: "source"; identity: string; child: string; engine: string; generation: string; legacyBoundary?: { identity: string; bytes: number }; cursor: LedgerCursor;
  /** One delivered predecessor warning for this generation's missing ledger. */
  missingShown?: string };

export function missingLedgerWarning(source: AccountingSource, title: string) {
  return {
    id: `child-ledger:missing:${source.identity}`, actionable: true,
    episode: JSON.stringify([source.cursor.identity, source.cursor.gap]),
    label: `${title} — spawned child's event ledger has incomplete evidence (ledger-missing), generation ${source.generation}`,
  };
}
export type AccountingOutcome = Base & { kind: "outcome"; identity: string; child: string; tuple: string[]; input: SeatTickChildInput; status: "owed" | "acknowledged"; landingKey: string | null; readyKey: string; gap: string | null };
type Ticket = Base & { kind: "poll" | "ready" | "owner-poll" | "running"; target: string };
/** Where a ticket enters its queue (#1465). The queues are FIFO by sequence;
    a `head` ticket sorts before every `tail` one, in sequence among heads, so
    evidence that a child is owed an outcome now — a terminal child discovery
    just found, a ledger the budget cut — is read by the next visit rather
    than after every cold child ahead of it. */
export type TicketPosition = "head" | "tail";
type Legacy = Base & { kind: "legacy"; conversationId: string; reconciled: boolean };
export type AccountingRow = AccountingProject | AccountingOwner | AccountingChild | AccountingSource | AccountingOutcome | Ticket | Legacy;
type Transaction = Pick<Parameters<Parameters<SqliteStateCollection<AccountingRow>["boundedPatch"]>[1]>[0], "get" | "put" | "delete">;
/** What queue bookkeeping may move on the project row. The wake state is not
    part of it, so a queue move can never carry a stale wake over a newer one. */
type QueueRow = Pick<AccountingProject, "sequence" | "ownerScan"> & { readonly revision: number };
/** One check's queue moves, held in memory until {@link SeatTickAccounting.commitPass}.
    `queue.revision` is the project's revision from before the pass read
    anything, `base` a stored row as read when it was first moved, `value` what
    it becomes. */
type QueuePass = { queue: QueueRow; rows: Map<string, { base: string | null; value: AccountingRow | null }>; since: number | null };
/** Another writer changed this project while a pass was open. Nothing of the
    pass was written, and every ticket and row it handed out may name what no
    longer exists: a caller drops them and reads again. */
export class SeatTickPassConflictError extends Error {
  constructor() { super("seat tick rows changed during this pass"); this.name = "SeatTickPassConflictError"; }
}
/** How long a pass may hold a move before the check commits it, so a check cut
    by its deadline or a stopped process repeats at most this much work. */
export const PASS_HOLD_MS = 1000;
/** How many rows a pass may hold before the check commits it. The commit keeps
    every other writer of the database waiting for as long as it writes them.
    An ordinary check stays below this line; the visit that crosses it is not
    split and may add a full ledger page: 256 outcomes with their tickets. */
export const PASS_ROWS = 256;
/** How a prepared attempt ends (#1465). `landed` acknowledges what it named
    and stamps the wake; `unsent` is proven non-delivery and releases it with
    no stamp, so the next check may raise it again. Nothing else ends one. */
export type WakeDisposition = "landed" | "unsent";
const collectionName = "seat-tick-v3";
const collections = new Map<string, { identity: string; collection: SqliteStateCollection<AccountingRow> }>();
const databaseIdentity = (filename: string) => { const stat = fs.statSync(filename); return `${stat.dev}:${stat.ino}`; };
export const outcomeIdentity = (tuple: readonly string[]): string => crypto.createHash("sha256").update(JSON.stringify(tuple)).digest("hex");
const segment = (value: string) => encodeURIComponent(value);
const key = (kind: string, project: string, id = "") => `${kind}/${segment(project)}/${segment(id)}`;
/** The legacy tick-state JSON is a bounded, atomically written document read
    whole under a size ceiling. The real ones are kilobytes; the ceiling only
    refuses a file that is not what it claims. */
export const LEGACY_STATE_LIMIT = 4 * 1024 * 1024;
/** The orchestrator seat record's committed revocations, read on demand. */
export interface SeatRevocationSource {
  /** Identity of the committed record; null when it cannot be read. */
  identity(): string | null;
  /** Its revocations, or null when the record cannot be established. */
  revocations(): readonly unknown[] | null;
}
/** Rows one transaction may touch importing legacy acknowledgments, so a
    crowd of them is imported in several bounded transactions rather than one
    unbounded one; each put is keyed, so a crash between two is replayed. */
const LEGACY_IMPORT_BATCH = 1000;
/** Predecessor owners one read of the seat record records. */
const OWNER_LIMIT = 200;
/** Running children one check observes, and how many of them move to the back
    of the queue afterwards. Observing eight and rotating four means every
    running child is seen on two CONSECUTIVE checks once per cycle, which is
    what the stall rule needs: a stall is reported once it survived a second
    check. A fixed identity-ordered eight would have watched the same eight for
    ever and never seen a stall among the rest (#1465). */
export const RUNNING_PAGE = 8;
export const RUNNING_ROTATE = 4;

function decodeAccountingRow(raw: unknown): AccountingRow | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as AccountingRow;
  const string = (value: unknown): value is string => typeof value === "string" && value.length > 0;
  const integer = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
  const nullableString = (value: unknown) => value === null || typeof value === "string";
  const childInput = (input: SeatTickChildInput | undefined) => input && string(input.conversationId)
    && typeof input.title === "string" && ["running", "terminal", "unknown"].includes(input.status)
    && (input.outcome === null || ["finished", "failed"].includes(input.outcome));
  if (row.schemaVersion !== 1 || !string(row.key) || typeof row.project !== "string" || typeof row.kind !== "string"
    || !row.key.startsWith(key(row.kind, row.project))) return null;
  switch (row.kind) {
    case "project": {
      const state = row.state;
      if (!integer(row.revision) || !integer(row.sequence) || !["ready", "pending", "unknown"].includes(row.migration)
        || !state || typeof state !== "object" || !nullableString(row.gap)) return null;
      if (state.seatEpoch !== null && !integer(state.seatEpoch)) return null;
      for (const name of ["lastCheckAt", "lastWakeAt", "quietSince", "idleSince", "lastProposalAt"] as const) {
        const value = state[name];
        if (value !== null && (typeof value !== "string" || !Number.isFinite(Date.parse(value)))) return null;
      }
      if (state.lastTaskWakeAt !== undefined
        && (!string(state.lastTaskWakeAt) || !Number.isFinite(Date.parse(state.lastTaskWakeAt)))) return null;
      if (state.wakeDecidedSince !== undefined && state.wakeDecidedSince !== null
        && (typeof state.wakeDecidedSince !== "string" || !Number.isFinite(Date.parse(state.wakeDecidedSince)))) return null;
      if (state.quotaAlarmPending !== undefined && typeof state.quotaAlarmPending !== "boolean") return null;
      if (state.lateLaunchAlarm !== undefined && typeof state.lateLaunchAlarm !== "boolean") return null;
      if (state.checkErrorAlarmPending !== undefined && typeof state.checkErrorAlarmPending !== "boolean") return null;
      if (state.checkErrorAlarmVersion !== undefined && (!Number.isSafeInteger(state.checkErrorAlarmVersion) || state.checkErrorAlarmVersion < 0)) return null;
      if (state.catchUpProgress !== undefined && state.catchUpProgress !== null) {
        const page = state.catchUpProgress;
        if (!string(page.key) || !string(page.from) || !Number.isFinite(Date.parse(page.from))
          || !string(page.through) || !Number.isFinite(Date.parse(page.through)) || !Array.isArray(page.covers) || !page.covers.every(string)
          || page.after !== undefined && !string(page.after)) return null;
      }
      if (state.eventsThrough !== null && !integer(state.eventsThrough)) return null;
      if (!Array.isArray(state.harvestedChildren) || state.harvestedChildren.length !== 0
        || !Array.isArray(state.lastWakeReasons) || !Array.isArray(state.stalledSeen)
        || !state.wakesWithoutChange || typeof state.wakesWithoutChange !== "object") return null;
      /* Absent on every row written before #1783 round two, and absent is the
         safe reading: a seat remembered as having been shown nothing is
         offered its children again rather than held back from them. */
      if (state.formPageAfter !== undefined && (!string(state.formPageAfter) || state.formPageAfter.length > 500)) return null;
      if (state.itemsShown !== undefined && (!Array.isArray(state.itemsShown) || !state.itemsShown.every(string))) return null;
      if (state.childrenShown !== undefined && (!Array.isArray(state.childrenShown) || !state.childrenShown.every(string))) return null;
      /* Absent on every row written before #1799, and absent is the safe
         reading for the same reason: a seat remembered as having been told
         nothing is told, rather than silently left unanswered. */
      if (state.announcedLanes !== undefined && (!Array.isArray(state.announcedLanes) || !state.announcedLanes.every(string))) return null;
      /* Absent on every row written before #2063; absent announces a settled
         deploy rather than holding it back. */
      if (state.announcedMaintenance !== undefined && (!Array.isArray(state.announcedMaintenance) || !state.announcedMaintenance.every(string))) return null;
      if (state.announcedDeploys !== undefined && (!Array.isArray(state.announcedDeploys) || !state.announcedDeploys.every(string))) return null;
      /* Absent on every row written before #2030; absent shows the note again. */
      if (state.noteShown !== undefined && state.noteShown !== null && !string(state.noteShown)) return null;
      /* Absent shows the operator's orders whole again. */
      if (state.ordersShown !== undefined && !string(state.ordersShown)) return null;
      /* Absent on every row written before reported stalls; absent keeps every
         stall ahead of the unstarted tasks. */
      if (state.reportedStalls !== undefined && (!Array.isArray(state.reportedStalls) || !state.reportedStalls.every(string))) return null;
      if (state.reportsAcknowledged !== undefined && (!Array.isArray(state.reportsAcknowledged) || state.reportsAcknowledged.length > 64 || !state.reportsAcknowledged.every(string))) return null;
      const validWake = (wake: SeatTickOutstandingWake | null | undefined): boolean => {
        if (!wake || !string(wake.clientMessageId) || !string(wake.conversationId)
          || !integer(wake.seatEpoch) || !nullableString(wake.operationId) || !wake.commit
          || typeof wake.commit.proposal !== "boolean" || !string(wake.commit.fingerprint)
          || !integer(wake.commit.eventsThrough) || !Array.isArray(wake.commit.reasons)
          || !Array.isArray(wake.commit.children) || !wake.commit.children.every(string)
          || (wake.commit.acknowledgmentLines !== undefined
            && (!Array.isArray(wake.commit.acknowledgmentLines) || !wake.commit.acknowledgmentLines.every(item => item && string(item.key) && string(item.line))))
          || (wake.commit.itemLines !== undefined
            && (!Array.isArray(wake.commit.itemLines) || !wake.commit.itemLines.every(item => item && string(item.version) && string(item.line))))
          || (wake.commit.urgentLegatus !== undefined
            && (!string(wake.commit.urgentLegatus?.project) || !string(wake.commit.urgentLegatus?.conversationId)
              || (wake.commit.urgentLegatus.senderEpoch !== undefined && !integer(wake.commit.urgentLegatus.senderEpoch))))
          || (wake.commit.formPage !== undefined && !validFormPage(wake.commit.formPage))
          || (wake.commit.itemsShown !== undefined
            && (!Array.isArray(wake.commit.itemsShown) || !wake.commit.itemsShown.every(string)))
          || (wake.commit.shownChildren !== undefined
            && (!Array.isArray(wake.commit.shownChildren) || !wake.commit.shownChildren.every(string)))
          || (wake.commit.announcedLanes !== undefined
            && (!Array.isArray(wake.commit.announcedLanes) || !wake.commit.announcedLanes.every(string)))
          || (wake.commit.announcedMaintenance !== undefined
            && (!Array.isArray(wake.commit.announcedMaintenance) || !wake.commit.announcedMaintenance.every(string)))
          || (wake.commit.announcedDeploys !== undefined
            && (!Array.isArray(wake.commit.announcedDeploys) || !wake.commit.announcedDeploys.every(string)))
          || (wake.commit.noteShown !== undefined && wake.commit.noteShown !== null && !string(wake.commit.noteShown))
          || (wake.commit.ordersShown !== undefined && !string(wake.commit.ordersShown))
          || (wake.commit.reportedStalls !== undefined
            && (!Array.isArray(wake.commit.reportedStalls) || !wake.commit.reportedStalls.every(string)))
          || (wake.preparedAt !== undefined && !string(wake.preparedAt))) return false;
        if (wake.recovery && (!string(wake.recovery.checkedAt) || !nullableString(wake.recovery.lastAttemptAt)
          || !string(wake.recovery.nextRetryAt) || !string(wake.recovery.deadlineAt)
          || !string(wake.recovery.reason) || wake.recovery.reason.length > 500)) return false;
        return wake.dispatch === undefined || (!!wake.dispatch && string(wake.dispatch.token)
          && ["active", "refused", "returned"].includes(wake.dispatch.state)
          && (wake.dispatch.deadlineAt === undefined || string(wake.dispatch.deadlineAt) && Number.isFinite(Date.parse(wake.dispatch.deadlineAt)))
          && (wake.dispatch.reason === undefined || typeof wake.dispatch.reason === "string")
          && (wake.dispatch.legacy === undefined || typeof wake.dispatch.legacy === "boolean")
          && (wake.dispatch.uncertain === undefined || typeof wake.dispatch.uncertain === "boolean"));
      };
      const wake = state.outstandingWake;
      if (wake !== null && !validWake(wake)) return null;
      if (row.catchUpPollThrough !== undefined && row.catchUpPollThrough !== null && !integer(row.catchUpPollThrough)) return null;
      if (row.ownerScan !== undefined && (!row.ownerScan || !string(row.ownerScan.identity) || typeof row.ownerScan.gap !== "boolean")) return null;
      /* Retired attempts (#1594) are absent on every row written before the
         slot existed, and absent is exactly what those rows mean: nothing has
         been retired. Reading them back as an empty list is the migration. */
      const retired = state.retiredWakes;
      if (retired === undefined) return { ...row, catchUpPollThrough: row.catchUpPollThrough ?? null, state: { ...state, retiredWakes: [] } };
      /* The retention bound is the WRITER's (see `retire`), and is deliberately
         not re-asserted here: a row that a future, smaller bound would exceed
         is still a row full of obligations, and refusing to read it would take
         the whole project's tick down rather than let it work them off. */
      if (!Array.isArray(retired)) return null;
      const entries: SeatTickRetiredWake[] = [];
      for (const entry of retired) {
        if (!entry || typeof entry !== "object" || !validWake(entry.wake) || !string(entry.retiredAt)) return null;
        /* An entry from before #1746 carries no reason and a supersession is
           the only thing it can be; one written since must carry a reason it
           has the evidence for — a supersession names the seat, an age
           retirement names none because the seat never moved. */
        const reason = entry.reason ?? "seat-superseded";
        if (reason !== "seat-superseded" && reason !== "unresolved-age") return null;
        const by = entry.supersededBy ?? null;
        if (reason === "seat-superseded" && (!by || !string(by.conversationId) || !integer(by.seatEpoch))) return null;
        if (reason === "unresolved-age" && by !== null) return null;
        entries.push({ ...entry, supersededBy: by, reason });
      }
      return { ...row, catchUpPollThrough: row.catchUpPollThrough ?? null, state: { ...state, retiredWakes: entries } };
    }
    case "owner": {
      if (!string(row.conversationId) || !integer(row.epoch)) return null;
      // The preceding schema used a key-ordered sweep and no ticket pointer.
      // Restart discovery; existing outcomes and ledger cursors remain authoritative.
      if (typeof row.after === "string" && row.pollKey === undefined) return { ...row, after: null, pollKey: "" };
      const anchor = (value: SeatChildrenAnchor | null) => value === null
        || (!!value && typeof value === "object" && Number.isSafeInteger(value.order) && string(value.key));
      return typeof row.pollKey === "string" && anchor(row.after)
        && (row.bootstrap === undefined || (!!row.bootstrap && anchor(row.bootstrap.after))) ? row : null;
    }
    case "child": return string(row.identity) && string(row.rowKey) && string(row.owner) && string(row.launchId) && childInput(row.input)
      && integer(row.generationIndex) && nullableString(row.runningKey) && (row.pollKey === undefined || nullableString(row.pollKey))
      && (row.resolvedGeneration === undefined || nullableString(row.resolvedGeneration))
      && (row.harvestedEpoch === undefined || integer(row.harvestedEpoch))
      ? { ...row, pollKey: row.pollKey ?? null } : null;
    case "source": return (row.missingShown === undefined || string(row.missingShown)) && string(row.identity) && string(row.child) && string(row.engine) && string(row.generation)
      && row.cursor && integer(row.cursor.offset) && integer(row.cursor.seq) && integer(row.cursor.settledThrough)
      && integer(row.cursor.initialSize) && nullableString(row.cursor.identity) && nullableString(row.cursor.activeTurn)
      && nullableString(row.cursor.gap) && typeof row.cursor.atEnd === "boolean" ? row : null;
    case "outcome": return Array.isArray(row.tuple) && [2, 3].includes(row.tuple.length) && row.tuple.every(string)
      && row.identity === outcomeIdentity(row.tuple) && row.key === key("outcome", row.project, row.identity)
      && childInput(row.input) && row.input.outcomeId === row.identity && row.input.status === "terminal"
      && ["owed", "acknowledged"].includes(row.status) && string(row.child) && string(row.readyKey) ? row : null;
    case "poll": case "ready": case "owner-poll": case "running": return string(row.target) ? row : null;
    case "legacy": return string(row.conversationId) && typeof row.reconciled === "boolean" ? row : null;
    default: return null;
  }
}

/** A bounded, atomically written JSON document read whole, or the reason it
    could not be. `absent` is a file that does not exist. */
function readJsonDocument(file: string, limit: number): { kind: "parsed"; value: unknown } | { kind: "absent" } | { kind: "gap"; gap: string } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { kind: "gap", gap: "not-a-file" };
    if (stat.size > limit) return { kind: "gap", gap: "oversized" };
    const buffer = Buffer.allocUnsafe(stat.size);
    let read = 0;
    while (read < stat.size) {
      const length = fs.readSync(fd, buffer, read, stat.size - read, read);
      if (!length) break;
      read += length;
    }
    try { return { kind: "parsed", value: JSON.parse(buffer.subarray(0, read).toString("utf8")) }; }
    catch { return { kind: "gap", gap: "malformed" }; }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "gap", gap: "unreadable" };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Non-evicting accounting rows and FIFO tickets in the existing state DB.
 * All changes use the shared store's authority fence, lease and transaction. */
export class SeatTickAccounting {
  readonly collection: SqliteStateCollection<AccountingRow>;
  private pass: QueuePass | null = null;
  private passes = false;
  constructor(readonly filename: string, readonly project: string) {
    const cached = collections.get(filename);
    if (cached) {
      if (databaseIdentity(filename) !== cached.identity) throw new Error("seat accounting database was replaced");
      this.collection = cached.collection;
      return;
    }
    initializeStateCollections(filename, [{ collection: collectionName, schemaVersion: 1, migrationId: "monitor-v3", key: (raw) => (raw as AccountingRow).key, loadRecords: () => [] }]);
    this.collection = new SqliteStateCollection<AccountingRow>(filename, {
      collection: collectionName, schemaVersion: 1, busyMessage: "seat outcome accounting is busy", key: (row) => row.key,
      decode: decodeAccountingRow, clone: structuredClone, strictDecode: true,
    });
    collections.set(filename, { identity: databaseIdentity(filename), collection: this.collection });
  }
  private base(kind: string, id = ""): Base { return { key: key(kind, this.project, id), project: this.project, schemaVersion: 1 }; }
  /** Note the project's revision before the first read of a pass. Every writer
      moves it in the transaction that changes any row of the project, so an
      unmoved one at the commit proves that all the pass read still stands,
      rows it found absent included. */
  private open(): QueuePass {
    if (this.pass) return this.pass;
    const row = this.collection.get(key("project", this.project));
    if (!row || row.kind !== "project") throw new Error("accounting migration has not completed");
    const { sequence, ownerScan, revision } = row;
    return this.pass = { queue: { sequence, ownerScan, revision }, rows: new Map(), since: null };
  }
  get(id: string): AccountingRow | null {
    if (this.passes) this.open();
    const held = this.pass?.rows.get(id);
    return held ? structuredClone(held.value) : this.collection.get(id);
  }
  /** Ordered rows of a key range as this pass left them. */
  private range(after: string, through: string, limit: number): AccountingRow[] {
    if (this.passes) this.open();
    const held = [...this.pass?.rows ?? []].filter(([id]) => id > after && id <= through);
    if (!held.length) return this.collection.keyRange(after, through, limit);
    // Only a held deletion can shorten the stored page; the store refuses one over 512 rows.
    const removed = held.filter(([, { value }]) => value === null).length;
    const rows = new Map(this.collection.keyRange(after, through, limit + removed).map(row => [row.key, row]));
    for (const [id, { value }] of held) if (value) rows.set(id, structuredClone(value)); else rows.delete(id);
    return [...rows.values()].sort((a, b) => a.key < b.key ? -1 : 1).slice(0, limit);
  }
  row(): AccountingProject | null {
    const row = this.get(key("project", this.project));
    if (row && row.kind !== "project") throw new Error("invalid project accounting row");
    return row;
  }
  page(kind: AccountingRow["kind"], limit: number, after?: string): AccountingRow[] {
    const prefix = key(kind, this.project);
    return this.range(after ? `${after}\0` : prefix, `${prefix}~`, limit);
  }
  /** Reserve cold visits even while priority ledgers keep arriving. */
  pollPage(limit: number): AccountingRow[] {
    const cold = this.range(`${key("poll", this.project)}0`, `${key("poll", this.project)}~`, 8);
    const priority = this.page("poll", limit);
    const seen = new Set(cold.map((ticket) => ticket.key));
    return [...cold, ...priority.filter((ticket) => !seen.has(ticket.key))].slice(0, limit);
  }
  /** A FIFO ticket at the tail of its queue, or at its head (see
      {@link TicketPosition}); the key is returned so a row can remember which
      ticket is its own. */
  private ticket(tx: Transaction, row: QueueRow, kind: Ticket["kind"], target: string, position: TicketPosition = "tail"): string {
    if (!Number.isSafeInteger(++row.sequence)) throw new Error("accounting sequence exhausted");
    const ticket = { ...this.base(kind, `${position === "head" ? "!" : ""}${String(row.sequence).padStart(16, "0")}`), kind, target };
    tx.put(ticket);
    return ticket.key;
  }
  /** Whether the ticket stands and is still this target's. A key alone does not
      say so: a pass that was refused handed out keys another writer has since
      given to other rows. */
  private holds(tx: Transaction, kind: Ticket["kind"], ticketKey: string | null, target: string): boolean {
    const ticket = ticketKey ? tx.get(ticketKey) : null;
    return ticket?.kind === kind && ticket.target === target;
  }
  private atHead(ticketKey: string, kind: Ticket["kind"]): boolean {
    return ticketKey.startsWith(key(kind, this.project, "!"));
  }
  /** Keep the child's running ticket in step with its status: a running child
      holds exactly one, and a child that stopped running holds none. */
  private trackRunning(tx: Transaction, row: QueueRow, child: AccountingChild): void {
    if (child.input.status === "running") {
      if (!child.runningKey) child.runningKey = this.ticket(tx, row, "running", child.key);
    } else if (child.runningKey) {
      tx.delete(child.runningKey);
      child.runningKey = null;
    }
  }
  private mutate<R>(operation: (tx: Transaction, project: AccountingProject) => R): R {
    if (this.pass && this.pass.since !== null) throw new Error("commit the open queue pass before another accounting write");
    this.pass = null;
    return this.collection.boundedPatch(4096, (stored) => {
      const row = stored.get(key("project", this.project));
      if (!row || row.kind !== "project") throw new Error("accounting migration has not completed");
      const before = JSON.stringify(row);
      let moved = false;
      const result = operation({
        get: id => stored.get(id),
        put: value => { moved = true; stored.put(value); },
        delete: id => { moved = true; stored.delete(id); },
      }, row);
      /* The row compared is the one this transaction read, so an equal row
         proves nothing is lost: another process's change is in that read, and
         a writer that held an older revision was refused above. */
      if (!moved && JSON.stringify(row) === before) return result;
      row.revision++;
      stored.put(row);
      return result;
    });
  }
  /**
   * Hold this instance's queue moves in memory and write them together.
   *
   * One check polls dozens of children. Each poll in its own transaction
   * rewrites the whole project row and waits for the disk. The moves are
   * derived from the registry and the children's ledgers, so a pass lost to a
   * crash is read again by the next check, from the cursors the last commit
   * left. Reads on this instance see the held moves; no other instance does
   * before {@link commitPass}.
   */
  openPass(): void { this.passes = true; }
  /** Milliseconds since the oldest uncommitted move, or null when none waits. */
  passAge(now = performance.now()): number | null {
    return this.pass?.since == null ? null : now - this.pass.since;
  }
  /** Whether the held moves have waited long enough, or grown large enough,
      that the check should commit them before its next visit. */
  passDue(): boolean {
    const age = this.passAge();
    return age !== null && (age >= PASS_HOLD_MS || this.pass!.rows.size >= PASS_ROWS);
  }
  /**
   * Write the held moves in one transaction, or refuse them whole.
   *
   * They are refused when the project moved past the revision the pass opened
   * on ({@link open}). That one comparison is all this transaction reads: other
   * writers of the database wait while it is open. A busy database leaves the
   * pass in place for the caller's retry.
   */
  commitPass(): void {
    const pass = this.pass;
    if (!pass) return;
    if (pass.since !== null) this.collection.boundedPatch(4096, (tx) => {
      const row = tx.get(key("project", this.project));
      if (!row || row.kind !== "project") throw new Error("accounting migration has not completed");
      if (row.revision !== pass.queue.revision) { this.pass = null; throw new SeatTickPassConflictError(); }
      for (const [id, { base, value }] of pass.rows) {
        if (value) { if (JSON.stringify(value) !== base) tx.put(value); }
        else if (base !== null) tx.delete(id);
      }
      const { sequence, ownerScan } = pass.queue;
      tx.put({ ...row, sequence, ...(ownerScan ? { ownerScan } : {}), revision: row.revision + 1 });
    });
    this.pass = null;
  }
  /** A move of the queues: held while a pass is open, written at once otherwise. */
  private queue<R>(operation: (tx: Transaction, project: QueueRow) => R): R {
    if (!this.passes) return this.mutate(operation);
    const pass = this.open();
    // An operation that throws leaves the pass as it was before it.
    const staged = new Map<string, { base: string | null; value: AccountingRow | null }>();
    const queue = { ...pass.queue };
    const stage = (id: string, value: AccountingRow | null) => {
      const seen = staged.get(id) ?? pass.rows.get(id);
      const stored = seen ? null : this.collection.get(id);
      staged.set(id, { base: seen ? seen.base : stored ? JSON.stringify(stored) : null, value });
    };
    const result = operation({
      get: id => { const held = staged.get(id); return held ? structuredClone(held.value) : this.get(id); },
      put: value => stage(value.key, structuredClone(value)),
      delete: id => stage(id, null),
    }, queue);
    for (const [id, row] of staged) pass.rows.set(id, row);
    if (staged.size || queue.sequence !== pass.queue.sequence || JSON.stringify(queue.ownerScan) !== JSON.stringify(pass.queue.ownerScan)) pass.since ??= performance.now();
    pass.queue = queue;
    return result;
  }
  initialize(state: SeatTickProjectState, gap: string | null): void {
    this.collection.boundedPatch(4096, (tx) => {
      if (tx.get(key("project", this.project))) return;
      const ids = state.harvestedChildren;
      for (const id of ids) tx.put({ ...this.base("legacy", id), kind: "legacy", conversationId: id, reconciled: false });
      tx.put({ ...this.base("project"), kind: "project", revision: 0, sequence: 0,
        state: { ...state, harvestedChildren: [] }, migration: gap ? "unknown" : "ready", gap });
    });
  }
  /**
   * Import the project's row from the legacy JSON state file, once.
   *
   * The file is a bounded document the tick wrote atomically, so it is read
   * whole under {@link LEGACY_STATE_LIMIT} and parsed in one step; there is no
   * resumable cursor and nothing to resume. A file that cannot be read whole,
   * parsed, or trusted leaves the row `unknown` with the reason on it, and
   * every check reports that reason until the file is fixed or removed — a
   * blocked migration refuses every prepare, so it must never be silent.
   * Acknowledgments become separate rows, imported in bounded batches.
   */
  migrateLegacy(file: string, normalize: (raw: Record<string, unknown>, version: number | null) => SeatTickProjectState): void {
    if (this.row()?.migration === "ready") return;
    if (!this.row()) this.collection.boundedPatch(2, (tx) => {
      if (!tx.get(key("project", this.project))) tx.put({ ...this.base("project"), kind: "project", revision: 0, sequence: 0,
        state: emptySeatTickState(), migration: "pending", gap: null });
    });
    const opening = this.row()!;
    const document = readJsonDocument(file, LEGACY_STATE_LIMIT);
    let gap: string | null = null;
    let state = emptySeatTickState();
    const imported: string[] = [];
    if (document.kind === "gap") gap = document.gap === "malformed" ? "legacy-json-malformed" : document.gap === "oversized" ? "legacy-state-oversized" : "legacy-state-unreadable";
    else if (document.kind === "parsed") {
      const parsed = document.value;
      const projects = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>).projects : undefined;
      if (!projects || typeof projects !== "object" || Array.isArray(projects)) gap = "legacy-projects-unreadable";
      else {
        const version = typeof (parsed as Record<string, unknown>).version === "number" ? (parsed as Record<string, unknown>).version as number : null;
        const raw = (projects as Record<string, unknown>)[this.project];
        if (raw !== undefined) {
          const row = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
          state = normalize(row, version);
          const acknowledgments = row.harvestedChildren;
          if (acknowledgments !== undefined) {
            if (!Array.isArray(acknowledgments)) gap = "legacy-acknowledgments-unreadable";
            else for (const id of acknowledgments) {
              if (typeof id !== "string" || !id || id.length > 200) { gap = "legacy-acknowledgments-unreadable"; break; }
              imported.push(id);
            }
          }
          if (Object.hasOwn(row, "outstandingWake") && row.outstandingWake !== null && !state.outstandingWake) gap = "legacy-outstanding-unreadable";
        }
      }
    }
    const legacyRows = gap ? [] : [...new Set(imported)];
    for (let start = 0; start < legacyRows.length; start += LEGACY_IMPORT_BATCH) {
      const batch = legacyRows.slice(start, start + LEGACY_IMPORT_BATCH);
      this.collection.boundedPatch(LEGACY_IMPORT_BATCH + 2, (tx) => {
        const current = tx.get(opening.key);
        if (!current || current.kind !== "project" || current.revision !== opening.revision) return;
        for (const id of batch) tx.put({ ...this.base("legacy", id), kind: "legacy", conversationId: id, reconciled: false });
      });
    }
    this.collection.boundedPatch(2, (tx) => {
      const current = tx.get(opening.key);
      if (!current || current.kind !== "project" || current.revision !== opening.revision) return;
      const migration = gap ? "unknown" : "ready";
      /* A blocked import re-read on every check must not move the revision
         while nothing about it changed, or a check's own conditional write —
         made on the revision it read — is refused as stale. */
      if (current.migration === migration && current.gap === gap && gap) return;
      tx.put({ ...current, revision: current.revision + 1, state: gap ? current.state : { ...state, harvestedChildren: [] }, migration, gap });
    });
  }
  readState(): SeatTickProjectState {
    const row = this.row();
    if (!row) throw new Error("missing project accounting");
    return { ...row.state, accounting: { filename: this.filename, revision: row.revision, gap: row.migration === "ready" ? row.gap : row.gap ?? "legacy-migration-pending" } };
  }
  /** Conditional project write. A row whose legacy import is blocked is written
      too (#1465): the check's own memory — the run of failures that puts the
      blocked import on the board, the stall memory, the sealed cursor — has to
      persist for the condition to be reported at all, and the import, once the
      file is fixed, replaces the row wholesale anyway. */
  writeState(state: SeatTickProjectState): void {
    this.mutate((tx, row) => {
      if (state.accounting?.revision !== row.revision) throw new Error("stale seat tick state");
      row.state = { ...state, accounting: undefined, harvestedChildren: [] };
    });
  }
  /** The seat's own owner row, recorded on first sight; returned so the check
      can discover its children directly, every check. */
  owner(conversationId: string, epoch: number): AccountingOwner {
    const id = key("owner", this.project, String(epoch));
    const existing = this.get(id);
    if (existing?.kind === "owner" && existing.conversationId === conversationId && existing.pollKey) return existing;
    this.queue((tx, row) => {
      const held = tx.get(id);
      if (held) {
        if (held.kind !== "owner" || held.conversationId !== conversationId) throw new Error("contradictory seat ownership");
        if (!held.pollKey) tx.put({ ...held, pollKey: this.ticket(tx, row, "owner-poll", id) });
        return;
      }
      const owner: AccountingOwner = { ...this.base("owner", String(epoch)), kind: "owner", conversationId, epoch, after: null, pollKey: "" };
      owner.pollKey = this.ticket(tx, row, "owner-poll", id);
      tx.put(owner);
    });
    const recorded = this.get(id);
    if (!recorded || recorded.kind !== "owner") throw new Error("missing owner provenance");
    return recorded;
  }
  /**
   * Record the project's predecessor seats from the seat record's committed
   * revocations, so their children are discovered too. Abandoned pending-seat
   * history grants no ownership.
   *
   * The identity of the record last read is remembered on the project row,
   * and an unchanged record is not read again. A record that cannot be read
   * is a gap until it changes. Returns whether this check's owner discovery is
   * incomplete.
   */
  discoverRevokedOwners(source: SeatRevocationSource, matches: (project: string) => boolean): boolean {
    const opening = this.row()!;
    const identity = source.identity();
    if (identity === null) return true;
    if (opening.ownerScan?.identity === identity) return opening.ownerScan.gap;
    const revocations = source.revocations();
    const gap = revocations === null;
    // Filter the recorded prefix before applying the batch limit. Reading it
    // inside the bounded patch would eventually exhaust its row budget too.
    // The revision check below fences these reads against concurrent changes.
    const owners: { conversationId: string; epoch: number }[] = [];
    let capped = false;
    for (const candidate of revocations ?? []) {
      const row = (candidate ?? {}) as Record<string, unknown>;
      if (typeof row.project === "string" && matches(row.project)
        && typeof row.conversationId === "string" && row.conversationId.startsWith("conversation_")
        && Number.isSafeInteger(row.seatEpoch) && Number(row.seatEpoch) >= 1
        && typeof row.revokedAt === "string" && Number.isFinite(Date.parse(row.revokedAt))) {
        const existing = this.get(key("owner", this.project, String(row.seatEpoch)));
        if (existing?.kind === "owner" && existing.conversationId === row.conversationId) continue;
        if (owners.length === OWNER_LIMIT) { capped = true; break; }
        owners.push({ conversationId: row.conversationId, epoch: Number(row.seatEpoch) });
      }
    }
    let raced = false;
    this.queue((tx, row) => {
      // Another controller may have progressed while the file was read.
      if (row.revision !== opening.revision) { raced = true; return; }
      for (const owner of owners) {
        const id = key("owner", this.project, String(owner.epoch));
        const existing = tx.get(id);
        if (existing) {
          if (existing.kind !== "owner" || existing.conversationId !== owner.conversationId) throw new Error("contradictory predecessor ownership");
          continue;
        }
        const predecessor: AccountingOwner = { ...this.base("owner", String(owner.epoch)), kind: "owner", conversationId: owner.conversationId, epoch: owner.epoch, after: null, pollKey: "" };
        predecessor.pollKey = this.ticket(tx, row, "owner-poll", id);
        tx.put(predecessor);
      }
      // Only a complete pass can suppress another read of this revision.
      if (!capped) row.ownerScan = { identity, gap };
    });
    return gap || capped || raced;
  }
  /** Record one discovery page: the owner's sweep moves to `owner.after`, its
      ticket goes to the tail of the owner queue, and each child not yet known
      enters the poll queue — at the head when discovery already classified it
      terminal, so its ledger is read this check rather than behind every cold
      child before it. A turn another controller already took is skipped. */
  discovery(owner: AccountingOwner, children: readonly { child: AccountingChild; position?: TicketPosition }[]): void {
    this.queue((tx, row) => {
      if (!this.holds(tx, "owner-poll", owner.pollKey, owner.key)) return;
      for (const { child, position } of children) {
        const existing = tx.get(child.key);
        if (existing) {
          if (existing.kind !== "child") throw new Error("invalid child provenance");
          if (!existing.pollKey) tx.put({ ...existing, pollKey: this.ticket(tx, row, "poll", child.key, position) });
          continue;
        }
        child.pollKey = this.ticket(tx, row, "poll", child.key, position);
        this.trackRunning(tx, row, child);
        tx.put(child);
      }
      tx.delete(owner.pollKey);
      tx.put({ ...owner, pollKey: this.ticket(tx, row, "owner-poll", owner.key) });
    });
  }
  /** Adopt an old FIFO ticket by key, without scanning or rebuilding history. */
  adoptPoll(child: AccountingChild, ticketKey: string): AccountingChild {
    if (child.pollKey) return child;
    this.queue((tx) => {
      const current = tx.get(child.key);
      const ticket = tx.get(ticketKey);
      if (current?.kind === "child" && !current.pollKey && ticket?.kind === "poll" && ticket.target === child.key) {
        tx.put({ ...current, pollKey: ticketKey });
      }
    });
    return this.get(child.key) as AccountingChild;
  }
  child(rowKey: string, owner: string, launchId: string, input: SeatTickChildInput): AccountingChild {
    const identity = outcomeIdentity([owner, rowKey, launchId]);
    return { ...this.base("child", identity), kind: "child", identity, rowKey, owner, launchId, input, generationIndex: 0, runningKey: null, pollKey: null };
  }
  source(child: AccountingChild, engine: string, generation: string): AccountingSource {
    const identity = outcomeIdentity([engine, generation]);
    const held = this.get(key("source", this.project, identity));
    if (held) {
      if (held.kind !== "source" || held.child !== child.key || held.engine !== engine || held.generation !== generation) throw new Error("source identity collision");
      return held;
    }
    return { ...this.base("source", identity), kind: "source", identity, child: child.key, engine, generation, cursor: emptyLedgerCursor() };
  }
  /** Record one poll of a child: its outcomes become owed rows, its running
      ticket follows its status, and its poll ticket is re-queued at `position`
      — the tail once its ledger was read to the end, the head when the budget
      cut the read, so the next check resumes it first. A poll another
      controller already recorded is skipped. */
  ingest(child: AccountingChild, source: AccountingSource | null, outcomes: LedgerOutcome[], failure: boolean | "launch-unmaterialized" | "host-gone-no-transcript" = false, position: TicketPosition = "tail"): void {
    this.queue((tx, row) => {
      if (!this.holds(tx, "poll", child.pollKey, child.key)) return;
      if (source?.cursor.identity && source.legacyBoundary?.identity !== source.cursor.identity) {
        source.legacyBoundary = { identity: source.cursor.identity, bytes: source.cursor.initialSize };
      }
      // Resolution receipts use their own identity; a later recovered turn
      // still becomes owed under its original engine/generation/turn tuple.
      const settled = outcomes.map((event) => ({ tuple: [source!.engine, source!.generation, event.turnId], result: event.status === "completed" ? "finished" as const : "failed" as const, endOffset: event.endOffset }));
      const resolution = failure ? [{ tuple: [child.launchId, failure === true ? "pre-execution-failure" : failure, ...(failure !== true && source ? [source.generation] : [])], result: "failed" as const, endOffset: null }] : [];
      for (const { tuple, result, endOffset } of [...settled, ...resolution]) {
        const identity = outcomeIdentity(tuple);
        const id = key("outcome", this.project, identity);
        const existing = tx.get(id);
        if (existing) {
          if (existing.kind !== "outcome" || JSON.stringify(existing.tuple) !== JSON.stringify(tuple)) throw new Error("outcome identity collision");
          if (existing.input.outcome !== result) tx.put({ ...existing, gap: "conflicting-terminal" });
          continue;
        }
        const legacy = tx.get(key("legacy", this.project, child.input.conversationId));
        const input: SeatTickChildInput = { ...child.input, status: "terminal", outcome: result, outcomeId: identity };
        const readyKey = key("ready", this.project, String(row.sequence + 1).padStart(16, "0"));
        this.ticket(tx, row, "ready", id);
        tx.put({ ...this.base("outcome", identity), kind: "outcome", identity, child: child.key, tuple, input, status: "owed", landingKey: null, readyKey,
          gap: legacy && (endOffset === null || !source?.legacyBoundary || endOffset <= source.legacyBoundary.bytes) ? "legacy-delivery-ambiguous" : null });
      }
      if (source) {
        // Settlement can land between the poll's read and this transaction.
        // Keep its receipt only while the same ledger is still missing.
        const current = source.cursor.gap === "ledger-missing" ? tx.get(source.key) : null;
        source.missingShown = current?.kind === "source" && current.cursor.identity === source.cursor.identity
          ? current.missingShown : undefined;
        tx.put(source);
      }
      this.trackRunning(tx, row, child);
      tx.delete(child.pollKey!);
      child.pollKey = this.ticket(tx, row, "poll", child.key, position);
      tx.put(child);
    });
  }
  /** Move a child's poll ticket to the head of its queue (#1465): a child the
      running window saw settle that this check's ledger budget could not
      reach is read first by the next check, not after every cold child. */
  promote(child: AccountingChild): void {
    if (!child.pollKey || this.atHead(child.pollKey, "poll")) return;
    this.queue((tx, row) => {
      if (!this.holds(tx, "poll", child.pollKey, child.key)) return;
      tx.delete(child.pollKey!);
      child.pollKey = this.ticket(tx, row, "poll", child.key, "head");
      tx.put(child);
    });
  }
  /** Unchanged cold ledgers need only advance their FIFO tickets. Rotate the
      bounded visit batch in one transaction, preserving all evidence rows. */
  rotateCold(children: readonly AccountingChild[]): void {
    if (!children.length) return;
    this.queue((tx, row) => {
      for (const child of children) {
        const current = tx.get(child.key);
        if (current?.kind !== "child" || !child.pollKey || current.pollKey !== child.pollKey || !this.holds(tx, "poll", child.pollKey, child.key)) continue;
        tx.delete(child.pollKey);
        tx.put({ ...current, pollKey: this.ticket(tx, row, "poll", child.key) });
      }
    });
  }
  /** Remove a poll ticket its target no longer claims, so a stale one cannot
      be re-queued for ever beside the ticket the row does claim. The stored
      ticket and target decide, not the caller's copy: a claimed ticket stays. */
  drop(ticket: AccountingRow): void {
    if (ticket.kind !== "poll" && ticket.kind !== "owner-poll") throw new Error("invalid poll ticket");
    this.queue((tx) => {
      if (!this.holds(tx, ticket.kind, ticket.key, ticket.target)) return;
      const target = tx.get(ticket.target);
      if ((target?.kind === "child" || target?.kind === "owner") && target.pollKey === ticket.key) return;
      tx.delete(ticket.key);
    });
  }
  /** Move observed running tickets to the tail of their queue, so the next
      check observes the children behind them. A ticket its child no longer
      claims is stale and is dropped. */
  rotateRunning(tickets: readonly AccountingRow[]): void {
    if (tickets.length === 0) return;
    this.queue((tx, row) => {
      for (const ticket of tickets) {
        if (ticket.kind !== "running" || !this.holds(tx, "running", ticket.key, ticket.target)) continue;
        tx.delete(ticket.key);
        const child = tx.get(ticket.target);
        if (!child || child.kind !== "child" || child.runningKey !== ticket.key) continue;
        child.runningKey = child.input.status === "running" ? this.ticket(tx, row, "running", child.key) : null;
        tx.put(child);
      }
    });
  }
  ready(limit: number): AccountingOutcome[] {
    return this.page("ready", limit).flatMap((ticket) => {
      if (ticket.kind !== "ready") throw new Error("invalid ready ticket");
      const outcome = this.get(ticket.target);
      if (!outcome || outcome.kind !== "outcome") throw new Error("missing outcome");
      if (outcome.status === "owed" && outcome.gap) this.defer(outcome);
      return outcome.status === "owed" && !outcome.gap ? [outcome] : [];
    });
  }
  /** Move owed outcomes to the tail of the ready queue, still owed. */
  defer(...outcomes: AccountingOutcome[]): void {
    this.queue((tx, row) => {
      for (const outcome of outcomes) {
        const held = tx.get(outcome.key);
        if (!held || held.kind !== "outcome" || held.status !== "owed" || held.readyKey !== outcome.readyKey) continue;
        tx.delete(held.readyKey);
        held.readyKey = this.ticket(tx, row, "ready", held.key);
        tx.put(held);
      }
    });
  }
  /** Freeze the attempt on the row, or refuse without touching it: a refusal
      moves no revision, so the check that was refused for want of a finished
      import or behind an outstanding attempt can still write its own state. */
  prepare(state: SeatTickProjectState, wake: SeatTickOutstandingWake): boolean {
    return this.collection.boundedPatch(4096, (tx) => {
      const row = tx.get(key("project", this.project));
      if (!row || row.kind !== "project") throw new Error("accounting migration has not completed");
      if (row.revision !== state.accounting?.revision || row.state.outstandingWake || row.migration !== "ready") return false;
      for (const id of wake.commit.children) {
        const outcome = tx.get(key("outcome", this.project, id));
        if (!outcome || outcome.kind !== "outcome" || outcome.status !== "owed" || outcome.gap) return false;
      }
      row.state = { ...state, accounting: undefined, harvestedChildren: [], outstandingWake: wake };
      row.revision++;
      tx.put(row);
      return true;
    });
  }
  /** A dispatch claims the exact attempt it read before entering any async
      transport. Reservation guards recheck the token after every await. */
  beginDispatch(expected: SeatTickOutstandingWake, deadlineAt?: string): string | null {
    return this.mutate((tx, row) => {
      const wake = row.state.outstandingWake;
      if (!wake || wake.clientMessageId !== expected.clientMessageId || (wake.dispatch && wake.dispatch.state !== "refused")
        || wake.dispatch?.token !== expected.dispatch?.token) return null;
      const token = crypto.randomUUID();
      row.state.outstandingWake = { ...wake, dispatch: { token, state: "active", ...(wake.dispatch?.legacy ? { legacy: true } : {}), ...(deadlineAt ? { deadlineAt } : {}) } };
      return token;
    });
  }
  /** Record transport returns and exceptions independently of the evidence
      deadline. The token binds late operation handles to their own attempt. */
  returnedDispatch(expectedKey: string, token: string, refused: boolean, operationId?: string, reason?: string, uncertain = false): void {
    this.collection.boundedPatch(2, tx => {
      const row = tx.get(key("project", this.project));
      if (!row || row.kind !== "project") throw new Error("accounting migration has not completed");
      const returned = (wake: SeatTickOutstandingWake): SeatTickOutstandingWake => ({ ...wake,
        ...(operationId ? { operationId } : {}),
        dispatch: { ...wake.dispatch!, token, state: refused ? "refused" : "returned", ...(reason ? { reason } : {}),
          ...(uncertain ? { uncertain: true } : {}) } });
      const wake = row.state.outstandingWake;
      if (wake?.clientMessageId === expectedKey && wake.dispatch?.token === token) {
        row.state.outstandingWake = returned(wake);
      } else {
        const retired = row.state.retiredWakes ?? [];
        const index = retired.findIndex(entry => entry.wake.clientMessageId === expectedKey && entry.wake.dispatch?.token === token);
        if (index < 0) return;
        const next = [...retired];
        next[index] = { ...next[index]!, wake: returned(next[index]!.wake) };
        row.state = { ...row.state, retiredWakes: next };
      }
      row.revision++;
      tx.put(row);
    });
  }

  /** Revoke the exact caller before asking the destination again. Reservation
   * guards read this token in the shared SQLite transaction. Legacy callers
   * already checked their SeatTickWork deadline at that same boundary. Persist
   * their derived deadline for both active and already returned old records. */
  fenceExpiredDispatch(expected: SeatTickOutstandingWake, at: string, legacyDeadline: number): boolean {
    return this.mutate((_tx, row) => {
      const wake = row.state.outstandingWake;
      if (!wake || wake.clientMessageId !== expected.clientMessageId
        || (wake.dispatch?.state !== "active" && !(wake.dispatch?.state === "returned" && !wake.dispatch.deadlineAt))
        || wake.dispatch.token !== expected.dispatch?.token || wake.operationId !== expected.operationId) return false;
      const deadline = wake.dispatch.deadlineAt ? Date.parse(wake.dispatch.deadlineAt) : legacyDeadline;
      if (!Number.isFinite(deadline) || Date.parse(at) < deadline) return false;
      row.state.outstandingWake = { ...wake, dispatch: { ...wake.dispatch, state: "returned", deadlineAt: new Date(deadline).toISOString(), ...(!wake.dispatch.deadlineAt ? { legacy: true } : {}),
        reason: [wake.dispatch.reason, "dispatch deadline elapsed; caller fenced before destination reconciliation"].filter(Boolean).join("; ").slice(0, 500) } };
      return true;
    });
  }
  dispatchAdmitted(clientMessageId: string, token: string): boolean {
    const wake = this.row()?.state.outstandingWake;
    return wake?.clientMessageId === clientMessageId && wake.dispatch?.token === token && wake.dispatch.state === "active";
  }
  /** Absence was read AFTER revoking the caller, so no old caller can reserve
   * between that observation and this token-checked transition. */
  confirmFencedAbsent(expected: SeatTickOutstandingWake): boolean {
    return this.mutate((_tx, row) => {
      const wake = row.state.outstandingWake;
      if (!wake || wake.clientMessageId !== expected.clientMessageId || wake.operationId
        || wake.dispatch?.state !== "returned" || wake.dispatch.token !== expected.dispatch?.token) return false;
      row.state.outstandingWake = { ...wake, dispatch: { ...wake.dispatch, state: "refused",
        reason: [wake.dispatch.reason, "destination holds no delivery after caller was fenced"].filter(Boolean).join("; ").slice(0, 500) } };
      return true;
    });
  }
  cancelUndispatched(expected: SeatTickOutstandingWake): boolean {
    return this.mutate((tx, row) => {
      const wake = row.state.outstandingWake;
      if (!wake || wake.clientMessageId !== expected.clientMessageId || wake.dispatch) return false;
      row.state.outstandingWake = null;
      return true;
    });
  }
  /** After authoritative absence, release only the returned dispatch that was
      observed. This transaction also denies all stale dispatch admissions. */
  settleAbsent(expected: SeatTickOutstandingWake): boolean {
    return this.mutate((tx, row) => {
      const wake = row.state.outstandingWake;
      if (!wake || wake.clientMessageId !== expected.clientMessageId || wake.operationId || !wake.text
        || wake.dispatch?.state !== "refused" || wake.dispatch.token !== expected.dispatch?.token) return false;
      row.state.outstandingWake = null;
      return true;
    });
  }
  /**
   * Move the outstanding attempt to the retired slot (#1594).
   *
   * The operation and dispatch must still match the observation that allowed
   * retirement. The attempt keeps its key, payload and landing plan.
   * It no longer fences the next wake.
   *
   * Refused when the row moved on to another attempt. At the retention bound
   * it makes room instead of refusing (#1746, #1602): the oldest entry whose
   * own bound is spent, and which has no transport call out, is dropped. Refusing there was itself a permanent fence — the count bound
   * reached is the pre-#1594 behaviour returning — and what is dropped fences
   * nothing, credits nothing whatever becomes of it, and has its retirement
   * recorded in the journal, which is the audit trail an operator is pointed
   * at. A row with nothing evictable still refuses, and the next check that
   * ages one out retires this attempt instead.
   */
  retire(
    expected: SeatTickOutstandingWake,
    retiredAt: string,
    retirement: { reason: SeatTickRetirementReason; supersededBy: SeatTickRetiredWake["supersededBy"] },
    /* Entries prepared at or before this instant have spent their own bound, so
       they fence nothing. Omitted, nothing is evictable and a full row refuses,
       which is what this did before the bound existed. */
    evictPreparedAtOrBefore?: number,
  ): { retired: boolean; evicted: string | null } {
    return this.mutate((tx, row) => {
      const wake = row.state.outstandingWake;
      if (!wake || wake.clientMessageId !== expected.clientMessageId
        || wake.operationId !== expected.operationId || wake.dispatch?.token !== expected.dispatch?.token
        || wake.dispatch?.state !== expected.dispatch?.state) return { retired: false, evicted: null };
      let retired = row.state.retiredWakes ?? [];
      let evicted: string | null = null;
      if (retired.length >= SEAT_TICK_RETIRED_WAKE_LIMIT) {
        const index = retired.findIndex((entry) => {
          if (entry.wake.dispatch?.state === "active" || entry.wake.commit.urgentLegatus) return false;
          const prepared = Date.parse(entry.wake.preparedAt ?? entry.retiredAt);
          return Number.isFinite(prepared) && evictPreparedAtOrBefore !== undefined && prepared <= evictPreparedAtOrBefore;
        });
        if (index < 0) return { retired: false, evicted: null };
        evicted = retired[index]!.wake.clientMessageId;
        retired = [...retired.slice(0, index), ...retired.slice(index + 1)];
      }
      row.state = {
        ...row.state,
        outstandingWake: null,
        retiredWakes: [...retired, { wake, retiredAt, supersededBy: retirement.supersededBy, reason: retirement.reason }],
        /* The retired key stays bound in the layers that hold it, so the wake
           raised in its place must not be it (#1672). Inside one epoch that is
           the whole difference between the two keys, and a replacement the
           delivery layer reads as a replay of the fenced send would fence the
           project again under a new name. */
        releasedWake: { clientMessageId: wake.clientMessageId, releasedAt: retiredAt },
      };
      return { retired: true, evicted };
    });
  }
  /** End a retired attempt, once its holder has accounted for it (#1594). It
      touches nothing else on the row: a retired attempt credits no stamp, no
      cursor and no child whatever became of it, because whatever became of it
      happened to a seat this project has replaced. */
  settleRetired(clientMessageId: string): boolean {
    return this.mutate((tx, row) => {
      const retired = row.state.retiredWakes ?? [];
      const next = retired.filter((entry) => entry.wake.clientMessageId !== clientMessageId);
      if (next.length === retired.length) return false;
      row.state = { ...row.state, retiredWakes: next };
      return true;
    });
  }
  /** End the prepared attempt under `expectedKey` (#1465). See
      {@link WakeDisposition} for what each ending stamps. `state` carries the
      instant a landing is stamped at, on `lastWakeAt`; `reachedAt` is when the
      delivery record says the wake reached the seat, which the report ledger
      stamps its owed outcomes with (docs/design/orchestrator-reports.md §5.1). */
  settle(expectedKey: string, state: SeatTickProjectState, disposition: WakeDisposition, reachedAt?: string | null, expected?: SeatTickOutstandingWake): boolean {
    return this.mutate((tx, row) => {
      const wake = row.state.outstandingWake;
      if (!wake || wake.clientMessageId !== expectedKey || (disposition === "unsent" && wake.dispatch?.state === "active")) return false;
      if (expected && (wake.dispatch?.token !== expected.dispatch?.token || wake.dispatch?.state !== expected.dispatch?.state
        || wake.operationId !== expected.operationId)) return false;
      if (disposition === "landed") for (const id of wake.commit.children) {
        const outcome = tx.get(key("outcome", this.project, id));
        if (!outcome) {
          // A legacy prepared wake names conversations. Landing preserves that
          // positive evidence without attributing it to a guessed turn.
          if (!id.startsWith("conversation_")) throw new Error("missing frozen outcome");
          tx.put({ ...this.base("legacy", id), kind: "legacy", conversationId: id, reconciled: true });
          continue;
        }
        if (outcome.kind !== "outcome") throw new Error("invalid frozen outcome");
        tx.put({ ...outcome, status: "acknowledged", landingKey: expectedKey });
        tx.delete(outcome.readyKey);
        /* Stamp the child this landing harvested (#1749). The epoch is the
           wake's own, so a successor reading the row later can tell "I took
           this" from "the seat before me took this", which is the whole of the
           rule that stops a rotation re-listing a fortnight of history. */
        const child = tx.get(outcome.child);
        if (child?.kind === "child" && (child.harvestedEpoch ?? -1) < wake.seatEpoch) {
          tx.put({ ...child, harvestedEpoch: wake.seatEpoch });
        }
      }
      // Bind a visible warning to its source in the same transaction as the
      // landing. The ordinary item history can roll over before its next poll.
      if (disposition === "landed" && wake.commit.itemsShown?.some(version => version.startsWith("child-ledger:missing:"))) {
        for (const version of visibleAgendaVersions(row.state, wake.commit)) {
          const match = /^child-ledger:missing:([a-f0-9]{64})@/.exec(version);
          if (!match) continue;
          const source = tx.get(key("source", this.project, match[1]!));
          if (source?.kind === "source" && source.cursor.gap === "ledger-missing"
            && seatTickSignalVersion(missingLedgerWarning(source, ""), null) === version) {
            tx.put({ ...source, missingShown: version });
          }
        }
      }
      const current = disposition === "landed" ? seatTickWakeCommit(row.state, wake.commit, Date.parse(state.lastWakeAt!), reachedAt) : row.state;
      /* A release carries the marker the next wake's identity is derived from
         (#1672); a landing has already cleared it in the commit. */
      row.state = { ...current, accounting: undefined, harvestedChildren: [], outstandingWake: null,
        releasedWake: disposition === "landed" ? null : state.releasedWake ?? null,
        /* A release on a permanent refusal carries the project's refusal run
           with it; every other release leaves the run as the row has it. */
        ...(disposition === "unsent" && state.refusals !== undefined ? { refusals: state.refusals } : {}) };
      return true;
    });
  }
}
