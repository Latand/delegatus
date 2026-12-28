import { readOnlyConversationLookupFromSnapshot, type AgentRegistry, type RegistryFile } from "@/lib/agent/registry";
import { registryRowProjection, type RegistryRowProjector } from "@/lib/agent/sqliteRegistryStore";
import type { FileEntry } from "@/lib/types";
import { transcriptStamp, type LivenessWitness } from "./livenessWitness";

import { conversationTurnLiveness, type TurnLivenessDependencies } from "./liveness";

const RECENT_TRANSCRIPT_SECONDS = 15 * 60;

const ENTRY_STRUCTURED_HOSTED: RegistryRowProjector<"entries", boolean> = {
  id: "liveness-projection.entry-structured-hosted.v1",
  collection: "entries",
  project: (entry) => !entry.host && Boolean(entry.structuredHost) && entry.status !== "dead" && entry.status !== "unhosted",
};
const CONVERSATION_CURRENT_GENERATION: RegistryRowProjector<"conversations", { entryKey: string; path: string } | null> = {
  id: "liveness-projection.conversation-current-generation.v1",
  collection: "conversations",
  project: (conversation) => {
    const generation = conversation.generations.at(-1);
    return generation && !conversation.supersededBy ? { entryKey: `${conversation.engine}:${generation.id}`, path: generation.path } : null;
  },
};
const LIVENESS_PROJECTION_CONCURRENCY = 16;

function quietActivity(file: FileEntry, now: number): "recent" | "idle" {
  return now / 1_000 - file.mtime < RECENT_TRANSCRIPT_SECONDS ? "recent" : "idle";
}

/** Projects the board's activity and process readouts from the turn verdict's
    evidence. Structured rows used to retain the scanner's transcript-only
    `live` word and a briefly cached pid, so the card disagreed with the recovery
    decision operators had to reconstruct by hand (#1296). */
export async function projectStructuredFileLiveness(
  files: FileEntry[],
  registry: AgentRegistry,
  snapshot: RegistryFile = registry.readOnlySnapshot(),
  dependencies: TurnLivenessDependencies = {},
  /** Filled with what the verdicts were read from, so a reader can tell whether
      they would still come out the same. */
  witness?: LivenessWitness,
): Promise<void> {
  const now = (dependencies.now ?? Date.now)();
  const stableDependencies = { ...dependencies, now: () => now };
  /* Narrow projections over the whole history; only the conversations whose
     current generation a live structured host owns are read in full (#2761). */
  const structuredHosted = new Set(registryRowProjection(snapshot, ENTRY_STRUCTURED_HOSTED)
    .flatMap(([key, hosted]) => hosted ? [key] : []));
  const conversationByCurrentPath = new Map(registryRowProjection(snapshot, CONVERSATION_CURRENT_GENERATION)
    .flatMap(([key, current]) => current && structuredHosted.has(current.entryKey)
      ? [[current.path, snapshot.conversations[key as keyof typeof snapshot.conversations]!] as const]
      : []));

  // The scanner and journal can arrive in either order after host succession.
  // Expose the current registry transport without copying a PID into authority.
  const lookup = readOnlyConversationLookupFromSnapshot(snapshot);
  for (const file of files) {
    delete file.controlHost;
    const conversation = file.conversationId ? lookup.conversation(file.conversationId as `conversation_${string}`) : null;
    const generation = conversation?.generations.at(-1);
    if (!conversation || generation?.path !== file.path || conversation.supersededBy) continue;
    if (lookup.conversationForPath(file.path)?.id !== conversation.id) continue;

    const entry = snapshot.entries[`${conversation.engine}:${generation.id}`];
    if (!entry || (entry.status !== "live" && entry.status !== "idle")) continue;
    if (entry.structuredHost) file.controlHost = { conversationId: conversation.id, transport: "structured" };
  }

  const candidates = files.filter((file) => conversationByCurrentPath.has(file.path));
  for (let start = 0; start < candidates.length; start += LIVENESS_PROJECTION_CONCURRENCY) {
    await Promise.all(candidates.slice(start, start + LIVENESS_PROJECTION_CONCURRENCY).map(async (file) => {
      const conversation = conversationByCurrentPath.get(file.path);
      if (!conversation) return;
      // Before the read: a transcript that grows during it no longer matches.
      const stamp = witness ? transcriptStamp(file.path) : null;
      const liveness = await conversationTurnLiveness(registry, conversation.id, {
        ...stableDependencies,
        snapshot,
      });
      if (!liveness) {
        if (witness) witness.settled = false;
        return;
      }

      if (liveness.state === "working") file.activity = "live";
      else if (liveness.state === "severed") file.activity = "stalled";
      else file.activity = quietActivity(file, now);
      file.activityReason = `turn_evidence_${liveness.state}`;

      const host = liveness.hostEvidence;
      if (witness) {
        const { lastEvent } = liveness;
        const identified = host.observedIdentity !== null && (host.expected?.startIdentity ?? null) !== null;
        /* Fixed by the transcript and the process alone: a turn that ended, one
           this host has written to, and one whose host is gone or is another
           process. The other verdicts weigh the clock or the CPU a host has
           burned, and change while nothing they were read from does. */
        const fixed = liveness.state === "settled"
          || liveness.state === "working" && lastEvent.at !== null && host.launchedAt !== null && lastEvent.at >= host.launchedAt
          || liveness.turn !== "unknown" && (host.expected === null || !host.present
            || identified && host.observedIdentity !== host.expected.startIdentity);
        if (!fixed || stamp === null) witness.settled = false;
        else witness.transcripts.push([file.path, stamp]);
        if (host.expected) witness.processes.push([host.expected.pid, host.observedIdentity]);
      }
      const expected = host.expected;
      const verified = expected !== null
        && host.present
        && expected.startIdentity !== null
        && host.observedIdentity === expected.startIdentity;
      const replaced = expected !== null
        && host.present
        && expected.startIdentity !== null
        && host.observedIdentity !== null
        && host.observedIdentity !== expected.startIdentity;
      if (verified && expected) {
        file.pid = expected.pid;
        file.proc = "running";
      } else if (expected !== null && (!host.present || replaced)) {
        file.pid = null;
        file.proc = "killed";
      } else {
        file.pid = null;
        file.proc = null;
      }
    }));
  }
}
