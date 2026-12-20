import { statSync } from "node:fs";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { ENGINE_MODELS } from "@/lib/agent/models";
import { MeasuredCache } from "@/lib/cacheTelemetry";
import { statePath } from "@/lib/configDir";
import { nextSqliteRows } from "@/lib/sqliteReadAttribution";
import { INGEST_CAUGHT_UP_MS } from "./hostSources";
import { zonedDays, type ZonedDay } from "./method";
import { dateRangeDays } from "./range";
import { readActivitySettings } from "./settings";
import { ActivityStore, activityStorePath, LOCAL_HOST_KEY } from "./store";
import { countsFromRow, HOUR, usageMeta, type UsageMeta } from "./tokenStore";
import { addTokens, emptyTokens, tokenTotal } from "./tokenUsage";

export const YEAR_TURNS = `SELECT conversation, start, "end" FROM activity_turns
  WHERE host = '' AND "end" > ? ORDER BY "end" DESC, start DESC LIMIT ?`;
export const YEAR_USAGE = `SELECT day, key, requests, input, cache_read, cache_write, cache_write_1h, output, reasoning
  FROM usage_summaries WHERE host = '' AND zone = ? AND dimension = ? AND day BETWEEN ? AND ?
  ORDER BY day, key LIMIT ?`;

const limits = { turns: 500_000, pending: 16_384, all: 366, engine: 732, model: 32_768 };
type Turn = { start: number; end: number; conversation: string };
type Summary = Parameters<typeof countsFromRow>[0] & { day: string; key: string };
type Day = Pick<ZonedDay, "date" | "start"> & { month: number; morning: number };
type Window = {
  store: ActivityStore; days: Day[]; now: number; tz: string; clock: (at: number) => string;
  ingestPartial: boolean;
  check: () => void; pause: () => Promise<void>;
};
type Host = ReturnType<ActivityStore["hostState"]>;
const month = (day: string) => Number(day.slice(5, 7)) - 1;
const months = (days: Day[]) => Array<number>(days.at(-1)!.month + 1).fill(0);

function calendar(from: string, to: string, tz: string) {
  const format = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const local = new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const dateAt = (at: number) => {
    const parts = Object.fromEntries(local.formatToParts(at).map(p => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
  const clock = (at: number) => dateAt(at) + "T" + format.format(at);
  const days = dateRangeDays({ from, to }, tz).map(({ date, start }) => {
    // Midnight can be skipped or repeated. Only accept the first instant
    // of the date, searching around the offset estimate when it missed.
    if (dateAt(start) !== date || dateAt(start - 1) >= date) {
      let low = start - 24 * HOUR, high = start + 24 * HOUR;
      while (high - low > 1) {
        const mid = Math.floor((low + high) / 2);
        if (dateAt(mid) < date) low = mid;
        else high = mid;
      }
      start = high;
    }
    // Resolve the wall hour using the offset in effect that morning.
    const guess = start + 7 * HOUR;
    const [hour, minute] = format.format(guess).split(":").map(Number);
    const morning = guess + (7 - hour) * HOUR - minute * 60_000;
    return { date, start, morning, month: month(date) };
  });
  return { days, clock };
}

// Reverse time. Only overlapping rows occupy the max-heap. Reference counts
// turn overlapping generations of one conversation into a single active key.
class Active {
  heap: Turn[] = [];
  counts = new Map<string, number>();
  add(row: Turn) {
    this.counts.set(row.conversation, (this.counts.get(row.conversation) ?? 0) + 1);
    let i = this.heap.length;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.heap[parent]!.start >= row.start) break;
      this.heap[i] = this.heap[parent]!;
      i = parent;
    }
    this.heap[i] = row;
  }
  remove() {
    const key = this.heap[0]!.conversation;
    const n = this.counts.get(key)!;
    if (n === 1) this.counts.delete(key);
    else this.counts.set(key, n - 1);
    const last = this.heap.pop()!;
    if (!this.heap.length) return;
    let i = 0;
    while (2 * i + 1 < this.heap.length) {
      let child = 2 * i + 1;
      if ((this.heap[child + 1]?.start ?? -Infinity) > this.heap[child]!.start) child++;
      if (last.start >= this.heap[child]!.start) break;
      this.heap[i] = this.heap[child]!;
      i = child;
    }
    this.heap[i] = last;
  }
}

function marathon(w: Window, start: number, ms: number) {
  if (ms < 300_000) return null;
  const end = start + ms;
  // Only the winning turn needs offsets. A repeated wall hour can reverse
  // the apparent order of its endpoints even on the same local date.
  const zone = new Intl.DateTimeFormat("en-GB", { timeZone: w.tz, timeZoneName: "longOffset" });
  const offset = (at: number) => zone.formatToParts(at).find(p => p.type === "timeZoneName")!.value.replace(/^GMT/, "UTC");
  const from = offset(start), to = offset(end);
  return { ms, from: w.clock(start), to: w.clock(end), offsets: from === to ? null : { from, to } };
}

async function fleet(w: Window, host: Host) {
  const { days, store, now } = w;
  const first = days[0]!.start;
  const daily = days.map(() => 0), monthly = months(days), peaks = months(days);
  const active = new Active();
  let end = now, index = days.length - 1, total = 0, night = 0, peak = 0, peakAt = now;
  let longest = 0, startAt = now, events = 0, seen = 0;
  let partial = w.ingestPartial || host?.coveredFrom == null || host.coveredFrom > first;
  function gap(start: number) {
    const n = active.counts.size;
    while (end > start && n) {
      while (index && end <= days[index]!.start) index--;
      const day = days[index]!, left = Math.max(start, day.start);
      const ms = (end - left) * n;
      daily[index]! += ms;
      monthly[day.month]! += ms;
      total += ms;
      night += Math.max(0, Math.min(end, day.morning) - left) * n;
      peaks[day.month] = Math.max(n, peaks[day.month]!);
      if (n >= peak) { peak = n; peakAt = left; }
      end = left;
    }
    end = start;
  }

  const rows = store.db.query<Turn, [number, number]>(YEAR_TURNS).iterate(first, limits.turns + 1);
  try {
    let done = false;
    while (!done) {
      const batch = nextSqliteRows(rows, 512 - events);
      done = batch.length === 0;
      // The sentinel drains pending starts with the same yield budget.
      for (const row of done ? [null] : batch) {
        const right = row ? Math.min(row.end, now) : first;
        if (row && ++seen > limits.turns) return null;
        if (row && (!row.conversation || !Number.isSafeInteger(row.start) || !Number.isSafeInteger(row.end) || row.start >= right)) {
          partial = true;
        } else {
          while (active.heap.length && active.heap[0]!.start >= right) {
            gap(active.heap[0]!.start);
            active.remove();
            if (++events === 512) { await w.pause(); events = 0; }
          }
          if (!row) break;
          gap(right);
          if (active.heap.length >= limits.pending) return null;
          row.start = Math.max(first, row.start);
          active.add(row);
          if (right - row.start >= longest) { longest = right - row.start; startAt = row.start; }
        }
        if (++events === 512) { await w.pause(); events = 0; }
      }
    }
  } finally { rows.return?.(); }
  let run = 0, streak = 0, runStart = 0, busiest = 0, dates = 0;
  daily.forEach((value, i) => {
    if (value) dates++;
    run = value ? run + 1 : 0;
    if (run > streak) { streak = run; runStart = i - run + 1; }
    if (value > daily[busiest]!) busiest = i;
  });
  return {
    partial, total, night, monthly, peaks, daily,
    streak: streak >= 3 ? { length: streak, start: runStart } : null,
    marathon: marathon(w, startAt, longest),
    busiest: dates >= 3 ? busiest : null,
    peak: peak >= 2 ? { agents: peak, at: w.clock(peakAt) } : null,
  };
}

function publicModel(key: string) {
  const match = [...ENGINE_MODELS.claude, ...ENGINE_MODELS.codex].filter(m => m.id === key && /\d/.test(m.id));
  return match.length === 1 ? match[0]!.label : null;
}

async function usage(w: Window, meta: UsageMeta | null) {
  const { days, tz, store } = w;
  const from = days[0]!.date, to = days.at(-1)!.date;
  if (!meta || meta.zone !== tz || meta.target_zone || meta.rebuild_phase || (meta.zone_since && meta.zone_since > from)
    || (meta.expired_before && meta.expired_before > from)) return undefined;
  let partial = w.ingestPartial || meta.counted_from == null || meta.counted_from > days[0]!.start || meta.complete !== 1
    || !!(meta.pending_bytes || meta.skipped_old || meta.malformed || meta.branch_skipped) || days.some(d => d.start % HOUR);
  const input = months(days), output = months(days);
  const all = emptyTokens(), models = new Map<string, number>();
  let claude = 0, codex = 0, requests = 0, best = 0, winner = "";
  const dates = new Set(days.map(d => d.date));
  for (const dim of ["all", "engine", "model"] as const) {
    const rows = store.db.query<Summary, [string, string, string, string, number]>(YEAR_USAGE)
      .iterate(tz, dim, from, to, limits[dim] + 1);
    try {
      let seen = 0;
      for (;;) {
        const batch = nextSqliteRows(rows, 512);
        if (!batch.length) break;
        for (const row of batch) {
          if (++seen > limits[dim] || !dates.has(row.day)) return null;
          const c = countsFromRow(row);
          if (!Object.values(c).every(v => Number.isSafeInteger(v) && v >= 0)
            || c.cacheWrite1h > c.cacheWrite || c.reasoning > c.output) return null;
          if (dim === "all") {
            if (row.key !== "all") return null;
            addTokens(all, c);
            if (!Number.isSafeInteger(tokenTotal(all)) || !Number.isSafeInteger(all.requests)) return null;
            input[month(row.day)]! += tokenTotal(c) - c.output;
            output[month(row.day)]! += c.output;
          } else if (dim === "engine") {
            if (row.key === "claude") claude += tokenTotal(c);
            else if (row.key === "codex") codex += tokenTotal(c);
            else return null;
          } else {
            requests += c.requests;
            if (!c.requests) continue;
            const sum = (models.get(row.key) ?? 0) + c.requests;
            models.set(row.key, sum);
            if (sum > best) { best = sum; winner = row.key; }
            else if (sum === best) winner = "";
          }
        }
        await w.pause();
      }
    } finally { rows.return?.(); }
  }
  const total = tokenTotal(all);
  if (claude + codex !== total || requests !== all.requests) partial = true;
  const label = requests === all.requests && best ? publicModel(winner) : null;
  return {
    total, input, output, partial, hasRequests: all.requests > 0, cache: all.cacheRead, incoming: total - all.output,
    derby: claude && codex && claude + codex === total ? { claude, codex } : null,
    model: label ? { label, best, requests } : null,
  };
}

export type Year = {
  through: string;
  fleet: Awaited<ReturnType<typeof fleet>>;
  usage: NonNullable<Awaited<ReturnType<typeof usage>>> | null;
  partial: boolean;
};

async function compute(w: Window, through: string, host: Host, meta: UsageMeta | null): Promise<Year> {
  const f = await fleet(w, host);
  await w.pause();
  const u = await usage(w, meta);
  w.check();
  const overflow = !f || u === null;
  if (overflow && !(f && (f.total >= HOUR || f.streak || f.marathon || f.busiest !== null || f.peak))
    && !u?.total && !u?.model) throw new Error("year source limit");
  return { through, fleet: f, usage: u ?? null, partial: overflow || (!!meta?.version && !u) };
}

type Pending = { key: string; at: number; work: Promise<Year>; readers: number };
type Owner = { cache: Map<string, { at: number; year: Year }>; pending?: Pending };
const shared = globalThis as typeof globalThis & { __activityYear?: Owner };
const owner: Owner = shared.__activityYear ??= { cache: new MeasuredCache("reports", "activity/year") };

function join(job: Pending, signal: AbortSignal) {
  job.readers++;
  return new Promise<Year>((resolve, reject) => {
    const cancel = () => reject(new Error("cancelled"));
    signal.addEventListener("abort", cancel, { once: true });
    const finish = () => signal.removeEventListener("abort", cancel);
    job.work.then(year => { finish(); resolve(year); }, error => { finish(); reject(error); });
  }).finally(() => { job.readers--; });
}

function close(store: ActivityStore) {
  try { store.db.exec("ROLLBACK"); } finally { store.close(); }
}

export async function readYear(signal: AbortSignal, now = Date.now(), monotonic = () => performance.now()): Promise<Year> {
  signal.throwIfAborted();
  const deadline = monotonic() + 5000;
  const { tz } = readActivitySettings(statePath("activity"));
  const through = zonedDays(now, 1, tz)[0]!.date, from = through.slice(0, 4) + "-01-01";
  const file = activityStorePath(), store = ActivityStore.openReadOnly(file);
  if (!store) {
    // openReadOnly also declines older schemas. Leave migration to the writer.
    if (statSync(file, { throwIfNoEntry: false })) throw new Error("unsupported activity store");
    return { through, fleet: null, usage: null, partial: false };
  }
  let transferred = false;
  try {
    store.db.exec("BEGIN");
    const id = store.db.query("SELECT store_id, version FROM activity_meta WHERE singleton=1").get();
    if (!id) throw new Error("missing activity version");
    const host = store.hostState(LOCAL_HOST_KEY), meta = usageMeta(store.db);
    const coverage = meta && [meta.version, meta.zone, meta.zone_since, meta.expired_before, meta.counted_from,
      meta.complete, meta.pending_bytes, meta.skipped_old, meta.malformed, meta.branch_skipped, meta.target_zone, meta.rebuild_phase];
    const ingestPartial = host?.coveredUntil == null || host.coveredUntil < now - INGEST_CAUGHT_UP_MS || host.error !== null;
    const key = JSON.stringify([file, id, host?.coveredFrom, host?.coveredUntil, ingestPartial, coverage, from, through, tz]);
    const old = owner.cache.get(key);
    if (old && now >= old.at && now - old.at < 60_000) return old.year;
    owner.cache.clear();
    if (owner.pending) {
      if (key !== owner.pending.key || now < owner.pending.at || !owner.pending.readers) throw new Error("year busy");
      return join(owner.pending, signal);
    }

    // Defer all history work until the first reader owns the snapshot.
    const check = () => {
      if (!job.readers || monotonic() >= deadline) throw new Error("year interrupted");
    };
    const pause = async () => { check(); await yieldLoop(); check(); };
    const job: Pending = { key, at: now, readers: 0, work: Promise.resolve().then(async () => {
      try {
        check();
        return await compute({ ...calendar(from, through, tz), store, tz, now, ingestPartial, check, pause }, through, host, meta);
      } finally { close(store); }
    }).then(year => {
      check();
      owner.cache.set(key, { year, at: now });
      return year;
    }).finally(() => { delete owner.pending; }) };
    owner.pending = job;
    transferred = true;
    return join(job, signal);
  } finally { if (!transferred) close(store); }
}
