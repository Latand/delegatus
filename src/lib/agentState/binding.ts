import { sessionKeyId } from "@/lib/agent/sessionKey";
import { createHash } from "node:crypto";
import type { AgentRegistryEntry, RegistryConversation } from "@/lib/agent/registry";
import { recordedAgentScope } from "@/lib/runtime/agentScope";

function canonicalFields(_key: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]));
}

const digest = (fields: unknown) => createHash("sha256").update(JSON.stringify(fields, canonicalFields)).digest("hex");
const sorted = (values: readonly string[] | undefined) => [...(values ?? [])].sort();
const byId = <T extends { id: string }>(rows?: readonly T[]) =>
  [...(rows ?? [])].sort((a, b) => a.id < b.id ? -1 : Number(a.id > b.id));

export function turnBinding(entry: AgentRegistryEntry): string {
  const host = entry.structuredHost;
  return digest([host?.activeTurnRef, host?.agentStateTurnStartedAt, host?.agentStateNativeTurnId,
    host?.agentStateNativePromptOrdinal, host?.agentStateNativePromptAnchor, sorted(host?.pendingAttention)]);
}

/** Inputs shared by observation, publication and the effect-time readers.
 * Capture custody is normally part of the proof. Its owner can compare its
 * pre-capture observation only after verifying the exact receipt it wrote. */
export function entryRevision(entry: AgentRegistryEntry, capture = entry): string {
  const host = entry.structuredHost;
  return "host-v2:" + digest([
    entry.key.engine, entry.key.sessionId, entry.artifactPath, entry.status, entry.accountId ?? (entry as AgentRegistryEntry & { antigravityAccountId?: string }).antigravityAccountId,
    entry.host, entry.paneAgent, entry.hostExitProcess, entry.pendingHostExits,
    entry.claimOwner, entry.claimEpoch, entry.pendingAction, entry.structuredHostOperationId,
    entry.structuredWriterRetired, capture.structuredTerminationCaptureId, capture.structuredTerminationSurvivors,
    host && [host.kind, host.endpoint, host.protocolVersion, host.process, host.exitProcess,
      host.writerClaimEpoch, host.releaseHandoffClaimEpoch, host.signalDomain, recordedAgentScope(host),
      host.activeTurnRef, host.agentStateTurnStartedAt, host.agentStateNativeTurnId,
      host.agentStateNativePromptOrdinal, host.agentStateNativePromptAnchor, host.attentionVerified,
      host.agentStateAttention?.unverified, sorted(host.agentStateAttention?.pending),
      sorted(host.pendingAttention), byId(host.pendingPermissions), byId(host.pendingQuestions),
      byId(host.pendingToolUses), sorted(host.activeFlags), host.providerRetry ? [host.providerRetry.at, host.providerRetry.retryAt] : null],
  ]);
}

export function conversationBinding(row: RegistryConversation | null | undefined): string {
  return digest(row ? [row.id, row.engine, (row.generations ?? []).map(g => [g.id, g.path, g.accountId ?? (g as typeof g & { antigravityAccountId?: string }).antigravityAccountId, g.launchProfile?.workspace?.memberId]),
    row.turn?.state, row.turn?.source, row.turn?.terminalAt, row.supersededBy, row.pinnedAccountId, row.projectOwnership,
    row.migration, row.switchHold, row.reconfigure, row.reconfigureWithdrawals] : null);
}


// Retain the original v1 subject encoding for existing rows and references.
export function subjectId(entry: AgentRegistryEntry): string {
  const process = entry.structuredHost?.process ?? entry.structuredHost?.exitProcess ?? entry.hostExitProcess;
  return createHash("sha256").update(JSON.stringify([sessionKeyId(entry.key), process])).digest("hex").slice(0, 48);
}
