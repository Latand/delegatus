import type { OrchestratorRevocation } from "./seats";
import { wakeRecordedChecks } from "@/lib/recordedChecks/signal";
const shared = globalThis as typeof globalThis & { __delegatusSeatChannelListener?: (rows: readonly OrchestratorRevocation[]) => void };
export function onSeatChannelChange(listener: (rows: readonly OrchestratorRevocation[]) => void): void {
  shared.__delegatusSeatChannelListener = listener;
}
export function notifySeatChannel(rows: readonly OrchestratorRevocation[]): void {
  wakeRecordedChecks();
  // Publish the rotation before a send can enter the successor. The listener
  // records the revocation and schedules its existing asynchronous worker.
  shared.__delegatusSeatChannelListener?.(rows);
}
