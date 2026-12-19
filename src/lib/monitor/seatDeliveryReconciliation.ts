import fs from "node:fs";

import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { canReconcileUnconfirmedDelivery, ROTATED_UNCONFIRMED_DELIVERY_TTL_MS, type AgentRegistry } from "@/lib/agent/registry";
import { fileSignature } from "@/lib/agentState/transcript";
import { runtimeHostClient, type RuntimeHostClient } from "@/lib/runtime/client";
import { readEvidenceWithin } from "@/lib/runtime/evidence";
import { confirmJournalDelivery } from "@/lib/runtime/sendSettlement";

import { transcriptUserMessages } from "./seatRecoveryAlarmRead";

const JOURNAL_PAGE = 8;
const attempt = <T>(read: () => T): T | null => { try { return read(); } catch { return null; } };

type UnconfirmedJournal = Pick<RuntimeHostClient, "operationStatus" | "transitionOperation" | "acknowledgeTerminalProjection">;

/** Recheck retained terminal sends before publishing the next alarm. */
export async function reconcileSeatUnconfirmedDeliveries(
  registry: Pick<AgentRegistry, "incomingDeliveryHealth" | "unconfirmedDeliveryOwners" | "conversation" | "reconcileUnconfirmedDeliveries">,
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
    const texts = new Set(pending.map(owner => owner.evidenceText!));
    const read = await readEvidenceWithin(() => transcriptUserMessages(generation.path, conversation.engine, generation.id, texts), remaining(),
      "seat delivery transcript is unavailable");
    if (!read.readable || !read.value) continue;
    const { signature, messages } = read.value;
    const proven = pending.filter(owner => (messages.get(owner.evidenceText!) ?? -Infinity) >= Date.parse(owner.createdAt));
    if (!proven.length || !remaining() || !current()) continue;
    const proof = {
      generationId: generation.id, path: generation.path,
      waitDeadlineAt: Date.now() + remaining(),
      current: () => !!remaining() && current() && attempt(() => fileSignature(fs.statSync(generation.path, { bigint: true }))) === signature,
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
          if (!status.value) return { operationId, state: "delivered", disposition: "delivered" } as const;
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
