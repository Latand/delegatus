import { agentRegistry, type AgentRegistry, type RegistryFile, type RegistryConversation } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { conversationCatalogEntry } from "@/lib/scanner/conversationCatalog";
import { canRemoveMessage } from "@/lib/team/authorship";
import type { TeamActor } from "@/lib/team/contract";
import { existingTeamStore } from "@/lib/team/store";
import { projectWorkspace } from "@/lib/team/workspaces";
import { AUTHOR_ACCESS_LOST, type MessageOrigin } from "./messageOrigin";
import { resolveQueuedAgent } from "./telegramAuthority";
import { kickStructuredDeliveryQueue } from "./structuredDeliverySignal";

/** Use the author captured before admission, even after a later message,
 * a sender rotation or a restart. Controller continuations have no sender
 * conversation and carry a Telegram fence of their own. */
export function queuedAuthorAccess(
  lookup: (id: string) => RegistryConversation | null,
  conversationId: string,
  origin?: MessageOrigin,
): "allowed" | "denied" | "unknown" {
  if (!origin?.teammate) return "allowed";
  origin = resolveQueuedAgent(lookup, origin);
  if (!origin.teammate) return "allowed";
  if (!origin.teammateId) {
    return origin.kind === "agent" && !origin.conversationId
      && (origin.role === "runtime-host" || origin.role === "startup-recovery" || origin.role === "turbo")
      ? "allowed" : "unknown";
  }
  try {
    const store = existingTeamStore();
    if (!store) return "unknown";
    const revision = store.workspaceAccessRevision();
    const member = store.member(origin.teammateId);
    if (!member) return "unknown";
    if (member.status !== "active") return "denied";
    if (member.role === "owner") return "allowed";
    const conversation = lookup(conversationId);
    const generation = conversation?.generations.at(-1);
    if (!conversation || !generation) return "unknown";
    const project = conversationProjectKey(conversation.projectOwnership, generation.launchProfile)
      ?? conversationCatalogEntry(generation.path)?.project;
    if (!project) return "unknown";
    const workspaceId = projectWorkspace(store, project);
    const allowed = workspaceId && store.workspaceMemberships(member.id).some(row => row.workspaceId === workspaceId);
    if (store.workspaceAccessRevision() !== revision) return "unknown";
    return allowed ? "allowed" : "denied";
  } catch { return "unknown"; }
}

/** Shared by the progress projection and DELETE. Only the server reservation
 * can bind a member to both this operation and its actual recipient. */
export function canDiscardOperation(actor: TeamActor, registry: AgentRegistry, snapshot: RegistryFile,
  operationId: string, recipient?: string): boolean {
  const reservation = snapshot.deliveryOperationOwners[operationId]
    ?? Object.values(snapshot.heldDeliveries).find(row => row.command.operationId === operationId);
  const lookup = (id: string) => registry.conversation(id as ViewerConversationId);
  const recorded = reservation?.command.origin;
  const origin = recorded && resolveQueuedAgent(lookup, recorded);
  if (!canRemoveMessage(actor, origin)) return false;
  if (actor.kind !== "member" || existingTeamStore()?.member(actor.memberId)?.role === "owner") return true;
  if (!reservation || !origin?.teammate || recipient && recipient !== reservation.conversationId) return false;
  return queuedAuthorAccess(lookup, reservation.conversationId, origin) === "allowed";
}

/** The journal owns attempted sends. An account switch can also hold
 * untouched reservations before journal admission. Page only open work
 * and recheck each candidate under the registry writer. */
export async function recheckWaitingMessages(boundRegistry?: AgentRegistry, assertActive?: () => void): Promise<void> {
  assertActive?.();
  const drain = kickStructuredDeliveryQueue();
  if (!drain && !boundRegistry) return;
  await drain;
  const registry = boundRegistry ?? agentRegistry();
  const lookup = (id: string) => registry.conversation(id as ViewerConversationId);
  const waitDeadlineAt = Date.now() + 5_000;
  let after = "";
  for (;;) {
    const page = registry.migrationWorkPage("heldDeliveries", after, 64);
    for (const [key, row] of page) {
      after = key;
      if (!row.command.origin?.teammate || row.attempts || row.state === "delivery-uncertain") continue;
      if (queuedAuthorAccess(lookup, row.conversationId, row.command.origin) !== "denied") continue;
      assertActive?.();
      await registry.deliveryWriteOrBusy({ label: "delivery.author-access", waitDeadlineAt, operationId: row.command.operationId }, () => {
        assertActive?.();
        const current = registry.heldDeliveryById(key);
        if (!current || current.attempts || (current.state !== "held" && current.state !== "assigned")
          || current.command.operationId !== row.command.operationId) return;
        const id = current.conversationId;
        if (queuedAuthorAccess(lookup, id, current.command.origin) === "denied") {
          registry.recordDeliveryOutcome(key, "failed", AUTHOR_ACCESS_LOST, "lost");
        }
      });
    }
    if (page.length < 64) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}
