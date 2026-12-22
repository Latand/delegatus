import type { MandateDelivery } from "@/lib/runtime/messageOrigin";

import type { ProvenanceLookup } from "./messageProvenance";
import { rawUserTextFor, tr, type Item } from "./parse";

/**
 * Resolves a row with delivery evidence (#1117). A delivered Claude system row
 * joins the ledger by engine message id — operator evidence becomes the
 * operator's own bubble, agent evidence the internal card naming the sender
 * role — and otherwise the occurrence join (pre-#1117 structured relays). A
 * plain user bubble (a legacy tmux paste on either engine) becomes the
 * internal card only when a settled agent delivery is joined to THIS row —
 * same text, nearest its settlement time — so an operator's own message that
 * repeats a relay's words stays the operator's. No evidence — no provider,
 * unknown id, scaffold row, the operator's own words — keeps the row untouched.
 *
 * One more class of evidence rides here (#1166): the SAME occurrence record can
 * say that its delivery was an orchestrator seat's mandate, and then the row is
 * the seat's own card. Because the fact belongs to the delivery rather than to
 * the text, an agent relay that repeats the mandate's bytes carries no such
 * record and stays the relay it is, and an operator who pastes them by hand
 * keeps their own bubble.
 *
 * The image viewer reads each row through this too, so it steps through the
 * pictures of the row as drawn (#2144).
 */
export function resolveDeliveredItem(item: Item, provenance: ProvenanceLookup): Item {
  if (item.kind === "user" || (item.kind === "tmsg" && item.internal)) {
    /* A selected-context capture exists only on operator composer sends. */
    if (item.kind === "user" && item.selectedContext && !rawUserTextFor(item)) return item;
    const resolved = provenance.forItem(item);
    const text = resolved?.matchedRawUserText ? rawUserTextFor(item)! : item.text;
    if (resolved?.mandate) return mandateCard(item.ts, text, resolved.mandate);
    if (resolved?.origin === "agent") return internalCard(item.ts, text, resolved);
    if (resolved?.origin === "operator" && resolved.channel === "voice-delegatus") return voiceRelayCard(item.ts, text);
    if (resolved?.origin === "operator" && item.kind === "tmsg") return { kind: "user", ts: item.ts, text,
      ...(resolved.selectedContext ? { selectedContext: resolved.selectedContext } : {}) };
    if (item.kind === "user" && resolved?.selectedContext) return { ...item, text, selectedContext: resolved.selectedContext };
    return item;
  }
  if (item.kind !== "sysmsg" || !item.deliveredMessage) return item;
  const resolved = provenance.forItem(item);
  if (resolved?.mandate) return mandateCard(item.deliveredMessage.ts, item.text, resolved.mandate);
  if (resolved?.origin === "agent") return internalCard(item.deliveredMessage.ts, item.text, resolved);
  if (resolved?.origin === "operator" && resolved.channel === "voice-delegatus") return voiceRelayCard(item.deliveredMessage.ts, item.text);
  if (resolved?.origin === "operator") {
    return {
      kind: "user",
      ts: item.deliveredMessage.ts,
      text: item.text,
      ...(resolved.selectedContext ? { selectedContext: resolved.selectedContext } : {}),
    };
  }
  return item;
}

function mandateCard(ts: unknown, text: string, mandate: MandateDelivery): Item {
  return { kind: "mandate", ts, text, mandate };
}

function internalCard(ts: unknown, text: string, sender: { senderRole?: string; senderProject?: string; senderConversationId?: string }): Item {
  return {
    kind: "tmsg",
    ts,
    dir: "in",
    peer: sender.senderRole ?? tr("render.agentPeer"),
    summary: "",
    text,
    internal: true,
    ...(sender.senderProject ? { senderProject: sender.senderProject } : {}),
    ...(sender.senderConversationId ? { senderConversationId: sender.senderConversationId } : {}),
  };
}

/* The voice companion's confirmed delegation (#2519): Delegatus relayed it, so
   it sits with the internal cards; the operator asked for it, so it names no
   agent and takes its own tint. */
function voiceRelayCard(ts: unknown, text: string): Item {
  return { kind: "tmsg", ts, dir: "in", peer: "voice-delegatus", summary: "", text, internal: true, voiceRelay: true };
}
