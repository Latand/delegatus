import fs from "node:fs";

import type { AgentRegistry, AgentRegistryEntry } from "@/lib/agent/registry";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { registryConversationsForEntryKey } from "@/lib/agent/sqliteRegistryStore";
import { activeOrchestratorSeats } from "@/lib/orchestrator/seats";
import { withoutOperationLease } from "@/lib/operationLease";

import type { RuntimeHostClient } from "./client";
import {
  interruptionObligationDirectory,
  interruptionStageOf,
  ORPHAN_STOP_BOUNDARY,
  readInterruptionObligations,
  withInterruptionObligationAdmission,
  type InterruptionObligation,
} from "./interruptionObligations";
import { readTranscriptCutEvidence } from "./liveness";
import { startupHostSnapshot } from "./startupSnapshot";

/** Writes the one notice an orphaned seat is owed for the background work its
    stop is about to end. Written before the first signal, so a Viewer that dies
    between the stop and the resume still owes it. Returns the withdrawal for a
    stop that ended nothing. */
export async function recordOrphanedSeatCut(
  registry: AgentRegistry,
  entry: AgentRegistryEntry,
  backgroundTasks: string[],
  now: number,
): Promise<() => Promise<void>> {
  const nothing = async () => {};
  const hostKey = sessionKeyId(entry.key);
  const engine = entry.structuredHost?.process;
  const snapshot = startupHostSnapshot(registry, entry.key);
  const conversation = registryConversationsForEntryKey(snapshot, hostKey)
    .find(candidate => candidate.generations.at(-1)?.id === entry.key.sessionId);
  if (entry.key.engine !== "claude" || !engine || !conversation || !entry.artifactPath) return nothing;
  const conversationId = registry.canonicalConversationId(conversation.id);
  const seat = activeOrchestratorSeats().find(candidate => candidate.conversationId?.startsWith("conversation_")
    && registry.canonicalConversationId(candidate.conversationId as typeof conversation.id) === conversationId);
  const { lastWork } = await readTranscriptCutEvidence("claude", entry.artifactPath);
  const directory = interruptionObligationDirectory(registry.filename);
  const { obligation } = await withInterruptionObligationAdmission(directory, store => store.record({
    conversationId, engine: "claude", hostKey, path: entry.artifactPath!,
    owner: { pid: engine.pid, startIdentity: engine.startIdentity },
    claimEpoch: entry.claimEpoch, turnRef: entry.structuredHost!.activeTurnRef ?? null,
    boundary: ORPHAN_STOP_BOUNDARY, reason: "viewer-restart", recordedAt: new Date(now).toISOString(),
    checkpoint: { lastEventKind: lastWork?.kind ?? null, lastEventAt: lastWork?.at ?? null, backgroundTasks },
    seat: seat ? { project: seat.project, seatEpoch: seat.seatEpoch } : null,
    stage: interruptionStageOf(snapshot.memberships, conversationId),
  }));
  return async () => { await withInterruptionObligationAdmission(directory, store => store.withdraw(obligation.id)); };
}

/** An owed notice of background work that went down with a seat's engine. */
function owedSeatCut(obligation: InterruptionObligation, hostKey: string): boolean {
  return obligation.state === "owed" && obligation.hostKey === hostKey && obligation.reason !== "account-guard"
    && (obligation.seat !== null || obligation.boundary === ORPHAN_STOP_BOUNDARY)
    && (obligation.checkpoint.backgroundTasks?.length ?? 0) > 0;
}

/** Hands a resumed seat the notice its stop recorded, through the same keyed
    continuation a startup sends: the obligation id is the message's key, so a
    retry or a later startup lands on the same message. One that cannot be
    admitted now stays owed. */
export async function deliverOrphanedSeatCut(
  registry: AgentRegistry,
  client: RuntimeHostClient | null,
  key: AgentRegistryEntry["key"],
): Promise<void> {
  const directory = interruptionObligationDirectory(registry.filename);
  if (!client || key.engine !== "claude" || !fs.existsSync(directory)) return;
  const hostKey = sessionKeyId(key);
  await withoutOperationLease(async () => {
    const owed = (await readInterruptionObligations(directory)).filter(obligation => owedSeatCut(obligation, hostKey));
    if (owed.length === 0) return;
    const { deliverInterruptionContinuations } = await import("./startup");
    const failures = await deliverInterruptionContinuations(registry, client,
      operation => withInterruptionObligationAdmission(directory, operation), owed.slice(-1), new Set([hostKey]), new Map(), () => {});
    if (failures.length > 0) throw new Error(failures.join("; "));
  });
}
