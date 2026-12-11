import type { OrchestratorRevocation } from "./seats";
import { wakeRecordedChecks } from "@/lib/recordedChecks/signal";
const shared = process as typeof process & {
  __delegatusSeatChannelListener?: (rows: readonly OrchestratorRevocation[]) => void;
  __delegatusLegatusRelayListener?: (project: string) => void;
};
export function onLegatusRelayChange(listener?: (project: string) => void): void {
  shared.__delegatusLegatusRelayListener = listener;
}
export function notifyLegatusRelay(project: string): void {
  shared.__delegatusLegatusRelayListener?.(project);
}
export function onSeatChannelChange(listener: (rows: readonly OrchestratorRevocation[]) => void): void {
  shared.__delegatusSeatChannelListener = listener;
}
export function notifySeatChannel(rows: readonly OrchestratorRevocation[]): void {
  wakeRecordedChecks();
  // Publish the rotation before a send can enter the successor. The listener
  // records the revocation and schedules its existing asynchronous worker.
  shared.__delegatusSeatChannelListener?.(rows);
}
