import { withViewerOperation, type ViewerOperation } from "@/lib/viewerLoopMonitor";

/** The monitor accepts labels at runtime. Keep activity's labels here while
 * the monitor's central declaration is owned by another lane. */
export const activityOperation = <T>(label: "activity.usage-backfill" | "activity.tokens.read" | "activity.year.read" | "activity.time.read" | "activity.limit-spend" | "activity.task-spend.read", work: () => T): T =>
  withViewerOperation(label as ViewerOperation, work);
