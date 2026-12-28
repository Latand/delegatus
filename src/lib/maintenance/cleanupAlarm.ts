/*
 * Tells the project seat that a cleanup pass does not do its work: it has not
 * finished in time, it keeps failing, or the disk stays low while the passes
 * free nothing (docs/design/background-maintenance.md, "The alarm"). It rides
 * the seat tick's existing signals. Everything here is derived from the pass
 * records and the newest volume reading, so an alarm ends when its cause does.
 */
import fs from "node:fs";

import { statePath } from "@/lib/configDir";
import { redactBounded } from "@/lib/monitor/redact";
import { seatTickSignalVersion } from "@/lib/monitor/seatTick";
import type { SeatTickSeatInput, SeatTickSignalInput } from "@/lib/monitor/types";
import { formatDiskBytes, type DiskPressure } from "@/lib/state/diskPressure";
import { readPassState, type MaintenancePassKind, type PassState } from "./passLedger";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const WATCHED = { worktrees: "the worktree sweep", temp: "the temp sweep", "attempt-temp": "the stage scratch pass", "temporary-data": "the temporary data pass",
  "release-retention": "the release retention", "disk-cleaner": "the disk cleaner" } as const satisfies Partial<Record<MaintenancePassKind, string>>;
type WatchedPass = keyof typeof WATCHED;
/** How long one pass may take from its start to its end. A pass over 300
 * checkouts ends within the hour; the minute jobs end within minutes. */
const EXPECTED_MS: Record<Exclude<WatchedPass, "disk-cleaner">, number> = {
  worktrees: 2 * HOUR, temp: 2 * HOUR, "attempt-temp": HOUR, "temporary-data": HOUR, "release-retention": 2 * HOUR };
/** A job that runs hourly and has ended nothing for this long does not run. */
const SILENT_MS = 4 * HOUR;
const FAILURES = 3;
/** A disk that stays low this long after its warning, with nothing freed. */
const IDLE_ON_LOW_DISK_MS = HOUR;
/** After a start the interrupted passes get their turn before anyone is told. */
const SETTLE_MS = 30 * MINUTE;

export type CleanupAlarmInput = {
  now: number;
  /** When the process that runs the passes started. */
  servingSince: number;
  /** The passes that are switched on, with their records. */
  passes: Partial<Record<WatchedPass, PassState>>;
  pressure: DiskPressure | null;
  worktrees?: { keptCounts?: Record<string, number>; keptBytes?: Record<string, number> } | null;
};
export type CleanupAlarm = { id: string; episode: string; label: string };

const duration = (ms: number) => ms >= 2 * HOUR ? `${Math.floor(ms / HOUR)} h` : `${Math.max(1, Math.round(ms / MINUTE))} min`;
const time = (at: string | undefined) => at === undefined ? Number.NaN : Date.parse(at);

function holders(input: CleanupAlarmInput): string {
  const consumers = [...input.pressure?.consumers ?? []].sort((a, b) => b.bytes - a.bytes).slice(0, 4).map(row => `${row.kind} ${formatDiskBytes(row.bytes)}`);
  const { keptBytes = {}, keptCounts = {} } = input.worktrees ?? {};
  const kept = Object.entries(keptBytes).filter(([, bytes]) => bytes > 0).sort((a, b) => b[1] - a[1]).slice(0, 3)
    .map(([reason, bytes]) => `${reason} ${formatDiskBytes(bytes)} (${keptCounts[reason] ?? 0})`);
  return `Largest holders: ${consumers.length ? consumers.join(", ") : "not measured yet"}.${kept.length ? ` Checkouts kept by reason: ${kept.join(", ")}.` : ""}`;
}

function space(pressure: DiskPressure | null): string {
  const lowest = [...pressure?.volumes ?? []].filter(row => row.freeBytes !== null && !row.provisioning)
    .sort((a, b) => a.freeBytes! / (a.totalBytes ?? Number.POSITIVE_INFINITY) - b.freeBytes! / (b.totalBytes ?? Number.POSITIVE_INFINITY))
    .find(row => row.level === "critical" || row.level === "warning") ?? pressure?.volumes.find(row => row.roles.includes("state") && row.freeBytes !== null);
  return lowest ? ` Free: ${formatDiskBytes(lowest.freeBytes!)}${lowest.totalBytes ? ` of ${formatDiskBytes(lowest.totalBytes)}` : ""} (${lowest.roles.join("/")}).` : "";
}

/** One alarm per pass that does not work, and one for a low disk nothing
 * frees. `episode` names the standing cause and not its current wording. */
export function cleanupAlarms(input: CleanupAlarmInput): CleanupAlarm[] {
  const { now, passes, pressure } = input;
  if (now - input.servingSince < SETTLE_MS) return [];
  const alarms: CleanupAlarm[] = [];
  for (const [kind, state] of Object.entries(passes) as [WatchedPass, PassState][]) {
    const failing = state.last && state.last.outcome !== "done" && state.failures >= FAILURES;
    const expected = kind === "disk-cleaner" ? null : EXPECTED_MS[kind];
    const open = now - time(state.openedAt);
    const late = expected !== null && open > expected;
    // Without a pass under way, silence counts from the last end or this start.
    // Not every installation retires releases, so that job has to have run once.
    const silent = expected !== null && !state.openedAt && (kind !== "release-retention" || state.doneAt !== undefined) && now - Math.max(time(state.doneAt) || 0, input.servingSince) > SILENT_MS;
    if (!failing && !late && !silent) continue;
    const reason = state.last && state.last.outcome !== "done"
      ? ` Last attempt ended "${state.last.outcome}"${state.last.reason ? `: ${redactBounded(state.last.reason, 200)}` : ""}${state.failures ? ` (${state.failures} in a row)` : ""}.` : "";
    const waiting = state.waiting && now - time(state.waiting.at) < 10 * MINUTE
      ? ` It waits for ${state.waiting.reason === "memory" ? "free memory on this machine" : "another cleanup process to finish"}.` : "";
    const next = state.notBefore !== null && state.notBefore > now ? ` Next attempt at ${new Date(state.notBefore).toISOString()}.` : "";
    const what = late ? `has not finished for ${duration(open)}, expected within ${duration(expected)}` : failing ? `failed ${state.failures} times in a row`
      : `has not run for ${duration(now - Math.max(time(state.doneAt) || 0, input.servingSince))}`;
    alarms.push({ id: `disk-cleaner:alarm:${kind}`, episode: state.openedAt ?? state.doneAt ?? "first",
      label: `Cleanup alarm: ${WATCHED[kind]} ${what}.${reason}${waiting}${next}${space(pressure)} ${holders(input)}`
        + ` Read maintenance/${kind}.json in the state directory for the pass, and start a fix if its reason is a defect. The alarm ends when a pass finishes.` });
  }
  const low = pressure?.volumes.filter(row => row.level === "warning" || row.level === "critical") ?? [];
  const lowFor = pressure?.episode ? now - Date.parse(pressure.episode) : 0;
  if (low.length && lowFor > IDLE_ON_LOW_DISK_MS) {
    // The minute pass over small temporary files frees something almost always and never enough.
    const freeing = (Object.entries(passes) as [WatchedPass, PassState][]).filter(([kind]) => kind !== "temporary-data");
    const freed = freeing.some(([, state]) => time(state.removedAt) > now - Math.min(lowFor, 2 * HOUR));
    if (!freed) alarms.push({ id: "disk-cleaner:alarm:nothing-freed", episode: pressure!.episode!,
      label: `Cleanup alarm: the disk has been below its warning line for ${duration(lowFor)} and no cleanup pass freed anything.${space(pressure)} ${holders(input)}`
        + ` Every pass that ran kept what it found: release the largest holder or decide what may go. The alarm ends when a pass frees space or the disk recovers.` });
  }
  return alarms;
}

/** The alarms this seat has not been shown. */
export async function cleanupAlarmSignals(ports: {
  /** The passes switched on here. */
  kinds: readonly WatchedPass[];
  pressure: () => Promise<DiskPressure | null>;
  shown: readonly string[]; seat: Pick<SeatTickSeatInput, "conversationId" | "seatEpoch"> | null;
  now?: number; servingSince?: number;
}): Promise<SeatTickSignalInput[]> {
  try {
    const now = ports.now ?? Date.now(), servingSince = ports.servingSince ?? now - process.uptime() * 1000;
    const passes = Object.fromEntries(await Promise.all(ports.kinds.map(async kind => [kind, await readPassState(kind)] as const)));
    const input: CleanupAlarmInput = { now, servingSince, passes, pressure: await ports.pressure().catch(() => null) };
    if (!cleanupAlarms(input).length) return [];
    input.worktrees = await fs.promises.readFile(statePath("worktree-sweep-report.json"), "utf8").then(raw => JSON.parse(raw), () => null);
    const seen = new Set(ports.shown);
    return cleanupAlarms(input).map(alarm => ({ ...alarm, actionable: true }))
      .filter(signal => !ports.seat || !seen.has(seatTickSignalVersion(signal, ports.seat)));
  } catch (error) {
    console.error("[cleanup alarm] not evaluated", error instanceof Error ? error.message : String(error));
    return [];
  }
}
