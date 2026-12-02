import { claudeAccountListed } from "@/lib/accounts/claude";
import { codexAccountListed } from "@/lib/accounts/codex";
import { agentRegistry } from "@/lib/agent/registry";
import { readRecentHeapMeasurements } from "@/lib/heapSeries";
import { recordedDiskPressure } from "@/lib/state/diskPressure";
import { viewerLoopMonitor } from "@/lib/viewerLoopMonitor";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { diskReportObservations, detectHeap, detectHostAuth, detectLoop, detectQuota, detectSeat, type Observation } from "./legatusDetectors";
import { activeIncidentVolumes, closeRetiredSeatIncidents, recordIncidentObservations } from "./legatusIncidents";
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
    return disk ? diskReportObservations(disk, now, activeIncidentVolumes) : [];
  });
  try {
    const { starts, quotas } = await agentRegistry().incidentAccountReadings();
    const signedIn = new Map(quotas.filter(row => row.authenticated).map(row =>
      [JSON.stringify([row.engine, row.accountId]), Date.parse(row.authCheckedAt)]));
    for (const row of starts) collect("host start", () => {
      const account = row.accountId ?? "default";
      const listed = !row.failed || (row.engine === "codex" ? codexAccountListed(account)
        : row.engine === "claude" ? claudeAccountListed(account) : true);
      return [detectHostAuth(row, now, signedIn.get(JSON.stringify([row.engine, account])), listed)];
    });
    for (const row of quotas) collect(row.engine, () => [detectQuota(row, now)]);
  } catch (error) {
    console.warn("[Legatus] account readings unavailable", error instanceof Error ? error.name : "unknown");
  }
  const admitted = () => current() && viewerReleaseOwnsTraffic();
  await recordIncidentObservations(observations, admitted);
  await closeRetiredSeatIncidents(now, admitted);
}

export async function collectSeatIncident(project: string, seat: SeatTickSeatInput | null, now: number, current: () => boolean) {
  const signal = detectSeat(project, seat, now);
  if (signal) await recordIncidentObservations([signal], () => current() && viewerReleaseOwnsTraffic());
}
