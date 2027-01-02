import { agentRegistry, type AgentRegistry, type RegistryFile, type RegistryConversation } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { conversationCatalogEntry } from "@/lib/scanner/conversationCatalog";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { orchestratorSeatForOrUnknown } from "@/lib/orchestrator/seats";
import { MEMBER_WORKSPACE_SET } from "@/lib/team/workspacePrincipal";
import { workspaceScope } from "@/lib/team/workspaceAccess";
import { canRemoveMessage, recoverPersonOrigin } from "@/lib/team/authorship";
import type { TeamActor } from "@/lib/team/contract";
import { existingTeamStore } from "@/lib/team/store";
import { projectWorkspace } from "@/lib/team/workspaces";
import { AUTHOR_ACCESS_LOST, AUTHOR_NOT_FOUND, type MessageOrigin } from "./messageOrigin";
import { kickStructuredDeliveryQueue } from "./structuredDeliverySignal";

/** Use the author captured before admission, even after a later message,
 * a sender rotation or a restart. Controller continuations have no sender
 * conversation and carry a Telegram fence of their own. */
export function queuedAuthorAccess(
  lookup: (id: string) => RegistryConversation | null,
  conversationId: string,
  origin?: MessageOrigin,
): "allowed" | "denied" | "unknown" {
  return projectAuthorAccess(origin, () => {
    const conversation = lookup(conversationId);
    const generation = conversation?.generations.at(-1);
    if (!conversation || !generation) return null;
    const project = conversationProjectKey(conversation.projectOwnership, generation.launchProfile)
      ?? conversationCatalogEntry(generation.path)?.project;
    if (!project) return null;
    return { project, conversation, generation };
  });
}

/** Cloud submissions have a target project before a local conversation exists. */
export function projectAuthorAccess(origin: MessageOrigin | undefined, target: () => {
  project: string;
  conversation?: RegistryConversation;
  generation?: RegistryConversation["generations"][number];
} | null): "allowed" | "denied" | "unknown" {
  for (const teammateId of origin?.contributors ?? []) {
    const access = projectAuthorAccess({ kind: "operator", teammate: true, teammateId }, target);
    if (access !== "allowed") return access;
  }
  if (!origin?.teammate) return "allowed";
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
    const recipient = target();
    if (!recipient) return "unknown";
    const { project, conversation, generation } = recipient;
    let allowed: boolean;
    if (isLegatusProject(project)) {
      // Only a Legatus bound to this member can use their set of projects.
      if (!conversation || !generation) return "unknown";
      let binding = generation.launchProfile.workspace;
      if (!binding) {
        const seats = orchestratorSeatForOrUnknown(project);
        if (!seats) return "unknown";
        binding = [seats.pending, seats.active].find(seat => seat?.conversationId === conversation.id)?.workspace;
      }
      allowed = binding?.workspaceId === MEMBER_WORKSPACE_SET && binding.memberId === member.id
        && workspaceScope(store, member.id).projectFilter.allowed.length > 0;
    } else {
      const workspaceId = projectWorkspace(store, project);
      allowed = !!workspaceId && store.workspaceMemberships(member.id).some(row => row.workspaceId === workspaceId);
    }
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
  const recovered = recorded && reservation && recoverPersonOrigin(recorded, reservation.conversationId, reservation.clientMessageId);
  const origin = recovered ?? recorded;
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
  await Promise.all([drain, recheckHeldMessages(boundRegistry ?? agentRegistry(), assertActive)]);
}

async function recheckHeldMessages(registry: AgentRegistry, assertActive?: () => void): Promise<void> {
  const lookup = (id: string) => registry.conversation(id as ViewerConversationId);
  const refusal = (id: string, origin: MessageOrigin | undefined, key: string | null) => {
    const recovered = origin && recoverPersonOrigin(origin, id, key);
    if (!recovered) return null;
    if (recovered.teammate && !recovered.teammateId && (recovered.kind === "operator" || recovered.conversationId || recovered.role === "pipeline")) return AUTHOR_NOT_FOUND;
    return queuedAuthorAccess(lookup, id, recovered) === "denied" ? AUTHOR_ACCESS_LOST : null;
  };
  const waitDeadlineAt = Date.now() + 5_000;
  let after = "";
  for (;;) {
    const page = registry.migrationWorkPage("heldDeliveries", after, 64);
    for (const [key, row] of page) {
      after = key;
      if ((!row.command.origin?.teammate && !row.command.origin?.contributors?.length) || row.attempts || row.state === "delivery-uncertain") continue;
      if (!refusal(row.conversationId, row.command.origin, row.clientMessageId)) continue;
      assertActive?.();
      await registry.deliveryWriteOrBusy({ label: "delivery.author-access", waitDeadlineAt, operationId: row.command.operationId }, () => {
        assertActive?.();
        const current = registry.heldDeliveryById(key);
        if (!current || current.attempts || (current.state !== "held" && current.state !== "assigned")
          || current.command.operationId !== row.command.operationId) return;
        const reason = refusal(current.conversationId, current.command.origin, current.clientMessageId);
        if (reason) registry.recordDeliveryOutcome(key, "failed", reason, "lost");
      });
    }
    if (page.length < 64) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}
