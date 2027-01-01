import type { RegistryConversation } from "@/lib/agent/registry";
import { orchestratorWorkspacePrincipalsOrUnknown } from "@/lib/orchestrator/seats";
import { existingTeamStore, UNREADABLE_SENDER, type TeamStore } from "@/lib/team/store";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { conversationWorkspaceReach, memberWorkspacePrincipal, type WorkspacePrincipal } from "@/lib/team/workspacePrincipal";

import type { MessageOrigin } from "./messageOrigin";

type ConversationLookup = (id: string) => RegistryConversation | null;

/**
 * Whether the owner's Telegram stays out of this conversation right now. The
 * durable grant says what a conversation may hold; this says who it works for:
 * a teammate's designation, launch or latest message withholds the connector,
 * and so does authority that cannot be read. An installation-owned seat keeps
 * it whoever writes, and a teammate's message to that seat takes it from none
 * of the seat's agents (docs/design/workspaces.md §14).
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
    const reach = conversationWorkspaceReach(lookup, id, store, true);
    return reach.principal !== null || (teammateInput && (!seat || reach.fromMessage));
  } catch { return true; }
}

/**
 * Whom a conversation's own actions speak for: its workspace reach, or the
 * teammate whose input its running turn carries after the owner wrote last.
 * What it sends and what it launches take this authority. Null for the owner's
 * turns and for installation seats. Throws when it cannot be read.
 */
export function turnWorkspacePrincipal(lookup: ConversationLookup, conversationId: string | null, store = existingTeamStore(), throughInstallationSeats = false): WorkspacePrincipal | null {
  const { principal } = conversationWorkspaceReach(lookup, conversationId, store, throughInstallationSeats);
  const conversation = conversationId ? lookup(conversationId) : null;
  if (principal || !store || !conversation || !telegramWithheld(lookup, conversation.id, true)) return principal;
  const memberId = store.turnTeammate(conversation.id);
  return memberId ? memberWorkspacePrincipal(store, memberId,
    conversationProjectKey(conversation.projectOwnership, conversation.generations.at(-1)?.launchProfile)) : null;
}

/** The member an agent's message speaks for. Null for the owner's agents and
 * installation seats, and for controller messages, which name no conversation. */
function senderMember(lookup: ConversationLookup, origin: MessageOrigin | undefined, store: TeamStore): string | null {
  if (origin?.kind !== "agent" || !origin.conversationId) return null;
  try {
    if (!lookup(origin.conversationId)) return UNREADABLE_SENDER;
    return turnWorkspacePrincipal(lookup, origin.conversationId, store, true)?.memberId ?? null;
  } catch { return UNREADABLE_SENDER; }
}

/** Older admissions and an unavailable sender read carry only the durable
 * sender id. Resolve those again without replacing a known author. */
export function resolveQueuedAgent(lookup: ConversationLookup, origin: MessageOrigin): MessageOrigin {
  if (origin.kind !== "agent" || !origin.conversationId || !origin.teammate || origin.teammateId) return origin;
  try {
    const store = existingTeamStore();
    if (!store) return origin;
    const id = senderMember(lookup, origin, store);
    if (id === UNREADABLE_SENDER) return origin;
    if (id) return { ...origin, teammateId: id };
    const owner = { ...origin };
    delete owner.teammate;
    return owner;
  } catch { return origin; }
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
  if (origin?.kind !== "agent" || !origin.conversationId) return origin;
  let store: TeamStore | null;
  try { store = existingTeamStore(); } catch { return { ...origin, teammate: true }; }
  if (!store) return origin;
  const memberId = origin.teammateId ?? senderMember(lookup, origin, store);
  if (!memberId) return origin;
  const target = targetId ? lookup(targetId)?.id : null;
  const sender = lookup(origin.conversationId);
  // A missing sender withholds Telegram permanently. A transient read on
  // a known sender is retried before delivery without poisoning the target.
  if (target && target !== sender?.id && (memberId !== UNREADABLE_SENDER || !sender) && telegramWithheld(lookup, target, true)) {
    store.admitConversationMember(target, memberId);
  }
  return memberId === UNREADABLE_SENDER ? { ...origin, teammate: true } : { ...origin, teammate: true, teammateId: memberId };
}

/** Whether an input must stay out of Codex's own queue. Codex starts a retained
 * entry itself, after a turn or a restart, with no Delegatus write that could
 * record or check whose turn it is. Delegatus therefore keeps every teammate's
 * input until the conversation is idle and opens its turn. The grant and the
 * seat do not matter: either can change while an entry waits. */
export function teammateInputHeldFromNativeQueue(lookup: ConversationLookup, origin: MessageOrigin | undefined): boolean {
  return isTeammateInput(lookup, origin);
}

function telegramGranted(lookup: ConversationLookup, conversationId: string): boolean {
  return lookup(conversationId)?.generations.at(-1)?.launchProfile.mcpServers.includes("telegram") === true;
}

/**
 * Recorded at every write to an engine, whatever the conversation is granted,
 * for {@link turnWorkspacePrincipal} and for a turn cut later. The owner, or an
 * agent of theirs, clears the record where the turn can hold nobody else's:
 * this input opens it, or the host runs with the connector, which outside an
 * installation seat takes no teammate's input. A controller message names no
 * author and clears nothing.
 * Throws when a teammate's input cannot be recorded; it is not written then.
 */
export function recordTurnInput(lookup: ConversationLookup, conversationId: string, origin: MessageOrigin | undefined, opensTurn: boolean, connector: boolean): void {
  const teammate = isTeammateInput(lookup, origin);
  if (!teammate && !(origin?.kind === "operator" || origin?.conversationId)) return;
  if (!teammate && !opensTurn && !(connector && telegramWithheld(lookup, conversationId, true))) return;
  try { existingTeamStore()?.recordTurnInput(lookup(conversationId)!.id, teammate, origin?.teammateId); }
  catch (error) { if (teammate) throw error; /* an uncleared record only withholds */ }
}

/** The team store, where the turn being resumed could carry a teammate's input:
 * the conversation holds the grant and is no installation seat, whose turns are
 * its own. */
function cutTurnStore(lookup: ConversationLookup, conversationId: string): TeamStore | null {
  if (!telegramGranted(lookup, conversationId)) return null;
  const store = existingTeamStore();
  return store && telegramWithheld(lookup, conversationId, true) ? store : null;
}

/** Whether the conversation's newest turn carries a teammate's input.
 * Unreadable authorship counts as one. */
export function turnHasTeammateInput(lookup: ConversationLookup, conversationId: string): boolean {
  try { return Boolean(cutTurnStore(lookup, conversationId)?.turnTeammate(lookup(conversationId)!.id)); }
  catch { return true; }
}

/**
 * Asked before a host is started for a cut turn's continuation, which carries
 * the authority of the turn it resumes. Where a teammate gave that turn input
 * they become the conversation's latest author again, as if they had sent the
 * continuation, so every start withholds the connector until the owner's next
 * own message. The caller marks the continuation as a teammate's input; if the
 * authority could not be recorded, a host with the connector refuses it.
 */
export function carryCutTurn(lookup: ConversationLookup, conversationId: string, cutId: string | null = null): boolean {
  try { return cutTurnStore(lookup, conversationId)?.carryCutTurn(lookup(conversationId)!.id, cutId) ?? false; }
  catch { return true; }
}
