import type { HostStartReading } from "@/lib/agent/hostStartHealth";
import { gatingWindows } from "@/lib/accounts/migration/quotaPolicy";
import type { DurableQuotaObservation } from "@/lib/accounts/migration/contracts";
import type { HeapSeriesRow } from "@/lib/heapSeries";
import type { LimitWindow, QuotaWindowKey } from "@/lib/types";
import type { DiskVolume } from "@/lib/state/diskPressure";
import type { SeatTickSeatInput } from "./types";
import { seatActivityStalled } from "./seatTick";

const minute = 60_000;
const MiB = 1024 ** 2;

// The disk monitor already applies its configured per-volume threshold.
// Durations describe uninterrupted evidence, in milliseconds.
export const detectorPolicy = {
  heap: { growthBytes: 128 * MiB, stepBytes: 16 * MiB, minMs: 30 * minute, maxGapMs: 15 * minute },
  disk: { levels: ["warning", "critical"], minMs: 5 * minute, maxGapMs: 7 * minute },
  loop: { gapMs: 1_000, minMs: 3 * minute, maxGapMs: 40_000 },
  seat: { minMs: 10 * minute, maxGapMs: 7 * minute },
  auth: { minMs: 5 * minute, maxGapMs: Infinity },
  quota: { usedPercent: 100, minMs: 5 * minute, maxGapMs: 15 * minute },
} as const;

export interface Observation {
  kind: keyof typeof detectorPolicy;
  subject: string;
  seatEpoch?: number;
  at: number;
  /** Earliest instant the recorded series itself proves this condition. */
  since?: number;
  /** null is an observed recovery. An absent observation says nothing. */
  text: string | null;
}

type Heap = Pick<HeapSeriesRow, "at" | "pid" | "heapSize" | "uptimeSeconds">;
export function detectHeap(rows: readonly Heap[], now: number): Observation | null {
  const { minMs, maxGapMs, growthBytes, stepBytes } = detectorPolicy.heap;
  const last = rows.at(-1);
  if (!last || !Number.isFinite(last.heapSize) || !fresh(last.at, now, maxGapMs)) return null;
  let first = last;
  for (let i = rows.length - 2; i >= 0 && last.at - first.at < minMs; i--) {
    const row = rows[i]!;
    if (!Number.isFinite(row.heapSize) || row.pid !== last.pid || row.uptimeSeconds >= first.uptimeSeconds || !fresh(row.at, first.at, maxGapMs)) break;
    if (first.heapSize - row.heapSize < stepBytes) break;
    first = row;
  }
  const growth = last.heapSize - first.heapSize;
  const rising = last.at - first.at >= minMs && growth >= growthBytes;
  return { kind: "heap", subject: "viewer", at: last.at, since: first.at,
    text: rising ? `Viewer heap grew by ${Math.round(growth / MiB)} MiB over ${Math.round((last.at - first.at) / minute)} minutes. Compare the retained heap samples for growing object counts.` : null };
}

export function detectDisk(row: DiskVolume, at: number, now: number): Observation | null {
  if (!row.volume || row.freeBytes === null || !Number.isFinite(row.freeBytes) || row.level === "unknown"
    || !fresh(at, now, detectorPolicy.disk.maxGapMs)) return null;
  const low = detectorPolicy.disk.levels.some(level => level === row.level);
  return { kind: "disk", subject: row.volume, at, text: low
    ? `The ${row.roles.join(" and ")} volume has ${(row.freeBytes / 1024 ** 3).toFixed(1)} GiB free. Review disk usage and the latest cleaner report.` : null };
}

type Loop = { utcMs: number; gaps: { maxMs: number } };
export function detectLoop(rows: readonly Loop[], now: number): Observation | null {
  const { minMs, maxGapMs, gapMs } = detectorPolicy.loop;
  const last = rows.at(-1);
  if (!last || !fresh(last.utcMs, now, maxGapMs)) return null;
  let since = last.utcMs;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (!fresh(row.utcMs, since, maxGapMs) || !(row.gaps.maxMs >= gapMs)) break;
    since = row.utcMs;
  }
  return { kind: "loop", subject: "viewer", at: last.utcMs, since, text: last.utcMs - since >= minMs
    ? `The Viewer event loop paused for at least ${gapMs} ms in each sampling interval for ${Math.floor((last.utcMs - since) / minute)} minutes. Inspect the loop-gap reports for the blocking operation.` : null };
}

export function detectSeat(project: string, seat: SeatTickSeatInput | null, now: number): Observation | null {
  if (!seat || seat.turn === "unknown") return null;
  const activity = seat.activity;
  if (seat.turn === "busy" && (!activity || activity.verified === false || activity.activity?.state === "checking")) return null;
  if (activity?.conversationId && activity.conversationId !== seat.conversationId) return null;
  const stalled = seat.turn === "busy" && activity && seatActivityStalled(activity);
  const idle = activity?.activity?.idleForMs;
  return { kind: "seat", subject: project, seatEpoch: seat.seatEpoch, at: now, text: stalled && idle
    ? `The seat in ${project} has had no transcript activity for ${Math.floor(idle / minute)} minutes during an open turn. Check its transcript and host status.`
    : stalled
    ? `The seat in ${project} has an open turn and its host is ${activity.lifecycle}. Check the seat transcript and host status before resuming it.` : null };
}

export function detectHostAuth(row: HostStartReading, now: number): Observation | null {
  if (!fresh(row.at, now, Infinity)) return null;
  return { kind: "auth", subject: row.subject, at: now, since: row.at, text: row.failed
    ? `The ${row.engine} host could not sign in at startup. Check ${row.accountId ? `account ${row.accountId}` : "the account"} in Settings and retry the launch after signing in.` : null };
}

export function detectQuota(row: DurableQuotaObservation, now: number): Observation | null {
  const at = Date.parse(row.observedAt);
  const policy = detectorPolicy.quota;
  if (!row.authenticated || !["live", "transcript"].includes(row.provenance.source) || !fresh(at, now, Infinity)) return null;
  const windows = gatingWindows(row.engine, row.limits).filter((entry): entry is { window: QuotaWindowKey; value: LimitWindow } =>
    !!entry.value && Number.isFinite(entry.value.usedPercent));
  if (!windows.length && row.limitReached === undefined) return null;
  const freshReading = fresh(at, now, policy.maxGapMs);
  // A dated window remains exhausted up to its provider's reset. That same
  // deadline can clear the incident even if the next refresh is delayed.
  const datedLimit = windows.some(({ value }) => value.usedPercent >= policy.usedPercent && value.resetsAt !== null);
  if (!freshReading && !datedLimit) return null;
  const limit = windows.find(({ value }) => value.usedPercent >= policy.usedPercent && (value.resetsAt === null ? freshReading : value.resetsAt * 1000 > now));
  const measured = row.limitReached && freshReading ? "reported a usage limit" : limit ? `used ${limit.value.usedPercent}% of its ${limit.window} window` : null;
  return { kind: "quota", subject: JSON.stringify([row.engine, row.accountId]), at: now, since: at, text: measured
    ? `The ${row.engine} account ${row.accountId} ${measured}. Check its reset time in Accounts before scheduling more work.` : null };
}

function fresh(at: number, now: number, age: number): boolean {
  return Number.isFinite(at) && at <= now && now - at <= age;
}
