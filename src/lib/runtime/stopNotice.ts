import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import type { AgentRegistry } from "@/lib/agent/registry";
import { redactBounded } from "@/lib/monitor/redact";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { conversationCatalogEntry } from "@/lib/scanner/conversationCatalog";
import type { RuntimeStopNotice } from "./contracts";

/** Resolve once from the admitted conversation, before teardown can remove
 * the host. A caller cannot supply a project or a recipient. */
export function agentStopNotice(conversation: ReturnType<AgentRegistry["conversation"]>,
  action: "interrupt" | "kill", reason?: string): RuntimeStopNotice | undefined {
  if (!conversation) return;
  const project = conversationProjectKey(conversation.projectOwnership, conversation.generations.at(-1)?.launchProfile,
    { get project() { return conversationCatalogEntry(conversation.id)?.project; } });
  if (!project || project === "project_unresolved" || isLegatusProject(project)) return;
  return { project, reason: redactBounded(reason || (action === "kill" ? "Explicit host termination" : "Explicit turn interruption"), 2000) };
}
