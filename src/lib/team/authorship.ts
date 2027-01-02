import type { MessageAuthorClaim, PriorSubmission, TeamActor } from "./contract";
import { recordMessageAuthor } from "./events";
import { admitTextAuthor, storedTextAuthor, type MessageOrigin } from "@/lib/runtime/messageOrigin";
import { existingTeamStore } from "./store";
import { conversationSubject, recordConversationEvent } from "./subjects";

/** Persist before handing a person's input to an agent, including answers and
 * queue edits. A refused or uncertain dispatch conservatively keeps the fence.
 * Feed attribution remains first-author-wins and is settled separately. */
export function admitConversationMember(actor: TeamActor, conversationId: string | null, path?: string | null): void {
  if (actor.kind !== "member") return;
  const store = existingTeamStore();
  const member = store?.member(actor.memberId);
  if (!store || member?.status !== "active") throw new Error("conversation authority is unavailable");
  // Authority is read by canonical id, so an alias must not record elsewhere.
  const id = conversationSubject(conversationId ? { conversationId } : { path })?.id || conversationId;
  if (!id) {
    if (member.role === "owner") return;
    throw new Error("conversation authority target is unavailable");
  }
  store.admitConversationMember(id, actor.memberId);
}

/** Older queues recorded only the teammate flag. The submission key is
 * client-chosen, so a match in another conversation proves nothing. A failed
 * read returns null. A successful miss leaves the identity absent. */
export function recoverPersonOrigin(origin: MessageOrigin | undefined, conversationId: string, key?: string | null): MessageOrigin | null {
  if (origin && (origin.kind !== "operator" || !origin.teammate || origin.teammateId)) return origin;
  try {
    const store = existingTeamStore();
    const author = key && store?.messageAuthors([key]).get(key);
    if (!author || author.conversationId !== conversationId) return storedTextAuthor(origin);
    if (!store?.member(author.memberId)) return { kind: "operator", teammate: true };
    return { ...origin, kind: "operator", teammate: true, teammateId: author.memberId };
  } catch { return null; }
}

/** Only a live owner or the person behind this specific admission can
 * withdraw a waiting message. Never use a client-supplied authorship claim. */
export function canRemoveMessage(actor: TeamActor, origin?: MessageOrigin): boolean {
  if (actor.kind === "operator") return !origin?.teammate;
  if (actor.kind !== "member") return false;
  const member = existingTeamStore()?.member(actor.memberId);
  return member?.status === "active" && (member.role === "owner" || origin?.teammateId === member.id);
}

/** The origin of input typed in the app. A person who is not proven to be the
 * active owner is marked, so a queued message keeps that fact until it runs. */
export function personMessageOrigin(actor: TeamActor): MessageOrigin {
  if (actor.kind !== "member") return admitTextAuthor({ kind: "operator" }, null);
  try {
    const member = existingTeamStore()?.member(actor.memberId);
    if (member?.role === "owner" && member.status === "active") return admitTextAuthor({ kind: "operator" }, null);
  } catch { /* unread membership proves no owner */ }
  return admitTextAuthor({ kind: "operator" }, actor.memberId);
}

/*
 * Who sent a message (sign-in-and-team §7.1), in two steps around the send.
 *
 * The submission id is chosen by the browser, and every browser can read the
 * ids of delivered messages from `/api/log/provenance`. Stamping it before the
 * host answered let a member name someone else's id — a message sent before
 * the team existed, a task send, an agent relay — and become its author even
 * though the host refused the reuse. So the claim is taken BEFORE the send,
 * only for an id no delivery record and no author row knows, and it is
 * settled AFTER, only when the host admitted the submission. A claim that is
 * never settled leaves nothing behind.
 *
 * `unknown` counts as fresh. It is the delivery record saying its history for
 * this conversation was compacted, so an absent id is not proof of nothing
 * sent; but the records that let the feed join an old message to its id are
 * the ones compaction removed, so a new send under such an id names only
 * itself. The author row is bound to the conversation, and the feed reads it
 * back only for that conversation.
 */

export function claimMessageAuthor(input: {
  actor: TeamActor;
  clientMessageId: string;
  conversationId: string | null;
  text: string;
  path?: string | null;
  priorSubmission: () => PriorSubmission;
}): MessageAuthorClaim | null {
  if (input.actor.kind !== "member") return null;
  const clientMessageId = input.clientMessageId.trim();
  if (!clientMessageId || !input.conversationId) return null;
  try {
    const store = existingTeamStore();
    if (!store) return null;
    /* The first author stands: a member's own retry finds its row here. */
    if (store.messageAuthors([clientMessageId]).size) return null;
    if (input.priorSubmission() === "admitted") return null;
  } catch {
    /* a record that cannot be read proves nothing fresh */
    return null;
  }
  return {
    actor: input.actor,
    clientMessageId,
    conversationId: input.conversationId,
    text: input.text,
    path: input.path ?? null,
  };
}

/** Records the claim once the host admitted the submission. Never throws. */
export function settleMessageAuthor(claim: MessageAuthorClaim | null): void {
  if (!claim) return;
  recordMessageAuthor({
    actor: claim.actor,
    clientMessageId: claim.clientMessageId,
    conversationId: claim.conversationId,
    text: claim.text,
  });
  recordConversationEvent({ actor: claim.actor, action: "message.sent", conversationId: claim.conversationId, path: claim.path });
}
