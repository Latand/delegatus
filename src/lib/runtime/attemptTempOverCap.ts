import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { stateDatabaseBusy } from "@/lib/state/lockWait";
import { ordinaryCleanerJournal } from "@/lib/cleaner/ordinaryJournal";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { attemptTempJournalPath } from "@/lib/tempSweep";
import { attemptTempRemaining, sweepMonotonicNow } from "./attemptTempDeadline";
import { attemptTempConfigParent } from "./attemptTempPaths";
import { attemptTempFailureDetail, attemptTempPermissionRefused } from "./attemptTempDiagnostics";
import { scratchRootUseCheck, scratchSelectionRefusal, type SelectedScratch } from "./attemptScratchLanes";
import { EXPIRED_HOLD_RETRY_MS, scheduledRootWindow, sweepAttemptTemps,
  type AttemptTempStore, type AttemptTempSweepOptions } from "./attemptTempRetention";

/** The Cleaner's pressure rule for a finished lane: its tree is idle this long. */
export const ATTEMPT_TEMP_OVER_CAP_IDLE_MS = 3 * 60 * 60_000;

export type OverCapPorts = Pick<AttemptTempSweepOptions, "scan" | "references" | "checkoutReads" | "checkoutProgress" | "beforeRootRetirement" | "accountCpuSeconds" | "onRetired"> & {
  mode: "on" | "dry-run";
  /** The effective cap of this tick's expiry page. */
  capBytes: number;
  /** The configured cap, from which each visit derives the effective one again. */
  configuredCapBytes: number;
  availableBytes?: (scratch: string) => number;
  totalBytes?: (scratch: string) => number;
  runBudgetMs: number;
  /** Reclaim holds the tick's whole budget, so its first root may start in a
   * partial window. Otherwise every root waits for a complete one. */
  leads: boolean;
  /** Finished and expired exactly as the expiry page reads it. */
  scratchAuthority: NonNullable<AttemptTempSweepOptions["authority"]>;
  /** The Cleaner's reading: a closed or completed, settled lane has ended. */
  laneAuthority: NonNullable<AttemptTempSweepOptions["authority"]>;
  now?: () => number;
};

type Report = Awaited<ReturnType<typeof sweepAttemptTemps>>;
export type OverCapReport = {
  inspected: number; blocked?: "busy";
  startBytes: number; capBytes: number; checked: number; removed: number; removedBytes: number; reclaimedBytes: number;
  rebound: number; absent: number; errors: number; deferred: number;
  /** Roots this tick kept, by the reason each one named. */
  held: Record<string, { count: number; bytes: number }>;
  outcomes: Report["outcomes"];
  /** `cleared`: allocation is at or under the cap. `budget`: the position is
   * kept for the next tick. `exhausted`: every finished root was visited. */
  ended: "cleared" | "budget" | "exhausted";
};

/** A ledger over its cap, whatever the free space: retire finished stage
 * scratch, oldest finish first, until the recorded allocation is back under it.
 * The ledger's own sweep does the removal as a bounded exact selection, so
 * every proof of the Cleaner's pressure pass applies: an expired attempt, or a
 * closed and settled lane; a tree idle three hours; no process, socket,
 * checkout or container reference; no keep marker, Git checkout, mount, linked
 * report or recorded-check custody; no open lane or live conversation inside;
 * the lane's retirement claim; canonical admission; and the tombstone journal.
 * A root the ledger is waiting to retry is left to that retry, and no visit
 * here moves one. */
export async function reclaimOverCapScratch(store: AttemptTempStore, ports: OverCapPorts): Promise<OverCapReport> {
  const now = ports.now ?? Date.now;
  const deadline = sweepMonotonicNow() + attemptTempRemaining(ports.runBudgetMs);
  const remaining = () => attemptTempRemaining(deadline - sweepMonotonicNow());
  const report: OverCapReport = { startBytes: store.bytes(), capBytes: ports.capBytes, inspected: 0, checked: 0, removed: 0, removedBytes: 0, reclaimedBytes: 0,
    rebound: 0, absent: 0, errors: 0, deferred: 0, held: {}, outcomes: [], ended: "budget" };
  /** A preview removes nothing, so it discounts what it would have removed. */
  const over = (pending = 0) => store.bytes() - (ports.mode === "dry-run" ? report.removedBytes + pending : 0) > report.capBytes;
  const journal = ordinaryCleanerJournal("attempt-temp", now);
  const authority: NonNullable<AttemptTempSweepOptions["authority"]> = async (owner, inventory) => {
    const scratch = await ports.scratchAuthority(owner, inventory);
    // Expired roots keep the expiry page's authority, its checkout dependency
    // included. A finish still inside its 24 hours is taken early only when the
    // whole lane has ended; an open lane keeps it.
    if (scratch.state !== "closed") return scratch;
    const lane = await ports.laneAuthority(owner, inventory);
    const checkouts = [...new Set([...(scratch.checkouts ?? []), ...(lane.checkouts ?? [])])];
    return { ...lane, missingCheckouts: scratch.missingCheckouts, ...(checkouts.length ? { checkouts } : {}),
      isCurrent: () => scratch.isCurrent() && lane.isCurrent() };
  };
  const inUse = scratchRootUseCheck();
  const visited = new Set<string>();
  let wrapped = false, started = 0;
  // Bound preflight and reply size even for a frozen clock or cheap misses.
  const limit = 128;
  try {
    while (over() && remaining() > 0 && report.inspected < limit) {
      const page = store.overCapPage(now(), Math.min(32, limit - report.inspected));
      if (!page.length) {
        if (wrapped || !store.resetOverCap()) { report.ended = "exhausted"; break; }
        wrapped = true;
        continue;
      }
      if (page.every(row => visited.has(row.directory))) { report.ended = "exhausted"; break; }
      const selected = new Map<string, (typeof page)[number]>();
      let last: (typeof page)[number] | undefined;
      // Reserve the bulk of this window for proving and visiting the selected roots.
      const visitReserve = remaining() * 0.75;
      for (const row of page) {
        if (visited.has(row.directory)) continue;
        if (remaining() <= 0 || selected.size && remaining() < visitReserve) break;
        report.inspected++;
        last = row;
        try {
          const rootStat = fs.lstatSync(row.directory, { throwIfNoEntry: false });
          if (!rootStat
            && !fs.lstatSync(attemptTempJournalPath(row.directory), { throwIfNoEntry: false }) && !store.recoveredTrash(row.directory)) {
            // A directory removed by someone else occupies nothing. Say so before
            // deleting anything on its account; the expiry page settles its row.
            if (row.bytes) { store.recordAllocation(row, 0, now()); report.absent++; }
            visited.add(row.directory);
            continue;
          }
          const rebound = ports.mode === "on" ? store.rebindRenumberedRoot(row) : null;
          if (rebound) report.rebound++;
          selected.set(row.directory, { ...row, ...rebound });
        } catch (error) {
          const detail = attemptTempFailureDetail(error);
          if (stateDatabaseBusy(error)) throw error;
          const reason = `cannot inspect stage scratch root: ${detail}`.slice(0, 512);
          const retryAt = attemptTempPermissionRefused(detail) ? now() + EXPIRED_HOLD_RETRY_MS : undefined;
          if (retryAt !== undefined && ports.mode === "on") store.defer(row.directory, retryAt);
          report.errors++;
          const kept = report.held.unreadable ??= { count: 0, bytes: 0 };
          kept.count++; kept.bytes += row.bytes;
          report.outcomes.push({ directory: row.directory, disposition: "held", bytes: row.bytes, reason, reasonCode: "root_unreadable", retryAt });
          visited.add(row.directory);
        }
      }
      if (!over() || !last) break;
      if (!selected.size) { store.checkpointOverCap(last); continue; }
      if (remaining() <= 0) {
        // Even preflight alone can consume a slice. Rotate one such root.
        const first = selected.values().next().value!;
        store.checkpointOverCap(first);
        report.deferred++;
        report.outcomes.push({ directory: first.directory, bytes: first.bytes, disposition: "deferred",
          reasonCode: "tick_budget", reason: "inspection used the remaining over-cap budget" });
        break;
      }
      const window = (owner: { directory: string; bytes: number }) => scheduledRootWindow(selected.get(owner.directory) ?? owner);
      const refusal = (owner: SelectedScratch) => scratchSelectionRefusal(selected.get(owner.directory), owner, inUse);
      let stopped = false;
      const result = await sweepAttemptTemps(store, {
        now: ports.now, mode: ports.mode, scan: ports.scan, references: ports.references, checkoutReads: ports.checkoutReads, checkoutProgress: ports.checkoutProgress,
        beforeRootRetirement: ports.beforeRootRetirement, accountCpuSeconds: ports.accountCpuSeconds, onRetired: ports.onRetired,
        availableBytes: ports.availableBytes, totalBytes: ports.totalBytes, capBytes: ports.configuredCapBytes, runBudgetMs: remaining(),
        authority, state: async (owner, inventory) => (await authority(owner, inventory)).state,
        selection: {
          directories: [...selected.keys()],
          current: owner => refusal(owner) === null,
          refusal,
          next: (owner, left, removedBytes) => {
            if (!over(removedBytes)) { stopped = true; return false; }
            // A root the tick could only start goes first next tick, with a full window.
            if (left <= 0 || (started || !ports.leads) && left < window(owner)) { stopped = true; return false; }
            started++;
            visited.add(owner.directory);
            store.checkpointOverCap(selected.get(owner.directory)!);
            return true;
          },
          window,
          watches: [statePath("viewer-release.json"), statePath("scratch"), attemptTempConfigParent()].filter(file => fs.existsSync(file)),
        },
        cleaner: {
          idleMs: ATTEMPT_TEMP_OVER_CAP_IDLE_MS, allowed: () => true, overCap: true,
          journal: (phase, directory, bytes, proof, freedBytes) => journal(phase, directory, bytes, proof,
            { ...(freedBytes !== undefined ? { freedBytes } : {}), reason: "over-cap", kind: "scratch", scope: "registered", trigger: "over-cap" }),
        },
      });
      report.checked += result.checked;
      report.removed += result.removed;
      report.removedBytes += result.removedBytes;
      report.reclaimedBytes += result.reclaimedBytes;
      report.errors += result.errors;
      report.deferred += result.deferred;
      for (const row of result.outcomes) {
        report.outcomes.push(row);
        if (row.disposition === "removed") continue;
        const kept = report.held[row.reasonCode] ??= { count: 0, bytes: 0 };
        kept.count++; kept.bytes += row.bytes;
      }
      if (stopped || !result.checked) break;
      // Absent rows past the last visit were handled while the page was read.
      if (last && !selected.has(last.directory)) store.checkpointOverCap(last);
    }
  } catch (error) {
    if (!(error instanceof FileTransactionBusyError) && !stateDatabaseBusy(error)) throw error;
    report.blocked = "busy";
    return report;
  }
  if (!over()) {
    report.ended = "cleared";
    // The next time the cap is exceeded starts at the oldest finish again.
    store.resetOverCap();
  }
  return report;
}
