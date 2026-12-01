import { cachedAgentObservationForRevision } from "./projectionCache";
import type { AgentProjection } from "./model";
import { cursorEvidenceMatches } from "@/lib/agentState/model";
import { conversationBinding } from "./binding";
import type { AgentRegistry, AgentRegistryEntry, RegistryFile } from "@/lib/agent/registry";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import type { AntigravityAgentStatesView } from "@/lib/agent/sqliteRegistryStore";
import { entryRevision, subjectId } from "./store";

/** Read from the same registry backend as the recipient. The serving
 * reconciler's process-wide cache also serves other registries. */
export function controlProjectionForEntry(
  file: Pick<RegistryFile, "agentStates" | "conversations">,
  entry: AgentRegistryEntry,
  conversationId: string | null,
  antigravityStates?: AntigravityAgentStatesView,
  fresh?: AgentProjection | null,
) {
  if (conversationId === null) return null;
  const conversation = file.conversations?.[conversationId];
  if (!conversation || conversation.engine !== entry.key.engine
    || conversation.generations.at(-1)?.id !== entry.key.sessionId) return null;
  const subject = subjectId(entry);
  const durable = file.agentStates?.[subject] ?? (entry.key.engine === "antigravity" ? antigravityStates?.get(subject) : undefined);
  const row = fresh && fresh.revision === durable?.revision ? fresh : durable;
  if (!row || row.entryKey !== sessionKeyId(entry.key) || row.conversationId !== conversationId
    || row.conversationBinding !== conversationBinding(conversation)
    || !cursorEvidenceMatches(row.cursorEvidence, entry.structuredHost?.eventCursor ?? -1)
    || row.facts.revision !== entryRevision(entry) || !row.facts.turn.determined) return null;
  /* A conversation-only writer can advance the turn without changing
     the host entry revision. Require agreement with the current turn. */
  const projectedBusy = row.facts.turn.value.state === "open";
  const nativeOpen = projectedBusy && row.facts.turn.evidence.ref === "native-open-after-idle-conflict-grace";
  if (!nativeOpen && ((conversation.turn.state === "busy") !== projectedBusy || conversation.turn.state === "unknown")) return null;
  return row;
}

export function readControlProjection(registry: AgentRegistry, entry: AgentRegistryEntry, conversationId: string | null) {
  return registry.agentStateRead((file, antigravityStates) => controlProjectionForEntry(file, entry, conversationId, antigravityStates,
    cachedAgentObservationForRevision(subjectId(entry), entryRevision(entry), registry.filename)));
}
