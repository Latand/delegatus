import { readBridgeReportLog, restoreBridgeAsk } from "@/lib/bridge/store";
import { laneDismissalMark, type LaneDismissalMark } from "@/lib/pipelines/laneMovement";
import { loadPipelines } from "@/lib/pipelines/store";
import type { Pipeline } from "@/lib/pipelines/types";

import { readAttentionDismissals, restoreDismissalRecords } from "./dismissals";

/*
 * A dismissal's marks, read and put back as they were
 * (docs/design/legatus/authority.md). A second dismissal would carry a new
 * time and hide what asked in between, so the way back is the earlier record
 * itself. Keys are `dismissalMarkKeys`'s.
 */

const LANE = "pipeline:", REPORT = "report:";
const laneOf = (key: string) => key.startsWith(LANE) ? key.slice(LANE.length) : null;
const reportOf = (key: string) => key.startsWith(REPORT) ? Number(key.slice(REPORT.length)) : null;

/** The record each key holds now, null where nothing was dismissed. */
export function readAttentionMarks(keys: readonly string[]): Record<string, unknown> {
  const own = keys.some(key => laneOf(key) === null && reportOf(key) === null) ? readAttentionDismissals().records : [];
  const lanes = keys.some(key => laneOf(key) !== null) ? loadPipelines() : [];
  const reports = keys.some(key => reportOf(key) !== null) ? readBridgeReportLog().resolvedAsks ?? [] : [];
  return Object.fromEntries(keys.map(key => {
    const lane = laneOf(key), report = reportOf(key);
    const pipeline = lane !== null ? lanes.find(row => row.id === lane) : null;
    return [key, lane !== null ? pipeline ? laneDismissalMark(pipeline) : null
      : report !== null ? reports.find(entry => entry.seq === report) ?? null
        : own.find(record => record.subject === key) ?? null];
  }));
}

/** Puts back every earlier mark, each only while its record is still the one the change left. */
export async function restoreAttentionMarks(changes: readonly { key: string; from: unknown; to: unknown }[], assertCurrent: (project?: string) => void): Promise<boolean> {
  const own = changes.filter(({ key }) => laneOf(key) === null && reportOf(key) === null);
  if (!restoreDismissalRecords(own.map(({ key, from, to }) => ({ subject: key, from, to })), assertCurrent)) return false;
  for (const { key, from, to } of changes) {
    const lane = laneOf(key), report = reportOf(key);
    if (report !== null && !restoreBridgeAsk(report, from, to, assertCurrent)) return false;
    if (lane !== null) {
      // The engine's graph is heavy, and only this branch writes a lane.
      const { restorePipelineDismissal } = await import("@/lib/pipelines/engine");
      if (!await restorePipelineDismissal(lane, from, to as LaneDismissalMark | null, (pipeline: Pipeline) => assertCurrent(pipeline.project))) return false;
    }
  }
  return true;
}
