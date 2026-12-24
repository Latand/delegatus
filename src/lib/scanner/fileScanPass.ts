import { DeadlineExceededError } from "@/lib/deadline";
import { passState, passWaitHeld, recordPass } from "@/lib/maintenance/passLedger";
import { MCP_PROBE_READ_ONLY_ENV } from "@/lib/stateOwnership";
import type { FileCatalogScan } from "./index";

export type ScanTrigger = "cold" | "ordinary" | "pinned" | "revision" | "generation" | "fresh" | "current" | "membership" | "controller" | "worker";

export interface ScanMetrics {
  peakRssBytes?: number;
  failure?: string;
}

export function fileScanPaused(): boolean {
  return passWaitHeld("file-scan");
}

export function fileScanWarning(): "memory-cap" | "time-cap" | undefined {
  const outcome = passState("file-scan").last?.outcome;
  return outcome === "memory-cap" || outcome === "time-cap" ? outcome : undefined;
}

/** One receipt per physical generation, including all bootstrap attempts.
 * Never persist worker stderr, which can include transcript paths. */
export async function runFileScanPass(
  generation: number,
  trigger: ScanTrigger,
  signal: AbortSignal | null | undefined,
  run: (metrics: ScanMetrics) => Promise<FileCatalogScan>,
): Promise<FileCatalogScan> {
  const started = Date.now();
  const metrics: ScanMetrics = {};
  const finish = (reason?: string) => {
    const now = Date.now();
    // A cap has no failure counter. Persist the first success after it too,
    // so a restart cannot resurrect a warning for a recovered scan.
    const persist = process.env[MCP_PROBE_READ_ONLY_ENV] !== "1" && process.env.LLV_RESOURCE_OBSERVATION_WORKER !== "1"
      && (reason !== undefined || passState("file-scan").failures > 0 || fileScanWarning() !== undefined);
    recordPass("file-scan", {
      at: new Date(now).toISOString(), generation, trigger, reason,
      outcome: reason === "memory-cap" ? "memory-cap" : reason === "timeout" ? "time-cap" : reason ? "failed" : "done",
      removed: 0, errors: reason ? 1 : 0, durationMs: now - started, peakRssBytes: metrics.peakRssBytes,
    }, { persist });
    const warning = fileScanWarning();
    if (warning) console.warn(`[file scan] generation ${generation} reached ${warning}. Keeping the last completed catalog until the next successful scan.`);
  };
  try {
    const snapshot = await run(metrics);
    // A changed file can withhold a generation without a worker failure.
    if (snapshot.complete && !signal?.aborted) finish();
    return snapshot;
  } catch (error) {
    if (metrics.failure === "memory-cap") finish("memory-cap");
    else if (!signal?.aborted && !(error instanceof Error && error.name === "AbortError")) {
      finish(error instanceof DeadlineExceededError ? "timeout" : metrics.failure ?? "scan-failed");
    }
    throw error;
  }
}
