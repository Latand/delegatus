import { registryRowsMatching } from "@/lib/agent/sqliteRegistryStore";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { structuredClaimIdentity, type AgentRegistry, type RegistryFile, type SpawnReceipt } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { processIdentityMayOwn } from "@/lib/processIdentity";
import { stagedLaunchRecovery } from "@/lib/runtime/stagedRecovery";
import { structuredRecoveryPending } from "@/lib/runtime/structuredRecovery";
import { switchOperationKey } from "./runtimeSwitchFence";
import type { PipelineRuntimeSwitch } from "./types";

/** Whether every recorded owner of an old host's resume is proven gone. A live,
 * unverifiable or unrecorded owner keeps the reservation. */
function resumeOwnersProvenDead(file: RegistryFile, receipt: SpawnReceipt): boolean {
  if (receipt.pane || receipt.verifiedHost) return false;
  if (receipt.admissionOwner && processIdentityMayOwn(receipt.admissionOwner)) return false;
  const entry = receipt.key ? file.entries[sessionKeyId(receipt.key)] : null;
  if (!entry || entry.host) return false;
  if (entry.structuredHost?.process && processIdentityMayOwn(entry.structuredHost.process)) return false;
  if (entry.claimOwner) {
    const owner = structuredClaimIdentity(entry.claimOwner);
    if (!owner || processIdentityMayOwn(owner)) return false;
  }
  if (entry.structuredTerminationSurvivors?.some(identity => processIdentityMayOwn(identity))) return false;
  return !!entry.structuredHost?.process || !!entry.claimOwner || entry.status === "dead" || entry.status === "unhosted";
}

/** A pipeline member's resume that passed publication is left to the engine,
 * and the engine only follows the attempt's own launch. The retry replaces that
 * attempt, so it also ends this exact resume; an unpublished one ends on its
 * own bound. The proof is read again inside the failure transaction. */
async function settleDeadResume(receipt: SpawnReceipt, registry: AgentRegistry): Promise<void> {
  const settleable = (file: RegistryFile, current: SpawnReceipt) => current.state === "path-pending"
    && current.purpose === "resume-successor" && current.conversationId === receipt.conversationId
    && current.error === receipt.error && stagedLaunchRecovery(current)?.phase !== "unpublished"
    && resumeOwnersProvenDead(file, current);
  if (!settleable(registry.readOnlySnapshot(), receipt)) return;
  await registry.failStructuredSpawnOffLoop(receipt.launchId, "runtime switch retry replaced this host resume after its host died",
    { announce: false, recoveryFence: settleable });
}

/** Retry has already withdrawn execution authority in the pipeline store.
 * Withdraw unclaimed reconfigures transactionally; an applying executor must
 * observe that fence and finish its own cleanup before host teardown starts. */
export async function retireRuntimeSwitchProducers(record: PipelineRuntimeSwitch, registry: AgentRegistry): Promise<string | null> {
  if (!record.retry) throw new Error("runtime switch retry must be persisted before retirement");
  const id = record.from.conversationId as ViewerConversationId;
  if (structuredRecoveryPending(id)) return "old conversation host recovery is still settling";
  const conversation = registry.conversation(id);
  if (conversation) {
    const key = switchOperationKey(record, "reconfigure");
    const result = await registry.deliveryWrite({ label: "delivery.reconfigure", operationId: key },
      () => registry.withdrawConversationReconfigure(id, key));
    if (!result.acquired) return "old reconfigure withdrawal awaits the registry writer";
    if (result.value.kind === "claimed") {
      const current = result.value.conversation;
      if (current.migration && registry.reconfigureOwnedCancellableSwitch(id)) {
        const cancelled = await registry.deliveryWrite({ label: "delivery.reconfigure", operationId: key },
          () => registry.cancelConversationSwitch(id, current.migration!.revision));
        if (!cancelled.acquired) return "old migration cancellation awaits the registry writer";
      } else return "old reconfigure executor is still settling";
    }
    const migration = registry.conversation(id)?.migration;
    if (migration && !["committed", "rolled-back", "failed-recoverable", "failed-terminal"].includes(migration.phase)) {
      return `old migration is still ${migration.phase}`;
    }
  }
  let snapshot = registry.readOnlySnapshot();
  const cleanup = Object.values(snapshot.pendingSuccessorCleanups).find(item => item.conversationId === id);
  if (cleanup) return `old migration successor cleanup is pending${cleanup.lastError ? `: ${cleanup.lastError}` : ""}`;
  if (record.launch?.conversationId && structuredRecoveryPending(record.launch.conversationId)) return "old successor recovery is still settling";
  const pendingResumes = () => registryRowsMatching(snapshot, "receipts", "conversationId", [id, ...(record.launch?.conversationId ? [record.launch.conversationId] : [])]).filter(receipt =>
    [id, record.launch?.conversationId].includes(receipt.conversationId)
    && receipt.purpose === "resume-successor" && !["completed", "failed", "conflicted"].includes(receipt.state));
  for (const receipt of pendingResumes()) await settleDeadResume(receipt, registry);
  snapshot = registry.readOnlySnapshot();
  const pending = pendingResumes()[0];
  if (pending) return `old host recovery reservation is still ${pending.state}`;
  return null;
}
