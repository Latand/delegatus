import { agentRegistry } from "@/lib/agent/registry";
import { readRecentHeapMeasurements } from "@/lib/heapSeries";
import { recordedDiskPressure } from "@/lib/state/diskPressure";
import { viewerLoopMonitor } from "@/lib/viewerLoopMonitor";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { detectDisk, detectHeap, detectHostAuth, detectLoop, detectQuota, detectSeat, type Observation } from "./legatusDetectors";
import { closeRetiredSeatIncidents, recordIncidentObservations } from "./legatusIncidents";
import type { SeatTickSeatInput } from "./types";

export async function collectInstallationIncidents(current: () => boolean) {
  const now = Date.now();
  const observations: (Observation | null)[] = [];
  function collect(source: string, read: () => (Observation | null)[]) {
    try { observations.push(...read()); }
    catch (error) { console.warn(`[Legatus] ${source} reading unavailable`, error instanceof Error ? error.name : "unknown"); }
  }
  collect("heap", () => [detectHeap(readRecentHeapMeasurements(now), now)]);
  collect("loop", () => [detectLoop(viewerLoopMonitor.gapMeasurements(), now)]);
  collect("disk", () => {
    const disk = recordedDiskPressure();
    return disk ? disk.volumes.map(volume => detectDisk(volume, Date.parse(disk.at), now)) : [];
  });
  collect("host starts", () => agentRegistry().hostStartReadings().map(row => detectHostAuth(row, now)));
  for (const engine of ["claude", "codex", "copilot", "antigravity"] as const) {
    collect(engine, () => agentRegistry().quotaObservations(engine).map(row => detectQuota(row, now)));
  }
  const admitted = () => current() && viewerReleaseOwnsTraffic();
  await recordIncidentObservations(observations, admitted);
  await closeRetiredSeatIncidents(now, admitted);
}

export async function collectSeatIncident(project: string, seat: SeatTickSeatInput | null, now: number, current: () => boolean) {
  const signal = detectSeat(project, seat, now);
  if (signal) await recordIncidentObservations([signal], () => current() && viewerReleaseOwnsTraffic());
}
