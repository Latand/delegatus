import fs from "node:fs";

import { statePath } from "@/lib/configDir";
import { MONTH_GAP_S, resetBetween, storedSample, type WindowKey } from "@/lib/burndown";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { KeyedRows, type KeyedRowsView } from "@/lib/state/keyedRows";
import type { DocumentRow } from "@/lib/state/legacyDocumentStore";
import { legacyDatabasePath } from "@/lib/state/legacyImport";
import { smallStore } from "@/lib/state/smallStore";
import { readStateCollectionSelection, readStateRowsPage } from "@/lib/state/sqliteStateStore";
import type { EngineLimits, LimitsSource, LimitWindow, StoredLimitSample } from "@/lib/types";

type LimitSample = StoredLimitSample;

/** Forward poll history for the burndown chart. Claude quota is a live-only
    snapshot with no transcript record, so its curve can only be built by
    persisting each poll here; the Codex curve is additionally backfilled from
    transcripts (see limits.ts). The prod viewer polls every 60s continuously,
    so this doubles as the sampler — no separate daemon.

    The history lives in `state.sqlite`, collection `limits_history` (#1870
    slice 8), imported once from `limits-history.json`:

      meta                        { version, codexAttributionVersion, since }
      series:<series>:<day>       one series' samples of one UTC day, oldest first
      unattributed:<series>       a quarantined legacy Codex series

    `<series>` is `<engine>|<accountId>|<window>` and `<day>` the six-digit
    day number of the samples (`t / 86400`). A series is split by day because
    a sample every five minutes for eight days is about 45 KB of JSON: a row
    per series made every sample rewrite all of it, and a tick that extended
    ten series cost more than rewriting the whole file had. A recorded sample
    rewrites its current day. The first write on a new UTC day also ages
    out completed days. Weekly days stay in the same format at hourly
    resolution, including reset and exhaustion readings. */

const DAY_S = 86_400;
const HOUR_S = 3600;
/** The chart, transcript backfill and calibration horizon. */
export const RETENTION_S = 8 * DAY_S;
const WEEKLY_RETENTION_S = 100 * DAY_S;
const MIN_GAP_S = 5 * 60;
// Cap the unit we write. Even a reset every poll fits in 288 slots, and
// expiry bounds a weekly series to 101 UTC days including both partial days.
const MAX_DAY_POINTS = DAY_S / MIN_GAP_S;
const MAX_LEGACY_POINTS = 4000;

export const LIMITS_HISTORY_COLLECTION = "limits_history";
export const LIMITS_HISTORY_FILE_NAME = "limits-history.json";
const META_KEY = "meta";
const SERIES_PREFIX = "series:";
const UNATTRIBUTED_PREFIX = "unattributed:";

type EngineName = "claude" | "codex";
const WINDOWS: WindowKey[] = ["session", "weekly"];

interface HistoryFile {
  version: 1;
  /** Only samples collected with account attribution enter Codex series. */
  codexAttributionVersion: 1;
  /** Legacy values have no recoverable per-reading identity. Retain them for
   * inspection, outside every chart and calibration reader. */
  unattributedCodexSeries: Record<string, LimitSample[]>;
  /** ISO of the first sample ever recorded — the "history builds from" hint. */
  since: string | null;
  /** `${engine}|${accountId}|${window}` → samples, oldest first. */
  series: Record<string, LimitSample[]>;
}

type HistoryRow = { kind: "meta"; since: string | null } | { kind: "samples"; samples: LimitSample[] };

export function limitsHistoryPath(): string {
  return statePath(LIMITS_HISTORY_FILE_NAME);
}

function seriesKey(engine: EngineName, accountId: string, window: WindowKey): string {
  return `${engine}|${accountId}|${window}`;
}

function emptyHistory(): HistoryFile {
  return { version: 1, codexAttributionVersion: 1, unattributedCodexSeries: {}, since: null, series: {} };
}

function isSample(value: unknown): value is LimitSample {
  if (!value || typeof value !== "object") return false;
  const s = value as Partial<LimitSample>;
  return typeof s.t === "number" && Number.isFinite(s.t) && typeof s.remaining === "number" && Number.isFinite(s.remaining);
}

/** A stored sample keeps its reset moment only when it is a finite number, or null for no open window. */
function sampleOf(value: LimitSample): LimitSample {
  const { resetsAt } = value as { resetsAt?: unknown };
  if (resetsAt === undefined || resetsAt === null) return value;
  return typeof resetsAt === "number" && Number.isFinite(resetsAt)
    ? value
    : { t: value.t, remaining: value.remaining };
}

function samplesOf(value: unknown): LimitSample[] {
  return Array.isArray(value) ? value.filter(isSample).map(sampleOf) : [];
}

/** The legacy file as its reader always read it: an unrecognized file is an
    empty history, and Codex series written before account attribution move to
    the quarantine. */
function normalizeHistory(value: unknown): HistoryFile {
  if (!value || typeof value !== "object" || Array.isArray(value)) return emptyHistory();
  const raw = value as Partial<HistoryFile>;
  if (raw.version !== 1 || !raw.series || typeof raw.series !== "object") return emptyHistory();
  const series: Record<string, LimitSample[]> = {};
  const unattributedCodexSeries: Record<string, LimitSample[]> = {};
  for (const [key, entry] of Object.entries(raw.unattributedCodexSeries ?? {})) {
    if (key.startsWith("codex|") && Array.isArray(entry)) unattributedCodexSeries[key] = samplesOf(entry);
  }
  for (const [key, entry] of Object.entries(raw.series)) {
    if (!Array.isArray(entry)) continue;
    const target = key.startsWith("codex|") && raw.codexAttributionVersion !== 1 ? unattributedCodexSeries : series;
    target[key] = samplesOf(entry);
  }
  return { version: 1, codexAttributionVersion: 1, unattributedCodexSeries,
    since: typeof raw.since === "string" ? raw.since : null, series };
}

function dayOf(t: number): number {
  return Math.floor(t / DAY_S);
}

function bucketKey(series: string, day: number): string {
  return `${SERIES_PREFIX}${series}:${String(day).padStart(6, "0")}`;
}

/** The series and day of a bucket row; the day is the key's last segment. */
function bucketOf(rowKey: string): { series: string; day: number } | null {
  const match = /^series:(.*):(\d{6})$/.exec(rowKey);
  return match ? { series: match[1]!, day: Number(match[2]) } : null;
}

/** A series as its day buckets, in day order. */
function buckets(samples: readonly LimitSample[]): Map<number, LimitSample[]> {
  const days = new Map<number, LimitSample[]>();
  for (const sample of samples) {
    const day = dayOf(sample.t);
    const held = days.get(day);
    if (held) held.push(sample); else days.set(day, [sample]);
  }
  return days;
}

function historyRows(history: HistoryFile): DocumentRow[] {
  return [
    { key: META_KEY, value: { version: 1, codexAttributionVersion: 1, since: history.since } },
    ...Object.entries(history.series).flatMap(([series, samples]) =>
      [...buckets(samples)].map(([day, held]) => ({ key: bucketKey(series, day), value: held }))),
    ...Object.entries(history.unattributedCodexSeries).map(([key, samples]) => ({ key: `${UNATTRIBUTED_PREFIX}${key}`, value: samples })),
  ];
}

/** Bucket rows back into series, each in day order. */
function assembleSeries(rows: Iterable<readonly [string, LimitSample[]]>, recent = false): Record<string, LimitSample[]> {
  const days = new Map<string, [number, LimitSample[]][]>();
  for (const [rowKey, samples] of rows) {
    const bucket = bucketOf(rowKey);
    if (!bucket) continue;
    const held = days.get(bucket.series);
    if (held) held.push([bucket.day, samples]); else days.set(bucket.series, [[bucket.day, samples]]);
  }
  const series: Record<string, LimitSample[]> = {};
  for (const [key, held] of days) {
    held.sort((left, right) => left[0] - right[0]);
    // The old writer pruned each series relative to its own newest reading.
    // Keep that contract even for a dormant account or a replayed clock.
    const newest = held.at(-1)?.[1].at(-1)?.t;
    const cutoff = recent && newest !== undefined ? newest - RETENTION_S : -Infinity;
    const first = dayOf(cutoff);
    series[key] = held.flatMap(([day, samples]) => {
      if (day < first) return [];
      return day === first ? samples.filter((s) => s.t >= cutoff) : samples;
    });
  }
  return series;
}

function sinceOf(value: unknown): string | null {
  const since = (value as { since?: unknown } | null | undefined)?.since;
  return typeof since === "string" ? since : null;
}

function historyFromRows(rows: readonly DocumentRow[]): HistoryFile {
  const history = emptyHistory();
  for (const row of rows) {
    if (row.key === META_KEY) history.since = sinceOf(row.value);
    else if (row.key.startsWith(UNATTRIBUTED_PREFIX)) history.unattributedCodexSeries[row.key.slice(UNATTRIBUTED_PREFIX.length)] = samplesOf(row.value);
  }
  history.series = assembleSeries(rows.flatMap((row) => row.key.startsWith(SERIES_PREFIX) ? [[row.key, samplesOf(row.value)] as const] : []));
  return history;
}

/** Retention and the cap, measured from the newest sample a row holds. */
function retained(samples: LimitSample[], nowS: number): LimitSample[] {
  const cutoff = nowS - RETENTION_S;
  return samples.filter((s) => s.t >= cutoff).slice(-MAX_LEGACY_POINTS);
}

/** A series a rollback release extended merges with the one SQLite extended:
    every sample either side holds, once per timestamp, oldest first. */
function mergedSamples(held: unknown, incoming: unknown): LimitSample[] {
  const byTime = new Map<number, LimitSample>();
  for (const sample of [...samplesOf(held), ...samplesOf(incoming)]) if (!byTime.has(sample.t)) byTime.set(sample.t, sample);
  const merged = [...byTime.values()].sort((left, right) => left.t - right.t);
  return retained(merged, merged.at(-1)?.t ?? 0);
}

/** Import, reconcile and the rollback mirror. */
export const limitsHistoryDocumentStore = smallStore<HistoryFile>({
  collection: LIMITS_HISTORY_COLLECTION,
  empty: emptyHistory,
  parse: normalizeHistory,
  toRows: historyRows,
  fromRows: historyFromRows,
  toFile: (history) => history,
  mergeRow: (key, held, incoming) => {
    if (key === META_KEY) {
      const since = [sinceOf(held), sinceOf(incoming)].filter((value): value is string => value !== null).sort()[0] ?? null;
      return { version: 1, codexAttributionVersion: 1, since };
    }
    return mergedSamples(held, incoming);
  },
});

/* Constructed on first use: this module can be reached while the state
   modules are still initializing (an import cycle through the registry). */
let keyedRows: KeyedRows<HistoryRow> | null = null;
const rows = (): KeyedRows<HistoryRow> => keyedRows ??= new KeyedRows<HistoryRow>({
  collection: LIMITS_HISTORY_COLLECTION,
  prefixes: [META_KEY, SERIES_PREFIX, UNATTRIBUTED_PREFIX],
  busyMessage: "limits history is busy",
  // The legacy file was replaced without an fsync; so is this commit (keyedRows.ts).
  durability: "process",
  decode: (key, value) => key === META_KEY ? { kind: "meta", since: sinceOf(value) } : { kind: "samples", samples: samplesOf(value) },
  importLegacy: (filePath, options) => limitsHistoryDocumentStore.importLegacy(filePath, options),
});

/* ----------------------------------------------------------------- reads */

let legacyRead: { filePath: string; signature: string; history: HistoryFile } | null = null;

function legacySignature(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}` : "missing";
  } catch {
    return null;
  }
}

/** The legacy file, for a process that runs before the import. A missing or
    unreadable file is simply an empty history, as it always was. */
function readLegacyHistory(filePath: string): HistoryFile {
  const signature = legacySignature(filePath);
  if (signature !== null && legacyRead?.filePath === filePath && legacyRead.signature === signature) return legacyRead.history;
  let history = emptyHistory();
  try {
    history = normalizeHistory(JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown);
  } catch { /* first run, a tombstone or an unreadable file */ }
  if (signature !== null) legacyRead = { filePath, signature, history };
  return history;
}

function historyView(): KeyedRowsView<HistoryRow> | null {
  try {
    return rows().view(legacyDatabasePath(limitsHistoryPath()));
  } catch (error) {
    console.warn("[limits] history unavailable", error instanceof Error ? error.message : String(error));
    return null;
  }
}

/* The read copy is one live map per database: the same map at the same
   revision holds the same rows. Series are put back together from their day
   rows once per revision. */
let assembled: { rows: ReadonlyMap<string, HistoryRow>; revision: number; history: HistoryFile } | null = null;

function assembledHistory(view: KeyedRowsView<HistoryRow>): HistoryFile {
  const all = view.rows();
  if (assembled?.rows === all && assembled.revision === view.revision) return assembled.history;
  const history = emptyHistory();
  const days: [string, LimitSample[]][] = [];
  for (const [key, row] of all) {
    if (row.kind === "meta") history.since = row.since;
    else if (key.startsWith(SERIES_PREFIX)) days.push([key, row.samples]);
    else history.unattributedCodexSeries[key.slice(UNATTRIBUTED_PREFIX.length)] = row.samples;
  }
  history.series = assembleSeries(days, true);
  assembled = { rows: all, revision: view.revision, history };
  return history;
}

/** The recent history of all accounts. Series arrays are shared with the store's read copy:
    callers read them and never change them. */
export function readHistory(): HistoryFile {
  const view = historyView();
  if (!view) {
    const history = readLegacyHistory(limitsHistoryPath());
    const series: HistoryFile["series"] = {};
    for (const [key, samples] of Object.entries(history.series)) {
      series[key] = retained(samples, samples.at(-1)?.t ?? 0);
    }
    return { ...history, series };
  }
  try {
    return assembledHistory(view);
  } catch (error) {
    console.warn("[limits] history unavailable", error instanceof Error ? error.message : String(error));
    return emptyHistory();
  }
}

/** Read one engine/account/window series, pruned to the retention window. */
export function historySamples(engine: EngineName, accountId: string, window: WindowKey, now = Math.round(Date.now() / 1000)): LimitSample[] {
  const arr = readHistory().series[seriesKey(engine, accountId, window)] ?? [];
  const cutoff = now - RETENTION_S;
  return arr.filter((s) => s.t >= cutoff);
}

/** Keep both sides of a reset or an interruption in the reset clock.
    This leaves the last known clock and the first returning one available
    for comparison even when the interruption crosses a day boundary. */
function weeklyBoundary(a: LimitSample, b: LimitSample): boolean {
  return (a.resetsAt == null) !== (b.resetsAt == null) || resetBetween(a, b);
}

/** Keep the last reading per UTC hour and any lower balance it would hide.
    The first reading of a history opens its first window, so it stays.
    Retain the first poll after a long pause before rounding can lengthen it. */
function hourly(samples: LimitSample[], previous?: LimitSample): LimitSample[] {
  const keep = new Set<LimitSample>();
  let low: LimitSample | undefined;
  for (const [index, sample] of samples.entries()) {
    const before = samples[index - 1] ?? previous;
    const after = samples[index + 1];
    if (!low || sample.remaining <= low.remaining) low = sample;
    if (!after || Math.floor(after.t / HOUR_S) !== Math.floor(sample.t / HOUR_S)
      || weeklyBoundary(sample, after)) {
      keep.add(sample);
      keep.add(low);
      low = undefined;
      // The month tells a stale poll from a refill by the readings on both
      // sides of the low one. Keep the one before it, also when the day ends
      // here and the rise may follow in the next.
      if (before && (!after || (after.remaining > sample.remaining && resetBetween(sample, after)))) keep.add(before);
    }
    if (!before || sample.t - before.t > MONTH_GAP_S - HOUR_S || weeklyBoundary(before, sample)
      || (sample.remaining === 0 && before.remaining !== 0)) keep.add(sample);
  }
  // Several small rises or clock adjustments can add up to a false reset.
  // Keep the last intermediate poll before the comparison would cross it.
  let last = previous;
  return samples.filter((sample, index) => {
    const after = samples[index + 1];
    if (!keep.has(sample) && !(last && after && resetBetween(last, after))) return false;
    last = sample;
    return true;
  });
}

/** One weekly series, bounded to the last 100 days. Read the day straddling
    the eight-day cutoff at mixed resolution until the whole day can be
    compacted. A dormant series can have several such unprocessed days. */
export function weeklyHistorySamples(engine: EngineName, accountId: string, now = Math.round(Date.now() / 1000), days = WEEKLY_RETENTION_S / DAY_S): LimitSample[] {
  const series = seriesKey(engine, accountId, "weekly");
  if (!Number.isFinite(now) || !Number.isInteger(days) || days < 1) return [];
  const start = now - Math.min(days * DAY_S, WEEKLY_RETENTION_S);
  const first = dayOf(start);
  const keys = Array.from({ length: dayOf(now) - first + 1 }, (_, index) => bucketKey(series, first + index));
  try {
    const selection = readStateCollectionSelection(legacyDatabasePath(limitsHistoryPath()), LIMITS_HISTORY_COLLECTION, { keys });
    const samples = selection
      ? selection.rows.flatMap(({ valueJson }) => samplesOf((JSON.parse(valueJson) as DocumentRow).value).slice(-MAX_DAY_POINTS))
      : readLegacyHistory(limitsHistoryPath()).series[series] ?? [];
    const latest = samples.at(-1);
    if (!latest) return [];
    const rawStart = dayOf(latest.t - RETENTION_S) * DAY_S;
    const cutoff = now - RETENTION_S;
    const stored: LimitSample[] = [], pending: LimitSample[] = [], recent: LimitSample[] = [];
    for (const sample of samples) {
      if (sample.t < start || sample.t > now) continue;
      if (sample.t >= cutoff) recent.push(sample);
      else if (sample.t < rawStart) stored.push(sample);
      else pending.push(sample);
    }
    return [...stored, ...hourly(pending, stored.at(-1)), ...recent];
  } catch (error) {
    console.warn("[limits] weekly history unavailable", error instanceof Error ? error.message : String(error));
    return [];
  }
}

/* ---------------------------------------------------------------- writes */

/** Whether a window may enter forward history. A Codex window read from a
    transcript rests on registry custody that a later unverified rebind
    quarantines, and a stored point keeps no path back to that custody, so only
    the account's own live probe answer is recorded. Transcript readings reach
    the chart through the backfill, which rechecks custody on every read.
    `source` is the read's provenance, for windows that carry none of their own. */
function recordable(engine: EngineName, win: LimitWindow, source: LimitsSource): boolean {
  return engine !== "codex" || (win.source ?? source) === "live";
}

/** Append the current remaining-quota values for an engine/account, one
    point per window. Downsampled to {@link MIN_GAP_S}, pruned to the retention
    window and capped, so the history stays small across a long-running viewer. */
export function recordLimitSample(engine: EngineName, accountId: string, limits: EngineLimits, source: LimitsSource, nowMs = Date.now()): void {
  recordLimitSamples(engine, [{ accountId, limits, source }], nowMs);
}

/** Called under the lease on the first write of a UTC day. The preceding
    newest day is a durable cursor: its insertion and compaction committed
    together. Inspect only keys for expiry, and read just the newly cold days
    and their predecessor. The previous release kept at most eight days. */
function rollDays(series: string, today: number, last: number, read: (key: string) => unknown,
  changed: Map<string, LimitSample[]>, deleteKeys: string[]): void {
  const selection = readStateCollectionSelection(legacyDatabasePath(limitsHistoryPath()), LIMITS_HISTORY_COLLECTION,
    { keysOnly: [`${SERIES_PREFIX}${series}:`] });
  const days = (selection?.keys ?? []).flatMap((key) => {
    const bucket = bucketOf(key);
    return bucket?.series === series ? [bucket.day] : [];
  });
  const weekly = series.endsWith("|weekly");
  const oldest = today - (weekly ? WEEKLY_RETENTION_S : RETENTION_S) / DAY_S;
  const cold = today - RETENTION_S / DAY_S;
  const wasCold = last - RETENTION_S / DAY_S;
  let previous: LimitSample | undefined;
  for (const [index, day] of days.entries()) {
    const key = bucketKey(series, day);
    if (day < oldest) deleteKeys.push(key);
    else if (weekly && day >= wasCold && day < cold) {
      if (!previous && index > 0) previous = samplesOf(read(bucketKey(series, days[index - 1]!))).at(-1);
      const samples = samplesOf(read(key));
      const kept = hourly(samples, previous);
      if (kept.length !== samples.length) changed.set(key, kept);
      previous = samples.at(-1);
    }
  }
}

/** The account controller records one whole tick in one transaction. */
export function recordLimitSamples(engine: EngineName, entries: readonly { accountId: string; limits: EngineLimits; source: LimitsSource }[], nowMs = Date.now()): void {
  if (!entries.length) return;
  const nowS = Math.round(nowMs / 1000);
  const today = dayOf(nowS);
  if (!Number.isFinite(today) || today < 0 || today > 999_999) return;
  const candidates: { key: string; sample: LimitSample }[] = [];
  for (const { accountId, limits, source } of entries) for (const window of WINDOWS) {
    const win = limits[window];
    if (!win || !Number.isFinite(win.usedPercent) || !recordable(engine, win, source)) continue;
    // The reset moment names the window this reading belongs to, so the chart
    // can rebuild past 5-hour windows without guessing from level jumps.
    candidates.push({ key: seriesKey(engine, accountId, window), sample: storedSample(nowS, win) });
  }
  if (!candidates.length) return;
  const filePath = limitsHistoryPath();
  /* A poll inside every series' gap writes nothing. The read copy can only
     lag a commit, so a series it shows inside the gap is inside it. */
  const view = historyView();
  if (view) {
    try {
      const all = view.rows();
      const last = (key: string, day: number) => {
        const row = all.get(bucketKey(key, day));
        return row?.kind === "samples" ? row.samples.at(-1) : undefined;
      };
      if (candidates.every(({ key }) => {
        const sample = last(key, today) ?? last(key, today - 1);
        return sample && nowS - sample.t < MIN_GAP_S;
      })) return;
    } catch { /* the transaction below reads under the lease */ }
  }
  try {
    rows().write(filePath, (read) => {
      const changed = new Map<string, LimitSample[]>();
      const deleteKeys: string[] = [];
      for (const { key, sample } of candidates) {
        const rowKey = bucketKey(key, today);
        if (changed.has(rowKey)) continue;
        // Recheck the latest day under the lease. A stale poll (including a
        // clock rewind) must never append to an already compacted day.
        const row = readStateRowsPage(legacyDatabasePath(filePath), LIMITS_HISTORY_COLLECTION, {
          prefix: `${SERIES_PREFIX}${key}:`, limit: 1, descending: true,
        })?.rows[0];
        const latest = row?.valueJson ? samplesOf((JSON.parse(row.valueJson) as DocumentRow).value) : [];
        const last = latest.at(-1);
        if (last && nowS - last.t < MIN_GAP_S) continue;
        if (last && dayOf(last.t) < today) rollDays(key, today, dayOf(last.t), read, changed, deleteKeys);
        const current = row?.key === rowKey ? latest : [];
        changed.set(rowKey, [...current, sample].slice(-MAX_DAY_POINTS));
        if (key.endsWith("|session")) {
          // Session retention still trims the boundary at the exact second.
          const cutoff = nowS - RETENTION_S;
          const boundary = bucketKey(key, dayOf(cutoff));
          const samples = samplesOf(read(boundary));
          const kept = samples.filter((s) => s.t >= cutoff);
          if (kept.length < samples.length) {
            if (kept.length) changed.set(boundary, kept);
            else deleteKeys.push(boundary);
          }
        }
      }
      if (!changed.size) return { records: [] };
      const records: DocumentRow[] = [...changed].map(([key, value]) => ({ key, value }));
      if (sinceOf(read(META_KEY)) === null) {
        records.push({ key: META_KEY, value: { version: 1, codexAttributionVersion: 1, since: new Date(nowMs).toISOString() } });
      }
      return { records, deleteKeys };
    });
  } catch (err) {
    // A busy database or an unpromoted release loses this one poll's point.
    console.warn("[limits] failed to persist history", err instanceof FileTransactionBusyError ? err.message : err);
  }
}

/** ISO time the forward history began (for the sparse-state hint), or null. */
export function historySince(): string | null {
  const view = historyView();
  if (!view) return readLegacyHistory(limitsHistoryPath()).since;
  try {
    const meta = view.get(META_KEY);
    return meta?.kind === "meta" ? meta.since : null;
  } catch (error) {
    console.warn("[limits] history unavailable", error instanceof Error ? error.message : String(error));
    return null;
  }
}

/* ------------------------------------------------------- import, rollback */

/** Import `limits-history.json` now. The Viewer's activation calls this with
    `reconcile: true`. */
export function importLegacyLimitsHistory(filePath = limitsHistoryPath(), options: { reconcile: boolean } = { reconcile: true }) {
  return limitsHistoryDocumentStore.importLegacy(filePath, options);
}

/** Write `limits-history.json` from SQLite for a rollback release that
    predates the move. */
export function checkpointLimitsHistoryRollbackMirrorForDemotion(filePath = limitsHistoryPath()): void {
  limitsHistoryDocumentStore.checkpointRollbackMirror(filePath);
}

/** Test seam: forget every held row, the way a restarted process would. */
export function resetLimitsHistoryStoreForTests(): void {
  rows().resetForTests();
  legacyRead = null;
  assembled = null;
}
