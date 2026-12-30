import type { SeatTickSources } from "@/lib/monitor/seatTickSources";
import { patchPass, type CuratorPass } from "./store";

type Sources = Pick<SeatTickSources, "registry" | "liveness" | "tasks">;
export type LaunchTrace = { conversationId: string; launchId: string | null; path: string | null; receipt: boolean; host: "live" | "dead" | "unknown" };

/** Finds what a pass's launch left behind, by the pass key alone. Task
 * membership is committed with the reserved conversation, so it still names
 * the conversation when the launch receipt was lost. Throws when unreadable. */
export async function findLaunch(pass: CuratorPass, sources: Sources): Promise<LaunchTrace | null> {
  const registry = sources.registry();
  const receipt = registry.spawnReceiptForClientAttempt(pass.clientAttemptId);
  if (receipt) return { conversationId: receipt.conversationId, launchId: receipt.launchId, path: receipt.artifactPath, receipt: true,
    host: receipt.rejection ? "dead" : registry.spawnHostStateForClientAttempt(pass.clientAttemptId) };
  const member = sources.tasks().flatMap(task => task.assignments)
    .find(row => row.clientAttemptId === pass.clientAttemptId && row.conversationId);
  if (!member?.conversationId) return null;
  const record = (await sources.liveness({ conversationId: member.conversationId, stallAfterMs: 30 * 60_000, limit: 1 }))
    .find(row => row.conversationId === member.conversationId);
  return { conversationId: member.conversationId, launchId: member.launchId ?? null, path: null, receipt: false,
    host: record?.host.state === "alive" ? "live" : record?.host.state === "gone" ? "dead" : "unknown" };
}

/** Records the found launch on its pass, so no later sweep sends it again. */
export function bindLaunch(pass: CuratorPass, found: LaunchTrace): CuratorPass {
  return patchPass(pass.id, { conversationId: found.conversationId, launchId: found.launchId ?? pass.launchId,
    transcriptPath: found.path ?? pass.transcriptPath, launchedAt: pass.launchedAt ?? pass.claimedAt,
    launchWait: null, ...(found.host === "live" ? { state: "running" as const } : {}) })!;
}

/** Closes a launch that left no trace. The fence and the launch reservation
 * share the account lock: either no agent can start under this key any more,
 * or the reservation won and its receipt is returned. */
export async function closeLaunch(pass: CuratorPass, sources: Sources): Promise<
  { kind: "none" } | { kind: "started"; found: LaunchTrace } | { kind: "unknown" }> {
  try {
    const found = await findLaunch(pass, sources);
    if (found) return { kind: "started", found };
    const { fenceSpawnAdmissionRejection } = await import("@/lib/agent/spawnCommand");
    const fence = await fenceSpawnAdmissionRejection({ ...pass.launchBody, clientAttemptId: pass.clientAttemptId }, 409,
      "the curator pass ended before its launch was reserved, so no agent can start under it", { registry: sources.registry });
    if (!fence) return { kind: "unknown" };
    // A conflicting fence refuses this key just as firmly.
    if (fence.kind !== "existing-receipt") return { kind: "none" };
    const late = await findLaunch(pass, sources);
    return late ? { kind: "started", found: late } : { kind: "unknown" };
  } catch { return { kind: "unknown" }; }
}
