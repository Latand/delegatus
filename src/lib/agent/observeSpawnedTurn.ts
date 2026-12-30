import type { SeatTickSources } from "@/lib/monitor/seatTickSources";
import { spawnNoticeFinalMessage } from "@/lib/spawnNotice/production";

/** Reading a result must not load the request-scoped command that launches an agent. */
export type SpawnedTurn = { clientAttemptId: string; conversationId?: string | null; claimedAt: string; launchedAt?: string | null };
export type SpawnedTurnObservation = {
  state: "running" | "ended" | "failed";
  failure?: { kind: "launch-failed" | "host-died"; detail: string };
  conversationId?: string;
  launchId?: string;
  path?: string | null;
  finalText?: string | null;
  turnError?: string | null;
  /** Time of terminal evidence from the durable liveness record. */
  completedAt?: string | null;
  /** A failed receipt can coexist with a retained live host or descendants. */
  quiescent?: boolean;
};
/** A completed receipt alone proves admission; host liveness and a fresh transcript prove the turn ended. */
export async function observeSpawnedTurn(
  run: SpawnedTurn, sources: Pick<SeatTickSources, "registry" | "liveness" | "now">,
  finalMessage: typeof spawnNoticeFinalMessage = spawnNoticeFinalMessage, launchGraceMs = 15 * 60_000,
): Promise<SpawnedTurnObservation> {
  const registry = sources.registry();
  const receipt = registry.spawnReceiptForClientAttempt(run.clientAttemptId);
  const bound = receipt ? { conversationId: receipt.conversationId, launchId: receipt.launchId, path: receipt.artifactPath } : {};
  const id = receipt?.conversationId ?? run.conversationId;
  const record = id ? (await sources.liveness({ conversationId: id, stallAfterMs: 30 * 60_000, limit: 1 }))[0] : null;
  if (receipt && (receipt.rejection || receipt.state === "failed" || receipt.state === "conflicted")) return {
    ...bound, state: "failed", quiescent: !!receipt.rejection || record?.reason === "host_gone_turn_settled",
    failure: { kind: "launch-failed", detail: receipt.error ?? "launch refused" },
  };
  if (record?.reason === "host_gone_turn_open") return { ...bound, state: "failed", failure: { kind: "host-died", detail: "host exited over an open turn" } };
  if (record?.reason === "launch_unproven_expired" || (!record || record.reason === "launch_unproven") && sources.now() - Date.parse(run.claimedAt) > launchGraceMs) return { ...bound, state: "failed", failure: { kind: "launch-failed", detail: "no host proved the launch" } };
  if (receipt?.state === "completed" && record && ["host_alive_turn_idle", "host_gone_turn_settled"].includes(record.reason) && record.lastRecordAt && Date.parse(record.lastRecordAt) >= Date.parse(run.launchedAt ?? run.claimedAt)) {
    const final = finalMessage(id!);
    return { ...bound, state: "ended", finalText: final.text, turnError: final.error,
      completedAt: record.lastRecordAt, quiescent: true };
  }
  return { ...bound, state: "running" };
}
