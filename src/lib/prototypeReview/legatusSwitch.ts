import { localLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { orchestratorSeatFor } from "@/lib/orchestrator/seats";

export { legatusDecisionsEnabled as legatusTimerSwitchOn, withLegatusDecisionSetting as withLegatusTimerSwitch } from "@/lib/operator/settings";

/** The current Legatus seat of this installation, or null. */
export function localLegatusSeat(): { conversationId: string; project: string; seatEpoch: number } | null {
  const project = localLegatusProject();
  const seat = project ? orchestratorSeatFor(project).active : null;
  return project && seat?.conversationId ? { conversationId: seat.conversationId, project, seatEpoch: seat.seatEpoch } : null;
}
