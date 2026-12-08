import { randomUUID } from "node:crypto";
import { captureProcessIdentity, sameRecordedProcessIdentity } from "@/lib/processIdentity";
import type { RuntimeHostClient } from "./client";
import { runtimeIdleKillMatches, type RuntimeOperationResult, type RuntimeReceiptStatus, type RuntimeRetirementClaim, type RuntimeSession } from "./contracts";
import type { SessionKey } from "@/lib/agent/sessionKey";

export const TERMINAL_SPAWN_RECEIPTS = new Set(["completed", "failed", "conflicted"]);
export const OPEN_SPAWN_RECEIPTS = ["starting", "path-pending", "pane-bound", "host-verified", "prompt-delivered"];
export const OPEN_RETIREMENT_DELIVERIES = ["held", "assigned", "delivery-uncertain"];

export type RetirementOperationRead = Pick<RuntimeHostClient, "operationStatus">["operationStatus"];
type JournalStatus = RuntimeReceiptStatus | "absent";
export type RetirementJournalEvidence =
  | { settled: true; operation: JournalStatus; firstMessage: JournalStatus }
  | { settled: false; reason: string };

// Uncertain delivery and retry/redirect chains retain custody. A settled
// receipt proves delivery settlement, while the retirement predicate
// independently checks that the turn and every other obligation have ended.
const SETTLED = new Set<RuntimeReceiptStatus>(["delivered", "applied", "rejected", "failed",
  "turn-started", "steered", "interrupted", "answered"]);

export function idleRetirementSession(session: RuntimeSession, conversationId: string, key: SessionKey, artifactPath: string): boolean {
  const idle = session.host === "hosted" && session.turn === "idle";
  const released = (session.host === "dead" || session.host === "unhosted")
    && session.turn === "unknown" && session.writerClaim === null;
  return session.conversationId === conversationId && session.sessionKey.engine === key.engine
    && session.sessionKey.sessionId === key.sessionId && session.artifactPath === artifactPath
    && (idle || released) && session.activeTurnId === null && session.attentionIds.length === 0
    && session.retirementBlocked === false && session.nativeTurnClaims?.length === 0 && !session.pendingReconfigure;
}

export type IdleRetirementJournal = Pick<RuntimeHostClient, "readSession" | "reserveIdleRetirement" | "operationStatus" | "transitionOperation">;
type Reservation = { operationId: string; claim: RuntimeRetirementClaim; admissionDeadline: number };
type ReservationOutcome = "delivered" | "failed" | "uncertain";
type PendingReservation = { reservation: Reservation; outcome?: ReservationOutcome };
// Serialization also bounds unresolved settlement to one reservation per Viewer.
let pendingReservation: PendingReservation | undefined;

function ownsReservation(reservation: Reservation, result: RuntimeOperationResult | null): boolean {
  const owner = result?.receipt.retirementClaim;
  return result?.operationId === reservation.operationId && result.receipt.status === "delivering"
    && owner?.executorId === reservation.claim.executorId && sameRecordedProcessIdentity(owner.process, reservation.claim.process);
}

async function settleReservation(journal: IdleRetirementJournal, reservation: Reservation, outcome: ReservationOutcome) {
  try {
    const result = await journal.operationStatus(reservation.operationId, { timeoutMs: 500 });
    if (!result) return Date.now() >= reservation.admissionDeadline;
    if (!ownsReservation(reservation, result)) return true;
    const settled = await journal.transitionOperation(reservation.operationId, outcome, {},
      { retirementClaim: reservation.claim, fromStatuses: ["delivering"] });
    return settled.receipt.status === outcome;
  } catch { return false; }
}

export async function retryCuratorRetirementSettlement(journal: IdleRetirementJournal | null) {
  const previous = pendingReservation;
  if (journal && previous?.outcome && await settleReservation(journal, previous.reservation, previous.outcome)
    && pendingReservation === previous) pendingReservation = undefined;
}

export async function reserveCuratorRetirement(journal: IdleRetirementJournal | null, target: {
  conversationId: string; key: SessionKey; artifactPath: string; writerClaim: string | null; writerAbsent: boolean;
}, current: () => boolean) {
  if (!journal?.readSession || !journal.reserveIdleRetirement || pendingReservation) return null;
  const { conversationId, key, artifactPath } = target;
  const read = () => journal.readSession!({ conversationId, artifactPath }, { timeoutMs: 500 });
  const session = await read().catch(() => null);
  if (pendingReservation || !current() || !session || !idleRetirementSession(session, conversationId, key, artifactPath)) return null;
  const released = session.host !== "hosted";
  if (released ? !target.writerAbsent : !session.writerClaim || session.writerClaim !== target.writerClaim) return null;
  const process = captureProcessIdentity(globalThis.process.pid);
  if (!process.startIdentity || !process.bootEpoch) return null;
  const operationId = `curator-retirement-${randomUUID()}`;
  const fence = { revision: session.revision, writerClaim: released ? "released-session" : session.writerClaim!,
    ...(released ? { releasedSession: true as const } : {}) };
  const claim = { executorId: operationId, process };
  const reservation = { operationId, claim, admissionDeadline: Date.now() + 2_000 };
  const pending: PendingReservation = { reservation };
  pendingReservation = pending;
  const finish = async (outcome: ReservationOutcome) => {
    pending.outcome = outcome;
    const settled = await settleReservation(journal, reservation, outcome);
    if (settled && pendingReservation === pending) pendingReservation = undefined;
  };
  try {
    const result = await journal.reserveIdleRetirement({ kind: "kill", operationId, idempotencyKey: operationId,
      conversationId, sessionKey: key, onlyIfIdle: fence }, claim, reservation.admissionDeadline);
    if (ownsReservation(reservation, result)) return {
      async current(effectStarted: boolean) {
        const latest = await journal.operationStatus(operationId, { timeoutMs: 500 }).catch(() => null);
        if (!ownsReservation(reservation, latest)) return false;
        if (effectStarted) return true;
        const live = await read().catch(() => null);
        return !!live && idleRetirementSession(live, conversationId, key, artifactPath) && runtimeIdleKillMatches(live, key, fence);
      },
      finish,
    };
  } catch { /* Read the durable result before releasing a possibly accepted claim. */ }
  await finish("failed");
  return null;
}

export async function retirementJournalEvidence(
  read: RetirementOperationRead,
  operationId: string,
  conversationId: string,
  stillCurrent: () => boolean,
): Promise<RetirementJournalEvidence> {
  const inspect = async (id: string, firstMessage: boolean): Promise<{ status: JournalStatus } | { reason: string }> => {
    if (!stillCurrent()) return { reason: "operation custody changed" };
    const result = await read(id, { timeoutMs: 500, currentRetryLeaf: true });
    if (!stillCurrent()) return { reason: "operation custody changed" };
    if (result === null) return { status: "absent" };
    const { receipt } = result;
    if (result.operationId !== id || receipt.operationId !== id || receipt.conversationId !== conversationId
      || receipt.redirectedTo || (firstMessage ? receipt.kind !== "send" : !["spawn", "reconfigure"].includes(receipt.kind))) {
      return { reason: "operation identity or retry custody is unresolved" };
    }
    if (!SETTLED.has(receipt.status)) return { reason: `operation ${receipt.kind} journal status is ${receipt.status}` };
    return { status: receipt.status };
  };
  try {
    const operation = await inspect(operationId, false);
    if ("reason" in operation) return { settled: false, reason: operation.reason };
    const firstMessage = await inspect(`spawn_message_${operationId}`, true);
    if ("reason" in firstMessage) return { settled: false, reason: firstMessage.reason };
    return { settled: true, operation: operation.status, firstMessage: firstMessage.status };
  } catch {
    return { settled: false, reason: "journal work or custody could not be verified" };
  }
}
