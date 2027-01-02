import { percentile } from "./dragFrameMeter";

/* The limits of docs/design/board-main-thread.md, “Implementation acceptance”, and the arithmetic that holds a run to them.
   The browser driver collects; everything it concludes is decided here, where a synthetic run can prove what is refused. */
export const BOARD_LIMITS = { responses: 30, gestureP95Ms: 100, spendMs: 150, idleWindowMs: 60_000, longTaskMs: 50, idleTasks: 1, idleLongestMs: 100, idlePeak3s: 1 } as const;

const round = (ms: number) => Math.round(ms * 10) / 10;

export function spread(values: number[]) {
  return { count: values.length, p50: round(percentile(values, 0.5)), p95: round(percentile(values, 0.95)), max: round(Math.max(0, ...values)) };
}

/** Every opening asked for, with null where the bubble never came. One late or missing bubble is a miss: a percentile would hide it. */
export function spendReading(openings: Array<number | null>) {
  const shown = openings.filter((ms): ms is number => ms !== null);
  return { attempts: openings.length, ...spread(shown), missed: openings.filter(ms => ms === null || ms > BOARD_LIMITS.spendMs).length };
}

export type TraceEvent = { name: string; ph: string; ts: number; dur?: number; pid: number; tid: number };

/** What of a trace the idle reading needs, so a minute of it stays small. */
export const idleTraceEvent = (event: TraceEvent) => /(?:^|::)RunTask$|^(?:Major|Minor)GC$|^mt-/.test(event.name);

/** The renderer's own tasks that begin between the marks `<name>-start` and `<name>-end`. A task run inside another belongs to the
    outer one, and a collection counts wherever it ran, both of which the browser's long-task observer leaves out. */
export function idleWindow(trace: TraceEvent[], name: string) {
  const start = trace.find(event => event.name === `${name}-start`), end = trace.find(event => event.name === `${name}-end`);
  if (!start || !end) throw new Error(`the trace holds no whole window ${name}`);
  const main = trace.filter(event => event.pid === start.pid && event.tid === start.tid && event.ph === "X").sort((a, b) => a.ts - b.ts || (b.dur ?? 0) - (a.dur ?? 0));
  const outer: TraceEvent[] = [];
  let until = -Infinity;
  for (const task of main) if (/RunTask$/.test(task.name) && task.ts >= until) { outer.push(task); until = task.ts + (task.dur ?? 0); }
  const inside = outer.filter(task => task.ts >= start.ts && task.ts < end.ts);
  if (!inside.length) throw new Error(`the trace holds no renderer task in ${name}`);
  const tasks = inside.filter(task => (task.dur ?? 0) >= BOARD_LIMITS.longTaskMs * 1000).map(task => ({
    at: round((task.ts - start.ts) / 1000), ms: round(task.dur! / 1000),
    gcMs: round(main.filter(event => /GC$/.test(event.name) && event.ts >= task.ts && event.ts < task.ts + task.dur!).reduce((sum, event) => sum + (event.dur ?? 0), 0) / 1000),
  }));
  return {
    windowMs: (end.ts - start.ts) / 1000, busyMs: round(inside.reduce((sum, task) => sum + (task.dur ?? 0), 0) / 1000), tasks,
    longest: Math.max(0, ...tasks.map(task => task.ms)),
    peak3s: Math.max(0, ...tasks.map(task => tasks.filter(other => other.at >= task.at && other.at < task.at + 3000).length)),
  };
}

export type BoardSummary = Record<"hover" | "press" | "click" | "type", ReturnType<typeof spread>> & {
  spend: ReturnType<typeof spendReading>;
  idle: Array<ReturnType<typeof idleWindow>>;
};

/** Every limit one run misses, in words. */
export function boardFailures(summary: BoardSummary): string[] {
  const failures: string[] = [];
  for (const kind of ["hover", "press", "click", "type"] as const) {
    if (summary[kind].count < BOARD_LIMITS.responses) failures.push(`${kind} answered ${summary[kind].count} times`);
    if (summary[kind].p95 > BOARD_LIMITS.gestureP95Ms) failures.push(`${kind} p95 ${summary[kind].p95} ms`);
  }
  const { spend, idle } = summary;
  if (spend.attempts < BOARD_LIMITS.responses) failures.push(`cost bubble asked for ${spend.attempts} times`);
  if (spend.missed) failures.push(`cost bubble late or missing in ${spend.missed} of ${spend.attempts} openings, slowest ${spend.max} ms`);
  if (!idle.length) failures.push("no idle window");
  for (const [index, window] of idle.entries()) {
    const at = `idle window ${index + 1}`;
    if (window.windowMs < BOARD_LIMITS.idleWindowMs) failures.push(`${at} lasted ${window.windowMs} ms`);
    if (window.tasks.length > BOARD_LIMITS.idleTasks) failures.push(`${at}: ${window.tasks.length} long tasks`);
    if (window.longest >= BOARD_LIMITS.idleLongestMs) failures.push(`${at}: a task of ${window.longest} ms`);
    if (window.peak3s > BOARD_LIMITS.idlePeak3s) failures.push(`${at}: ${window.peak3s} long tasks in three seconds`);
  }
  return failures;
}
