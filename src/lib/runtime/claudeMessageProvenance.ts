import { nativeMergedMembers } from "./claudeNativeDelivery";
import { batchPartContent, verifyBatchMembership } from "./inboxBatch";
import path from "node:path";

import { agentRegistry, type RegistryFile } from "@/lib/agent/registry";

import { FileClaudeDeliveryLedger, type ClaudeDeliveryLedger, type ClaudeDeliveryState } from "./claudeStreamBrokerHost";
import { readOrchestratorSeatFile } from "@/lib/orchestrator/seats";
import { mandateForDelivery, orchestratorMandateDeliveries, SPAWN_CLIENT_MESSAGE_PREFIX } from "./deliveredMessageOccurrences";
import { messageChannel, messageOriginRole, type DeliveredMessageProvenance } from "./messageOrigin";

export type { DeliveredMessageProvenance };

/*
 * The feed-facing authorship of delivered Claude messages (#1117), keyed by
 * the transcript row's own uuid (the ledger's `engineMessageId`).
 *
 * A Claude transcript row journaled through the structured broker carries only
 * SDK provenance, so the feed cannot tell the operator's words from an
 * inter-agent relay by reading the row. The broker's delivery ledger CAN: each
 * queued record carries the admission-stamped origin (new sends), the
 * operator's selected-context capture (#844 sends), or a spawn operation id
 * whose receipt records the launch's delegation depth (legacy first messages).
 * This module is that join, done server-side where the ledger lives.
 *
 * Absence is honest: an entry with no evidence is omitted, and the feed keeps
 * rendering its row exactly as before.
 */

export interface ClaudeMessageProvenanceDependencies {
  ledger?: Pick<ClaudeDeliveryLedger, "load">;
  registrySnapshot?: () => RegistryFile;
  orchestratorSeats?: typeof readOrchestratorSeatFile;
}

const SPAWN_MESSAGE_PREFIX = "spawn_message_";

function spawnEntryProvenance(
  entryId: string,
  transcriptPath: string,
  snapshot: RegistryFile,
): DeliveredMessageProvenance | null {
  const launchId = entryId.slice(SPAWN_MESSAGE_PREFIX.length);
  const receipt = snapshot.receipts[launchId];
  /* The receipt is the first authority; a conversation that recorded its own
     delegation depth (#393) answers for receipts already pruned. */
  const depth = receipt?.delegationDepth
    ?? Object.values(snapshot.conversations)
      .find((conversation) => conversation.generations.some((generation) => generation.path === transcriptPath))
      ?.delegationDepth
    ?? null;
  if (depth === null) return null;
  if (depth === 0) return { origin: "operator" };
  const parentId = receipt?.parentConversationId;
  const role = messageOriginRole(parentId ? snapshot.conversations[parentId]?.agentRole ?? undefined : undefined);
  return { origin: "agent", ...(role ? { senderRole: role } : {}), ...(parentId ? { senderConversationId: parentId } : {}) };
}

/**
 * The submission this ledger entry belongs to (#1950 round 2). The ledger
 * files an entry under the DELIVERY OPERATION's id; the registry keeps which
 * client message id admitted that operation, and that key is the outbox row's
 * own id. A retry writes a second operation under the same key, so both
 * ledger entries name one submission — which is what the row needs.
 */
function entrySubmissionId(entryId: string, snapshot: () => RegistryFile): string | undefined {
  try {
    return snapshot().deliveryOperationOwners?.[entryId]?.clientMessageId ?? undefined;
  } catch {
    return undefined;
  }
}

function entryProvenance(
  state: ClaudeDeliveryState,
  transcriptPath: string,
  snapshot: () => RegistryFile,
): DeliveredMessageProvenance | null {
  const entry = state.entry;
  const submissionId = entrySubmissionId(entry.id, snapshot);
  if (entry.origin) {
    const role = entry.origin.kind === "agent" ? messageOriginRole(entry.origin.role) : undefined;
    return {
      origin: entry.origin.kind,
      ...(entry.origin.kind === "operator" && messageChannel(entry.origin.channel) ? { channel: entry.origin.channel } : {}),
      ...(role ? { senderRole: role } : {}),
      ...(entry.origin.kind === "agent" && entry.origin.project ? { senderProject: entry.origin.project } : {}),
      ...(entry.origin.linkedSeat ? { linkedSeat: entry.origin.linkedSeat } : {}),
      ...(entry.origin.kind === "agent" && entry.origin.conversationId ? { senderConversationId: entry.origin.conversationId } : {}),
      ...(entry.origin.kind === "operator" && entry.selectedContext ? { selectedContext: entry.selectedContext } : {}),
      ...(submissionId ? { submissionId } : {}),
    };
  }
  /* Pre-#1117 evidence. A selected-context capture exists only on operator
     composer sends; a spawn operation id resolves through its launch receipt. */
  if (entry.selectedContext) {
    return { origin: "operator", selectedContext: entry.selectedContext, ...(submissionId ? { submissionId } : {}) };
  }
  if (entry.id.startsWith(SPAWN_MESSAGE_PREFIX)) {
    const spawn = spawnEntryProvenance(entry.id, transcriptPath, snapshot());
    return spawn && submissionId ? { ...spawn, submissionId } : spawn;
  }
  return null;
}

/** One durable snapshot for the feed's authorship and memory joins. */
export async function claudeTranscriptEvidence(transcriptPath: string) {
  const sessionId = path.basename(transcriptPath, ".jsonl");
  const states = sessionId && transcriptPath.endsWith(".jsonl")
    ? await new FileClaudeDeliveryLedger().loadDurable(sessionId).catch(() => []) : [];
  return { states, provenance: claudeMessageProvenance(transcriptPath, { ledger: { load: () => states } }) };
}

/**
 * `engineMessageId → provenance` for one Claude transcript. Reads only that
 * conversation's own ledger; every failure (no ledger, malformed ledger,
 * unavailable registry) degrades to an empty or partial map, never an error —
 * missing provenance renders as today's system row.
 */
export function claudeMessageProvenance(
  transcriptPath: string,
  dependencies: ClaudeMessageProvenanceDependencies = {},
): Record<string, DeliveredMessageProvenance> {
  if (!transcriptPath.endsWith(".jsonl")) return {};
  const sessionId = path.basename(transcriptPath, ".jsonl");
  if (!sessionId) return {};
  const ledger = dependencies.ledger ?? new FileClaudeDeliveryLedger();
  let states: ClaudeDeliveryState[];
  try {
    states = ledger.load(sessionId);
  } catch {
    return {};
  }
  let cached: RegistryFile | null = null;
  const snapshot = () => {
    cached ??= (dependencies.registrySnapshot ?? (() => agentRegistry().readOnlySnapshot()))();
    return cached;
  };
  let mandates: ReturnType<typeof orchestratorMandateDeliveries> | undefined;
  const seatMandates = () => {
    if (!mandates) {
      try {
        mandates = orchestratorMandateDeliveries((dependencies.orchestratorSeats ?? readOrchestratorSeatFile)());
      } catch {
        mandates = new Map();
      }
    }
    return mandates;
  };
  const resolve = (state: ClaudeDeliveryState): DeliveredMessageProvenance | null => {
    let resolved: DeliveredMessageProvenance | null;
    try { resolved = entryProvenance(state, transcriptPath, snapshot); } catch { resolved = null; }
    const submissionId = resolved?.submissionId ?? entrySubmissionId(state.entry.id, snapshot)
      ?? (state.entry.id.startsWith(SPAWN_MESSAGE_PREFIX)
        ? `${SPAWN_CLIENT_MESSAGE_PREFIX}${state.entry.id.slice(SPAWN_MESSAGE_PREFIX.length)}` : undefined);
    const mandate = submissionId ? mandateForDelivery(submissionId, seatMandates()) : null;
    return mandate ? { ...(resolved ?? { origin: "agent" as const }), mandate } : resolved;
  };
  const partsFor = (state: ClaudeDeliveryState): import("./messageOrigin").InboxDeliveredPart[] | null => {
    const parts = state.entry.parts;
    if (!parts) return [{ operationId: state.entry.id, text: state.entry.content.text, textStart: 0, textEnd: state.entry.content.text.length,
      imageStart: 0, imageEnd: state.entry.content.images.length, provenance: resolve(state) ?? { origin: "agent" } }];
    if (!verifyBatchMembership(state.entry, parts[0]?.operationId ?? "", parts[0]?.contentDigest)) return null;
    return parts.map(part => {
      const resolved = resolve({ ...state, entry: { ...state.entry, id: part.operationId,
        origin: part.origin, selectedContext: part.selectedContext, parts: undefined } });
      const source = (part.referenceTo ? parts.find(p => p.operationId === part.referenceTo) : part)!;
      return { operationId: part.operationId, text: batchPartContent(state.entry, part).text, textStart: part.textStart, textEnd: part.textEnd,
        imageStart: source.imageStart, imageEnd: source.imageEnd, provenance: resolved ?? { origin: "agent" as const } };
    });
  };
  const provenance: Record<string, DeliveredMessageProvenance> = {};
  for (const state of states) {
    if (!state.delivered || !state.engineMessageId) continue;
    if (state.nativeConsumed?.mergedInputUuids) {
      const members = nativeMergedMembers(states, state.nativeConsumed);
      const proof = state.nativeResult;
      // Shape alone never lends another instruction a receipt or authorship.
      // Every merged input must have the same durable terminal membership.
      if (!members || !proof || members.some(member => !member.delivered || member.nativeResult?.resultUuid !== proof.resultUuid
        || !proof.inputUuids.includes(member.native!.inputUuid))) continue;
      const parts: import("./messageOrigin").InboxDeliveredPart[] = [];
      let textOffset = 0, imageOffset = 0, valid = true;
      for (const member of members) {
        const own = partsFor(member);
        if (!own) { valid = false; break; }
        parts.push(...own.map(part => ({ ...part, textStart: part.textStart + textOffset, textEnd: part.textEnd + textOffset,
          imageStart: part.imageStart + imageOffset, imageEnd: part.imageEnd + imageOffset })));
        textOffset += member.entry.content.text.length + (member.entry.content.text ? 1 : 0);
        imageOffset += member.entry.content.images.length;
      }
      if (valid) provenance[state.engineMessageId] = { origin: "agent", parts };
      continue;
    }
    if (state.entry.parts) {
      const parts = partsFor(state);
      if (parts) provenance[state.engineMessageId] = { origin: "agent", parts };
      continue;
    }
    const resolved = resolve(state);
    if (resolved) provenance[state.engineMessageId] = resolved;
  }
  return provenance;
}
