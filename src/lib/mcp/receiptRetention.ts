import { statePath } from "@/lib/configDir";
import { stateLockAttempt, waitForStateLock } from "@/lib/state/lockWait";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import {
  MCP_RECEIPT_RETENTION_BATCH,
  MCP_SETTLED_RECEIPT_RETENTION_MS,
  SqliteMcpReceiptStore,
} from "./server";

/*
 * Retention of the MCP receipts store (`mcp-receipts.sqlite`). Settled durable
 * receipts expire MCP_SETTLED_RECEIPT_RETENTION_MS after settlement, in
 * transactions of at most MCP_RECEIPT_RETENTION_BATCH rows, and their pages go
 * back to the filesystem. Only the Viewer that owns traffic runs it: every
 * store method asserts the startup-mutation fence, so a build, a test or an
 * MCP process opening operator state is refused.
 *
 * - At activation, before serving, the Viewer runs one bounded pass and, once
 *   no expired receipt is left, the one-time VACUUM that moves an older file to
 *   incremental auto-vacuum (`SqliteMcpReceiptStore.compactOnce`).
 * - Afterwards a timer runs a bounded pass every ten minutes and returns up to
 *   RECLAIM_PAGES free pages with `PRAGMA incremental_vacuum`.
 */

export const MCP_RECEIPT_RETENTION_INTERVAL_MS = 10 * 60_000;
/** Batches per periodic pass: 20,000 rows, about a second of writer time. */
export const MCP_RECEIPT_RETENTION_PASS_BATCHES = 40;
/** Batches the activation pass may run before the Viewer serves. */
export const MCP_RECEIPT_RETENTION_STARTUP_BATCHES = 20;
/** Free pages one pass returns to the filesystem (8 MiB at 4 KiB pages). */
export const MCP_RECEIPT_RECLAIM_PAGES = 2_048;
const FIRST_PASS_DELAY_MS = 60_000;
const LOCK_WAIT_MS = 5_000;

export interface McpReceiptRetentionReport {
  scanned: number;
  deleted: number;
  batches: number;
  /** No expired settled receipt remained below the bound when the pass ended. */
  complete: boolean;
  compaction: ReturnType<SqliteMcpReceiptStore["compactOnce"]> | "skipped";
  reclaimedPages: number;
}

export interface McpReceiptRetentionOptions {
  maxBatches: number;
  /** Allow the one-time VACUUM; only the activation pass does. */
  compact?: boolean;
  reclaimPages?: number;
  now?: () => number;
  retentionMs?: number;
  batchSize?: number;
  signal?: AbortSignal;
  /** Between batches, so receipt writers and the event loop run. */
  pause?: () => Promise<void>;
  compaction?: Parameters<SqliteMcpReceiptStore["compactOnce"]>[0];
}

const pauseBetweenBatches = () => new Promise<void>(resolve => setImmediate(resolve));

/** One bounded pass over the store at `filename`. Each step is its own
 * zero-timeout write attempt, retried asynchronously while another writer
 * holds the file, so the caller's event loop never waits on SQLite. */
export async function runMcpReceiptRetention(filename: string, options: McpReceiptRetentionOptions): Promise<McpReceiptRetentionReport> {
  const attempt = <T>(phase: string, operation: () => T): Promise<T> =>
    withViewerOperation("mcp.receipts.retention", () => waitForStateLock(`mcp.receipts.retention.${phase}`,
      () => stateLockAttempt(`mcp.receipts.retention.${phase}`, operation, "mcp-receipts"),
      { waitMs: LOCK_WAIT_MS, subject: "mcp-receipts", ...(options.signal ? { signal: options.signal } : {}) }));
  const store = await attempt("open", () => new SqliteMcpReceiptStore(filename, { busyTimeoutMs: 0 }));
  const report: McpReceiptRetentionReport = { scanned: 0, deleted: 0, batches: 0, complete: false, compaction: "skipped", reclaimedPages: 0 };
  try {
    const cutoff = (options.now ?? Date.now)() - (options.retentionMs ?? MCP_SETTLED_RECEIPT_RETENTION_MS);
    const batchSize = options.batchSize ?? MCP_RECEIPT_RETENTION_BATCH;
    const bound = await attempt("bound", () => store.settledRetentionBound(cutoff));
    let after = 0;
    while (report.batches < options.maxBatches) {
      options.signal?.throwIfAborted();
      const batch = await attempt("expire", () => store.expireSettledReceipts(cutoff, after, bound, batchSize));
      report.batches += 1;
      report.scanned += batch.scanned;
      report.deleted += batch.deleted;
      after = batch.last;
      if (batch.scanned < batchSize) {
        report.complete = true;
        break;
      }
      await (options.pause ?? pauseBetweenBatches)();
    }
    if (report.complete && options.compact) {
      report.compaction = await attempt("compact", () => store.compactOnce(options.compaction));
    }
    if (report.complete && options.reclaimPages) {
      report.reclaimedPages = await attempt("reclaim", () => store.reclaimFreePages(options.reclaimPages!));
    }
    return report;
  } finally {
    store.close();
  }
}

function logReport(phase: string, report: McpReceiptRetentionReport): void {
  if (!report.deleted && !report.reclaimedPages && report.compaction !== "compacted") return;
  console.log(`[mcp-receipts] ${phase}: expired ${report.deleted} settled receipts in ${report.batches} batches`
    + `${report.complete ? "" : ", more remain"}; compaction ${report.compaction}; reclaimed ${report.reclaimedPages} pages`);
}

/** The activation pass: bounded, and never a reason for activation to fail. */
export async function runMcpReceiptRetentionAtStartup(signal?: AbortSignal): Promise<McpReceiptRetentionReport | null> {
  try {
    const report = await runMcpReceiptRetention(statePath("mcp-receipts.sqlite"), {
      maxBatches: MCP_RECEIPT_RETENTION_STARTUP_BATCHES, compact: true, reclaimPages: MCP_RECEIPT_RECLAIM_PAGES,
      ...(signal ? { signal } : {}),
    });
    logReport("startup", report);
    return report;
  } catch (error) {
    if (signal?.aborted) throw error;
    console.error("[mcp-receipts] startup retention failed", error instanceof Error ? error.name : "unknown");
    return null;
  }
}

/** One periodic pass, unless another release owns traffic. */
export async function runMcpReceiptRetentionOnce(ports: {
  ownsTraffic?: () => boolean;
  filename?: string;
} = {}): Promise<McpReceiptRetentionReport | null> {
  if (!(ports.ownsTraffic ?? viewerReleaseOwnsTraffic)()) return null;
  const report = await runMcpReceiptRetention(ports.filename ?? statePath("mcp-receipts.sqlite"), {
    maxBatches: MCP_RECEIPT_RETENTION_PASS_BATCHES, reclaimPages: MCP_RECEIPT_RECLAIM_PAGES,
  });
  logReport("sweep", report);
  return report;
}

const host = globalThis as typeof globalThis & { __llvMcpReceiptRetentionTimer?: ReturnType<typeof setTimeout> };

export function startMcpReceiptRetention(ports: {
  schedule?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  sweep?: () => Promise<unknown>;
} = {}): void {
  if (host.__llvMcpReceiptRetentionTimer) return;
  const schedule = ports.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const sweep = ports.sweep ?? (() => runMcpReceiptRetentionOnce());
  const arm = (delayMs: number) => {
    const timer = schedule(() => {
      void sweep()
        .catch(error => console.error("[mcp-receipts] retention sweep failed", error instanceof Error ? error.name : "unknown"))
        .finally(() => {
          if (host.__llvMcpReceiptRetentionTimer === timer) arm(MCP_RECEIPT_RETENTION_INTERVAL_MS);
        });
    }, delayMs);
    timer.unref?.();
    host.__llvMcpReceiptRetentionTimer = timer;
  };
  arm(FIRST_PASS_DELAY_MS);
}

/** Test seam: the timer is process-global. */
export function stopMcpReceiptRetention(): void {
  if (host.__llvMcpReceiptRetentionTimer) clearTimeout(host.__llvMcpReceiptRetentionTimer);
  host.__llvMcpReceiptRetentionTimer = undefined;
}
