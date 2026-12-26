import { activeOrchestratorSeats } from "@/lib/orchestrator/seats";
import { productionDeputyPrincipal } from "@/lib/orchestrator/deputies";
import fs from "node:fs";
import { sameRecordedProcessIdentity } from "@/lib/processIdentity";
import { projectForCwd } from "@/lib/scanner/describe";
import { identities } from "@/lib/state/workerIdentity";
import type { AgentRegistry, SpawnReceipt } from "./registry";
import { acquireWorker, releaseWorker } from "@/lib/state/workerSlots";

/** Stamp the actual coordination term. A new term at the same conversation
 * cannot authorize the earlier term's queued request. */
export function workerAuthority(id: string | undefined) {
  if (!id) return;
  const deputy = productionDeputyPrincipal(id);
  if (deputy) return JSON.stringify([deputy.project, deputy.seatEpoch, deputy.seatConversationId, deputy.askId]);
  const seat = activeOrchestratorSeats().find(candidate => candidate.conversationId === id);
  if (seat) return JSON.stringify([seat.project, seat.seatEpoch, id]);
}

export function legacyQueuedWorker(receipt: SpawnReceipt) {
  return !receipt.workerProject && receipt.purpose === "launch" && !!receipt.launcher && !!receipt.queuedPinnedSpawn;
}

export function assertWorkerDestination(receipt: SpawnReceipt) {
  if (legacyQueuedWorker(receipt)) throw new Error("delegated launch lacks a worker destination");
  if (!receipt.workerProject) return;
  if (receipt.queuedPinnedSpawn && receipt.queuedPinnedSpawn.spec.cwd !== receipt.cwd)
    throw new Error("queued worker directory changed");
  if (receipt.workerAuthority && workerAuthority(receipt.launcher?.conversationId) !== receipt.workerAuthority) {
    throw new Error("worker launcher authority changed after admission");
  }
  const directory = fs.realpathSync.native(receipt.cwd);
  const target = projectForCwd(directory);
  const { resolve } = identities([{ directory, project: receipt.workerProject }]);
  if (!target || resolve(target) !== resolve(receipt.workerProject)) {
    throw new Error("worker destination changed after admission");
  }
}

export async function admitQueuedWorker(registry: AgentRegistry, receipt: SpawnReceipt, now: number, dispatch = false) {
  if (legacyQueuedWorker(receipt)) {
    const directory = fs.realpathSync.native(receipt.cwd);
    const project = projectForCwd(directory);
    if (!project) throw new Error("delegated launch has no project");
    const { resolve } = identities([{ directory, project }]);
    if (receipt.explicitProject && resolve(receipt.explicitProject) !== resolve(project))
      throw new Error("delegated project must match its working directory");
    const authority = workerAuthority(receipt.launcher!.conversationId);
    receipt = await registry.deliveryWriteOrBusy({ label: "spawn.worker-upgrade", operationId: receipt.launchId },
      () => registry.upgradeWorkerDestination(receipt, project, authority));
  }
  if (!receipt.workerProject) return receipt;
  if (!receipt.queuedPinnedSpawn || !receipt.admissionOwner) {
    if (dispatch) throw new Error("worker launch lost its queued request");
    return receipt;
  }
  assertWorkerDestination(receipt);
  const decision = await acquireWorker({ project: receipt.workerProject, directory: receipt.cwd,
    owner: "agent:" + receipt.conversationId, generation: receipt.launchId, binding: receipt.launchId,
    kind: "helper", conversation: receipt.conversationId, dispatch, since: receipt.workerHold?.since,
    expected: dispatch ? receipt.workerGrant?.id : undefined, now: new Date(now).toISOString() });
  const current = await registry.deliveryWriteOrBusy({ label: "spawn.worker", operationId: receipt.launchId },
    () => registry.recordWorkerDecision(receipt, decision, now));
  if (decision.grant && current.workerGrant?.id !== decision.grant.id && ["failed", "conflicted"].includes(current.state)) {
    await releaseWorker(decision.grant.id, "unstarted");
  }
  if (current.admissionOwner && (!sameRecordedProcessIdentity(current.admissionOwner, receipt.admissionOwner)
    || !decision.grant || current.workerGrant?.id !== decision.grant.id)) {
    throw new Error("structured spawn admission ownership changed");
  }
  return current;
}
