import type { RegistryConversation } from "@/lib/agent/registry";
import { orchestratorWorkspacePrincipalsOrUnknown } from "@/lib/orchestrator/seats";
import { existingTeamStore, type TeamStore } from "@/lib/team/store";
import { conversationWorkspaceReach } from "@/lib/team/workspacePrincipal";

import type { MessageOrigin } from "./messageOrigin";

type ConversationLookup = (id: string) => RegistryConversation | null;

/**
 * Whether the owner's Telegram stays out of this conversation right now. The
 * durable grant says what a conversation may hold; this says who it works for:
 * a teammate's designation, launch or latest message withholds the connector,
 * and so does authority that cannot be read. An installation-owned seat keeps
 * it whoever writes (docs/design/workspaces.md §14).
 *
 * `teammateInput` asks about one message a teammate wrote, which only such a
 * seat may run with the connector, whoever has written since.
 */
export function telegramWithheld(lookup: ConversationLookup, conversationId: string | null | undefined, teammateInput = false): boolean {
  try {
    const store = existingTeamStore();
    if (!store) return teammateInput;
    const id = conversationId ? lookup(conversationId)?.id ?? conversationId : null;
    const seats = orchestratorWorkspacePrincipalsOrUnknown();
    if (!id || !seats) return true;
    const seat = seats.get(id);
    if (seat?.workspace && !seat.fromMessage) {
      const member = store.member(seat.workspace.memberId);
      if (member?.role !== "owner" || member.status !== "active") return true;
    }
    const reach = conversationWorkspaceReach(lookup, id, store);
    return reach.principal !== null || (teammateInput && (!seat || reach.fromMessage));
  } catch { return true; }
}

/** Recorded for a sender whose authority cannot be read. No member has this
 * id, so every reader answers it the way it answers a removed member. */
const UNREADABLE_SENDER = "unreadable-sender";

/** The member an agent's message speaks for: the current authority of the
 * conversation that wrote it. Null for the owner's agents and installation
 * seats, and for controller messages, which name no conversation. */
function senderMember(lookup: ConversationLookup, origin: MessageOrigin | undefined, store: TeamStore): string | null {
  if (origin?.kind !== "agent" || !origin.conversationId) return null;
  try {
    if (!lookup(origin.conversationId)) return UNREADABLE_SENDER;
    return conversationWorkspaceReach(lookup, origin.conversationId, store).principal?.memberId ?? null;
  } catch { return UNREADABLE_SENDER; }
}

/** Whether a person other than the owner, or an agent working for one, wrote it. */
export function isTeammateInput(lookup: ConversationLookup, origin: MessageOrigin | undefined): boolean {
  if (origin?.teammate) return true;
  try {
    const store = existingTeamStore();
    return store !== null && senderMember(lookup, origin, store) !== null;
  } catch { return origin?.kind === "agent" && Boolean(origin.conversationId); }
}

/**
 * Run on every agent's input before anything is reserved or a host is started
 * for it. A member's agent carries the member's authority to the conversation
 * it writes to, so the next start and the next agent down the chain see it.
 * Returns the origin to persist, marked so the fact outlives a later change of
 * the sender. Throws when the authority cannot be recorded; nothing may be
 * delivered then. An installation seat's own authority stands whoever writes.
 */
export function admitAgentInput<T extends MessageOrigin | undefined>(lookup: ConversationLookup, origin: T, targetId: string | null | undefined): T {
  if (origin?.kind !== "agent" || !isTeammateInput(lookup, origin)) return origin;
  const marked = { ...origin, teammate: true as const };
  let store: TeamStore | null;
  // An unreadable team store already withholds the connector everywhere.
  try { store = existingTeamStore(); } catch { return marked; }
  const memberId = store && senderMember(lookup, origin, store);
  const target = targetId ? lookup(targetId)?.id : null;
  if (store && memberId && target && target !== lookup(origin.conversationId!)?.id && telegramWithheld(lookup, target, true)) {
    store.admitConversationMember(target, memberId);
  }
  return marked;
}

/** Whether a teammate's input must stay out of Codex's own queue. Codex sends
 * a retained entry itself after a restart, when no check can stop it, and that
 * restart may hold the connector. Delegatus keeps the input until idle. */
export function teammateInputHeldFromNativeQueue(lookup: ConversationLookup, conversationId: string, origin: MessageOrigin | undefined): boolean {
  return lookup(conversationId)?.generations.at(-1)?.launchProfile.mcpServers.includes("telegram") === true
    && isTeammateInput(lookup, origin) && telegramWithheld(lookup, conversationId, true);
}
