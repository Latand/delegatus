import { cursorEvidenceMatches } from "./model";
import { cachedAgentObservation } from "./projectionCache";
import type { AgentRegistryEntry, DeliveryOperationOwner, RegistryConversation, RegistryFile, SpawnReceipt } from "@/lib/agent/registry";
import type { HeldDelivery } from "@/lib/accounts/migration/contracts";
import { subjectId as agentSubjectId, conversationBinding, entryRevision } from "./binding";
import { sessionKeyId, type SessionKey } from "@/lib/agent/sessionKey";

type Listener = (filename: string, key: SessionKey) => void;
const shared = globalThis as typeof globalThis & { __agentStateInvalidation?: Listener; __agentStateWatching?: string };
/** A hint carries no authority. The serving owner rereads the current entry. */
export function invalidateAgentState(filename: string, key: SessionKey): void {
  shared.__agentStateInvalidation?.(filename, key);
}
export const hostEvidenceCollections = ["entries", "conversations", "heldDeliveries", "deliveryOperationOwners", "receipts", "memberships", "conversationAliases"] as const;

export function observingHostEvidence(filename: string): boolean {
  return !!shared.__agentStateInvalidation && shared.__agentStateWatching === filename;
}

/** Collect both ends of a transfer inside the transaction. Publish its keys
 * only after storage has committed the same delta. */
export function collectHostEvidenceChange(keys: Map<string, SessionKey>, file: RegistryFile,
  collection: string, id: string, before: unknown, after: unknown): void {
  const add = (key: SessionKey | null | undefined) => { if (key) keys.set(sessionKeyId(key), key); };
  const generations = (row?: RegistryConversation | null) => {
    if (row) for (const generation of row.generations ?? []) add({ engine: row.engine, sessionId: generation.id });
  };
  if (collection === "entries") {
    const old = before as AgentRegistryEntry | null, next = after as AgentRegistryEntry | null;
    if (old && next && entryRevision(next, old) === entryRevision(old)) {
      const cursor = next.structuredHost?.eventCursor;
      if (cursor === old.structuredHost?.eventCursor) return;
      if (cursor !== undefined && old.structuredHost?.process) {
        const subject = agentSubjectId(next);
        const proof = cachedAgentObservation(subject, shared.__agentStateWatching);
        if (proof?.facts.revision === entryRevision(old) && cursorEvidenceMatches(proof.cursorEvidence, cursor)) return;
      }
    }
    add(old?.key); add(next?.key);
  } else if (collection === "conversations") {
    const old = before as RegistryConversation | null, next = after as RegistryConversation | null;
    if (conversationBinding(old) === conversationBinding(next)) return;
    generations(old); generations(next);
  } else if (collection === "memberships" || collection === "conversationAliases") {
    generations(file.conversations[id]);
    if (typeof before === "string") generations(file.conversations[before]);
    if (typeof after === "string") generations(file.conversations[after]);
  } else if (collection === "receipts") {
    const old = before as SpawnReceipt | null, next = after as SpawnReceipt | null;
    const meaning = (row: SpawnReceipt | null) => row && [row.state, row.key, row.conversationId, row.admissionOwner];
    if (JSON.stringify(meaning(old)) === JSON.stringify(meaning(next))) return;
    for (const row of [old, next]) if (row) {
      add(row.key);
      if (!row.key) generations(file.conversations[row.conversationId]);
    }
  } else if (collection === "heldDeliveries" || collection === "deliveryOperationOwners") {
    const old = before as HeldDelivery | DeliveryOperationOwner | null, next = after as typeof old;
    const meaning = (row: typeof old) => row && [row.conversationId, row.runtimeConversationId, row.command?.operationId,
      "state" in row ? [row.state, row.generationId, row.fencedBy] : [row.terminalState, row.deliveryId, row.targetGenerationId]];
    if (JSON.stringify(meaning(old)) === JSON.stringify(meaning(next))) return;
    for (const row of [old, next]) if (row) {
      generations(file.conversations[row.conversationId]);
      if (row.runtimeConversationId !== row.conversationId) generations(file.conversations[row.runtimeConversationId]);
    }
  }
}

export function listenForAgentStateInvalidation(filename: string, listener: Listener): () => void {
  shared.__agentStateWatching = filename;
  shared.__agentStateInvalidation = listener;
  return () => { if (shared.__agentStateInvalidation === listener) delete shared.__agentStateInvalidation; };
}
