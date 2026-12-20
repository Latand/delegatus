import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { historySamples } from "@/lib/limitsHistoryStore";
import { operatorTimeZone } from "@/lib/operator/settings";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { liveFreshObservation } from "./accountProjection";
import type { DurableQuotaObservation } from "./migration/contracts";
import { gatingWindows } from "./migration/quotaPolicy";
import type { BindingEngine } from "./projectBindings";

/**
 * The operator's reserve on one account: the share of its weekly window that
 * automatic selection leaves alone (docs/design/account-reserve.md).
 *
 * It generalises the per-project weekly ceiling (`usageCeiling.ts`) to the
 * account itself, in every project, and in two shapes:
 *
 * - `ceiling` — new work is refused once the weekly window is `percent` % used.
 * - `pace` — the account keeps `percent` % for its weekly reset. Each day in
 *   the operator's time zone it may spend (remaining above that floor) / (days
 *   to the reset), measured at the day's start; once today's spend exceeds that
 *   pace it is not chosen for new work until the next day.
 *
 * An optional `daytime` window lifts the reserve inside those hours, so day
 * work may spend what nights keep. Unlike the project ceiling, a reserve is a
 * fence: when every allowed account is past its reserve, the selection refuses
 * with the reason and never hands the work to the least used account; the
 * pipeline moves unpinned Codex work to Claude or parks it. Running work
 * is never moved or stopped by it; only new launches and automatic moves are.
 * The operator alone sets it (`/api/accounts/reserve`).
 */

export type ReserveShape = "ceiling" | "pace";

export interface ReserveDaytime {
  /** Local hour (0–23) the daytime starts, in the operator's time zone. */
  start: number;
  /** Local hour (0–23) it ends, exclusive. May be below `start` (wraps midnight). */
  end: number;
}

export interface AccountReserve {
  engine: BindingEngine;
  accountId: string;
  shape: ReserveShape;
  /** `ceiling`: weekly used percent at which new work stops. `pace`: percent
      kept at the weekly reset. An integer 1–99 either way. */
  percent: number;
  /** Hours in which the reserve does not apply; null applies it around the clock. */
  daytime: ReserveDaytime | null;
  updatedAt: string;
}

export const DEFAULT_RESERVE_DAYTIME: ReserveDaytime = { start: 8, end: 23 };
export const DEFAULT_RESERVE_TIME_ZONE = "Europe/Kyiv";
const DAY_MS = 86_400_000;
const WEEK_S = 7 * 86_400;
const RECORD_NAME = "account-reserves.json";

export function validReservePercent(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 99;
}

function validHour(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 23;
}

export function validReserveDaytime(value: unknown): value is ReserveDaytime {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return validHour(record.start) && validHour(record.end) && record.start !== record.end;
}

function reserveFromRecord(value: unknown): AccountReserve | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if ((record.engine !== "claude" && record.engine !== "codex")
    || typeof record.accountId !== "string" || !record.accountId.trim()
    || (record.shape !== "ceiling" && record.shape !== "pace")
    || !validReservePercent(record.percent)
    || (record.daytime !== null && !validReserveDaytime(record.daytime))
    || typeof record.updatedAt !== "string") return null;
  return {
    engine: record.engine, accountId: record.accountId, shape: record.shape, percent: record.percent,
    daytime: record.daytime === null ? null : { start: (record.daytime as ReserveDaytime).start, end: (record.daytime as ReserveDaytime).end },
    updatedAt: record.updatedAt,
  };
}

function reservesFile(): string {
  return statePath(RECORD_NAME);
}

/**
 * Every stored reserve, read from disk on each call (one small file written by
 * an atomic rename). An absent record means no reserves. A damaged one keeps
 * whatever entries still validate and drops the rest, with a warning: a reserve
 * is a budget the operator set, and an unreadable entry must not stop launches
 * on every account at once.
 */
export function accountReserves(): AccountReserve[] {
  let raw: string;
  try {
    raw = fs.readFileSync(reservesFile(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[account-reserve] record unreadable", (error as NodeJS.ErrnoException).code ?? error);
    return [];
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { console.warn("[account-reserve] record is not valid JSON"); return []; }
  const list = parsed && typeof parsed === "object" && Array.isArray((parsed as { reserves?: unknown }).reserves)
    ? (parsed as { reserves: unknown[] }).reserves : null;
  if (!list) { console.warn("[account-reserve] record has no reserve list"); return []; }
  const reserves = list.flatMap(item => {
    const reserve = reserveFromRecord(item);
    return reserve ? [reserve] : [];
  });
  if (reserves.length !== list.length) console.warn("[account-reserve] dropped invalid reserve entries", list.length - reserves.length);
  return reserves;
}

export function accountReserveFor(engine: string, accountId: string, reserves: readonly AccountReserve[] = accountReserves()): AccountReserve | null {
  return reserves.find(reserve => reserve.engine === engine && reserve.accountId === accountId) ?? null;
}

export type ReserveSetting = { shape: ReserveShape; percent: number; daytime: ReserveDaytime | null } | null;

export class InvalidReserveError extends Error {
  constructor(message: string) { super(message); this.name = "InvalidReserveError"; }
}

/**
 * The operator's one write: sets or clears one account's reserve. Validates
 * before touching the record and writes by an atomic rename. Callers hold the
 * account mutation admission; agents never reach it (the route refuses them).
 */
export function setAccountReserve(engine: unknown, accountId: unknown, setting: ReserveSetting, now: () => string = () => new Date().toISOString()): AccountReserve | null {
  if (engine !== "claude" && engine !== "codex") throw new InvalidReserveError("engine must be claude or codex");
  if (typeof accountId !== "string" || !accountId.trim()) throw new InvalidReserveError("accountId is required");
  if (setting !== null) {
    if (setting.shape !== "ceiling" && setting.shape !== "pace") throw new InvalidReserveError("shape must be ceiling or pace");
    if (!validReservePercent(setting.percent)) throw new InvalidReserveError("percent must be an integer from 1 to 99");
    if (setting.daytime !== null && !validReserveDaytime(setting.daytime)) throw new InvalidReserveError("daytime needs distinct whole hours from 0 to 23, or null");
  }
  const id = accountId.trim();
  const others = accountReserves().filter(reserve => !(reserve.engine === engine && reserve.accountId === id));
  const next: AccountReserve | null = setting === null ? null : {
    engine, accountId: id, shape: setting.shape, percent: setting.percent,
    daytime: setting.daytime === null ? null : { start: setting.daytime.start, end: setting.daytime.end }, updatedAt: now(),
  };
  writeJsonDurably(reservesFile(), { schemaVersion: 1, reserves: next ? [...others, next] : others });
  const stored = accountReserveFor(engine, id);
  if (JSON.stringify(stored) !== JSON.stringify(next)) throw new Error("the reserve is not as requested in the record read back");
  return stored;
}

/* ------------------------------------------------------------ time zone */

interface ZonedParts { year: number; month: number; day: number; hour: number; minute: number; second: number }

const formatters = new Map<string, Intl.DateTimeFormat>();

function zonedParts(ms: number, timeZone: string): ZonedParts {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    if (formatters.size > 16) formatters.clear();
    formatters.set(timeZone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(new Date(ms)).map(part => [part.type, part.value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour) % 24, minute: Number(parts.minute), second: Number(parts.second) };
}

function zoneOffsetMs(ms: number, timeZone: string): number {
  const parts = zonedParts(ms, timeZone);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(ms / 1_000) * 1_000;
}

/** The instant a local wall-clock hour starts on a local date (normalised, so day 32 is next month). */
function zonedInstant(year: number, month: number, day: number, hour: number, timeZone: string): number {
  const guess = Date.UTC(year, month - 1, day, hour);
  const first = guess - zoneOffsetMs(guess, timeZone);
  return guess - zoneOffsetMs(first, timeZone);
}

/** Start of the local day containing `ms`, and of the next one. */
export function localDayBounds(ms: number, timeZone: string): { start: number; next: number } {
  const parts = zonedParts(ms, timeZone);
  return { start: zonedInstant(parts.year, parts.month, parts.day, 0, timeZone), next: zonedInstant(parts.year, parts.month, parts.day + 1, 0, timeZone) };
}

export function inDaytime(daytime: ReserveDaytime, ms: number, timeZone: string): boolean {
  const hour = zonedParts(ms, timeZone).hour;
  return daytime.start < daytime.end ? hour >= daytime.start && hour < daytime.end : hour >= daytime.start || hour < daytime.end;
}

/** The next instant, after `ms`, at which the daytime window opens. */
export function nextDaytimeStart(daytime: ReserveDaytime, ms: number, timeZone: string): number {
  const parts = zonedParts(ms, timeZone);
  const today = zonedInstant(parts.year, parts.month, parts.day, daytime.start, timeZone);
  return today > ms ? today : zonedInstant(parts.year, parts.month, parts.day + 1, daytime.start, timeZone);
}

/* ------------------------------------------------------------ verdict */

export interface ReserveStatus {
  engine: BindingEngine;
  accountId: string;
  shape: ReserveShape;
  percent: number;
  daytime: ReserveDaytime | null;
  /** False inside the daytime window: the reserve does not apply now. */
  active: boolean;
  /** Weekly used percent the verdict read; null without a usable reading. */
  usedPercent: number | null;
  /** Unix seconds of the weekly reset the reading names. */
  resetsAt: number | null;
  /** pace only: points per day today may spend, and what it has spent. */
  pacePerDay: number | null;
  todaySpend: number | null;
  /** Whether new automatic work is refused on this account now. */
  blocks: boolean;
  /** Unix seconds when a block next lifts (next day, daytime start or reset), null when unknown. */
  until: number | null;
  /** English reason naming the reserve, for refusals and logs; null when it does not block. */
  reason: string | null;
}

/**
 * The weekly reading a reserve answers to. Within a window usage only rises
 * until its reset, so a reading names a lower bound until that reset however
 * old it is; with no future reset it counts only while fresh and live. For a
 * ceiling the governing value is the highest weekly window of the model
 * (general week, and on Claude the model's own weekly); pace is kept on the
 * general week, the window the history records.
 */
function weeklyReading(observation: DurableQuotaObservation | undefined, now: number, shape: ReserveShape, model?: string | null): { used: number; resetsAt: number | null } | null {
  if (!observation || observation.authenticated !== true || !observation.limits) return null;
  const nowSeconds = Math.floor(now / 1_000);
  const fresh = liveFreshObservation(observation, now);
  const windows = shape === "pace"
    ? [observation.limits.weekly ?? null]
    : gatingWindows(observation.engine, observation.limits, model).flatMap(({ window, value }) => window === "session" ? [] : [value ?? null]);
  let best: { used: number; resetsAt: number | null } | null = null;
  for (const value of windows) {
    if (!value || !Number.isFinite(value.usedPercent) || value.usedPercent < 0 || value.usedPercent > 100) continue;
    const resetsAt = Number.isSafeInteger(value.resetsAt) && value.resetsAt! > 0 ? value.resetsAt! : null;
    if (!(resetsAt !== null && resetsAt > nowSeconds) && !fresh) continue;
    if (!best || value.usedPercent > best.used) best = { used: value.usedPercent, resetsAt };
  }
  return best;
}

export interface ReserveEvaluation {
  timeZone: string;
  /** The weekly used percent at the start of today (local), when known. */
  dayStartUsed: (window: { resetsAt: number | null }, dayStart: number) => number | null;
  model?: string | null;
}

const round1 = (value: number) => Math.round(value * 10) / 10;

export function evaluateAccountReserve(reserve: AccountReserve, observation: DurableQuotaObservation | undefined, now: number, evaluation: ReserveEvaluation): ReserveStatus {
  const { timeZone } = evaluation;
  const active = reserve.daytime === null || !inDaytime(reserve.daytime, now, timeZone);
  const reading = weeklyReading(observation, now, reserve.shape, evaluation.model);
  const base: ReserveStatus = {
    engine: reserve.engine, accountId: reserve.accountId, shape: reserve.shape, percent: reserve.percent, daytime: reserve.daytime,
    active, usedPercent: reading?.used ?? null, resetsAt: reading?.resetsAt ?? null, pacePerDay: null, todaySpend: null,
    blocks: false, until: null, reason: null,
  };
  if (!reading) return base;
  const day = localDayBounds(now, timeZone);
  const reset = reading.resetsAt;
  const lift = (candidates: Array<number | null>) => {
    const times = [...candidates, reserve.daytime ? Math.floor(nextDaytimeStart(reserve.daytime, now, timeZone) / 1_000) : null]
      .filter((time): time is number => time !== null && time * 1_000 > now);
    return times.length ? Math.min(...times) : null;
  };
  const window = reserve.daytime ? ` outside ${String(reserve.daytime.start).padStart(2, "0")}:00–${String(reserve.daytime.end).padStart(2, "0")}:00 ${timeZone}` : "";
  if (reserve.shape === "ceiling") {
    if (!active || reading.used < reserve.percent) return base;
    return { ...base, blocks: true, until: lift([reset]),
      reason: `${reserve.engine} account ${reserve.accountId} is at ${round1(reading.used)}% of its weekly window, past the operator's reserve that stops new work at ${reserve.percent}%${window}` };
  }
  const ceiling = 100 - reserve.percent;
  let pacePerDay: number | null = null;
  let todaySpend: number | null = null;
  if (reset !== null) {
    const windowStart = (reset - WEEK_S) * 1_000;
    const recorded = windowStart > day.start ? 0 : evaluation.dayStartUsed({ resetsAt: reset }, day.start);
    const startUsed = Math.min(reading.used, recorded ?? reading.used);
    const days = Math.max(1, (reset * 1_000 - Math.max(day.start, windowStart)) / DAY_MS);
    pacePerDay = Math.max(0, ceiling - startUsed) / days;
    todaySpend = reading.used - startUsed;
  }
  const status = { ...base, pacePerDay: pacePerDay === null ? null : round1(pacePerDay), todaySpend: todaySpend === null ? null : round1(todaySpend) };
  if (!active) return status;
  if (reading.used >= ceiling) {
    return { ...status, blocks: true, until: lift([reset]),
      reason: `${reserve.engine} account ${reserve.accountId} is at ${round1(reading.used)}% of its weekly window, into the ${reserve.percent}% the operator keeps for its reset${window}` };
  }
  if (pacePerDay !== null && todaySpend !== null && todaySpend > pacePerDay) {
    return { ...status, blocks: true, until: lift([Math.floor(day.next / 1_000), reset]),
      reason: `${reserve.engine} account ${reserve.accountId} spent ${round1(todaySpend)} points of its weekly window today, past the operator's daily pace of ${round1(pacePerDay)} that keeps ${reserve.percent}% for its reset${window}` };
  }
  return status;
}

/* ------------------------------------------------------------ installed reads */

const dayStartCache = new Map<string, number>();

/**
 * The general-week used percent at the start of the local day, from the limits
 * history: the last sample at or before the day's start inside the current
 * window, else the first sample after it. Cached per account, day and window,
 * so a launch reads the history at most once a day per paced account.
 */
export function recordedDayStartUsed(engine: BindingEngine, accountId: string, resetsAt: number | null, dayStart: number): number | null {
  const key = `${engine}\u0000${accountId}\u0000${dayStart}\u0000${resetsAt}`;
  const cached = dayStartCache.get(key);
  if (cached !== undefined) return cached;
  const windowStart = resetsAt === null ? -Infinity : resetsAt - WEEK_S;
  const startSeconds = Math.floor(dayStart / 1_000);
  let samples;
  /* Retention is measured from the day in question, so the read never depends on the wall clock. */
  try { samples = historySamples(engine, accountId, "weekly", startSeconds + 86_400).filter(sample => sample.t >= windowStart); }
  catch { return null; }
  const before = samples.filter(sample => sample.t <= startSeconds).at(-1);
  const after = samples.find(sample => sample.t > startSeconds);
  const chosen = before ?? after;
  if (!chosen) return null;
  const used = 100 - chosen.remaining;
  /* Only a sample at or before the day's start is final for the day. */
  if (before) {
    if (dayStartCache.size > 256) dayStartCache.clear();
    dayStartCache.set(key, used);
  }
  return used;
}

/** The operator's reported time zone, Europe/Kyiv until one is reported. */
export function reserveTimeZone(): string {
  const zone = operatorTimeZone();
  if (!zone) return DEFAULT_RESERVE_TIME_ZONE;
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return zone; }
  catch { return DEFAULT_RESERVE_TIME_ZONE; }
}

/**
 * Reserve statuses of the given accounts on one engine, as installed: the
 * stored reserves, the limits history for pace and the operator's time zone.
 * Accounts without a reserve are absent from the map.
 */
export function accountReserveStatuses(engine: string, accountIds: readonly string[], observations: readonly DurableQuotaObservation[],
  now: number, model?: string | null, reserves: readonly AccountReserve[] = accountReserves()): Map<string, ReserveStatus> {
  const statuses = new Map<string, ReserveStatus>();
  if (engine !== "claude" && engine !== "codex") return statuses;
  const relevant = reserves.filter(reserve => reserve.engine === engine && accountIds.includes(reserve.accountId));
  if (!relevant.length) return statuses;
  const timeZone = reserveTimeZone();
  for (const reserve of relevant) {
    statuses.set(reserve.accountId, evaluateAccountReserve(reserve, observations.find(item => item.accountId === reserve.accountId), now, {
      timeZone, model,
      dayStartUsed: (window, dayStart) => recordedDayStartUsed(engine, reserve.accountId, window.resetsAt, dayStart),
    }));
  }
  return statuses;
}
