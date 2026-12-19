import { registryRowsMatching } from "@/lib/agent/sqliteRegistryStore";
import { conversationAgentRole } from "@/lib/agent/spawnAdmission";
import { readOnlyConversationLookupFromSnapshot, type agentRegistry } from "@/lib/agent/registry";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { canonicalProject } from "@/lib/projects/aliases";
import { RoleMemoryRefusal } from "../roleStore";
import { roleMemoryEnabled } from "../settings";
import { curatableImportId, syncCurationOpen } from "../importSync";
import { machinePassAuthority, passForConversationAuthority, patchPass, readPassAuthority, passIsLive } from "./store";

type Snapshot = ReturnType<ReturnType<typeof agentRegistry>["readOnlySnapshot"]>;

/** Persisted ownership for observing an admitted scheduled pass. Tool and
 * recovery callers also enforce the memory policy through curatorCallerOf. */
export function curatorOwnerOf(conversationId: string | null, snapshot: Snapshot) {
  if (!conversationId) throw new RoleMemoryRefusal("CURATE_CALLER", "only the live curator conversation may curate rules");
  const id = readOnlyConversationLookupFromSnapshot(snapshot).canonicalConversationId(conversationId as `conversation_${string}`);
  let pass = passForConversationAuthority(id);
  const receipt = registryRowsMatching(snapshot, "receipts", "conversationId", id).find(r => r.conversationId === id && r.agentRole === "curator" && r.clientAttemptId?.startsWith("curate_") && !r.rejection && !["failed", "conflicted"].includes(r.state));
  if (!receipt) throw new RoleMemoryRefusal("CURATE_CALLER", "curator has no admitted pass receipt");
  const conversationRole = conversationAgentRole(snapshot, id);
  if (conversationRole !== "curator" && (conversationRole !== null || receipt.agentRole !== "curator")) {
    throw new RoleMemoryRefusal("CURATE_CALLER", "caller is not a curator");
  }
  const conversation = snapshot.conversations[id];
  const receiptProject = conversationProjectKey(conversation?.projectOwnership, receipt.launchProfile, { project: receipt.explicitProject });
  const held = readPassAuthority(receipt.clientAttemptId!);
  if (!receiptProject || !held || canonicalProject(receiptProject) !== canonicalProject(held.project)
    || receipt.explicitProject && canonicalProject(receipt.explicitProject) !== canonicalProject(held.project)) {
    throw new RoleMemoryRefusal("CURATE_CALLER", "curator receipt belongs to a different project");
  }
  if (!pass) {
    if (held && passIsLive(held) && (!held.conversationId || held.conversationId === id) && machinePassAuthority()?.id === held.id) {
      pass = patchPass(held.id, { conversationId: id, launchId: receipt.launchId, transcriptPath: receipt.artifactPath });
    }
  }
  if (!pass || !passIsLive(pass) || pass.clientAttemptId !== receipt.clientAttemptId || pass.conversationId !== id || machinePassAuthority()?.id !== pass.id) throw new RoleMemoryRefusal("CURATE_CALLER", "this conversation does not own the live pass");
  return pass;
}

/** Admission can precede the launch HTTP response. Bind only its exact receipt. */
export function curatorCallerOf(conversationId: string | null, snapshot: Snapshot) {
  if (!conversationId) throw new RoleMemoryRefusal("CURATE_CALLER", "only the live curator conversation may curate rules");
  const pass = curatorOwnerOf(conversationId, snapshot);
  // The engines position keeps an import pass of the synced import alone (memory-source-switch.md §4.9).
  if ((pass.importBatch && curatableImportId(pass.project) !== pass.importBatch.importId)
    || (!roleMemoryEnabled(pass.project) && !syncCurationOpen(pass.importBatch?.importId, pass.project))) throw new RoleMemoryRefusal("CURATE_CALLER", "only the live curator conversation may curate rules");
  return pass;
}
