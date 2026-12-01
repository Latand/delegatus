import { OPEN_SPAWN_RECEIPTS, receiptAbandoned } from "@/lib/runtime/retirementOperation";
import { conversationBinding } from "./binding";
import { blockingHostActivityFlags } from "@/lib/runtime/hostActivityFlags";
import { checkpointControlFacts } from "./control";
import { createHash } from "node:crypto";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import type { AgentRegistryEntry, RegistryFile } from "@/lib/agent/registry";
import { registryConversationsForEntryKey, registryKeysMatchingBounded } from "@/lib/agent/sqliteRegistryStore";
import { conversationRevision } from "./store";

const digest = (fields: unknown) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
export type HostWorkAction = { kind: "delivery" | "delivery-owner" | "launch"; sourceId: string };

/** Read an individual obligation by its source key even when the bounded
 * inventory cannot establish the total. An operation transferred to another
 * generation or recipient belongs to that successor. */
export function registryHostWork(file: RegistryFile, entry: AgentRegistryEntry, action?: HostWorkAction, now = Date.now(), ownSend?: string) {
  const conversations = registryConversationsForEntryKey(file, sessionKeyId(entry.key));
  const conversation = conversations.find(row => row.generations.at(-1)?.id === entry.key.sessionId) ?? conversations[0];
  const ids = conversations.map(row => row.id);
  const currentIds = conversations.filter(row => row.generations.at(-1)?.id === entry.key.sessionId).map(row => row.id);
  const open = { field: "state" as const, value: OPEN_SPAWN_RECEIPTS };
  const receiptKeys = new Set([
    ...registryKeysMatchingBounded(file, "receipts", [{ field: "key.sessionId", value: entry.key.sessionId }, open], 33),
    ...(currentIds.length ? registryKeysMatchingBounded(file, "receipts", [{ field: "conversationId", value: currentIds }, open], 33) : []),
  ]);
  const ownsLaunch = (row: RegistryFile["receipts"][string]) => OPEN_SPAWN_RECEIPTS.includes(row.state)
    && (row.key ? sessionKeyId(row.key) === sessionKeyId(entry.key)
      : row.engine === entry.key.engine && row.conversationId !== null && currentIds.includes(row.conversationId)
        && !receiptAbandoned(row.createdAt, now));
  const receipts = [...receiptKeys].sort().slice(0, 33).map(key => file.receipts[key]!).filter(ownsLaunch);
  const deliveryKeys = new Set(ids.length ? (["conversationId", "runtimeConversationId"] as const).flatMap(field =>
    registryKeysMatchingBounded(file, "heldDeliveries", [
      { field, value: ids }, { field: "state", value: ["held", "assigned", "delivery-uncertain"] },
    ], 33)) : []);
  const deliveries = [...deliveryKeys].sort().slice(0, 33).map(key => file.heldDeliveries[key]!);
  const ownerKeys = new Set(ids.length ? (["conversationId", "runtimeConversationId"] as const).flatMap(field =>
    registryKeysMatchingBounded(file, "deliveryOperationOwners", [
      { field, value: ids }, { field: "custodyState", value: "pending" },
    ], 33)) : []);
  const owners = [...ownerKeys].sort().slice(0, 33).map(key => file.deliveryOperationOwners[key]!);
  const obligations = [
    ...(entry.pendingAction ? [`pending-${entry.pendingAction}`] : []),
    ...receipts.filter(row => !["completed", "failed", "conflicted"].includes(row.state)).map(row => `launch:${row.state}`),
    ...deliveries.filter(row => row.state !== "delivered" && !(ownSend && row.command.operationId === ownSend
      && currentIds.includes(row.runtimeConversationId) && (row.generationId == null || row.generationId === entry.key.sessionId))).map(row => `delivery:${row.state}`),
    ...owners.filter(row => !row.terminalState && !(ownSend && row.command.operationId === ownSend
      && currentIds.includes(row.runtimeConversationId) && (row.targetGenerationId == null || row.targetGenerationId === entry.key.sessionId))).map(() => "delivery-owner"),
    ...((entry.structuredTerminationSurvivors?.length ?? 0) ? ["retained-descendants"] : []),
  ];
  let actionPresent: boolean | null = null;
  if (action?.kind === "launch") {
    const receipt = file.receipts[action.sourceId];
    actionPresent = !!receipt && ownsLaunch(receipt);
  } else if (action?.kind === "delivery") {
    const delivery = file.heldDeliveries[action.sourceId];
    actionPresent = !!delivery && ids.includes(delivery.runtimeConversationId)
      && (delivery.generationId === entry.key.sessionId || delivery.generationId === null && conversation?.generations.at(-1)?.id === entry.key.sessionId)
      && ["assigned", "held", "delivery-uncertain"].includes(delivery.state);
  } else if (action?.kind === "delivery-owner") {
    const owner = file.deliveryOperationOwners[action.sourceId];
    actionPresent = !!owner && !owner.terminalState && ids.includes(owner.runtimeConversationId)
      && (owner.targetGenerationId == null ? conversation?.generations.at(-1)?.id === entry.key.sessionId : owner.targetGenerationId === entry.key.sessionId);
  }
  return { actionPresent, conversationBinding: conversationBinding(conversation), conversationId: conversation?.id ?? null, conversationRevision: conversationRevision(file, entry),
    conversationCurrent: conversation?.generations.at(-1)?.id === entry.key.sessionId, conversationTurnState: conversation?.turn.state ?? null,
    obligationsComplete: Math.max(receiptKeys.size, deliveryKeys.size, ownerKeys.size) < 33 && obligations.length <= 32,
    obligations, obligationsRevision: digest([
      receipts.map(row => [row.launchId, row.state, row.key]),
      deliveries.map(row => [row.id, row.state, row.generationId, row.command.operationId, row.runtimeConversationId, row.fencedBy]),
      owners.map(row => [row.command.operationId, row.deliveryId, row.targetGenerationId, row.runtimeConversationId, row.terminalState]),
    ]),
    artifactBound: Boolean(conversations.some(row => row.generations.some(g => g.id === entry.key.sessionId && g.path === entry.artifactPath))) };
}

/** Current writer checkpoint at an idle-only actuator. Journal admission,
 * process identity, seat standing and queue custody are checked by their owners. */
export function checkpointHostHasWork(entry: AgentRegistryEntry): boolean {
  const host = entry.structuredHost;
  if (!host) return !!entry.pendingAction;
  const control = checkpointControlFacts(host);
  return !!entry.pendingAction || control.turnId !== null || !control.attentionVerified
    || control.attentionIds.length > 0 || !!host.agentStateAttention?.pending.length
    || !!host.providerRetry || blockingHostActivityFlags(host.activeFlags).length > 0;
}
