import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { aimsAtOneTurn, canReconcileUnconfirmedDelivery, ROTATED_UNCONFIRMED_DELIVERY_TTL_MS, type AgentRegistry, type DeliveryOperationOwner } from "@/lib/agent/registry";
import { FileClaudeDeliveryLedger, type ClaudeDeliveryState } from "@/lib/runtime/claudeStreamBrokerHost";
import { claudeArrivalMembers } from "@/lib/runtime/claudeTranscriptArrival";
import { runtimeHostClient, type RuntimeHostClient } from "@/lib/runtime/client";
import { readEvidenceWithin } from "@/lib/runtime/evidence";
import { verifyBatchMembership } from "@/lib/runtime/inboxBatch";
import { confirmJournalDelivery } from "@/lib/runtime/sendSettlement";

import { transcriptScanHolds, transcriptTextProves, transcriptUserMessages } from "./seatRecoveryAlarmRead";

const JOURNAL_PAGE = 8;
const attempt = <T>(read: () => T): T | null => { try { return read(); } catch { return null; } };

type TranscriptScan = NonNullable<Awaited<ReturnType<typeof transcriptUserMessages>>>;

/**
 * The pending sends this transcript proves, by the rule the live receipt uses
 * (`claudeTranscriptArrival.ts`). A Claude input with a persisted UUID is
 * proven by a record naming that UUID and by nothing else. Only a send without
 * one falls back to its exact text, one record per send.
 */
function provenOwners(pending: readonly DeliveryOperationOwner[], all: readonly DeliveryOperationOwner[],
  scan: TranscriptScan, states: readonly ClaudeDeliveryState[], generationId: string): DeliveryOperationOwner[] {
  const stateOf = (owner: DeliveryOperationOwner) => states.find(state => state.entry.id === (owner.batchId ?? owner.command.operationId));
  const read = new Set(scan.arrivals.flatMap(arrival => claudeArrivalMembers(states, arrival, generationId) ?? []));
  // Records the ledger already gives to one input are not free for a text match.
  const claimed = new Set(states.flatMap(state => [state.native?.inputUuid, state.delivered ? state.engineMessageId : null])
    .filter((uuid): uuid is string => !!uuid));
  // A delivered send that recorded no generation still takes its record.
  const byText = all.filter(owner => (owner.targetGenerationId === generationId || !owner.targetGenerationId && owner.terminalState === "delivered") && !owner.batchId && !!owner.evidenceText?.trim()
    && !owner.evidenceImageCount && !stateOf(owner)?.native && !(stateOf(owner)?.delivered && stateOf(owner)?.engineMessageId))
    .sort((left, right) => (left.admissionSeq ?? 0) - (right.admissionSeq ?? 0) || left.createdAt.localeCompare(right.createdAt));
  const matched = transcriptTextProves(scan, byText.map(owner => ({
    id: owner.command.operationId, text: owner.evidenceText!, delivered: owner.terminalState === "delivered",
    since: Math.max(Date.parse(owner.createdAt), Date.parse(stateOf(owner)?.queuedAt ?? "") || 0),
  })), claimed);
  return pending.filter(owner => {
    const state = stateOf(owner);
    if (!state?.native) return matched.has(owner.command.operationId);
    return read.has(state) && (owner.batchId ? verifyBatchMembership(state.entry, owner.command.operationId, owner.contentDigest)
      : state.entry.contentDigest === owner.contentDigest);
  });
}

type UnconfirmedJournal = Pick<RuntimeHostClient, "operationStatus" | "transitionOperation" | "acknowledgeTerminalProjection">;

/** Recheck retained terminal sends before publishing the next alarm. */
export async function reconcileSeatUnconfirmedDeliveries(
  registry: Pick<AgentRegistry, "incomingDeliveryHealth" | "unconfirmedDeliveryOwners" | "recentTerminalDeliveryOwners" | "conversation" | "reconcileUnconfirmedDeliveries">,
  conversationId: ViewerConversationId,
  current: () => boolean,
  journal: UnconfirmedJournal | null = runtimeHostClient(),
): Promise<void> {
  if (!(attempt(() => registry.incomingDeliveryHealth(conversationId)?.uncertain ?? 0) ?? 0)) return;
  const owners = registry.unconfirmedDeliveryOwners(conversationId).filter(owner =>
    canReconcileUnconfirmedDelivery(owner) && owner.targetGenerationId && owner.evidenceText?.trim() && !owner.evidenceImageCount);
  if (!owners.length) return;
  const conversation = registry.conversation(conversationId, { skipColdKeyInitialization: true });
  if (!conversation) return;
  const deadline = performance.now() + 1_000;
  const remaining = () => Math.max(0, deadline - performance.now());
  for (const generation of conversation.generations) {
    const pending = owners.filter(owner => owner.targetGenerationId === generation.id);
    if (!pending.length) continue;
    if (!remaining() || !current()) return;
    const read = await readEvidenceWithin(() => transcriptUserMessages(generation.path, conversation.engine, generation.id), remaining(),
      "seat delivery transcript is unavailable");
    if (!read.readable || !read.value) continue;
    const scan = read.value;
    const ledger = conversation.engine === "claude" ? await readEvidenceWithin(
      () => new FileClaudeDeliveryLedger().loadDurable(generation.id), remaining(), "claude delivery ledger is unavailable") : null;
    // Without the ledger a text match could take another input's record.
    if (ledger && !ledger.readable) continue;
    const others = new Map([...registry.recentTerminalDeliveryOwners(conversationId), ...registry.unconfirmedDeliveryOwners(conversationId)]
      .map(owner => [owner.command.operationId, owner]));
    const proven = provenOwners(pending, [...others.values()], scan, ledger?.value ?? [], generation.id);
    if (!proven.length || !remaining() || !current()) continue;
    const proof = {
      generationId: generation.id, path: generation.path,
      waitDeadlineAt: Date.now() + remaining(),
      current: () => !!remaining() && current() && attempt(() => transcriptScanHolds(generation.path, scan)) === true,
    };
    if (!journal) {
      await registry.reconcileUnconfirmedDeliveries(conversationId, proven, proof);
      continue;
    }
    for (let offset = 0; offset < proven.length && remaining() && current(); offset += JOURNAL_PAGE) {
      const receipts = new Set<string>();
      const projected = await registry.reconcileUnconfirmedDeliveries(conversationId, proven.slice(offset, offset + JOURNAL_PAGE), proof, async eligible => {
        const outcomes = await Promise.all(eligible.map(async owner => {
          const operationId = owner.command.operationId;
          const status = await readEvidenceWithin(() => journal.operationStatus(operationId, { timeoutMs: remaining() }),
            remaining(), "delivery journal is unavailable");
          if (!status.readable || !proof.current()) return null;
          if (!status.value) {
            // No retained operation means no turn evidence: transcript words alone cannot confirm targeted input.
            return aimsAtOneTurn(owner.command) ? null : { operationId, state: "delivered", disposition: "delivered" } as const;
          }
          const receipt = status.value.receipt;
          if (receipt.conversationId !== owner.runtimeConversationId && receipt.conversationId !== owner.conversationId) return null;
          const decision = await readEvidenceWithin(() => confirmJournalDelivery(journal, operationId, null, {
            signal: AbortSignal.timeout(Math.ceil(remaining())),
            authorizeBeforeWrite: () => {
              if (!proof.current()) throw new Error("seat delivery transcript changed before journal confirmation");
            },
          }), remaining(), "delivery acknowledgement is unavailable");
          if (!decision.readable || decision.value?.operationId !== operationId) return null;
          const { verdict, route } = decision.value;
          receipts.add(operationId);
          return { operationId, state: verdict.state, error: verdict.reason, disposition: verdict.disposition, route };
        }));
        return outcomes.filter(outcome => outcome !== null);
      });
      const acknowledged = projected.filter(id => receipts.has(id));
      if (acknowledged.length && journal.acknowledgeTerminalProjection && remaining()) {
        await readEvidenceWithin(() => journal.acknowledgeTerminalProjection!(acknowledged), remaining(), "delivery projection acknowledgement is unavailable");
      }
    }
  }
}

/**
 * Close what a seat's rotated-out predecessors were sent and never confirmed,
 * once the send is a day old (16.12). The rotation record names who replaced
 * whom (`rotationPredecessorsOf`); nobody reads a replaced conversation again,
 * so its alarm stays open forever unless it closes here, as «superseded by
 * rotation» and never as delivered. Null predecessors (an unreadable seat
 * store) close nothing.
 */
export async function closeRotatedPredecessorDeliveries(
  registry: Pick<AgentRegistry, "incomingDeliveryHealth" | "closeUnconfirmedDeliveriesSupersededByRotation">,
  successorConversationId: string,
  predecessors: readonly string[] | null,
  now: number,
  current: () => boolean,
): Promise<string[]> {
  const closed: string[] = [];
  for (const predecessor of predecessors ?? []) {
    if (!current()) break;
    const id = predecessor as ViewerConversationId;
    if (!(attempt(() => registry.incomingDeliveryHealth(id)?.uncertain ?? 0) ?? 0)) continue;
    closed.push(...await registry.closeUnconfirmedDeliveriesSupersededByRotation(id, successorConversationId,
      now - ROTATED_UNCONFIRMED_DELIVERY_TTL_MS, current));
  }
  return closed;
}
