import type { NextRequest } from "next/server";
import { callerConversationId, directOperatorActivityAuthority } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { ownerToolsProposerAuthority } from "./ownerToolsSwitch";
import { guardOwnerHistoryRoute } from "./routeGuard";
import type { OwnerChatContext } from "./ownerChats";

/**
 * A request that names no conversation is the operator only with a verified
 * browser session or the operator token. The MCP server's own service claim
 * proves which process calls and nobody behind it, so an unidentified MCP
 * session, a worker known only by its process ancestry, an OAuth client and a
 * capability the registry does not know are all refused.
 */
const provenOperator = (request: NextRequest) =>
  !request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER) && directOperatorActivityAuthority(request).ok;

/**
 * Who may use the owner's private chats, Business replies and chat memory
 * (docs/design/clone-telegram-hands.md §2.1): the installation operator from
 * the browser, the operator's own root conversation, or a designated seat.
 * Group history stays open to every installation agent; these actions do not.
 * The caller is judged by the rule the owner-tools proposal uses, so a trusted
 * requester's or guest's conversation stays refused after its run settles, and
 * unreadable relay records refuse everyone. A live relay reply is refused by
 * the route guard. `authorized` runs before any call and again before each send.
 */
export function ownerChatCaller(request: NextRequest, isSeat?: (conversation: string) => boolean): Required<Pick<OwnerChatContext, "caller" | "authorized">> {
  const conversation = callerConversationId(request);
  return { caller: conversation ?? "operator", authorized: () => {
    try {
      if (guardOwnerHistoryRoute(request) !== null || callerConversationId(request) !== conversation) return false;
      return conversation === null ? provenOperator(request) : ownerToolsProposerAuthority(request, isSeat).check() !== "owner-relay";
    } catch { return false; }
  } };
}
