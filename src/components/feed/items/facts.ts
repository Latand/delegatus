import { describeMcpCall, isViewerMcpServer, mcpCallStandsAlone } from "@/lib/mcp/presentation";
import { readVisualCall, SHOW_VISUAL } from "@/lib/visual/tool";

import type { CallFacts } from "./call";
import type { AgentLink, CallItem, VisualItem } from "./types";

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

/** The figure a call shows, or the call itself: one that was refused, was
    stopped or cannot be drawn is an ordinary call. */
export function shownFigure(call: CallItem): CallItem | VisualItem {
  if (call.viewer?.tool !== SHOW_VISUAL || call.state === "failed" || call.state === "cancelled") return call;
  const read = readVisualCall(call.viewer.args);
  return read.ok ? { kind: "visual", key: call.key, anchorKey: call.anchorKey, at: call.at, id: call.id, visual: read.visual } : call;
}

export function viewerCall(facts: CallFacts, args: Record<string, unknown>, result: Record<string, unknown> | null): CallItem["viewer"] {
  return facts.kind === "mcp" && isViewerMcpServer(facts.server) ? { tool: facts.tool, args, result } : null;
}
