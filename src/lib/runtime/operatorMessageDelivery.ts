import type { HeldDelivery, ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { MIGRATION_DELIVERY_CANCELLATION_PREFIX } from "@/lib/accounts/migration/intentLiveness";
import { type AgentRegistry, type DeliveryOperationOwner, resolveConversationAlias } from "@/lib/agent/registry";
import { seatChannelRecord, seatRedirectKey, seatRedirectNote } from "@/lib/orchestrator/seatChannel";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { readDeliveryProgress, type DeliveryProgressRecord } from "./deliveryProgress";
import { sameMessageOrigin } from "./messageOrigin";
import { operatorArrivals, type Recipient } from "./operatorMessageArrival";
import { withOperatorJournal } from "./operatorMessageJournal";
import type { ArrivalProof, OperatorMessage, OperatorMessageReference, OperatorMessageState } from "./operatorMessageState";
import { deliveredProgressReceipt, lookupOriginalSend, SEND_DISCARDED_REASON, sendSettlementDue } from "./sendSettlement";
import { structuredContentDigest } from "./structuredContent";

interface Attempt {
  id: string;
  owner?: DeliveryOperationOwner;
  held?: HeldDelivery;
  target?: Recipient;
  redirected?: true;
  conversationId: string;
}

interface Submission {
  attempts: Attempt[];
  incomplete: boolean;
}

const unknown = { state: "unknown" } as const;

export function operationConversation(registry: AgentRegistry, id: string): string | undefined {
  if (!id || Object.hasOwn(Object.prototype, id)) return undefined;
  const snapshot = registry.deliverySnapshotForOperation(id, { recipientEvidence: true });
  const owner = snapshot.deliveryOperationOwners[id];
  const held = Object.values(snapshot.heldDeliveries).find(d => d.command.operationId === id);
  const conversation = owner?.conversationId ?? held?.conversationId;
  return conversation && resolveConversationAlias(snapshot, conversation);
}

/** The words an operation was admitted with, in full. The runtime journal
 * keeps only a bounded summary of them on its receipts. Null when the registry
 * no longer holds them (a discarded send gives its words up). */
export function operationText(registry: AgentRegistry, id: string): string | null {
  if (!id || Object.hasOwn(Object.prototype, id)) return null;
  const snapshot = registry.deliverySnapshotForOperation(id, { recipientEvidence: true });
  const held = Object.values(snapshot.heldDeliveries).find(d => d.command.operationId === id);
  return (snapshot.deliveryOperationOwners[id]?.evidenceText ?? held?.text) || null;
}

function submission(registry: AgentRegistry, ref: OperatorMessageReference): Submission | null {
  const byId = ref.operationId ? registry.deliverySnapshotForOperation(ref.operationId, { recipientEvidence: true }) : null;
  const source = byId && ref.operationId ? byId.deliveryOperationOwners[ref.operationId]
    ?? Object.values(byId.heldDeliveries).find(d => d.command.operationId === ref.operationId) : undefined;
  if (byId && !source) {
    // Older builds dropped both rows. Only an exact operation in the
    // requested conversation can fill this gap. Never bypass a conflicting
    // key, a redirect or the normal authorization and second read below.
    if (!ref.operationId || !ref.submissionId || !ref.conversationId?.startsWith("conversation_")
      || seatChannelRecord(ref.operationId)) return null;
    const file = registry.deliverySnapshotForMessageKey(ref.conversationId, ref.submissionId);
    if (!file.conversations[ref.conversationId] || Object.keys(file.deliveryOperationOwners).length
      || Object.keys(file.heldDeliveries).length) return null;
    return { attempts: [{ id: ref.operationId, conversationId: ref.conversationId }], incomplete: true };
  }
  if (source && ref.submissionId && source.clientMessageId !== ref.submissionId) return null;
  const conversationId = source?.conversationId ?? ref.conversationId;
  const clientMessageId = source?.clientMessageId ?? ref.submissionId;
  if (!conversationId || !conversationId.startsWith("conversation_")) return null;
  const file = clientMessageId ? registry.deliverySnapshotForMessageKey(conversationId, clientMessageId) : byId;
  if (!file) return null;
  const canonical = (id: string) => resolveConversationAlias(file, id as ViewerConversationId);
  const recipient = canonical(conversationId);
  if (ref.conversationId && canonical(ref.conversationId) !== recipient) return null;
  const conversation = file.conversations[recipient];
  if (!conversation) return null;
  const lookup = clientMessageId ? lookupOriginalSend(file, { conversationId, clientMessageId }) : null;
  if (lookup && lookup.kind !== "found") return null;
  const root = lookup?.operationId ?? ref.operationId;
  if (!root || Object.hasOwn(Object.prototype, root)) return null;
  const original = file.deliveryOperationOwners[root];
  const reservation = original ? file.heldDeliveries[original.deliveryId]
    : Object.values(file.heldDeliveries).find(d => d.command.operationId === root);
  const command = original?.command ?? reservation?.command;
  if (command?.origin?.kind !== "operator" || command.operationId !== root
    || !["send", "inject", "steer"].includes(command.kind)) return null;
  if (reservation && (reservation.command.operationId !== root || reservation.command.kind !== command.kind
    || reservation.command.turnId !== command.turnId || reservation.command.policy !== command.policy
    || !sameMessageOrigin(reservation.command.origin, command.origin) || canonical(reservation.conversationId) !== recipient
    || original && (reservation.requestDigest !== original.requestDigest || reservation.contentDigest !== original.contentDigest
      || reservation.runtimeConversationId !== original.runtimeConversationId
      || (reservation.generationId && original.targetGenerationId && reservation.generationId !== original.targetGenerationId)))) return null;

  const attempts: Attempt[] = [];
  let incomplete = !clientMessageId || Object.values(file.deliveryEvidenceCompactions).some(record =>
    Date.parse(record.lastAt) >= Date.parse(original?.createdAt ?? reservation!.createdAt));
  let id: string | undefined = root;
  if (!original && reservation) {
    attempts.push({ id, conversationId: recipient, held: reservation });
    id = undefined;
  }
  const owners = Object.values(file.deliveryOperationOwners);
  while (id && original) {
    const owner: DeliveryOperationOwner = file.deliveryOperationOwners[id]!;
    if (attempts.length >= 32 || !owner || owner.command.operationId !== id || canonical(owner.conversationId) !== recipient
      || owner.runtimeConversationId !== original.runtimeConversationId || owner.clientMessageId !== original.clientMessageId
      || owner.deliveryId !== original.deliveryId || owner.requestDigest !== original.requestDigest
      || owner.contentDigest !== original.contentDigest || !sameMessageOrigin(owner.command.origin, command.origin)
      || owner.command.kind !== command.kind || owner.command.policy !== command.policy || owner.command.turnId !== command.turnId
      || owner.terminalReason === SEND_DISCARDED_REASON || owner.terminalReason?.startsWith(MIGRATION_DELIVERY_CANCELLATION_PREFIX)) return null;
    const held = id === root ? reservation : undefined;
    const session = owner.targetGenerationId ?? held?.generationId;
    const generation = conversation.generations.find(g => g.id === session);
    const target = generation && (owner.contentDigest || owner.directAdmission)
      ? { engine: conversation.engine, session: generation.id, path: generation.path } : undefined;
    attempts.push({ id, owner, held, target, conversationId: recipient });
    const children: DeliveryOperationOwner[] = owners.filter(candidate => candidate.retryOfOperationId === id);
    if (children.length > 1) return null;
    id = children[0]?.command.operationId;
  }
  if (attempts.length !== owners.length + Number(!original) || ref.operationId && !attempts.some(a => a.id === ref.operationId)) return null;
  // A redirected submission has a new key and a new payload including a
  // timestamped note. Verify the link and its exact transformation separately.
  const link = seatChannelRecord(root);
  if (link?.class === "channel") {
    incomplete = true;
    if (original && link.outcome === "redirected" && link.fromOperationId === root && link.fromConversationId === conversationId
      && link.clientMessageId === clientMessageId && link.toOperationId && link.toConversationId && typeof original.evidenceText === "string") {
      const next = registry.deliverySnapshotForOperation(link.toOperationId, { recipientEvidence: true });
      const owner = next.deliveryOperationOwners[link.toOperationId];
      // The channel drops its payload after admission. The reservation keeps
      // the ordered image refs even when its text is cleared. Either end can
      // supply them because both independent digests must match.
      const images = reservation?.runtimeImages ?? (owner && next.heldDeliveries[owner.deliveryId]?.runtimeImages) ?? [];
      const text = seatRedirectNote(link.sentAt ?? link.at, link.revokedAt) + "\n" + original.evidenceText;
      const to = next.conversations[link.toConversationId];
      const generation = to?.generations.find(g => g.id === owner?.targetGenerationId);
      if (owner && generation && owner.conversationId === link.toConversationId && owner.command.operationId === link.toOperationId
        && owner.clientMessageId === seatRedirectKey(root) && owner.command.kind === "send" && !owner.retryOfOperationId
        && sameMessageOrigin(owner.command.origin, command.origin) && owner.evidenceText === text
        && (original.evidenceText || images.length)
        && original.contentDigest === structuredContentDigest({ text: original.evidenceText, images })
        && owner.contentDigest === structuredContentDigest({ text, images }) && !owner.terminalReason?.startsWith(MIGRATION_DELIVERY_CANCELLATION_PREFIX)
        && owner.terminalReason !== SEND_DISCARDED_REASON) attempts.push({ id: link.toOperationId, owner, redirected: true, conversationId: to!.id,
          target: { engine: to!.engine, path: generation.path, session: generation.id } });
    }
  }
  return { attempts, incomplete };
}

function openAttempt(registry: AgentRegistry, attempt: Attempt, progress?: DeliveryProgressRecord, status?: "delivering"): OperatorMessageState {
  const { owner, held, id } = attempt;
  if (owner?.terminalState || held?.state === "delivered" || held?.state === "failed"
    || !held && !owner?.retryOfOperationId && !owner?.directAdmission
    || sendSettlementDue(id, { registry }, status)) return unknown;
  const source = owner ?? held!;
  if (progress?.operationId === id && progress.conversationId === source.runtimeConversationId
    && progress.originalKey === source.clientMessageId && progress.kind === source.command.kind
    && Date.parse(progress.updatedAt) >= Date.parse(source.createdAt)) {
    if (progress.terminal) return unknown;
    if (progress.waitReason === "awaiting-orchestrator") return { state: "accepted", wait: progress.waitReason };
    if (progress.waitReason === "recovering-host") return { state: "accepted", wait: "recovering-host" };
    if (progress.waitReason === "awaiting-turn" && !progress.stalledSince
      && !progress.wakeLostAt && Date.parse(progress.updatedAt) <= Date.now()
      && (progress.nextWakeAt ? Date.parse(progress.nextWakeAt) > Date.now()
        : Date.now() - Date.parse(progress.updatedAt) <= 4_000)
      && (!progress.deadlineAt || Date.parse(progress.deadlineAt) > Date.now()))
      return { state: "accepted", wait: "awaiting-turn" };
  }
  return { state: "accepted" };
}

/** Read the primary receipt twice around asynchronous recipient IO. A change
 * invalidates the answer, including a retry admitted under the original key. */
export async function operatorMessageDelivery(registry: AgentRegistry, refs: OperatorMessageReference[],
  options: { authorize?: (id: string) => Promise<boolean>; poll?: boolean; arrivals?: typeof operatorArrivals;
    expectedRedirect?: { operationId: string; conversationId: string } } = {}): Promise<OperatorMessage[]> {
  const page = refs.slice(0, 64);
  const answers: OperatorMessage[] = page.map(ref => ({ ...ref, ...unknown }));
  if (!page.length) return answers;
  const signal = AbortSignal.timeout(2400);
  const deadline = new Promise<OperatorMessage[]>(resolve => {
    signal.addEventListener("abort", () => resolve(answers), { once: true });
  });
  try {
    return await Promise.race([deadline, withViewerOperation("runtime.delivery-list", collect)]);
  } catch { return answers; }

  async function collect(): Promise<OperatorMessage[]> {
    const read = (ref: OperatorMessageReference) => {
      try {
        const result = submission(registry, ref);
        const expected = options.expectedRedirect;
        if (expected && !result?.attempts.some(a => a.redirected && a.id === expected.operationId
          && a.conversationId === expected.conversationId)) return null;
        return result;
      } catch { return null; }
    };
    await registry.prepareRecoveryIndexes(signal);
    signal.throwIfAborted();
    const before = page.map(read);
    const attempts = before.flatMap(s => s?.attempts ?? []);
    if (!attempts.length) return answers;
    const recipients = new Set(attempts.map(a => a.conversationId));
    if (options.authorize) for (const id of recipients) if (!await options.authorize(id)) return answers;
    signal.throwIfAborted();
    const groups = new Map<string, { target: Recipient; owners: DeliveryOperationOwner[] }>();
    for (const { owner, target } of attempts) {
      // A background poll observes only the keyed receipt. The client
      // verifies the recipient once when the admission closes.
      if (options.poll || !target || !owner || owner.directAdmission) continue;
      const key = JSON.stringify(target);
      const group = groups.get(key) ?? { target, owners: [] as DeliveryOperationOwner[] };
      group.owners.push(owner);
      groups.set(key, group);
    }
    const arrivals = new Map<string, ArrivalProof>();
    for (const { target, owners } of groups.values()) {
      if (signal.aborted) break;
      const proofs = await (options.arrivals ?? operatorArrivals)(target, owners, signal);
      for (const [id, proof] of proofs) arrivals.set(id, proof);
    }
    if (options.authorize) for (const id of recipients) if (!await options.authorize(id)) return answers;
    if (signal.aborted) return answers;
    const progress = readDeliveryProgress(attempts.map(a => a.id));
    return withOperatorJournal(registry.filename, (facts, journalDb) => {
      const resultPage = [...answers];
      for (const [index, prior] of before.entries()) {
        if (!prior || JSON.stringify(prior) !== JSON.stringify(read(page[index]!))) continue;
        const outcomes = prior.attempts.map((attempt): OperatorMessageState | null => {
          const { id, owner, held, target } = attempt;
          const journal = owner && target ? facts(owner, held) : {};
          const proof = journal.nativeArrival === undefined ? arrivals.get(id)
            : journal.nativeArrival ? "codex-queue" : undefined;
          if (journal.conflict || (journal.refusal && proof)) return null;
          const redirect = attempt.redirected ? { redirected: true as const } : {};
          if (proof) return { state: "confirmed", proof, ...redirect };
          const source = owner ?? held;
          const arrival = deliveredProgressReceipt(id, progress.get(id), journalDb);
          if (arrival && arrival.conversationId === attempt.conversationId
            && arrival.clientMessageId === (source?.clientMessageId ?? page[index]!.submissionId)
            && (!source || (source.runtimeConversationId === arrival.conversationId && source.command.kind === arrival.kind
              && (owner?.terminalState ?? held?.state) === "delivered" && !owner?.directAdmission
              && Date.parse(arrival.settledAt!) >= Date.parse(source.createdAt)))) {
            return journal.refusal || journal.nativeArrival === false ? unknown : { state: "confirmed", proof: "delivery-progress", ...redirect };
          }
          if (!source) return unknown;
          if (journal.refusal && options.poll) return unknown;
          if (journal.refusal) return { state: "lost", proof: journal.refusal };
          return journal.closed ? unknown : openAttempt(registry, attempt, progress.get(id), journal.status);
        });
        const result = outcomes.includes(null) ? unknown
          : outcomes.find(s => s?.state === "confirmed") ?? outcomes.find(s => s?.state === "accepted")
            ?? (!prior.incomplete && outcomes.every(s => s?.state === "lost") ? outcomes.at(-1) : unknown);
        resultPage[index] = { ...page[index]!, ...(result ?? unknown) };
      }
      return resultPage;
    });
  }
}
