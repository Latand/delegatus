import { registryRowsMatching } from "@/lib/agent/sqliteRegistryStore";
import { orchestratorSeatSlotFor } from "@/lib/orchestrator/seats";
import type { AgentRegistry, RegistryFile } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { isOpaqueProjectKey, projectDisplayName } from "@/lib/displayNames";
import { projectAliasSnapshot, recordedProjectRemote } from "@/lib/projects/aliases";
import { projectInfoFromCwd } from "@/lib/scanner/describe";

import { messageOriginConversationId, messageOriginRole, type MessageOrigin } from "./messageOrigin";

/** The names a sender's project can be stamped with, best first: the recorded
 * name, the one its directory gives, the repository's, the readable key. */
function* projectNames(project: string, info: { project: string; displayName: string } | null): Generator<string> {
  try {
    const named = projectAliasSnapshot().displayNames[project];
    if (named) yield named;
  } catch { /* use the source cwd or recorded remote */ }
  if (info?.project === project) yield info.displayName;
  try {
    const remote = recordedProjectRemote(project);
    const name = remote?.replace(/\.git$/, "").split(/[/:]/).at(-1);
    if (name && name.length <= 120) yield name;
  } catch { /* the remote is optional presentation evidence */ }
  if (!isOpaqueProjectKey(project)) yield projectDisplayName(project);
}

function senderProjectName(project: string | null, cwd?: string | null): string | null {
  const info = cwd ? projectInfoFromCwd(cwd) : null;
  if (!project) return info?.displayName ?? null;
  return projectNames(project, info).next().value ?? null;
}

/** Every name a message from this project may carry. `cwd` is where one of its
 * conversations works. A stored name outlives a rename, so none stands alone. */
export function senderProjectNames(project: string, cwd?: string | null): string[] {
  return [...projectNames(project, cwd ? projectInfoFromCwd(cwd) : null)];
}

/** Capture the sender while the server still knows its registry identity.
 * The resulting origin is persisted with the delivery and survives retries,
 * seat rotation and a later change to the project's display name. */
export function agentMessageOrigin(
  snapshot: RegistryFile,
  conversationId: string | null,
  role?: string | null,
): MessageOrigin {
  const conversation = conversationId?.startsWith("conversation_")
    ? snapshot.conversations[conversationId as ViewerConversationId] : undefined;
  const receipt = !conversation && conversationId
    ? registryRowsMatching(snapshot, "receipts", "conversationId", conversationId)[0]
    : undefined;
  const profile = conversation?.generations.at(-1)?.launchProfile ?? receipt?.launchProfile;
  const cwd = profile?.cwd ?? receipt?.cwd;
  const project = conversationProjectKey(conversation?.projectOwnership, profile, { project: receipt?.explicitProject, cwd });
  const projectName = senderProjectName(project, cwd);
  const senderRole = messageOriginRole(role ?? conversation?.agentRole ?? receipt?.agentRole ?? "agent");
  const sourceId = messageOriginConversationId(conversation?.id ?? receipt?.conversationId ?? conversationId);
  return {
    kind: "agent",
    ...(senderRole ? { role: senderRole } : {}),
    ...(projectName ? { project: projectName } : {}),
    ...(sourceId ? { conversationId: sourceId } : {}),
  };
}

/** First-party controller messages have a role and known project, but no
 * conversation of their own to link. */
export function delegatusMessageOrigin(role: string, project?: string | null, cwd?: string | null): MessageOrigin {
  const senderRole = messageOriginRole(role);
  const projectName = senderProjectName(project ?? null, cwd);
  return { kind: "agent", ...(senderRole ? { role: senderRole } : {}), ...(projectName ? { project: projectName } : {}) };
}

export function delegatusOriginForRecipient(snapshot: RegistryFile, conversationId: string, role: string): MessageOrigin {
  const conversation = snapshot.conversations[conversationId as ViewerConversationId];
  const profile = conversation?.generations.at(-1)?.launchProfile;
  return delegatusMessageOrigin(role, conversationProjectKey(conversation?.projectOwnership, profile), profile?.cwd);
}

/** Resolve both addresses before granting priority. Sender roles and project
 * names in a message are presentation data, never a seat designation. */
export function urgentSeatRecipient(registry: AgentRegistry, sender: string | null | undefined,
  conversationId: string, transcriptPath = ""): ViewerConversationId | null {
  if (!sender || (!conversationId && !transcriptPath)) return null;
  const byId = conversationId ? registry.conversation(conversationId as ViewerConversationId) : null;
  const byPath = transcriptPath ? registry.conversationForPath(transcriptPath) : null;
  const target = byId ?? byPath;
  if (!target || target.id === sender || (conversationId && !byId) || (transcriptPath && byPath?.id !== target.id)) return null;
  const project = conversationProjectKey(target.projectOwnership, target.generations.at(-1)?.launchProfile);
  return project && orchestratorSeatSlotFor(project).active?.conversationId === sender ? target.id : null;
}
