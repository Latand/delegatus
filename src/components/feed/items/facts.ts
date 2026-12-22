import { describeMcpCall, isViewerMcpServer, mcpCallStandsAlone } from "@/lib/mcp/presentation";

import type { CallFacts } from "./call";
import type { AgentLink, CallItem } from "./types";

/* What a call's facts lead to, for a recorded call and a live one alike. */

/** Most calls name no agent, carry no link and no picture. */
export const NONE: never[] = [];
const NO_LINKS = { agents: NONE, links: NONE, alone: false };

export function agentLinks(facts: CallFacts, viewer: CallItem["viewer"], nativeId: string | null): Pick<CallItem, "agents" | "links" | "alone"> {
  if (viewer) {
    const links = describeMcpCall(viewer.tool, viewer.args, viewer.result ?? undefined).links;
    const alone = mcpCallStandsAlone(viewer.tool);
    return {
      links, alone,
      agents: alone ? links.filter((link) => link.kind === "conversation").map((link): AgentLink => ({
        conversationId: link.id, nativeId: null, name: "", creates: link.creates === true,
      })) : NONE,
    };
  }
  if (facts.kind !== "agent") return NO_LINKS;
  return {
    agents: nativeId || facts.name ? [{ conversationId: null, nativeId, name: facts.name, creates: facts.act === "start" }] : NONE,
    links: NONE,
    alone: facts.act === "start" || facts.act === "message",
  };
}

export function viewerCall(facts: CallFacts, args: Record<string, unknown>, result: Record<string, unknown> | null): CallItem["viewer"] {
  return facts.kind === "mcp" && isViewerMcpServer(facts.server) ? { tool: facts.tool, args, result } : null;
}
