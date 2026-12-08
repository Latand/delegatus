import fs from "node:fs";
import { fileSignature } from "@/lib/agentState/transcript";
import { activeDrain } from "@/lib/selfUpdate/drain";
import type { NextRequest } from "next/server";
import type { SeatTickSources } from "@/lib/monitor/seatTickSources";
import { spawnNoticeFinalMessage } from "@/lib/spawnNotice/production";
import { reportSpawnHeaders, startDeferredSpawnWork, type ReportSpawnResult } from "@/lib/telegram/reportSpawn";
import { withSystemRunTask } from "@/lib/tasks/systemRun";
import { prepareAgentRegistry } from "./registry";

/** The normal spawn lane, outside Next's request-scoped after(). */
export async function launchAutonomousConversation(body: Record<string, unknown>, authorize?: () => void, options: { structured?: boolean } = {}): Promise<ReportSpawnResult> {
  const [{ executeSpawnRequest, productionSpawnCommandDependencies }, { ensureOperatorSpawnCapability }, { VIEWER_SPAWN_CAPABILITY_HEADER }] = await Promise.all([
    import("@/lib/agent/spawnCommand"), import("@/lib/agent/operatorCapability"), import("@/lib/agent/spawnPolicy"),
  ]);
  authorize?.();
  body = await withSystemRunTask(body);
  authorize?.();
  const request = { headers: reportSpawnHeaders(ensureOperatorSpawnCapability(), VIEWER_SPAWN_CAPABILITY_HEADER), json: async () => body } as unknown as NextRequest;
  // Loading the spawn lane is asynchronous; existing receipts keep their custody.
  if (activeDrain()) {
    const registry = await prepareAgentRegistry(undefined, () => productionSpawnCommandDependencies.registry());
    authorize?.();
    if (activeDrain() && !registry.spawnReceiptForClientAttempt(String(body.clientAttemptId))) {
      return { status: 503, body: { code: "AUTO_UPDATE_DRAIN" } };
    }
  }
  const response = await executeSpawnRequest(request, { ...productionSpawnCommandDependencies,
    autonomousAdmissionHeld: () => !!activeDrain(), authorizeAutonomousLaunch: authorize, autonomousStructured: options.structured, defer: startDeferredSpawnWork });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}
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
  /** Live structured process and native revision verified at settlement. */
  settledHost?: { pid: number; transcriptSignature: string };
  /** A failed receipt can coexist with a retained live host or descendants. */
  quiescent?: boolean;
};
/** A completed receipt alone proves admission; host liveness and a fresh transcript prove the turn ended. */
export async function observeSpawnedTurn(
  run: SpawnedTurn, sources: Pick<SeatTickSources, "registry" | "liveness" | "now">,
  finalMessage: typeof spawnNoticeFinalMessage = spawnNoticeFinalMessage, launchGraceMs = 15 * 60_000,
  options: { bindTerminalTranscript?: boolean } = {},
): Promise<SpawnedTurnObservation> {
  const registry = sources.registry();
  const receipt = registry.spawnReceiptForClientAttempt(run.clientAttemptId);
  const bound = receipt ? { conversationId: receipt.conversationId, launchId: receipt.launchId, path: receipt.artifactPath } : {};
  const id = receipt?.conversationId ?? run.conversationId;
  const record = id ? (await sources.liveness({ conversationId: id, stallAfterMs: 30 * 60_000, limit: 1,
    ...(options.bindTerminalTranscript ? { includeTranscriptSignature: true } : {}) }))[0] : null;
  if (receipt && (receipt.rejection || receipt.state === "failed" || receipt.state === "conflicted")) return {
    ...bound, state: "failed", quiescent: !!receipt.rejection || record?.reason === "host_gone_turn_settled",
    failure: { kind: "launch-failed", detail: receipt.error ?? "launch refused" },
  };
  if (record?.reason === "host_gone_turn_open") return { ...bound, state: "failed", failure: { kind: "host-died", detail: "host exited over an open turn" } };
  if (record?.reason === "launch_unproven_expired" || (!record || record.reason === "launch_unproven") && sources.now() - Date.parse(run.claimedAt) > launchGraceMs) return { ...bound, state: "failed", failure: { kind: "launch-failed", detail: "no host proved the launch" } };
  if (receipt?.state === "completed" && record && ["host_alive_turn_idle", "host_gone_turn_settled"].includes(record.reason) && record.lastRecordAt && Date.parse(record.lastRecordAt) >= Date.parse(run.launchedAt ?? run.claimedAt)) {
    const final = finalMessage(id!);
    let settledHost: SpawnedTurnObservation["settledHost"];
    if (record.verified && record.reason === "host_alive_turn_idle" && record.host.kind === "structured"
      && record.host.pid && record.conversationId === id && record.transcriptPath === receipt.artifactPath && record.transcriptSignature) {
      try {
        if (fileSignature(fs.statSync(record.transcriptPath, { bigint: true })) === record.transcriptSignature) {
          settledHost = { pid: record.host.pid, transcriptSignature: record.transcriptSignature };
        }
      } catch { /* Settlement can proceed without permission to release this host early. */ }
    }
    return { ...bound, state: "ended", finalText: final.text, turnError: final.error,
      ...(settledHost ? { settledHost } : {}),
      completedAt: record.lastRecordAt, quiescent: true };
  }
  return { ...bound, state: "running" };
}
