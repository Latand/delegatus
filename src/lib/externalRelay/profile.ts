import { ownerRequesterTrigger, requesterTrigger, type ExternalRelayRequest, type ExternalRelayRequester } from "./protocol";
import { readRelayStore, type PairedRelay, type RelayTargetSettings } from "./store";
import type { OwnerBridgeContext } from "./ownerBridgeContext";
import { bindRequesterEntry, canonicalRelayProject, requesterEntries, type RelayRunEntry } from "./trustedRequesters";
import { RELAY_MEMBER_ANSWERS_PER_HOUR } from "./settingsView";

/**
 * What one relay answer may use (relay.md §B.6). Every requester gets the
 * restricted profile as the default. Host access is selected separately by
 * elevatedRequesterFor, after strict wire parsing.
 */
export type RelayAnswerProfile = { webSearch: boolean; pageRead?: boolean; owner?: true; prototype?: string };

export type OwnerInstruction = { localContext?: import("./ownerOutboundContext").OwnerOutboundContext | null; messageId: string; text: string; requestText: string | null; bridgeReport?: OwnerBridgeContext | null; publications?: import("./ownerPublications").OwnerPublication[] | null; entry?: RelayRunEntry; forward?: import("./ownerForward").OwnerForward;
  /** Captured from operator settings for a verified owner claim. Null means no supported setting was available. */
  serviceLanguage?: import("./protocol").RelayServiceStatus["language"];
};
/** Keep prompt and chain identity tied to the author of the message being answered. */
export function effectiveRequester(request: ExternalRelayRequest): ExternalRelayRequest["input"]["requester"] {
  const requester = request.input.requester;
  const trigger = request.input.respond_to && request.input.conversation.find(message => message.id === request.input.respond_to);
  if (!requester) return requester;
  const member = (key: string) => ({ ...requester, key, is_admin: false, can_restrict_members: false,
    can_delete_messages: false, is_owner: false, is_anonymous_admin: false });
  if (!trigger || trigger.author.self) return member(requester.key);
  if (!requesterTrigger(request.input) || requester.is_owner && !ownerRequesterTrigger(request.input)) return member(trigger.author.key);
  return requester;
}
/** A verified Telegram private owner destination must match the paired user.
 * Group destinations and opaque requester keys carry no comparable user ID. */
export function ownerBindingRefusal(relay: Pick<PairedRelay, "owner">, request: ExternalRelayRequest): string | null {
  const chatId = request.owner_delivery?.chat_id;
  if (chatId !== undefined && chatId > 0 && relay.owner.namespace === "telegram" && String(chatId) !== relay.owner.id)
    return "Owner delivery does not match this relay's paired owner.";
  return null;
}

/** Guest owner authority is available only to the restricted handoff path. */
export function ownerTierFor(target: Pick<RelayTargetSettings, "ownerTier">, request: ExternalRelayRequest,
  options?: { guestHandoff: true }): OwnerInstruction | null {
  if (target.ownerTier !== true || request.delivery === "guest" && !options?.guestHandoff) return null;
  const message = ownerRequesterTrigger(request.input);
  if (!message) return null;
  return { messageId: message.id, text: message.text, requestText: request.input.request_text };
}

/** Guest delivery has one owner-only exception: a classified project-seat handoff. */
export function ownerHandoffFor(relay: PairedRelay, target: RelayTargetSettings, request: ExternalRelayRequest, relays: readonly PairedRelay[]): OwnerInstruction | null {
  if (request.delivery !== "guest" || relay.paused !== false || target.enabled !== true || request.target_id !== target.id) return null;
  const message = ownerRequesterTrigger(request.input);
  if (!message) return null;
  const matched = requesterEntries(relay, target).find(entry => entry.kind === "paired-owner"
    && canonicalRelayProject(entry.project) === canonicalRelayProject(target.project));
  if (!matched) return null;
  const entry = bindRequesterEntry(relay, matched, relays);
  if (entry.tier !== "owner") return null;
  return { messageId: message.id, text: message.text, requestText: request.input.request_text, entry };
}

export function elevatedRequesterFor(relay: PairedRelay, target: RelayTargetSettings, request: ExternalRelayRequest, relays: readonly PairedRelay[]) {
  const requester = request.input.requester;
  if (request.delivery === "guest" || !requester?.key || requester.is_anonymous_admin !== false
    || relay.paused !== false || target.enabled !== true || request.target_id !== target.id) return null;
  const message = requesterTrigger(request.input);
  if (!message) return null;
  const project = canonicalRelayProject(target.project);
  const entries = requesterEntries(relay, target).filter(entry => canonicalRelayProject(entry.project) === project);
  const matched = (requester.is_owner ? entries.find(entry => entry.kind === "paired-owner") : undefined)
    ?? entries.find(entry => entry.kind === "requester" && entry.key === requester.key);
  if (!matched) return null;
  const entry = bindRequesterEntry(relay, matched, relays);
  return {
    entry, source: matched.source,
    instruction: { messageId: message.id, text: message.text, requestText: request.input.request_text, entry },
  };
}

/** Fixed handoffs have no agent turn to carry authority. Bind them directly to
 * the current pairing, target, verified trigger, and owner-tier entry. */
export function liveOwnerEntry(relay: PairedRelay, request: ExternalRelayRequest): string | null {
  if (!ownerRequesterTrigger(request.input)) return null;
  const { relays } = readRelayStore();
  const paired = relays.find(item => item.id === relay.id && item.credential === relay.credential);
  const target = paired?.targets.find(item => item.id === request.target_id);
  if (!paired || !target || ownerBindingRefusal(paired, request)) return null;
  const entry = request.delivery === "guest"
    ? ownerHandoffFor(paired, target, request, relays)?.entry
    : elevatedRequesterFor(paired, target, request, relays)?.entry;
  return entry?.tier === "owner" ? entry.id : null;
}
export function answerProfileFor(
  _requester: ExternalRelayRequester | null | undefined,
): RelayAnswerProfile {
  return { webSearch: true, pageRead: true };
}

export const RELAY_MEMBER_LIMIT_WINDOW_MS = 60 * 60 * 1000;
/** The target's limit: its own setting, else the default; null or 0 is no limit. */
export function memberLimitFor(target: Pick<RelayTargetSettings, "memberLimitPerHour">): number | null {
  const value = target.memberLimitPerHour === undefined ? RELAY_MEMBER_ANSWERS_PER_HOUR : target.memberLimitPerHour;
  return value && value > 0 ? value : null;
}
/** The owner and chat admins, as the service's requester block says, are not counted. */
export const exemptFromMemberLimit = (requester: ExternalRelayRequester) =>
  requester.is_owner || requester.is_admin;
