import type { StructuredHostColumns } from "@/lib/agent/registry";

/** The part of a native checkpoint needed to prove settlement after teardown.
 * Request payloads and transcript tool-use IDs stay with their original stores. */
export function hostWorkCheckpoint(host: StructuredHostColumns) {
  const pendingAttention = [
    ...(host.pendingAttention ?? []), ...(host.agentStateAttention?.pending ?? []),
    ...(host.pendingPermissions ?? []).map(request => request.id),
    ...(host.pendingQuestions ?? []).map(request => request.id),
    ...(host.pendingToolUses ?? []).map(binding => binding.id),
  ];
  return {
    eventCursor: host.eventCursor, activeTurnRef: host.activeTurnRef,
    pendingAttention, activeFlags: host.activeFlags,
    attentionVerified: Array.isArray(host.pendingAttention) && host.attentionVerified !== false
      && !host.agentStateAttention?.unverified
      // Claude reports provider retries on the active turn. Its matching end
      // settles the retry. A retry without that identity remains unknown.
      && (!host.providerRetry || (host.kind === "claude-broker" && !!host.activeTurnRef)),
  };
}
