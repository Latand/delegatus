import fs from "node:fs";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { canonicalProject } from "@/lib/projects/aliases";
import { initializeStateCollections, readStateCollectionRevisions, sharedStateReadonlyDatabase, SqliteStateCollection, stateCollectionsInitialized, type StateCollectionSeed } from "@/lib/state/sqliteStateStore";
import { issueReportDecisionApproves, issueReportFormLanguage, issueReportOptionDigest, issueReportOptions, ISSUE_REPORT_QUESTION_ID } from "@/lib/issueReports/approvalForm";
import { readIssueReportText } from "@/lib/issueReports/store";
import { PrototypeError, PROTOTYPE_LIMITS } from "./input";
import type { PrototypeReviewRound } from "./types";
import { prototypeDeliverySettled } from "./deliveryPolicy";

/*
 * The seat's own questions (docs/design/operator-decision-forms.md §2.2): a
 * round the project's orchestrator publishes without a task. It is the same
 * PrototypeReviewRound a task holds, with `taskId: null`, kept in one small
 * collection keyed by round id. Media copies share the prototype store's
 * directory; the decision path, its lock and its message are the task's.
 * Seat rounds stay on this installation: the task wire never carries them.
 */

export const SEAT_DECISIONS_COLLECTION = "seat-decisions";
export const SEAT_DECISION_HISTORY_COLLECTION = "seat-decision-history";
/** Rounds the collection keeps; past it the oldest delivered one leaves first. */
export const SEAT_ROUNDS_LIMIT = PROTOTYPE_LIMITS.storedRounds;

const collections = new Map<string, { identity: string; collection: SqliteStateCollection<PrototypeReviewRound> }>();
export type EvictedRoundIdentity = Pick<PrototypeReviewRound, "id" | "project" | "createdAt" | "taskId"> & { recordKey?: string };
const histories = new Map<string, { identity: string; collection: SqliteStateCollection<EvictedRoundIdentity> }>();

function identity(filename: string): string {
  try {
    const stat = fs.statSync(filename);
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return "absent";
  }
}

function decode(value: unknown): PrototypeReviewRound | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const round = value as Partial<PrototypeReviewRound>;
  if (typeof round.id !== "string" || !/^pr_[a-f0-9]{32}$/.test(round.id) || round.taskId !== null
    || typeof round.project !== "string" || typeof round.title !== "string" || typeof round.createdAt !== "string"
    || !Array.isArray(round.variants) || !round.source || typeof round.publicationKey !== "string") return null;
  return round as PrototypeReviewRound;
}

const SEED: StateCollectionSeed<unknown> = {
  collection: SEAT_DECISIONS_COLLECTION,
  schemaVersion: 1,
  migrationId: "seat-decisions-v1",
  key: (raw) => (raw as PrototypeReviewRound).id,
  loadRecords: () => [],
};
const HISTORY_SEED: StateCollectionSeed<EvictedRoundIdentity> = {
  collection: SEAT_DECISION_HISTORY_COLLECTION,
  schemaVersion: 1,
  migrationId: "seat-decision-history-v1",
  key: raw => (raw as EvictedRoundIdentity).recordKey ?? (raw as EvictedRoundIdentity).id,
  loadRecords: () => [],
};

function historyStore(filename = statePath("state.sqlite")): SqliteStateCollection<EvictedRoundIdentity> {
  const held = histories.get(filename);
  if (held && held.identity === identity(filename)) return held.collection;
  initializeStateCollections(filename, [HISTORY_SEED]);
  const store = new SqliteStateCollection<EvictedRoundIdentity>(filename, { collection: SEAT_DECISION_HISTORY_COLLECTION,
    schemaVersion: 1, busyMessage: "prototype review history is busy", key: row => row.recordKey ?? row.id,
    decode: (raw): EvictedRoundIdentity | null => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const row = raw as Partial<EvictedRoundIdentity>;
      return typeof row.id === "string" && typeof row.project === "string" && typeof row.createdAt === "string"
        && (row.taskId === undefined || row.taskId === null || typeof row.taskId === "string")
        && (row.recordKey === undefined || typeof row.recordKey === "string")
        ? { id: row.id, project: row.project, createdAt: row.createdAt, taskId: row.taskId ?? null,
          ...(row.recordKey ? { recordKey: row.recordKey } : {}) } : null;
    },
    clone: structuredClone, strictDecode: false, preserveRejectedRecords: true });
  histories.set(filename, { identity: identity(filename), collection: store });
  return store;
}

/** Evicted forms keep a compact identity record so migrations can prove
 * prefix uniqueness after full rounds leave normal retention. */
export function loadEvictedSeatRoundIdentities(project?: string): EvictedRoundIdentity[] {
  const filename = statePath("state.sqlite");
  if (!fs.existsSync(filename) || !stateCollectionsInitialized(filename, [HISTORY_SEED])) return [];
  const rows = historyStore(filename).snapshot();
  const key = project ? canonicalProject(project) : null;
  return rows.filter(row => row.taskId === null && (!key || canonicalProject(row.project) === key));
}

/** Migration evidence must account for rejected rows too: a malformed retained
 * round can still be a prefix collision even though normal readers skip it. */
export function loadSeatRoundMigrationEvidence(): {
  rounds: PrototypeReviewRound[];
  evicted: EvictedRoundIdentity[];
  deletedIds: ReadonlySet<string>;
  complete: boolean;
} {
  const readAll = <T>(store: SqliteStateCollection<T> | null): { rows: T[]; complete: boolean } => {
    if (!store) return { rows: [], complete: true };
    const rows: T[] = [];
    let cursor = "";
    let complete = true;
    while (true) {
      const page = store.keyRangeEntries(cursor, "\uffff", 16);
      if (!page.length) break;
      for (const entry of page) {
        if (entry.value === null) complete = false;
        else rows.push(entry.value);
      }
      cursor = page.at(-1)!.key;
      if (page.length < 16) break;
    }
    return { rows, complete };
  };
  try {
    const filename = statePath("state.sqlite");
    const revisions = readStateCollectionRevisions(filename, [SEAT_DECISIONS_COLLECTION, SEAT_DECISION_HISTORY_COLLECTION]);
    const liveStore = collection("read", filename);
    const history = stateCollectionsInitialized(filename, [HISTORY_SEED]) ? historyStore(filename) : null;
    const live = readAll(liveStore);
    const evicted = readAll(history);
    const deletedIds = new Set<string>();
    const liveRevision = revisions.get(SEAT_DECISIONS_COLLECTION) ?? null;
    const historyRevision = revisions.get(SEAT_DECISION_HISTORY_COLLECTION) ?? null;
    let complete = live.complete && evicted.complete
      && evicted.rows.every(row => row.taskId === null && /^pr_[a-f0-9]{32}$/.test(row.id))
      && (liveStore !== null) === (liveRevision !== null)
      && (history !== null) === (historyRevision !== null);
    if (liveStore && complete) {
      // The collection started empty. Older writers recorded retention deletes
      // in SQLite's change log before they began keeping eviction identities.
      // A pruned or discontinuous log cannot exclude earlier collisions.
      let revision = 0;
      let key = "";
      while (true) {
        const page = liveStore.changesAfter(revision, key, 128, false);
        if (page.changeFloor !== 0 || page.revision !== liveRevision) {
          complete = false;
          break;
        }
        for (const entry of page.entries) {
          if (entry.revision > revision + 1 || !/^pr_[a-f0-9]{32}$/.test(entry.key)) complete = false;
          if (entry.operation === "delete") deletedIds.add(entry.key);
          revision = entry.revision;
          key = entry.key;
        }
        if (!complete || page.entries.length < 128) break;
      }
      complete &&= revision === liveRevision;
    }
    return { rounds: live.rows, evicted: evicted.rows, deletedIds, complete };
  } catch {
    return { rounds: [], evicted: [], deletedIds: new Set(), complete: false };
  }
}

/** The collection, created on its first write. A read before any seat asked
    creates nothing: no collection yet means no seat round yet. */
function collection(purpose: "read" | "write", filename = statePath("state.sqlite")): SqliteStateCollection<PrototypeReviewRound> | null {
  const held = collections.get(filename);
  if (held && held.identity === identity(filename)) return held.collection;
  if (purpose === "read" && (!fs.existsSync(filename) || !stateCollectionsInitialized(filename, [SEED]))) return null;
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  initializeStateCollections(filename, [SEED]);
  const opened = new SqliteStateCollection<PrototypeReviewRound>(filename, {
    collection: SEAT_DECISIONS_COLLECTION,
    schemaVersion: 1,
    busyMessage: "seat decisions are busy",
    key: (round) => round.id,
    decode,
    clone: structuredClone,
    strictDecode: false,
    preserveRejectedRecords: true,
  });
  collections.set(filename, { identity: identity(filename), collection: opened });
  return opened;
}

/** Tests only: forget every seat round of the current state directory. */
export function clearSeatRoundsForTests(): void {
  const store = collection("read");
  const ids = store?.snapshot().map(round => round.id) ?? [];
  if (store && ids.length) store.boundedPatch(ids.length, tx => { for (const id of ids) tx.delete(id); });
  const filename = statePath("state.sqlite");
  const history = fs.existsSync(filename) && stateCollectionsInitialized(filename, [HISTORY_SEED]) ? historyStore(filename) : null;
  const old = history?.snapshot().map(round => round.recordKey ?? round.id) ?? [];
  if (history && old.length) history.boundedPatch(old.length, tx => { for (const key of old) tx.delete(key); });
  collections.clear();
  histories.clear();
}

function seatRoundOrder(a: PrototypeReviewRound, b: PrototypeReviewRound): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

/** Every seat round, oldest first; one project's when named. */
export function loadSeatRounds(project?: string): PrototypeReviewRound[] {
  const rounds = collection("read")?.snapshot() ?? [];
  const key = project ? canonicalProject(project) : null;
  return rounds.filter(round => !key || canonicalProject(round.project) === key)
    .sort(seatRoundOrder);
}

/** Keyset page for the background worker; cold reads decode at most sixteen
    rounds, and a resumed cursor never needs a collection snapshot. */
export function seatRoundPage(after = "", limit = 16): PrototypeReviewRound[] {
  if (!Number.isInteger(limit) || limit < 1 || limit > 16) throw new Error("invalid seat round page limit");
  return collection("read")?.keyRange(after, "\uffff", limit) ?? [];
}

/** Raw-key continuation lets worker scans skip rejected legacy rows without
    losing valid rounds later in the collection. `scanned` is the page budget. */
export function seatRoundPageWithCursor(after = "", limit = 16): { rounds: PrototypeReviewRound[]; cursor: string; scanned: number } {
  if (!Number.isInteger(limit) || limit < 1 || limit > 16) throw new Error("invalid seat round page limit");
  const page = collection("read")?.keyRangeEntries(after, "\uffff", limit) ?? [];
  return {
    rounds: page.flatMap(row => row.value === null ? [] : [row.value]),
    cursor: page.at(-1)?.key ?? after,
    scanned: page.length,
  };
}

export function findSeatRound(reviewId: string): PrototypeReviewRound | undefined {
  return collection("read")?.get(reviewId) ?? undefined;
}

interface ReportConsent {
  digest: string;
  approved?: boolean;
  operatorProof?: true;
  requiresOperatorProof?: true;
}

/** A report round's human answer approves publication on either option that names the report. */
const reportApproved = (round: PrototypeReviewRound) => issueReportDecisionApproves(round.decision, ISSUE_REPORT_QUESTION_ID, issueReportOptions(round));

function reportDigestForRound(round: PrototypeReviewRound | null | undefined) {
  const question = round?.questions?.[0];
  if (!round || round.taskId !== null || round.nativeAssociation || question?.id !== ISSUE_REPORT_QUESTION_ID) return;
  return issueReportOptionDigest(question.options[0]?.label);
}

function delegatedReportDigest(round: PrototypeReviewRound) {
  const digest = reportDigestForRound(round);
  if (digest && (round.priorDelegatedReport
    || round.decision?.decidedBy?.kind === "legatus" && round.decision.issueReportApproval?.digest === digest)) return digest;
}

export function reportPreviewForRound(round: PrototypeReviewRound | undefined, directory?: string) {
  const digest = reportDigestForRound(round);
  const preview = digest ? readIssueReportText(digest, directory) : null;
  return preview && round && issueReportFormLanguage(round, preview) ? preview : null;
}

function supersedePendingReports(
  store: SqliteStateCollection<PrototypeReviewRound>,
  replacement: PrototypeReviewRound,
  preview: { digest: string; title: string },
  put: (round: PrototypeReviewRound) => void,
): void {
  const project = canonicalProject(replacement.project);
  for (const round of store.snapshot()) {
    if (round.id === replacement.id || round.decision || round.supersededBy
      || issueReportOptionDigest(round.questions?.[0]?.options[0]?.label) !== preview.digest
      || canonicalProject(round.project) !== project || !issueReportFormLanguage(round, preview)) continue;
    put({ ...round, supersededBy: replacement.id });
  }
}

/** Retire pending duplicates from older writers. Use the same order as
 * publication and leave answered rounds and their history intact. */
export function reconcilePendingIssueReportForms(project?: string, report?: { digest: string; title: string }): void {
  const store = collection("read");
  if (!store) return;
  const target = project ? canonicalProject(project) : null;
  const replacements = () => {
    const groups = new Map<string, { digest: string; rounds: PrototypeReviewRound[] }>();
    for (const round of store.snapshot()) {
      if (round.decision || round.supersededBy || round.nativeAssociation || round.questions?.[0]?.id !== ISSUE_REPORT_QUESTION_ID) continue;
      const digest = issueReportOptionDigest(round.questions[0].options[0]?.label);
      if (!digest || (report && report.digest !== digest)) continue;
      const key = canonicalProject(round.project);
      if (target && key !== target) continue;
      const groupKey = JSON.stringify([key, digest]);
      const group = groups.get(groupKey) ?? { digest, rounds: [] };
      group.rounds.push(round);
      groups.set(groupKey, group);
    }
    return [...groups.values()].flatMap(({ digest, rounds }) => {
      if (rounds.length < 2) return [];
      const preview = report ?? readIssueReportText(digest);
      if (!preview) return [];
      const pending = rounds.filter(round => issueReportFormLanguage(round, preview))
        .sort(seatRoundOrder);
      const latest = pending.pop();
      return latest ? pending.map(round => ({ ...round, supersededBy: latest.id })) : [];
    });
  };
  if (!replacements().length) return;
  store.boundedPatch(SEAT_ROUNDS_LIMIT, tx => {
    for (const round of replacements()) tx.put(round);
  });
}

function humanDecision(round: PrototypeReviewRound) {
  const actor = round.decision?.decidedBy;
  return actor?.kind === "member" || actor?.kind === "operator";
}

// Keep the last human choice after the answering round leaves seat history.
// Older installations seed the ledger from their retained decisions.
const consentSeed: StateCollectionSeed<unknown> = {
  collection: "issue-report-consent", schemaVersion: 1, migrationId: "issue-report-consent-v1",
  key: raw => (raw as ReportConsent).digest,
  loadRecords: () => {
    const rows = new Map<string, ReportConsent>();
    const rounds = loadSeatRounds();
    const human = rounds.filter(humanDecision).sort((a, b) =>
      a.decision!.at.localeCompare(b.decision!.at)
        || Number(reportApproved(b)) - Number(reportApproved(a)));
    for (const round of human) {
      const digest = reportPreviewForRound(round)?.digest;
      if (digest) rows.set(digest, { digest, approved: reportApproved(round), operatorProof: round.decision?.reportOperatorProof });
    }
    for (const round of rounds) {
      const digest = delegatedReportDigest(round);
      if (digest) rows.set(digest, { ...rows.get(digest), digest, requiresOperatorProof: true });
    }
    return [...rows.values()];
  },
};

let cachedConsent: { identity: string; store: SqliteStateCollection<ReportConsent> } | undefined;

function consentStore() {
  const filename = statePath("state.sqlite");
  const key = identity(filename);
  if (cachedConsent?.identity === key && cachedConsent.store.filename === filename) return cachedConsent.store;
  cachedConsent?.store.close();
  cachedConsent = undefined;
  if (!stateCollectionsInitialized(filename, [consentSeed])) initializeStateCollections(filename, [consentSeed]);
  const store = new SqliteStateCollection<ReportConsent>(filename, {
    collection: consentSeed.collection, schemaVersion: 1, readOnlyOpen: true, strictDecode: true, busyMessage: "report consent is busy",
    key: row => row.digest, clone: structuredClone,
    decode: raw => {
      const row = raw as Partial<ReportConsent> | null;
      if (typeof row?.digest !== "string" || (row.approved === undefined
        ? row.requiresOperatorProof !== true : typeof row.approved !== "boolean")) return null;
      return { digest: row.digest, approved: row.approved, operatorProof: row.operatorProof === true ? true : undefined,
        requiresOperatorProof: row.requiresOperatorProof === true ? true : undefined };
    },
  });
  cachedConsent = { identity: identity(filename), store };
  return store;
}

/** New previews track consent from creation. Before the ledger migration,
 * legacy previews still require the decision path to establish operator proof. */
export function existingDelegatedReportConsent(digest: string): boolean {
  const filename = statePath("state.sqlite");
  if (stateCollectionsInitialized(filename, [consentSeed])) return issueReportConsent(digest)("legatus-decision");
  const marker = sharedStateReadonlyDatabase(filename).query("SELECT 1 FROM state_collections WHERE collection = ?").get(consentSeed.collection);
  return !marker && readIssueReportText(digest)?.consentTracked === true;
}

/** Open before decision admission so the migration never nests a write. */
export function issueReportConsent(digest: string, directory?: string) {
  const store = consentStore();
  return (mode: "operator-form" | "legatus-decision" | "legatus-publication" | "operator-proof-required"): boolean => {
    if (cachedConsent?.store !== store || cachedConsent.identity !== identity(store.filename)) return false;
    const consent = store.get(digest);
    if (mode === "operator-proof-required") return consent?.requiresOperatorProof === true
      || loadSeatRounds().some(round => delegatedReportDigest(round) === digest);
    if (consent?.approved === undefined) return mode === "operator-form"
      || (mode === "legatus-decision" && readIssueReportText(digest, directory)?.consentTracked === true);
    // Consent follows the digest across forms and projects, so its independent
    // proof must travel with it even when the receiving form is a human form.
    return consent.digest === digest && consent.approved
      && (mode === "operator-form" || consent.operatorProof === true);
  };
}

/** The round's read-modify-write, with any report handover committed alongside it. */
export function mutateSeatRound<T>(reviewId: string, change: (round: PrototypeReviewRound) => T, recordConsent = false,
  reportHandoff?: { digest: string; title: string }): T {
  const store = collection("write")!;
  const digest = recordConsent ? reportPreviewForRound(store.get(reviewId) ?? undefined)?.digest : undefined;
  const consent = digest || reportHandoff ? consentStore() : undefined;
  const records: ReportConsent[] = [];
  return store.boundedPatch((consent ? 3 : 2) + (reportHandoff ? SEAT_ROUNDS_LIMIT : 0), tx => {
    const round = tx.get(reviewId);
    if (!round) throw new PrototypeError("review not found", 404);
    const before = JSON.stringify(round);
    const previousDecision = round.decision;
    const previousRevision = previousDecision?.revision;
    const priorDelegation = consent && delegatedReportDigest(round);
    const result = change(round);
    if (reportHandoff && previousDecision?.issueReportApproval && !round.decision) supersedePendingReports(store, round, reportHandoff, tx.put);
    const reportDigest = digest ?? reportHandoff?.digest;
    if (consent && reportDigest) {
      const humanChoice = humanDecision(round) && round.decision?.revision !== previousRevision;
      const delegated = priorDelegation === reportDigest || delegatedReportDigest(round) === reportDigest;
      if (humanChoice || delegated) {
        const prior = consent.get(reportDigest);
        const choice = humanChoice
          ? { approved: reportApproved(round), operatorProof: round.decision?.reportOperatorProof }
          : prior;
        records.push({ ...choice, digest: reportDigest, requiresOperatorProof: delegated ? true : prior?.requiresOperatorProof });
      }
    }
    if (JSON.stringify(round) !== before) tx.put(round);
    return result;
  }, undefined, consent ? { collection: consent, prepare: () => ({ records }) } : undefined);
}

/** Store a new seat round. Past the limit the oldest delivered or retired rounds leave,
    and their ids come back so their media goes with them; a collection full of
    unresolved decisions takes no further one. */
export function insertSeatRound(round: PrototypeReviewRound): string[] {
  if (round.taskId !== null) throw new PrototypeError("a seat round has no task");
  const store = collection("write")!;
  const held = store.snapshot().sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const removed: string[] = [];
  let count = held.length + 1;
  for (const old of held) {
    if (count <= SEAT_ROUNDS_LIMIT) break;
    if (!old.supersededBy && (!old.decision || !prototypeDeliverySettled(old.decision.delivery))) continue;
    removed.push(old.id); count--;
  }
  if (count > SEAT_ROUNDS_LIMIT) throw new PrototypeError(`the orchestrator already has ${SEAT_ROUNDS_LIMIT} questions waiting; nothing was published`, 409);
  // Preserve proof from older writers even if their last evidence is an
  // evicted round. The ledger write and the deletion share one transaction.
  const consent = held.some(old => removed.includes(old.id) && reportDigestForRound(old)) ? consentStore() : undefined;
  if (removed.length) historyStore().boundedPatch(removed.length * 2, tx => {
    for (const id of removed) {
      const old = held.find(item => item.id === id)!;
      const recordKey = JSON.stringify([old.project, id]);
      if (!tx.get(recordKey)) tx.put({ id, project: old.project, createdAt: old.createdAt, taskId: null, recordKey });
    }
  });
  const report = reportPreviewForRound(round);
  const retainedProof = new Map<string, ReportConsent>();
  store.boundedPatch(removed.length * (consent ? 3 : 1) + 2 + (report ? SEAT_ROUNDS_LIMIT : 0), tx => {
    if (report) supersedePendingReports(store, round, report, tx.put);
    for (const id of removed) {
      if (consent) {
        const old = tx.get(id);
        const digest = old && delegatedReportDigest(old);
        if (digest) retainedProof.set(digest, { ...consent.get(digest), digest, requiresOperatorProof: true });
      }
      tx.delete(id);
    }
    if (tx.get(round.id)) throw new PrototypeError("publication key already belongs to another payload", 409);
    tx.put(round);
  }, undefined, consent ? { collection: consent, prepare: () => ({ records: [...retainedProof.values()] }) } : undefined);
  return removed;
}
