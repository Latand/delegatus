import { workspaceRoute } from "@/lib/team/workspaceRoute";
import { NextRequest, NextResponse } from "next/server";

import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { agentRegistry, readOnlyConversationLookupFromSnapshot } from "@/lib/agent/registry";
import { claudeTranscriptEvidence, type DeliveredMessageProvenance } from "@/lib/runtime/claudeMessageProvenance";
import { deliveredMessageOccurrences } from "@/lib/runtime/deliveredMessageOccurrences";
import { deliveryDedupToken, NATIVE_QUEUE_DELIVERY_KEY } from "@/lib/runtime/deliveryDedup";
import type { DeliveredMessageOccurrence } from "@/lib/runtime/messageOrigin";
import { seatSenderRoles } from "@/lib/runtime/seatSenderRole";
import { submissionIdentities } from "@/lib/runtime/submissionIdentity";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { conversationMessageSenders, messageSenders } from "@/lib/team";
import type { MessageSender } from "@/lib/team/contract";
import { pathAllowed } from "@/lib/scanner/roots";
import type { ApiError } from "@/lib/types";
import { memoryForTranscript } from "@/lib/memory/offers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export interface MessageProvenanceResponse {
  /** Titles of the shared memories added to each operator turn, keyed by the
      row's engine identity. */
  memoryOffers?: Record<string, string[]>;
  /** The file behind each of those titles, in the same order, so the feed can
      open a memory's text; null where the index no longer holds the entry. */
  memoryPaths?: Record<string, Array<string | null>>;
  /** Turns whose candidates were judged and none was chosen. */
  memoryNone?: string[];
  /** Delivered-message authorship keyed by the transcript row's engine uuid
      (#1117). Only rows with real delivery evidence appear; the feed keeps
      today's rendering for everything else. */
  messages: Record<string, DeliveredMessageProvenance>;
  /** Occurrence evidence for deliveries that left no per-row identity —
      legacy tmux pastes on both engines, flow relays, pre-#1117 structured
      sends — each joined by the feed to the ONE row nearest its settlement. */
  occurrences: DeliveredMessageOccurrence[];
  /** `dedup token → submission id` for this conversation (#1950 round 2): the
      per-row identity a structured Codex record carries in its own marker,
      resolved to the client message id that admitted it. The feed binds a
      record into the outbox row it belongs to through this, so nothing about
      the binding depends on the delivered TEXT. Empty when the registry
      cannot answer, and a row with no entry here binds as it did before. */
  submissions: Record<string, string>;
  /** `submission id → sender` for the submissions this answer names
      (sign-in-and-team §6.7): which member sent each human message, resolved
      from the team's own record at read time. Empty on a solo install and
      for any message sent before a team existed. A queued message is named
      under its record's dedup token instead: its per-version delivery key is
      not a submission any row is filed under, so it stays out of
      `submissions`. */
  senders: Record<string, MessageSender>;
}

/**
 * Delivery-evidence provenance for one conversation. The `messages` id join is
 * Claude-only (a non-Claude path yields an empty map); the occurrence join
 * serves both engines, since a legacy paste's transcript row looks the same
 * on each.
 */
async function workspaceGET(req: NextRequest): Promise<NextResponse<MessageProvenanceResponse | ApiError>> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  const path = req.nextUrl.searchParams.get("path") ?? "";
  if (!path || !pathAllowed(path)) {
    return NextResponse.json({ error: "path not allowed" }, { status: 403 });
  }
  /* A seat's message names its seat: Legatus's own reads «Legatus», not «Orchestrator». */
  const snapshot = () => agentRegistry().readOnlySnapshot();
  const evidence = await claudeTranscriptEvidence(path);
  const claude = Object.entries(evidence.provenance);
  const named = seatSenderRoles(claude.map(([, entry]) => entry), snapshot);
  const messages = Object.fromEntries(claude.map(([id], index) => [id, named[index]!]));
  const occurrences = seatSenderRoles(deliveredMessageOccurrences(path), snapshot);
  const submissions = submissionIdentities(path);
  const ids = [
    ...Object.values(messages).flatMap((entry) => (entry.submissionId ? [entry.submissionId] : [])),
    ...occurrences.flatMap((entry) => (entry.submissionId ? [entry.submissionId] : [])),
    ...Object.values(submissions),
  ];
  const memory = memoryForTranscript(path, evidence.states);
  return NextResponse.json(
    { messages, occurrences, submissions, memoryOffers: memory.offers, memoryPaths: memory.paths, memoryNone: memory.none, senders: { ...queuedSenders(path), ...messageSenders(ids, conversationScope(path)) } },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/** `dedup token → sender` for the queued messages members sent into the
    conversation `path` belongs to (sign-in-and-team §7.1). */
function queuedSenders(path: string): Record<string, MessageSender> {
  try {
    const lookup = readOnlyConversationLookupFromSnapshot(agentRegistry().readOnlySnapshot());
    const conversation = lookup.conversationForPath(path);
    if (!conversation) return {};
    const senders: Record<string, MessageSender> = {};
    for (const [key, sender] of Object.entries(conversationMessageSenders(conversation.id))) {
      if (NATIVE_QUEUE_DELIVERY_KEY.test(key)) senders[deliveryDedupToken(key)] = sender;
    }
    return senders;
  } catch {
    return {};
  }
}

/** Whether an author row's conversation is the one `path` belongs to. A sender
    is named only on the conversation the member sent into (sign-in-and-team
    §7.1); a path the registry cannot place names nobody. */
function conversationScope(path: string): (conversationId: string) => boolean {
  try {
    const lookup = readOnlyConversationLookupFromSnapshot(agentRegistry().readOnlySnapshot());
    const conversation = lookup.conversationForPath(path);
    if (!conversation) return () => false;
    return (conversationId) => conversationId.startsWith("conversation_")
      && lookup.canonicalConversationId(conversationId as ViewerConversationId) === conversation.id;
  } catch {
    return () => false;
  }
}

export const GET = workspaceRoute("/api/log/provenance", workspaceGET);
