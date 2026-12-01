import { AGENT_STATE_POLICY, hostTurnBusy, type AgentFacts } from "./model";
import { NATIVE_SIZE_REFUSALS } from "./transcript";
import type { AgentHostStatus, SpawnReceipt } from "@/lib/agent/registry";
import type { SessionKey } from "@/lib/agent/sessionKey";
import type { PipelineRetirementStanding } from "@/lib/pipelines/retirementEvidence";
import { processIdentityStatus, type ProcessIdentity, type ProcessIdentityProbe } from "@/lib/processIdentity";
import type { AgentScopeIdentity } from "@/lib/runtime/agentScope";
import { determined, mapDeterminable, undetermined, type Determinable } from "@/lib/runtime/determinable";
import { blockingHostActivityFlags } from "@/lib/runtime/hostActivityFlags";
import { TERMINAL_SPAWN_RECEIPTS as TERMINAL_RECEIPT_STATES } from "@/lib/runtime/retirementOperation";

/** Apply retirement's abandoned-turn exception to the same foreground and
 * background evidence used by controls. The adapter retains the native open
 * boundary for a later resume. The caller rechecks the actual process tree. */
export function retirementTurnEvidence(facts: AgentFacts, input: {
  now: number;
  idleCheckpoint: boolean;
  memory: { activeTurnRef: string | null; pendingAttention: string[]; attentionUnverified?: boolean } | null;
  treeIdle: () => boolean;
}): { settled: Determinable<boolean>; abandoned: boolean; attention: readonly string[] } {
  const attention = input.memory?.pendingAttention ?? (facts.attention.determined ? facts.attention.value : []);
  const result = (settled: Determinable<boolean>, abandoned = false) => ({ settled, abandoned, attention });
  if (!facts.owner.determined) return result(facts.owner);
  if (!facts.transcript.determined) return result(facts.transcript);
  if (!facts.attention.determined) return result(facts.attention);
  if (!facts.obligations.determined) return result(facts.obligations);
  if (input.memory?.attentionUnverified) return result(undetermined("current attention cannot be verified"));
  const busy = hostTurnBusy(facts, input.now);
  if (busy.determined && !busy.value) {
    return result(determined((!input.memory || input.memory.activeTurnRef === null)
      && !(facts.activity.determined && (facts.activity.value.tools > 0 || facts.activity.value.providerRetry))));
  }
  const unknownBySize = facts.engine === "codex" && !facts.turn.determined
    && facts.turn.evidence.source === "native-transcript" && NATIVE_SIZE_REFUSALS.has(facts.turn.why);
  const mayAbandon = facts.turn.determined ? facts.turn.value.state === "open" : unknownBySize && !input.idleCheckpoint;
  if ((busy.determined || unknownBySize) && mayAbandon && facts.owner.value === "absent" && attention.length === 0
    && !facts.obligations.value.length && input.now - facts.transcript.value.mtimeMs >= AGENT_STATE_POLICY.abandonedTurnMs
    && input.treeIdle()) return result(determined(true), true);
  return result(busy.determined ? determined(false) : busy);
}

/** The only two host states the predicate admits. Every other one — starting,
    live, handoff, unhosted — is either working or mid-transition. */
const RETIRABLE_HOST_STATUSES = new Set<AgentHostStatus>(["idle", "dead"]);

export const STRUCTURED_HOST_RETIREMENT_CLAUSES = [
  "seat-free",
  "turn-settled",
  "attention-settled",
  "host-idle-or-dead",
  "no-active-flags",
  "handoff-queue-drained",
  "no-open-operation",
  "events-flushed",
  "no-realtime-binding",
  "resumable",
  "transcript-idle",
  "process-identity",
] as const;

export type StructuredHostRetirementClause = typeof STRUCTURED_HOST_RETIREMENT_CLAUSES[number];

/**
 * Where one host stands with the orchestrator seat — the third answer #1245
 * needed and a boolean could not carry.
 *
 * Rotation is authority-only: `executeOrchestratorRotation` records a
 * revocation and leaves the predecessor's session, host and Viewer access
 * exactly as they were, while the registry membership row that says
 * "orchestrator" is epoch-stamped and never removed. So a rotated-away seat
 * read as `live` here forever, and `seat-free` — the very first clause —
 * refused it forever. It then defeated `transcript-idle` too, by the activity
 * that should have disqualified it: a seat that schedules itself writes its
 * transcript every few minutes and is never idle. Both readings came from the
 * same missing distinction, which is why one field carries it rather than two.
 *
 * - `none` — no seat evidence at all, the ordinary host.
 * - `live` — a seat somebody is still seated in. Blocks retirement outright.
 * - `revoked` — a seat whose authority the durable store has ended. It is not
 *   a live seat, and its recency is not evidence of anything worth keeping.
 */
export type StructuredHostSeatStanding = "none" | "live" | "revoked";

/**
 * Everything the predicate reads about one host, gathered before any of it is
 * judged, so the audit can report the facts alongside the verdict.
 *
 * Every field a source might fail to answer is a {@link Determinable}, and it
 * is the reader that says so, at the point it failed, with the reason. A field
 * that is a plain value comes out of the registry snapshot the sweep already
 * holds and cannot be unknown; a determined `null` inside one is a real,
 * established absence, which is the distinction an overloaded `| null` lost.
 */
export interface StructuredHostRetirementSubject {
  pipelineStanding?: Determinable<PipelineRetirementStanding>;
  key: SessionKey;
  keyId: string;
  conversationId: string | null;
  title: string | null;
  role: string | null;
  stage: string | null;
  cwd: string;
  transcriptPath: string;
  process: ProcessIdentity;
  scope?: AgentScopeIdentity | null;
  observedProcessDead?: boolean;
  status: AgentHostStatus;
  activeTurnRef: string | null;
  /** Undetermined when no conversation record establishes a turn state. */
  turnBusy: Determinable<boolean>;
  pendingAttention: readonly string[];
  activeFlags: readonly string[];
  pendingAction: string | null;
  structuredHostOperationId: string | null;
  /** The launch stamp outlives its receipt's work; null means the stamped
      receipt is missing or there is no stamp. */
  structuredHostOperationReceiptState: SpawnReceipt["state"] | null;
  structuredHostOperationReceiptAbandoned: boolean;
  nativeTurnSettled?: boolean;
  codexTurnLedger?: string;
  abandonedTurn?: boolean;
  /** Undetermined when the handoff queue could not be read: an unreadable
      queue is not a drained one. */
  undeliveredHandoffEntries: Determinable<number>;
  openOperations: number;
  /** The registry's persisted cursor: the flushed one. */
  eventCursor: number;
  /** The ledger's durable tail: the session's own cursor. Undetermined when the
      ledger exists but could not be read to its last complete record. */
  durableEventTail: Determinable<number>;
  /** The recorded owner, the one process that persists {@link eventCursor},
      when the agent-state liveness check proves it dead and this process does
      not hold the host either. Absent while an owner is alive, unrecorded or
      unverifiable. */
  deadOwner?: ProcessIdentity;
  /** Undetermined when this process cannot establish whether a live transport
      is bound — a state the sweep refuses on rather than reads as "no call". */
  realtimeBound: Determinable<boolean>;
  /** Undetermined when neither the registry nor the durable seat store
      establishes where this host stands with the seat. */
  seat: Determinable<StructuredHostSeatStanding>;
  /** The transcript's modification time, a determined `null` when the host
      names none or it is genuinely gone, and undetermined when the path could
      not be read at all. */
  transcriptFile: Determinable<{ mtimeMs: number } | null>;
  /** Undetermined when the kernel will not say what is on the pid now. */
  observedStartIdentity: Determinable<string>;
  /** Undetermined when the kernel will not identify the current boot. */
  observedBootEpoch: Determinable<string>;
}

export type StructuredHostRetirementVerdict =
  | { retire: true; passed: StructuredHostRetirementClause[]; startIdentity: string }
  | {
      retire: false;
      passed?: StructuredHostRetirementClause[];
      clause: StructuredHostRetirementClause;
      reason: string;
      /** Set when the clause refused because it could not establish its input,
          as opposed to establishing one that blocks. */
      undetermined?: true;
    };

/**
 * What one clause says about one subject: a determined `null` passes, a
 * determined string is the reason it refuses, and an undetermined answer is a
 * clause that could not read its own input. No clause decides what the third
 * case means — {@link structuredHostRetirementVerdict} does, once, for all of
 * them.
 */
type ClauseAnswer = Determinable<string | null>;

const PASSES: ClauseAnswer = determined(null);
const refuses = (reason: string): ClauseAnswer => determined(reason);

/** Whether the durable seat store has ENDED this host's authority. Undetermined
    is never revoked: `seat-free` has already refused on it by the time any
    later clause asks, and a waiver granted on an unread store would be exactly
    the invented fallback this predicate refuses to let a clause express. */
export function seatWasRevoked(subject: StructuredHostRetirementSubject): boolean {
  return subject.seat.determined && subject.seat.value === "revoked";
}

/** The identity the kill is fenced to, or the reason there is none to fence to.
 *
 * The fence #1203 built binds a kill to the identity the record stored, and
 * only to that. A stored null is not a gap to fill: the hosts write it
 * precisely when they concluded their own pid was recycled or unverifiable, so
 * substituting today's observation would compare an observation against itself
 * and hand an unattended sweep a tree it never identified. Refusing costs one
 * leaked host; substituting can cost an unrelated process tree.
 */
function recordedStartIdentity(subject: StructuredHostRetirementSubject): Determinable<string> {
  return subject.process.startIdentity === null
    ? undetermined(`the registry stored no kernel identity for pid ${subject.process.pid}`)
    : determined(subject.process.startIdentity);
}

function recordedBootEpoch(subject: StructuredHostRetirementSubject): Determinable<string> {
  return typeof subject.process.bootEpoch === "string" && subject.process.bootEpoch
    ? determined(subject.process.bootEpoch)
    : undetermined(`the registry stored no boot epoch for pid ${subject.process.pid}`);
}

/** The flush a dead owner left impossible, or null when nothing is owed or an
    owner can still pay it. Read off the same subject `events-flushed` passed. */
export function unflushedEvents(subject: StructuredHostRetirementSubject): StructuredHostUnflushedEvents | null {
  const owner = subject.deadOwner;
  if (!owner || !subject.durableEventTail.determined) return null;
  const tail = subject.durableEventTail.value;
  if (subject.eventCursor >= tail) return null;
  const first = subject.eventCursor + 1;
  return {
    cursor: subject.eventCursor,
    tail,
    ownerPid: owner.pid,
    reason: `the owner process ${owner.pid} is dead, so ${first === tail ? `event ${tail}` : `events ${first}-${tail}`} can never be flushed`,
  };
}

type RetirementVerdictOptions = { now: number; idleMs: number; preservePipelineWaiver?: boolean };

export function qualifiesForPipelineWaiver(standing: StructuredHostRetirementSubject["pipelineStanding"]): boolean {
  return standing?.determined === true && standing.value !== null && standing.value !== "held";
}

/**
 * The clauses, each a function of the subject alone. Order comes from
 * {@link STRUCTURED_HOST_RETIREMENT_CLAUSES}, so the list and the checks cannot
 * disagree about what the predicate is.
 *
 * `seat-free` runs first because it is the clause an unestablished fact fails
 * first: with no conversation record neither the seat nor the turn can be
 * established, and with no readable seat store the live authority itself is
 * silent. An unestablished seat is excluded rather than assumed free — the
 * mistake #1199's review already caught once, and an orchestrator is exactly
 * the host that sits quiet for hours between operator messages, so it would
 * pass every other clause.
 *
 * THE REVOKED-SEAT RULE (#1245) is one rule read in two of these clauses,
 * because a revocation says two things at once and both have to land or
 * neither is worth saying. `seat-free` stops calling a revoked seat live: the
 * epoch-stamped membership row a rotation leaves behind is a record of the
 * seat that ended, not evidence of one somebody holds. `transcript-idle` waives
 * its threshold for the same host: what that clause measures is whether
 * anything would be lost by stopping, and a seat whose authority has been
 * revoked can lose nothing it is still entitled to do — the observed failure
 * was a predecessor whose own self-scheduled monitor kept its transcript warm
 * and so kept it permanently ineligible for the sweep that should have ended
 * it. Every other clause still applies unchanged, so the predecessor's turn
 * still has to settle, its questions still have to be answered and its queue
 * still has to drain: the rule removes a seat's protection, never a turn's.
 */
export const CLAUSE_CHECKS: Record<
  StructuredHostRetirementClause,
  (subject: StructuredHostRetirementSubject, options: RetirementVerdictOptions) => ClauseAnswer
> = {
  "seat-free": (subject) => mapDeterminable(subject.seat,
    (standing) => (standing === "live" ? "the host holds a live orchestrator seat" : null)),

  "turn-settled": (subject) => {
    if (subject.activeTurnRef !== null) return refuses(`turn ${subject.activeTurnRef} is in flight`);
    if (!subject.turnBusy.determined && subject.structuredHostOperationId
      && subject.structuredHostOperationReceiptState
      && !TERMINAL_RECEIPT_STATES.has(subject.structuredHostOperationReceiptState)
      && !subject.structuredHostOperationReceiptAbandoned) {
      return refuses(`launch ${subject.structuredHostOperationId} has not settled (${subject.structuredHostOperationReceiptState}); no turn is recorded yet`);
    }
    return mapDeterminable(subject.turnBusy, (busy) => (busy ? "the conversation turn has not settled" : null));
  },

  "attention-settled": (subject) => (subject.pendingAttention.length > 0
    ? refuses(`${subject.pendingAttention.length} question(s) await an operator answer`)
    : PASSES),

  "host-idle-or-dead": (subject) => (RETIRABLE_HOST_STATUSES.has(subject.status)
    ? PASSES
    : refuses(`the host status is ${subject.status}`)),

  /* Capability advertisements are not activity: every Claude host carries
     `structured-image-v1` (and the multi-agent denial's tool set) for its whole
     life, and every Codex host its app-server's native queue, injection and
     turn-profile support, so reading the raw array refuses every host forever
     and retires nothing at all. Anything the classifier does not recognise still
     counts as activity and still refuses. */
  "no-active-flags": (subject) => {
    const activityFlags = blockingHostActivityFlags(subject.activeFlags);
    return activityFlags.length > 0 ? refuses(`the host is flagged ${activityFlags.join(", ")}`) : PASSES;
  },

  "handoff-queue-drained": (subject) => mapDeterminable(subject.undeliveredHandoffEntries,
    (count) => (count > 0 ? `${count} undelivered handoff entr(ies) name this key` : null)),

  "no-open-operation": (subject) => {
    if (subject.pendingAction !== null) {
      const stamp = subject.structuredHostOperationId ? ` for operation ${subject.structuredHostOperationId}` : "";
      return refuses(`a ${subject.pendingAction} action is pending${stamp}`);
    }
    if (subject.structuredHostOperationId !== null
      && !TERMINAL_RECEIPT_STATES.has(subject.structuredHostOperationReceiptState ?? "")
      && !subject.structuredHostOperationReceiptAbandoned
      && !(subject.nativeTurnSettled && subject.structuredHostOperationReceiptState === null)) {
      return refuses(`operation ${subject.structuredHostOperationId} has no settlement proof (registry: ${subject.structuredHostOperationReceiptState ?? "absent"})`);
    }
    return subject.openOperations > 0
      ? refuses(`${subject.openOperations} spawn receipt(s) are pending or non-terminal`)
      : PASSES;
  },

  /* A lag is a flush still owed, and only the owner can pay it. Once the
     recorded owner is proven dead nobody can persist the cursor, so the wait
     would last forever: the flush is settled as impossible instead, and the
     retirement records which events it left behind ({@link unflushedEvents}).
     An unreadable ledger still refuses, because then nobody knows which. */
  "events-flushed": (subject) => mapDeterminable(subject.durableEventTail,
    (tail) => (subject.eventCursor < tail && !subject.deadOwner
      ? `the flushed cursor ${subject.eventCursor} is behind the session's ${tail}`
      : null)),

  "no-realtime-binding": (subject) => mapDeterminable(subject.realtimeBound,
    (bound) => (bound ? "a realtime session is bound to this conversation" : null)),

  /* Resumability is the whole reason retirement is safe, so it is proven, not
     assumed: the session key IS the resume token, and the transcript it names
     has to be on disk right now. */
  "resumable": (subject) => {
    if (subject.transcriptPath === "") return refuses("the host names no transcript to resume from");
    return mapDeterminable(subject.transcriptFile,
      (stat) => (stat === null ? "the transcript is not present on disk" : null));
  },

  "transcript-idle": (subject, options) => {
    const pipeline = subject.pipelineStanding;
    return mapDeterminable(subject.transcriptFile, (stat) => {
      /* Order puts `resumable` first, so an absent transcript has already
         refused; saying it again here keeps the clause true on its own terms
         rather than relying on the clause before it. */
      if (stat === null) return "the transcript is not present on disk";
      if (pipeline?.determined && pipeline.value === "held") return "the pipeline still owns work on this host";
      if (qualifiesForPipelineWaiver(pipeline)) return null;
      if (options.preservePipelineWaiver) return "the pipeline no longer releases this host for prompt retirement";
      /* The revoked-seat waiver (#1245). Recency is evidence that a host is
         doing something, and this is the one host whose doing something is the
         problem: rotation ends its authority and nothing else, so it kept
         ticking, kept writing, and kept clearing this threshold's floor by the
         activity that disqualified it. The waiver is narrow on purpose — it is
         read off a determined revocation and nothing weaker, and every clause
         that protects work in flight still had to pass to get here. */
      if (seatWasRevoked(subject)) return null;
      const idleMs = options.now - stat.mtimeMs;
      return idleMs < options.idleMs
        ? `the transcript was written ${Math.max(0, Math.round(idleMs / 1_000))}s ago`
        : null;
    });
  },

  "process-identity": (subject) => {
    const recordedStart = recordedStartIdentity(subject);
    if (!recordedStart.determined) return recordedStart;
    const recordedBoot = recordedBootEpoch(subject);
    if (!recordedBoot.determined) return recordedBoot;
    if (subject.scope && subject.observedProcessDead && subject.observedBootEpoch.determined
      && subject.scope.bootEpoch === subject.observedBootEpoch.value) return PASSES;
    if (!subject.observedStartIdentity.determined) return subject.observedStartIdentity;
    if (!subject.observedBootEpoch.determined) return subject.observedBootEpoch;
    const observedStartIdentity = subject.observedStartIdentity.value;
    const observedBootEpoch = subject.observedBootEpoch.value;
    const probe: ProcessIdentityProbe = {
      pidAlive: () => true,
      processIdentity: () => observedStartIdentity,
      bootEpoch: () => observedBootEpoch,
    };
    return processIdentityStatus(subject.process, probe) === "alive"
      ? PASSES
      : refuses(`pid ${subject.process.pid} is no longer the recorded host`);
  },
};

/**
 * The conjunction, and the one place an undetermined input becomes a decision.
 *
 * Clause order is check order, and the first refusal is the reported one, so a
 * subject that fails several still names a single cause the operator can act
 * on. A clause that could not establish its input refuses exactly like one that
 * established a blocking answer, and says which of the two it was: an
 * unestablished fact is not an idle one, and no clause gets to decide that for
 * itself.
 */
export function structuredHostRetirementVerdict(
  subject: StructuredHostRetirementSubject,
  options: RetirementVerdictOptions,
): StructuredHostRetirementVerdict {
  const passed: StructuredHostRetirementClause[] = [];
  for (const clause of STRUCTURED_HOST_RETIREMENT_CLAUSES) {
    const answer = CLAUSE_CHECKS[clause](subject, options);
    if (!answer.determined) return { retire: false, passed, clause, reason: answer.why, undetermined: true };
    if (answer.value !== null) return { retire: false, passed, clause, reason: answer.value };
    passed.push(clause);
  }
  /* Re-resolved rather than carried out of the loop: the same reader the
     `process-identity` clause used, so the identity the kill is fenced to is
     the identity the clause passed on. */
  const startIdentity = recordedStartIdentity(subject);
  if (!startIdentity.determined) {
    return { retire: false, clause: "process-identity", reason: startIdentity.why, undetermined: true };
  }
  return { retire: true, passed, startIdentity: startIdentity.value };
}

/** A flush settled as impossible because its owner died (`events-flushed`). */
export interface StructuredHostUnflushedEvents {
  /** The cursor the dead owner last persisted. */
  cursor: number;
  /** The ledger's durable tail when the host was retired. */
  tail: number;
  ownerPid: number;
  reason: string;
}
