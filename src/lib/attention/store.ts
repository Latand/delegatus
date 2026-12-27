import crypto from "node:crypto";
import fs from "node:fs";

import { statePath } from "@/lib/configDir";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import type { LegacyImportHooks, LegacyImportOutcome } from "@/lib/state/legacyImport";
import { LegacyDocumentStore } from "@/lib/state/legacyDocumentStore";

import { applyAttentionEvent, expiryCauseByClock, expiryFrom, type AttentionEvent, type AttentionTransition } from "./machine";
import { defaultZoomIntent, isFocusTarget, targetAcceptsIntent } from "./targets";
import {
  ATTENTION_SCHEMA_VERSION,
  isTerminalAttentionState,
  MAX_CONTEXT_LABEL_LENGTH,
  MAX_JOURNAL_CANDIDATES,
  MAX_REASON_LENGTH,
  OFFER_TTL_MS,
  QUEUE_CAP,
  type AttentionFileV1,
  type AttentionOrigin,
  type AttentionRaisedBy,
  type AttentionRequestV1,
  type AttentionState,
  type DesktopWindowRef,
  type FocusFrame,
  type FocusIntent,
  type FocusTarget,
  type JournalEventRef,
  type ZoomIntent,
} from "./types";

/**
 * The durable home of attention requests (#688 slice 1).
 *
 * Revisioned, and since #1870 slice 5 a collection in `state.sqlite` written
 * under the collection lease, because presence cannot hold this:
 * it is in-memory, retains for two minutes, and a request has to survive a page
 * reload, a restart, and a root-session rollover.
 */

/** Terminal records kept for history before the oldest fall away. */
const MAX_RETAINED_TERMINAL = 50;

/** States that still count against the queue: raised, but not yet answered. */
const QUEUEABLE: readonly AttentionState[] = ["pending", "offered", "previewing"];

export function attentionFile(): string {
  return statePath("attention.json");
}

export class AttentionStoreError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AttentionStoreError";
  }
}

export class AttentionValidationError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "AttentionValidationError";
  }
}

function emptyFile(now: Date): AttentionFileV1 {
  return { schemaVersion: ATTENTION_SCHEMA_VERSION, revision: 0, updatedAt: now.toISOString(), requests: [] };
}

function isRequest(value: unknown): value is AttentionRequestV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as Partial<AttentionRequestV1>;
  return (
    typeof request.id === "string" && request.id.length > 0
    && typeof request.createdAt === "string"
    && Boolean(request.requestedBy) && typeof request.requestedBy!.rootId === "string" && request.requestedBy!.rootId.length > 0
    && (request.origin === "root-agent" || request.origin === "operator")
    && isFocusTarget(request.target)
    && typeof request.state === "string"
    && typeof request.stateChangedAt === "string"
    && typeof request.expiresAt === "string"
    && Array.isArray(request.offeredTo) && request.offeredTo.every((entry) => typeof entry === "string")
    && (request.expiryPendingFor === undefined || (request.state === "expired" && (request.expiryPendingFor === "next"
      || (Array.isArray(request.expiryPendingFor) && request.expiryPendingFor.every((entry) => typeof entry === "string")))))
    && Array.isArray(request.returnPoints)
    && Number.isInteger(request.revision) && request.revision! >= 0
  );
}

/** Validate a parsed attention record. A record this build cannot read is an
    error, because losing an in-flight request silently is the failure this
    whole record exists to prevent. Bytes that are not JSON at all are handled
    by the import instead (#1870): they are kept as `attention.json.unreadable-*`
    and an incident names them, so the loss is never silent. */
function parseAttentionBody(raw: unknown, now: Date): AttentionFileV1 {
  const parsed = (raw ?? {}) as Partial<AttentionFileV1>;
  if (parsed.schemaVersion !== ATTENTION_SCHEMA_VERSION) throw new AttentionStoreError(`unsupported attention schema: ${String(parsed.schemaVersion)}`);
  if (!Number.isInteger(parsed.revision) || !Array.isArray(parsed.requests)) throw new AttentionStoreError("attention state is not a valid record");
  if (!parsed.requests.every(isRequest)) throw new AttentionStoreError("attention state holds an invalid request");
  return {
    schemaVersion: ATTENTION_SCHEMA_VERSION,
    revision: parsed.revision!,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : now.toISOString(),
    requests: parsed.requests,
  };
}

/** `attention.json` as the store read it before #1870, for a release that may
    not import yet. A missing file is an empty one; a malformed one is an error. */
function readLegacyAttentionFile(filePath: string, now: Date): AttentionFileV1 {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyFile(now);
    throw new AttentionStoreError("could not read attention state", { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new AttentionStoreError("attention state contains malformed JSON", { cause: error });
  }
  return parseAttentionBody(parsed, now);
}

const META_KEY = "meta";
const requestKey = (id: string) => `r:${id}`;
type AttentionMeta = Pick<AttentionFileV1, "schemaVersion" | "revision" | "updatedAt">;

/**
 * The attention record in `state.sqlite` (#1870 slice 5): a `meta` row holding
 * the record's own revision and one `r:<id>` row per request, in queue order.
 * The revision `request_attention` answers with travels in `meta`, so it
 * continues from the one `attention.json` held and never runs backwards: a
 * legacy file merged back after a rollback keeps the larger of the two.
 */
const attentionStore = new LegacyDocumentStore<AttentionFileV1>({
  collection: "attention",
  migrationId: "attention-json-v1",
  busyMessage: "attention state is busy",
  parse: (raw) => parseAttentionBody(raw, new Date()),
  toRows: (file) => [
    { key: META_KEY, value: { schemaVersion: file.schemaVersion, revision: file.revision, updatedAt: file.updatedAt } satisfies AttentionMeta },
    ...file.requests.map((request) => ({ key: requestKey(request.id), value: request })),
  ],
  fromRows: (rows) => {
    const meta = rows.find((row) => row.key === META_KEY)?.value as AttentionMeta | undefined;
    return {
      schemaVersion: ATTENTION_SCHEMA_VERSION,
      revision: meta?.revision ?? 0,
      updatedAt: meta?.updatedAt ?? "",
      requests: rows.filter((row) => row.key !== META_KEY).map((row) => {
        if (!isRequest(row.value)) throw new AttentionStoreError("attention state holds an invalid request");
        return row.value;
      }),
    };
  },
  toFile: (file) => file,
  mergeRow: (key, held, incoming) => {
    if (key === META_KEY) {
      const [ours, theirs] = [held as AttentionMeta, incoming as AttentionMeta];
      return theirs.revision > ours.revision ? theirs : ours;
    }
    /* A request carries its own revision: the strictly newer one wins
       whichever side changed it; otherwise the default rule decides. */
    return (incoming as AttentionRequestV1).revision > (held as AttentionRequestV1).revision ? incoming : undefined;
  },
  readLegacy: (filePath) => readLegacyAttentionFile(filePath, new Date()),
  error: (message, cause) => new AttentionStoreError(message, cause === undefined ? undefined : { cause }),
});

/** The attention store's legacy import spec, for the import driver and its tests. */
export function attentionLegacyCollection(filePath = attentionFile()) {
  return attentionStore.legacyCollection(filePath);
}

/** Import `attention.json` into SQLite now (the Viewer's activation). */
export function importLegacyAttention(
  filePath = attentionFile(),
  options: { reconcile: boolean; hooks?: LegacyImportHooks } = { reconcile: true },
): LegacyImportOutcome {
  return attentionStore.importLegacy(filePath, options);
}

/** Write `attention.json` from SQLite for a rollback release that predates #1870. */
export function checkpointAttentionRollbackMirrorForDemotion(filePath = attentionFile()): void {
  attentionStore.checkpointRollbackMirror(filePath);
}

/** The persisted record. A store that was never written is an empty one. */
export function readAttentionFile(filePath = attentionFile(), now = new Date()): AttentionFileV1 {
  const file = attentionStore.read(filePath);
  return file.updatedAt ? file : { ...file, updatedAt: now.toISOString() };
}

/** A board poll must not start a first-use import under another writer. */
export function attentionSnapshot(filePath = attentionFile()): AttentionFileV1 {
  return attentionStore.readExisting(filePath);
}

/** Keep the last 50 terminal requests in queue order. For a burst of
    expiries, give other devices one offer window to collect up to 50 more.
    Start that window at settlement so a busy writer cannot spend it. */
function retain(requests: AttentionRequestV1[], now: Date): AttentionRequestV1[] {
  const history = requests.filter(request => isTerminalAttentionState(request.state));
  if (history.length <= MAX_RETAINED_TERMINAL) return requests;
  const overflow = history.slice(0, -MAX_RETAINED_TERMINAL);
  const cutoff = now.getTime() - OFFER_TTL_MS;
  const pending = overflow.filter(request => request.expiryPendingFor?.length && Date.parse(request.stateChangedAt) > cutoff);
  const drop = new Set(overflow);
  for (const request of pending.slice(-MAX_RETAINED_TERMINAL)) drop.delete(request);
  return requests.filter(request => !drop.has(request));
}

function owesExpiry(request: AttentionRequestV1, deviceId: string): boolean {
  const pending = request.expiryPendingFor;
  return pending === "next" || !!pending?.includes(deviceId);
}

/** Settle the clock under the lease before a new request can supersede an
    overdue offer or a late answer can revive it. Only a device poll consumes
    a report. A write with no polling device leaves it for the next poll. */
export function mutateAttention<R>(
  mutate: (file: AttentionFileV1, expired: string[]) => { requests: AttentionRequestV1[] | undefined; result: R },
  options: { filePath?: string; now?: Date; deviceId?: string } = {},
): R {
  const filePath = options.filePath ?? attentionFile();
  const now = options.now ?? new Date();
  const { deviceId } = options;
  return attentionStore.mutate(filePath, (stored) => {
    const expired: string[] = [];
    const requests = stored.requests.map((request): AttentionRequestV1 => {
      const cause = expiryCauseByClock(request, now);
      if (cause) {
        const transition = applyAttentionEvent(request, { kind: "expire", cause }, { now });
        if (!transition.ok) throw new AttentionStoreError("invalid clock expiry");
        expired.push(request.id);
        return {
          ...transition.request,
          expiryPendingFor: deviceId === undefined ? "next" : request.offeredTo.filter(id => id !== deviceId),
        };
      }
      const pending = request.expiryPendingFor;
      if (!pending || deviceId === undefined || !owesExpiry(request, deviceId)) return request;
      expired.push(request.id);
      const recipients = pending === "next" ? request.offeredTo : pending;
      return { ...request, revision: request.revision + 1, expiryPendingFor: recipients.filter(id => id !== deviceId) };
    });
    const current = { ...stored, updatedAt: stored.updatedAt || now.toISOString(), requests };
    const outcome = mutate(current, expired);
    return {
      next: outcome.requests || expired.length
        ? {
          schemaVersion: ATTENTION_SCHEMA_VERSION,
          revision: current.revision + 1,
          updatedAt: now.toISOString(),
          requests: retain(outcome.requests ?? requests, now),
        } satisfies AttentionFileV1
        : undefined,
      result: outcome.result,
    };
  });
}

export interface AttentionCreateInput {
  rootId: string;
  origin: AttentionOrigin;
  /** Server-derived caller attribution; never accepted from a tool caller. */
  raisedBy?: AttentionRaisedBy;
  target: FocusTarget;
  frameAtCreation: FocusFrame;
  intent: FocusIntent;
  reason: string;
  zoom?: ZoomIntent;
  contextLabel?: string;
  candidates?: JournalEventRef[];
  offeredTo?: string[];
  /**
   * #873: an immediate directed handoff. The server has already resolved the
   * one active view this request moves, so the record is born `accepted` for
   * that device — it never passes through an actionable `pending`/`offered`
   * state, no other device is named, and nothing renders a confirmation for
   * it. `acceptedVia` is `auto-follow`, because nothing was put in front of
   * the operator and nothing was pressed. Server-internal only: the HTTP
   * validator never passes this through, so no client can direct-accept a
   * device of its choosing.
   */
  directedAt?: string;
  /** The one browser session the directed handoff executes on — see
      `AttentionRequestV1.directedSessionId`. Only meaningful with `directedAt`. */
  directedAtSession?: string;
  /** A phone notice rather than a handoff — see `AttentionRequestV1.delivery`. */
  delivery?: "notice";
  /** Durable MCP operation identity — see `AttentionRequestV1.operationKey`.
      Creation is idempotent over it: a second create with the same key returns
      the existing record instead of raising a twin. */
  operationKey?: string;
  desktopTarget?: DesktopWindowRef;
}

function validate(input: AttentionCreateInput): void {
  if (typeof input.rootId !== "string" || input.rootId.length === 0) {
    throw new AttentionValidationError("INVALID_ROOT", "a request must name the root agent by its stable identity");
  }
  if (!isFocusTarget(input.target)) throw new AttentionValidationError("INVALID_TARGET", "invalid focus target");
  if (input.intent !== "show" && input.intent !== "open") throw new AttentionValidationError("INVALID_INTENT", "intent must be show or open");
  if (!targetAcceptsIntent(input.target, input.intent)) {
    /* Refused, never downgraded: the operator is told which of show/open they
       are agreeing to, so a silently rewritten intent would make that a lie. */
    throw new AttentionValidationError("INTENT_NOT_AVAILABLE", "a geometric target can only be shown, not opened");
  }
  if (typeof input.reason !== "string" || input.reason.trim().length === 0 || input.reason.length > MAX_REASON_LENGTH) {
    throw new AttentionValidationError("INVALID_REASON", `a request needs one operator-safe sentence of at most ${MAX_REASON_LENGTH} characters`);
  }
  if (input.contextLabel !== undefined && (typeof input.contextLabel !== "string" || input.contextLabel.length > MAX_CONTEXT_LABEL_LENGTH)) {
    throw new AttentionValidationError("INVALID_CONTEXT_LABEL", "invalid context label");
  }
  if (input.candidates !== undefined && (!Array.isArray(input.candidates) || input.candidates.length > MAX_JOURNAL_CANDIDATES)) {
    throw new AttentionValidationError("INVALID_CANDIDATES", "too many journal candidates");
  }
  if (!input.frameAtCreation || typeof input.frameAtCreation.project !== "string" || input.frameAtCreation.project.length === 0) {
    throw new AttentionValidationError("INVALID_FRAME", "a request must record the frame it was created against");
  }
  if (input.directedAt !== undefined && (typeof input.directedAt !== "string" || input.directedAt.length === 0)) {
    throw new AttentionValidationError("INVALID_DIRECTED_AT", "a directed handoff must name the device it moves");
  }
  if (input.directedAtSession !== undefined && (typeof input.directedAtSession !== "string" || input.directedAtSession.length === 0 || input.directedAt === undefined)) {
    throw new AttentionValidationError("INVALID_DIRECTED_SESSION", "a directed session must be a browser session id on a directed handoff");
  }
  if (input.operationKey !== undefined && (typeof input.operationKey !== "string" || input.operationKey.length === 0)) {
    throw new AttentionValidationError("INVALID_OPERATION_KEY", "an operation key must be a non-empty identity");
  }
}

/** Requests still competing for the screen, oldest first. */
export function liveAttentionRequests(file: AttentionFileV1): AttentionRequestV1[] {
  return file.requests.filter((request) => !isTerminalAttentionState(request.state));
}

/**
 * Create a request.
 *
 * Two things happen here that the machine cannot do on its own, because both
 * are about the *set* of requests rather than one of them:
 *
 * - a newer root-agent request supersedes that root's older un-acknowledged
 *   ones. There is one speaker, so a second request means it changed its mind.
 *   It also supersedes a follow whose way back has already collapsed: the
 *   machine decides that, and it is what keeps a handoff the operator never
 *   closed from shadowing everything raised afterwards;
 * - the queue is capped, and overflow drops the oldest routine entry. The
 *   caller is told which, so a dropped request can be said out loud instead of
 *   vanishing, and the record itself keeps `expiredCause: "queue-evicted"` so
 *   the distinction outlives that one response.
 *
 * An operator command enters at `accepted` — skipping consent, because it is
 * their own act — but is still recorded, so return, expiry and the multi-device
 * rules apply to it uniformly.
 */
export function createAttentionRequest(
  input: AttentionCreateInput,
  options: { filePath?: string; now?: Date; id?: string } = {},
): { request: AttentionRequestV1; superseded: string[]; dropped: string[]; adopted: boolean } {
  validate(input);
  const now = options.now ?? new Date();
  return mutateAttention<{ request: AttentionRequestV1; superseded: string[]; dropped: string[]; adopted: boolean }>((file) => {
    /* Idempotence over the durable operation identity, decided INSIDE the
       serialized transaction so two processes replaying one interrupted MCP
       call can never mint twins: the second reader finds the first one's
       record and adopts it — one record, one navigation, one receipt. */
    if (input.operationKey !== undefined) {
      const existing = file.requests.find((request) => request.operationKey === input.operationKey);
      if (existing) return { requests: undefined, result: { request: existing, superseded: [], dropped: [], adopted: true } };
    }
    const id = options.id ?? `attention_${crypto.randomUUID()}`;
    const request: AttentionRequestV1 = {
      id,
      createdAt: now.toISOString(),
      requestedBy: { rootId: input.rootId },
      origin: input.origin,
      ...(input.raisedBy !== undefined ? { raisedBy: input.raisedBy } : {}),
      target: input.target,
      frameAtCreation: input.frameAtCreation,
      intent: input.intent,
      zoom: input.zoom ?? defaultZoomIntent(input.target, input.intent),
      reason: input.reason.trim(),
      ...(input.contextLabel !== undefined ? { contextLabel: input.contextLabel } : {}),
      ...(input.candidates !== undefined ? { candidates: input.candidates } : {}),
      state: input.origin === "operator" || input.directedAt !== undefined ? "accepted" : "pending",
      stateChangedAt: now.toISOString(),
      expiresAt: expiryFrom(now),
      offeredTo: input.directedAt !== undefined ? [input.directedAt] : input.offeredTo ?? [],
      ...(input.directedAt !== undefined
        ? { acknowledgedBy: input.directedAt, acceptedVia: input.origin === "operator" ? ("operator" as const) : ("auto-follow" as const) }
        : input.origin === "operator" && input.offeredTo?.length
          ? { acknowledgedBy: input.offeredTo[0], acceptedVia: "operator" as const }
          : {}),
      ...(input.directedAtSession !== undefined ? { directedSessionId: input.directedAtSession } : {}),
      ...(input.operationKey !== undefined ? { operationKey: input.operationKey } : {}),
      ...(input.delivery === "notice" ? { delivery: "notice" as const } : {}),
      returnPoints: [],
      ...(input.desktopTarget !== undefined ? { desktopTarget: input.desktopTarget } : {}),
      revision: 0,
    };

    const superseded: string[] = [];
    const dropped: string[] = [];
    let requests = file.requests.map((existing) => {
      if (input.origin !== "root-agent") return existing;
      if (existing.requestedBy.rootId !== input.rootId) return existing;
      const transition = applyAttentionEvent(existing, { kind: "supersede", by: id }, { now });
      if (!transition.ok) return existing;
      superseded.push(existing.id);
      return transition.request;
    });

    /* The queue is the set still waiting to be answered. A request the operator
       already agreed to has left the queue — the view has moved or is moving for
       it — so it is neither counted nor evicted. Overflow drops the OLDEST
       routine entry, and an operator command is never the one thrown away. */
    const queued = () => requests.filter((entry) => QUEUEABLE.includes(entry.state) && entry.id !== id);
    while (queued().length >= QUEUE_CAP) {
      const waiting = queued();
      const victim = waiting.find((entry) => entry.origin === "root-agent") ?? waiting[0];
      if (!victim) break;
      const transition = applyAttentionEvent(victim, { kind: "expire", cause: "queue-evicted" }, { now });
      if (!transition.ok) break;
      dropped.push(victim.id);
      requests = requests.map((entry) => (entry.id === victim.id ? transition.request : entry));
    }

    return { requests: [...requests, request], result: { request, superseded, dropped, adopted: false } };
  }, { filePath: options.filePath, now });
}

/** Apply one lifecycle event to one request and persist the outcome. */
export function transitionAttentionRequest(
  id: string,
  event: AttentionEvent,
  options: { filePath?: string; now?: Date; expectedRevision?: number } = {},
): AttentionTransition | { ok: false; reason: "not-found" } {
  const now = options.now ?? new Date();
  return mutateAttention<AttentionTransition | { ok: false; reason: "not-found" }>((file) => {
    const current = file.requests.find((request) => request.id === id);
    if (!current) return { requests: undefined, result: { ok: false, reason: "not-found" } };
    const transition = applyAttentionEvent(current, event, { now, expectedRevision: options.expectedRevision });
    if (!transition.ok || !transition.changed) return { requests: undefined, result: transition };
    return {
      requests: file.requests.map((request) => (request.id === id ? transition.request : request)),
      result: transition,
    };
  }, { filePath: options.filePath, now });
}

/** Sweep without a device. Each clock transition is counted once. */
export function sweepExpiredAttention(options: { filePath?: string; now?: Date } = {}): string[] {
  return mutateAttention((_, expired) => ({ requests: undefined, result: expired }), options);
}

/** The usual poll needs one snapshot and no lease. When work is due, use
    the lease's own snapshot for both the decision and the answer. Contention
    leaves the clock and pending reports on disk for the next attempt. */
export function readDeviceRequests(deviceId: string, now: Date, filePath = attentionFile()) {
  const file = attentionSnapshot(filePath);
  const live = liveAttentionRequests(file);
  const due = live.some(request => expiryCauseByClock(request, now));
  if (!due && !file.requests.some(request => owesExpiry(request, deviceId))) return { live, expired: [] };

  try {
    return mutateAttention((current, expired) => ({
      requests: undefined,
      result: { live: liveAttentionRequests(current), expired },
    }), { filePath, now, deviceId });
  } catch (error) {
    if (!(error instanceof FileTransactionBusyError)) throw error;
    return { live: live.filter(request => !expiryCauseByClock(request, now)), expired: [] };
  }
}
