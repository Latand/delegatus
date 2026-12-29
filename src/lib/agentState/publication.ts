import type { AgentRegistry } from "@/lib/agent/registry";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import type { SubjectStep } from "./pass";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { publishFilesRevision } from "@/lib/runtime/filesRevision";
import type { RuntimeEventInput } from "@/lib/runtime/contracts";
import { agentTurnNativeCursor, type AgentProjection } from "./model";
import { requireAgentFilesRevision } from "./store";

export async function publishAgentProjection(registry: AgentRegistry, client: RuntimeHostClient | null,
  projection: AgentProjection, current: () => boolean, step?: SubjectStep): Promise<boolean> {
  if (!client || !projection.conversationId || !current()) return false;
  if (!client.readSession) return false;
  const options = { timeoutMs: 1500, signal: step?.signal };
  step?.mark("session-read");
  const session = await client.readSession({ conversationId: projection.conversationId }, options);
  step?.mark("publish");
  if (!current() || !session || sessionKeyId(session.sessionKey) !== projection.entryKey) return false;
  const entry = registry.agentStateRead(file => file.entries[projection.entryKey]);
  if (!entry || !projection.facts.turn.determined || !projection.facts.owner.determined || !projection.facts.process.determined) return false;
  const writerClaim = entry.claimOwner ? `${entry.claimOwner}:${entry.structuredHost!.writerClaimEpoch}` : null;
  if (session.writerClaim && writerClaim !== session.writerClaim) return false;
  const host = projection.facts.process.value.status === "dead" ? "dead" : projection.facts.owner.value === "held" ? "hosted" : "unhosted";
  const turn = projection.facts.turn.value.state === "open" ? "running" : "idle";
  const activeTurnId = projection.facts.turn.value.localRef;
  const nativeCursor = agentTurnNativeCursor(projection.facts.turn);
  let invalidateFiles = projection.pendingFilesRevision !== false;
  if (!invalidateFiles && (session.host !== host || session.turn !== turn || session.activeTurnId !== activeTurnId
    || (session.writerClaim ?? null) !== writerClaim)) {
    const marked = await registry.deliveryWriteOrBusy({ label: "agent-state.files-revision" },
      () => current() && requireAgentFilesRevision(registry, projection.subject, projection.revision));
    if (!marked || !current()) return false;
    invalidateFiles = true;
  }
  const event = { scope: { type: "session", id: projection.conversationId }, kind: "session-status",
    expectedSessionRevision: session.revision,
    producer: { kind: "viewer", eventKey: `agent-state:${projection.subject}:${projection.revision}` },
    payload: { conversationId: projection.conversationId, sessionKey: entry.key, host, turn, activeTurnId,
      writerClaim, ...(nativeCursor !== undefined && { nativeCursor }), reconciliationRevision: projection.revision } } satisfies RuntimeEventInput;
  step?.mark("session-append");
  if (client.appendSessionFenced) await client.appendSessionFenced(event, options);
  else await client.append(event);
  if (!current()) return false;
  if (invalidateFiles) {
    step?.mark("files-revision");
    await publishFilesRevision(client, step?.signal);
  }
  return current();
}
