/*
 * The background maintenance processes this Viewer started, with what each one
 * holds now and how its jobs last ended, for the System panel
 * (docs/design/background-maintenance.md). Launchers register their own child;
 * nothing here searches the process table by name.
 */
import type { ChildProcess } from "node:child_process";

import type { BackgroundPass, BackgroundWorker, BackgroundWorkerId, BackgroundWork } from "./types";
import { readPassState, type MaintenancePassKind } from "./passLedger";
import { processTreeUsage, type ProcessTreeUsage } from "./processUsage";

type Tracked = { pid: number; startedAt: number; job: MaintenancePassKind | null };
type Sample = { cpuSeconds: number; at: number; percent: number | null };
type Registry = { running: Map<BackgroundWorkerId, Set<Tracked>>; samples: Map<number, Sample> };

const shared = globalThis as typeof globalThis & { __delegatusBackgroundWorkers?: Registry };
const registry = () => shared.__delegatusBackgroundWorkers ??= { running: new Map(), samples: new Map() };
/** Two readings closer than this reuse the earlier CPU figure. */
const MINIMUM_SAMPLE_MS = 1_000;
/** A deferral older than this no longer describes the job. */
const WAITING_SHOWN_MS = 5 * 60_000;

export const BACKGROUND_WORKER_JOBS: Record<BackgroundWorkerId, readonly MaintenancePassKind[]> = {
  "disk-cleanup": ["disk-cleaner", "attempt-temp", "worktrees", "temp", "temporary-data"],
  "file-scan": ["file-scan"],
  "account-migrations": ["account-migrations"],
  "release-retention": ["release-retention"],
};

/** Lists `child` until it closes. `job` says what it is working on. */
export function trackBackgroundWorker(id: BackgroundWorkerId, child: ChildProcess): { job: (kind: MaintenancePassKind | null) => void } {
  const pid = child.pid;
  if (pid === undefined) return { job: () => {} };
  const entry: Tracked = { pid, startedAt: Date.now(), job: null };
  const rows = registry().running.get(id) ?? new Set<Tracked>();
  registry().running.set(id, rows.add(entry));
  child.once("close", () => { rows.delete(entry); registry().samples.delete(pid); });
  return { job: kind => { entry.job = kind; } };
}

function cpuPercent(entry: Tracked, usage: ProcessTreeUsage, now: number): number {
  const previous = registry().samples.get(entry.pid);
  if (previous && now - previous.at < MINIMUM_SAMPLE_MS && previous.percent !== null) return previous.percent;
  // The first reading averages over the process's life.
  const since = previous ?? { cpuSeconds: 0, at: entry.startedAt };
  const percent = Math.max(0, 100 * (usage.cpuSeconds - since.cpuSeconds) / Math.max(1, (now - since.at) / 1000));
  registry().samples.set(entry.pid, { cpuSeconds: usage.cpuSeconds, at: now, percent });
  return percent;
}

export async function readBackgroundWork(options: {
  cleaner: BackgroundWork["cleaner"];
  usage?: (pid: number) => Promise<ProcessTreeUsage | null>;
  now?: () => number;
}): Promise<BackgroundWork> {
  const usage = options.usage ?? (pid => processTreeUsage(pid));
  const now = options.now ?? Date.now;
  const workers = await Promise.all((Object.keys(BACKGROUND_WORKER_JOBS) as BackgroundWorkerId[]).map(async (id): Promise<BackgroundWorker> => {
    const rows = [...registry().running.get(id) ?? []];
    const readings = await Promise.all(rows.map(async entry => ({ entry, usage: await usage(entry.pid) })));
    const measured = readings.filter((row): row is { entry: Tracked; usage: ProcessTreeUsage } => row.usage !== null);
    const at = now();
    const states = await Promise.all(BACKGROUND_WORKER_JOBS[id].map(async kind => ({ kind, state: await readPassState(kind) })));
    const passes = states.flatMap(({ kind, state }): BackgroundPass[] => state.last
      ? [{ kind, at: state.last.at, outcome: state.last.outcome, removed: state.last.removed, errors: state.last.errors,
        ...(state.notBefore !== null && state.notBefore > at ? { nextAt: new Date(state.notBefore).toISOString() } : {}) }] : []);
    const waiting = states.flatMap(({ kind, state }) => state.waiting
      && (!state.last || Date.parse(state.waiting.at) >= Date.parse(state.last.at)) && at - Date.parse(state.waiting.at) < WAITING_SHOWN_MS
      ? [{ kind, reason: state.waiting.reason }] : []);
    return {
      id, running: rows.length > 0,
      cpuPercent: measured.length ? measured.reduce((sum, row) => sum + cpuPercent(row.entry, row.usage, at), 0) : null,
      rssBytes: measured.length ? measured.reduce((sum, row) => sum + row.usage.rssBytes, 0) : null,
      job: rows.find(row => row.job !== null)?.job ?? null,
      passes: passes.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)),
      waiting,
    };
  }));
  return { cleaner: options.cleaner, workers };
}

export function resetBackgroundWorkersForTests(): void {
  shared.__delegatusBackgroundWorkers = undefined;
}
