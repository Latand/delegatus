import type { HostStartReading } from "@/lib/agent/hostStartHealth";
import { gatingWindows } from "@/lib/accounts/migration/quotaPolicy";
import type { DurableQuotaObservation } from "@/lib/accounts/migration/contracts";
import type { HeapSeriesRow } from "@/lib/heapSeries";
import { translate, type MessageKey } from "@/lib/i18n/core";
import { accountHasSpendableCredits } from "@/lib/accounts/creditPolicy";
import { diskWarningBytes, type DiskPressure, type DiskVolume } from "@/lib/state/diskPressure";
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
  auth: { minMs: 5 * minute, maxGapMs: 15 * minute },
  quota: { usedPercent: 100, minMs: 5 * minute, maxGapMs: 15 * minute },
} as const;

export interface IncidentMessage {
  key: Extract<MessageKey, `legatus.incident.${string}`>;
  params: Record<string, number | string>;
}

function measured(key: IncidentMessage["key"], params: IncidentMessage["params"] = {}) {
  return { message: { key, params }, text: translate("en", key, params) };
}

export interface Observation {
  kind: keyof typeof detectorPolicy;
  subject: string;
  message?: IncidentMessage;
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
  const signal = { kind: "heap", subject: "viewer", at: last.at } as const;
  let first = last;
  let peak = last.heapSize;
  let floor = last.heapSize;
  let rising = true;
  for (let i = rows.length - 2; i >= 0 && last.at - first.at < minMs; i--) {
    const row = rows[i]!;
    if (!Number.isFinite(row.heapSize) || !fresh(row.at, first.at, maxGapMs)) break;
    if (row.pid !== last.pid || row.uptimeSeconds >= first.uptimeSeconds) return { ...signal, text: null };
    if (first.heapSize - row.heapSize < stepBytes) rising = false;
    peak = Math.max(peak, row.heapSize);
    floor = Math.min(floor, row.heapSize);
    first = row;
  }
  const growth = last.heapSize - first.heapSize;
  const duration = last.at - first.at;
  if (rising && duration >= minMs && growth >= growthBytes) {
    return { ...signal, since: first.at, ...measured("legatus.incident.heap", {
      mib: Math.round(growth / MiB), minutes: Math.round(duration / minute),
    }) };
  }
  const recovered = peak - last.heapSize >= growthBytes / 2 || (duration >= minMs && peak - floor < stepBytes);
  return recovered || last.uptimeSeconds * 1000 < minMs ? { ...signal, text: null } : null;
}

export function detectDisk(row: DiskVolume, at: number, now: number): Observation | null {
  if (!row.volume || row.freeBytes === null || !Number.isFinite(row.freeBytes) || row.level === "unknown"
    || !fresh(at, now, detectorPolicy.disk.maxGapMs)) return null;
  const signal = { kind: "disk", subject: row.volume, at } as const;
  if (row.level === "ok") return row.freeBytes >= diskWarningBytes(row.totalBytes) * 1.2 ? { ...signal, text: null } : null;
  return { ...signal, ...measured("legatus.incident.disk", { gib: (row.freeBytes / 1024 ** 3).toFixed(1) }) };
}

export function diskReportObservations(report: DiskPressure, now: number, activeVolumes: () => string[]) {
  const at = Date.parse(report.at);
  if (!fresh(at, now, detectorPolicy.disk.maxGapMs)) return [];
  const signals = report.volumes.map(row => detectDisk(row, at, now));
  if (report.episode === null && report.volumes.every(row => row.volume && row.level === "ok" && Number.isFinite(row.freeBytes))) {
    const present = new Set(report.volumes.map(row => row.volume));
    for (const volume of activeVolumes()) {
      if (!present.has(volume)) signals.push({ kind: "disk", subject: volume, at, text: null });
    }
  }
  return signals;
}

type Loop = { utcMs: number; gaps: { maxMs: number } };
export function detectLoop(rows: readonly Loop[], now: number): Observation | null {
  const { minMs, maxGapMs, gapMs } = detectorPolicy.loop;
  const last = rows.at(-1);
  if (!last || !fresh(last.utcMs, now, maxGapMs) || !Number.isFinite(last.gaps.maxMs)) return null;
  const signal = { kind: "loop", subject: "viewer", at: last.utcMs } as const;
  if (last.gaps.maxMs < gapMs) return { ...signal, text: null };
  let first = last;
  for (let i = rows.length - 2; i >= 0; i--) {
    const row = rows[i]!;
    if (!fresh(row.utcMs, first.utcMs, maxGapMs + first.gaps.maxMs) || !(row.gaps.maxMs >= gapMs)) break;
    first = row;
  }
  const duration = last.utcMs - first.utcMs;
  return duration < minMs ? null : { ...signal, since: first.utcMs,
    ...measured("legatus.incident.loop", { ms: gapMs, minutes: Math.floor(duration / minute) }) };
}

export function detectSeat(project: string, seat: SeatTickSeatInput | null, now: number): Observation | null {
  if (!seat || seat.turn === "unknown") return null;
  const activity = seat.activity;
  if (seat.turn === "busy" && (!activity || activity.verified === false ||
    (activity.activity?.state === "checking" && activity.verified !== true))) return null;
  if (activity?.conversationId && activity.conversationId !== seat.conversationId) return null;
  const signal = { kind: "seat", subject: project, seatEpoch: seat.seatEpoch, at: now } as const;
  if (seat.turn !== "busy" || !activity || !seatActivityStalled(activity)) return { ...signal, text: null };
  const idle = activity.activity?.idleForMs;
  return { ...signal, ...(idle ? measured("legatus.incident.seatIdle", { minutes: Math.floor(idle / minute) })
    : measured("legatus.incident.seatHost")) };
}

export function detectHostAuth(row: HostStartReading, now: number, authCheckedAt?: number, listed = true): Observation | null {
  if (!fresh(row.at, now, Infinity)) return null;
  const signal = { kind: "auth", subject: row.subject, at: now } as const;
  if (!row.failed || !listed || (authCheckedAt !== undefined && authCheckedAt > row.at && authCheckedAt <= now)) {
    return { ...signal, text: null };
  }
  if (!fresh(row.at, now, detectorPolicy.auth.maxGapMs)) return null;
  return { ...signal, since: row.at, ...measured("legatus.incident.auth", { engine: row.engine }) };
}

export function detectQuota(row: DurableQuotaObservation, now: number): Observation | null {
  const at = Date.parse(row.observedAt);
  const policy = detectorPolicy.quota;
  if (!fresh(at, now, Infinity)) return null;
  const signal = { kind: "quota", subject: JSON.stringify([row.engine, row.accountId]), at: now, since: at } as const;
  const clear = { ...signal, text: null };
  if (row.engine === "antigravity" && row.limitReached === false &&
    row.provenance.reason === "antigravity quota reset window elapsed") return clear;
  const windows = gatingWindows(row.engine, row.limits).flatMap(({ value }) =>
    value && Number.isFinite(value.usedPercent) ? [value] : []);
  const exhausted = windows.filter(value => value.usedPercent >= policy.usedPercent);
  const elapsed = exhausted.length > 0 && exhausted.every(value => value.resetsAt !== null && value.resetsAt * 1000 <= now);
  if (row.provenance.source === "cache") return elapsed ? clear : null;
  if (!row.authenticated || !["live", "transcript"].includes(row.provenance.source)) return null;
  if (accountHasSpendableCredits(row.engine, row.accountId, row.limits)) return clear;
  if (!windows.length && row.limitReached === undefined) return null;
  const freshReading = fresh(at, now, policy.maxGapMs);
  const limit = exhausted.find(value => value.resetsAt === null ? freshReading : value.resetsAt * 1000 > now);
  if (limit) return { ...signal, ...measured("legatus.incident.quotaWindow", { engine: row.engine, percent: limit.usedPercent }) };
  if (elapsed) return clear;
  if (!freshReading) return null;
  return row.limitReached ? { ...signal, ...measured("legatus.incident.quota", { engine: row.engine }) } : clear;
}

function fresh(at: number, now: number, age: number): boolean {
  return Number.isFinite(at) && at <= now && now - at <= age;
}
