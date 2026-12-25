import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { agentRegistry } from "@/lib/agent/registry";
import { readOrchestratorSeatFileOrNull } from "@/lib/orchestrator/seats";
import { canonicalProject } from "@/lib/projects/aliases";
import { conversationCatalogEntry } from "@/lib/scanner/conversationCatalog";
import type { IssueReportPreview } from "./store";

type ConversationProject = (conversationId: string) => string | null | undefined;

const recordedConversationProject: ConversationProject = (conversationId) => {
  if (!conversationId.startsWith("conversation_")) return null;
  try {
    const conversation = agentRegistry().conversation(conversationId as `conversation_${string}`);
    return conversation && conversationProjectKey(conversation.projectOwnership, conversation.generations.at(-1)?.launchProfile,
      { project: conversationCatalogEntry(conversationId)?.project });
  } catch {
    return null; // Unreadable evidence proves no owner.
  }
};

/** The one project proved to own a preview, or undefined.
 * Previews written before they carried a project are resolved from server
 * records of their author: the author's seat lineage when it names exactly one
 * project, else the project recorded for the author's conversation. A copied
 * form or a shown marker proves nothing. */
export function issueReportProject(preview: Pick<IssueReportPreview, "createdBy" | "project">,
  conversationProject: ConversationProject = recordedConversationProject): string | undefined {
  if (preview.project) return canonicalProject(preview.project);
  const author = preview.createdBy;
  if (!author) return undefined;
  const seats = readOrchestratorSeatFileOrNull();
  const projects = new Set([
    ...Object.values(seats?.seats ?? {}), ...(seats?.seatLineage ?? []), ...(seats?.revocations ?? []),
  ].filter(row => row.conversationId === author).map(row => canonicalProject(row.project)));
  if (projects.size) return projects.size === 1 ? [...projects][0] : undefined;
  const recorded = conversationProject(author);
  return recorded ? canonicalProject(recorded) : undefined;
}
