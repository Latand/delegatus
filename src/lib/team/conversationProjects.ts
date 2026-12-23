import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { agentRegistry } from "@/lib/agent/registry";
import { conversationCatalogEntry } from "@/lib/scanner/conversationCatalog";
import { openCodeSessionId } from "@/lib/scanner/opencodeNative";
import type { TaskAssignment } from "@/lib/tasks/types";

/** The project a conversation belongs to, from persisted ownership: by its id,
    its transcript path, or `spawn:<launch id>`. Null when no record says. */
export function conversationProjectOf(identity: string, options?: { skipColdKeyInitialization?: boolean }): string | null {
  if (openCodeSessionId(identity)) {
    const entry = conversationCatalogEntry(identity);
    return entry?.engine === "opencode" ? entry.project : null;
  }
  const registry = agentRegistry();
  if (identity.startsWith("spawn:")) {
    const receipt = registry.spawnReceipt(identity.slice(6));
    const owner = receipt ? registry.conversation(receipt.conversationId, options) : null;
    return receipt ? conversationProjectKey(owner?.projectOwnership, receipt.launchProfile) : null;
  }
  const conversation = identity.startsWith("conversation_")
    ? registry.conversation(identity as `conversation_${string}`, options)
    : registry.conversationForPath(identity, options);
  const profile = conversation?.generations.at(-1)?.launchProfile ?? registry.launchProfileForPath(identity, options);
  const entry = conversationCatalogEntry(identity);
  return conversationProjectKey(conversation?.projectOwnership, profile, entry ? { project: entry.project } : {});
}

type Assigned = Pick<TaskAssignment, "conversationId" | "launchId" | "path">;

/** Whether a reader sees an assignment of a task: they do when they read the
    project of its own conversation. A lane of another project can put its
    conversation on a task, and that lane may since have closed or been
    archived, so no list of lanes answers this. A conversation no record places
    is withheld. */
export function assignmentReader(reads: (project: string) => boolean): (row: Assigned) => boolean {
  const projects = new Map<string, string | null>();
  const projectOf = (identity: string) => {
    if (!projects.has(identity)) projects.set(identity, conversationProjectOf(identity));
    return projects.get(identity)!;
  };
  return row => {
    for (const identity of [row.conversationId, row.launchId ? `spawn:${row.launchId}` : null, row.path]) {
      const project = identity ? projectOf(identity) : null;
      if (project) return reads(project);
    }
    return false;
  };
}
