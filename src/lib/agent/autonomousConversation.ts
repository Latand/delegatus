import { activeDrain } from "@/lib/selfUpdate/drain";
import type { NextRequest } from "next/server";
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

export { observeSpawnedTurn, type SpawnedTurn, type SpawnedTurnObservation } from "./observeSpawnedTurn";
