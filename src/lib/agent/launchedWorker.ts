import { operatorDecisionFormsRequired } from "@/lib/orchestrator/operatorDecisionForms";

/** A conversation another agent or a pipeline launched. The launcher is null
 * when the launch recorded none, as for a pipeline stage. The role decides
 * which Delegatus tools the worker may call. */
export interface LaunchedWorker { launcherConversationId: string | null; agentRole: string | null }

export interface LaunchedWorkerFacts {
  agentRole?: string | null;
  delegationDepth?: number | null;
  launcher?: { conversationId: string } | null;
  parentConversationId?: string | null;
}

/**
 * Tells a launched worker from a conversation a person talks to directly.
 *
 * The launcher stamp decides first: a launch through the Delegatus MCP travels
 * on the operator capability and is recorded at depth 0. A role preset or a
 * lineage parent alone proves nothing, because a person can start either from
 * the board. Seats talk to the operator, so they are never workers. Records
 * from before the depth existed fall back to their lineage parent.
 */
export function launchedWorker(facts: LaunchedWorkerFacts, artifactPath?: string | null): LaunchedWorker | null {
  const launcherConversationId = facts.launcher?.conversationId ?? null;
  const launched = launcherConversationId !== null || (typeof facts.delegationDepth === "number"
    ? facts.delegationDepth > 0
    : Boolean(facts.parentConversationId));
  if (!launched || operatorDecisionFormsRequired(facts.agentRole, artifactPath)) return null;
  return { launcherConversationId, agentRole: facts.agentRole ?? null };
}

type StoredConversation = Omit<LaunchedWorkerFacts, "parentConversationId">
  & { generations: readonly { launchProfile?: { parentConversationId?: string | null } }[] };

/** The same answer from durable records. A successor receipt carries no
 * launcher, so the conversation's birth record leads. */
export function launchedWorkerFromRecords(
  conversation: StoredConversation | null | undefined,
  receipt?: LaunchedWorkerFacts | null,
  artifactPath?: string | null,
): LaunchedWorker | null {
  return launchedWorker({
    agentRole: conversation?.agentRole ?? receipt?.agentRole,
    delegationDepth: conversation?.delegationDepth ?? receipt?.delegationDepth,
    launcher: conversation?.launcher ?? receipt?.launcher,
    parentConversationId: conversation?.generations.at(-1)?.launchProfile?.parentConversationId ?? receipt?.parentConversationId,
  }, artifactPath);
}
