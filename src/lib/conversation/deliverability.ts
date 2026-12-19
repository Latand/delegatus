import { processIdentityStatus } from "@/lib/processIdentity";
import {
  compareDeliveryAdmission,
  conversationIdsResolvingTo,
  resumeSetupCustody,
  pendingResumeSetupReason,
  structuredClaimIdentity,
  structuredResumeClaimRefusal,
  structuredTerminationRetiredByBoot,
  structuredTerminationUnverified,
  readOnlyConversationLookupFromSnapshot,
  resolveConversationAlias,
  type AgentHostStatus,
  type RegistryFile,
} from "@/lib/agent/registry";
import { orchestratorRecipientRefusalAsync } from "@/lib/orchestrator/seats";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { livenessProbe, receiptProcessEvidence } from "@/lib/agent/accountLiveness";
import { registryHostEvidence } from "@/lib/lifecycle/owners";
import { ORPHANED_HOST_REASON, structuredHostOrphaned } from "@/lib/runtime/orphanedHost";
import { registryOpenDeliveryKeys } from "@/lib/agent/sqliteRegistryStore";

const OPEN_RECEIPTS = new Set(["starting", "pane-bound", "host-verified", "prompt-delivered", "path-pending"]);

function hasLiveReceiptCustody(snapshot: RegistryFile, conversationId: string, transcriptPath: string): boolean {
  const probe = livenessProbe();
  const canonicalId = resolveConversationAlias(snapshot, conversationId as `conversation_${string}`);
  return Object.values(snapshot.receipts ?? {}).some(receipt =>
    OPEN_RECEIPTS.has(receipt.state)
      && (resolveConversationAlias(snapshot, receipt.conversationId) === canonicalId
        || receipt.artifactPath === transcriptPath)
      && receiptProcessEvidence(receipt, probe)?.state === "alive");
}

export type ConversationDeliverabilityCondition =
  | "deliverable"
  | "synchronizing"
  | "reclaimed"
  /** The engine still runs, but the process recorded as its owner is gone,
      so nothing can reach it. Delivery requires recovery, as for reclaimed. */
  | "orphaned"
  | "superseded"
  | "unknown";

/** What the delivery queue holds for the conversation, from the same durable
    record. A host can be deliverable while accepted sends still wait: a send
    left assigned and never claimed holds every later send's claim. */
export interface ConversationDeliveryQueue {
  /** Accepted sends not yet settled. */
  open: number;
  /** Of those, assigned and waiting for a delivery attempt to claim them. */
  awaitingClaim: number;
  /** The earliest assigned send; later sends are claimed only after it. */
  headOperationId: string | null;
  /** When that send was accepted. */
  headAcceptedAt: string | null;
}

interface ConversationDeliverabilityRecord {
  conversationId: string | null;
  transcriptPath: string | null;
  transport: "structured" | null;
  hostStatus: AgentHostStatus | null;
  pendingAction: "spawn" | "resume" | "handoff" | null;
  processRecorded: boolean;
  reason: string;
  successorConversationId?: string;
  /** Present when the conversation has accepted sends that are not settled. */
  queue?: ConversationDeliveryQueue;
}

export type ConversationDeliverability = ConversationDeliverabilityRecord & (
  | { deliverable: true; condition: "deliverable"; resumeRequired: false }
  | { deliverable: false; condition: "reclaimed" | "orphaned"; resumeRequired: true }
  | {
      deliverable: false;
      condition: Exclude<ConversationDeliverabilityCondition, "deliverable" | "reclaimed" | "orphaned">;
      resumeRequired: false;
    }
);

export interface ConversationDeliverabilityTarget {
  conversationId?: string | null;
  transcriptPath?: string | null;
}

/** The host's deliverability together with what its delivery queue holds,
    read from the same snapshot, for a caller deciding whether to send again. */
export async function conversationDeliverabilityWithQueue(
  snapshot: RegistryFile,
  target: ConversationDeliverabilityTarget,
): Promise<ConversationDeliverability> {
  const result = await conversationDeliverabilityFromRecord(snapshot, target);
  if (!result.conversationId) return result;
  const queue = conversationDeliveryQueue(snapshot, result.conversationId);
  if (!queue) return result;
  const waiting = queue.awaitingClaim > 0 && queue.headAcceptedAt
    ? `; ${queue.awaitingClaim} accepted send(s) wait for a claim behind ${queue.headOperationId}, accepted at ${queue.headAcceptedAt}`
    : "";
  return { ...result, reason: `${result.reason}${waiting}`, queue };
}

const QUEUE_PAGE = 256;

/** Open admissions across the conversation's aliases. Bounded to one page per
    identity; a count at the bound means at least that many. */
export function conversationDeliveryQueue(snapshot: RegistryFile, conversationId: string): ConversationDeliveryQueue | null {
  const identities = conversationIdsResolvingTo(snapshot, conversationId as `conversation_${string}`);
  const rows = [...new Set(identities.flatMap(identity =>
    registryOpenDeliveryKeys(snapshot, identity, ["held", "assigned", "delivery-uncertain"], "", QUEUE_PAGE)))]
    .map(key => snapshot.heldDeliveries[key])
    .filter((row): row is NonNullable<typeof row> => Boolean(row));
  if (!rows.length) return null;
  const assigned = rows.filter(row => row.state === "assigned").sort(compareDeliveryAdmission);
  const head = assigned[0] ?? null;
  return {
    open: rows.length,
    awaitingClaim: assigned.length,
    headOperationId: head?.command.operationId ?? null,
    headAcceptedAt: head?.createdAt ?? null,
  };
}

/**
 * Current delivery readiness from the durable registry and seat designation. The result never
 * reuses a resume response or a runtime snapshot, so an accepted resume stays
 * `synchronizing` until its current generation records a claimed process.
 */
export async function conversationDeliverabilityFromRecord(
  snapshot: RegistryFile,
  target: ConversationDeliverabilityTarget,
): Promise<ConversationDeliverability> {
  const lookup = readOnlyConversationLookupFromSnapshot(snapshot);
  const requestedId = target.conversationId?.trim() ?? "";
  const requestedPath = target.transcriptPath?.trim() ?? "";
  const conversation = requestedId
    ? lookup.conversation(requestedId as `conversation_${string}`)
    : lookup.conversationForPath(requestedPath);
  const generation = conversation?.generations.at(-1);
  if (!conversation || !generation) {
    return {
      conversationId: null,
      transcriptPath: requestedPath || null,
      deliverable: false,
      condition: "unknown",
      resumeRequired: false,
      transport: null,
      hostStatus: null,
      pendingAction: null,
      processRecorded: false,
      reason: "the durable registry has no current generation for this conversation",
    };
  }
  const recipientIds = conversationIdsResolvingTo(snapshot, conversation.id as `conversation_${string}`);
  const seatRefusal = await orchestratorRecipientRefusalAsync(recipientIds,
    id => resolveConversationAlias(snapshot, id as `conversation_${string}`));
  if (seatRefusal) return {
    conversationId: conversation.id, transcriptPath: generation.path, deliverable: false,
    condition: seatRefusal.status === 409 ? "superseded" : "unknown", resumeRequired: false,
    transport: null, hostStatus: null, pendingAction: null, processRecorded: false,
    reason: seatRefusal.error,
    ...(seatRefusal.successorConversationId ? { successorConversationId: seatRefusal.successorConversationId } : {}),
  };
  if (conversation.supersededBy) {
    return {
      conversationId: conversation.id,
      transcriptPath: generation.path,
      deliverable: false,
      condition: "superseded",
      resumeRequired: false,
      transport: null,
      hostStatus: null,
      pendingAction: null,
      processRecorded: false,
      reason: "the conversation was superseded by a successor",
    };
  }

  const entry = snapshot.entries[sessionKeyId({
    engine: conversation.engine,
    sessionId: generation.id,
  })];
  if (!entry) {
    return {
      conversationId: conversation.id,
      transcriptPath: generation.path,
      deliverable: false,
      condition: "reclaimed",
      resumeRequired: true,
      transport: null,
      hostStatus: null,
      pendingAction: null,
      processRecorded: false,
      reason: "the current generation has no recorded host and requires a resume before delivery",
    };
  }

  const processRecorded = entry.structuredHost?.process !== null
    && entry.structuredHost?.process !== undefined;
  const transport: ConversationDeliverability["transport"] = entry.structuredHost ? "structured" : null;
  const base = {
    conversationId: conversation.id,
    transcriptPath: generation.path,
    transport,
    hostStatus: entry.status,
    pendingAction: entry.pendingAction,
    processRecorded,
  };

  const host = processRecorded ? registryHostEvidence(entry, livenessProbe()) : null;
  if (structuredTerminationUnverified(entry)) {
    return { ...base, deliverable: false, condition: "synchronizing", resumeRequired: false,
      reason: structuredResumeClaimRefusal("termination-unverified", entry) };
  }
  if (entry.structuredTerminationSurvivors?.length && !structuredTerminationRetiredByBoot(entry)) {
    return { ...base, deliverable: false, condition: "synchronizing", resumeRequired: false,
      reason: structuredResumeClaimRefusal("termination-survivors", entry) };
  }
  const native = entry.structuredHost?.process;
  const terminal = entry.status === "dead" || entry.status === "unhosted";
  const nativeStatus = native ? processIdentityStatus(native) : null;
  const nativeGone = nativeStatus === null || nativeStatus === "dead";
  if (nativeGone || terminal) {
    const setup = nativeGone ? resumeSetupCustody(snapshot, entry, conversation) : undefined;
    if (setup?.state === "pending") return { ...base, deliverable: false, condition: "synchronizing", resumeRequired: false,
      reason: pendingResumeSetupReason(setup.receipt) };
    if (setup?.state === "releasable" && entry.pendingAction === "resume") {
      return { ...base, deliverable: false, condition: "reclaimed", resumeRequired: true,
        reason: "The previous resume finished cleanup. Send a message to resume the conversation." };
    }
    const owner = entry.claimOwner && structuredClaimIdentity(entry.claimOwner);
    if (!setup && entry.claimOwner && (!owner || processIdentityStatus(owner) !== "dead")) {
      return { ...base, deliverable: false, condition: "synchronizing", resumeRequired: false,
        reason: structuredResumeClaimRefusal("writer-owned", entry) };
    }
  }
  if (nativeStatus === "dead" || (nativeStatus !== "unverified" && host?.state === "gone")) {
    if (transport === "structured" && hasLiveReceiptCustody(snapshot, conversation.id, generation.path)) {
      return {
        ...base, deliverable: false, condition: "synchronizing", resumeRequired: false,
        reason: "a live launch receipt is establishing host ownership",
      };
    }
    return {
      ...base, deliverable: false, condition: "reclaimed", resumeRequired: true,
      reason: "the recorded structured host and its owners are gone; delivery requires a resume",
    };
  }
  if (entry.pendingAction !== null || entry.status === "starting" || entry.status === "handoff") {
    return {
      ...base,
      deliverable: false,
      condition: "synchronizing",
      resumeRequired: false,
      reason: "Host ownership is synchronizing. Wait for publication to finish, then retry.",
    };
  }
  if (terminal) {
    return {
      ...base,
      deliverable: false,
      condition: "reclaimed",
      resumeRequired: true,
      reason: "the durable host record says that no deliverable host remains",
    };
  }
  /* A live engine whose recorded owner process is gone is reachable by no
     one: its stdio belonged to that owner. It answers
     orphaned, and a send to it goes through recovery. */
  if (transport === "structured" && structuredHostOrphaned(entry)) {
    return { ...base, deliverable: false, condition: "orphaned", resumeRequired: true, reason: ORPHANED_HOST_REASON };
  }
  if (nativeStatus === "alive"
    && host?.state === "alive" && host.pid === entry.structuredHost?.process?.pid
    && entry.claimOwner !== null) {
    return {
      ...base,
      deliverable: true,
      condition: "deliverable",
      resumeRequired: false,
      reason: "the durable record names a claimed structured host process",
    };
  }
  if (!processRecorded) {
    return {
      ...base,
      deliverable: false,
      condition: "reclaimed",
      resumeRequired: true,
      reason: "the durable record shows that the conversation host was reclaimed",
    };
  }
  return {
    ...base,
    deliverable: false,
    condition: "synchronizing",
    resumeRequired: false,
    reason: "the durable record has no publish-ready host ownership yet",
  };
}

/** Whether delivery starts recovery: the host was reclaimed, or it still runs
    with nobody owning it. */
export function deliverabilityRequiresRecovery(condition: ConversationDeliverabilityCondition): boolean {
  return condition === "reclaimed" || condition === "orphaned";
}

export function deliverabilityFailureMessage(
  deliverability: Pick<ConversationDeliverability, "condition">,
): string {
  if (deliverability.condition === "reclaimed") {
    return "conversation host was reclaimed; automatic resume did not establish a deliverable host";
  }
  if (deliverability.condition === "orphaned") {
    return "conversation host is orphaned: its recorded owner process is gone; recovery did not establish a deliverable host";
  }
  if (deliverability.condition === "synchronizing") {
    return "conversation host ownership is synchronizing; no deliverable process is recorded yet";
  }
  if (deliverability.condition === "superseded") {
    return "conversation was superseded by a successor";
  }
  return "conversation deliverability is unavailable from the durable record";
}
