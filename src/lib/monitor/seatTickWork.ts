import { stateLockDeferral, waitForStateLock } from "@/lib/state/lockWait";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { AsyncLocalStorage } from "node:async_hooks";
import { deadlineSignal, DeadlineExceededError, type DeadlineScheduler } from "@/lib/deadline";
import { forEachCooperatively, yieldToRuntime, type CooperativeBatchOptions } from "@/lib/cooperative";
import { SeatTickTimings } from "./seatTickTiming";

const currentWork = new AsyncLocalStorage<SeatTickWork>();

/* Sources a project's previous check cut for budget, keyed by project. A
 * source in this set runs with precedence on the project's next check, so a
 * source cut on one check is read on the next one instead of losing the same
 * race again (the cut is mostly a wait in the queue the seat sources share with
 * board builds). One entry per project with a cut source; a read that completes
 * removes it. The cause lives in this process (its worker queue and file scan),
 * so a restarted process starts with no debt. */
const owedHost = globalThis as typeof globalThis & { __llvSeatTickOwedSources?: Map<string, ReadonlySet<string>> };

/** The sources a project's previous check in this process cut for budget. */
export function seatTickOwedSources(project: string): ReadonlySet<string> {
  return owedHost.__llvSeatTickOwedSources?.get(project) ?? new Set();
}

/** After a check: what it cut stays owed, and what it owed but never reached
 * (an overflow, a branch that did not ask) stays owed too. */
export function settleSeatTickOwedSources(work: SeatTickWork): void {
  const next = new Set(work.skippedSources);
  for (const name of work.owedSources) if (!work.completedSources.has(name)) next.add(name);
  const owed = owedHost.__llvSeatTickOwedSources ??= new Map();
  if (next.size) owed.set(work.project, next);
  else owed.delete(work.project);
}

export function clearSeatTickOwedSources(): void { owedHost.__llvSeatTickOwedSources?.clear(); }

/** A gap between a project's checks longer than this many intervals is reported. */
const INTERVAL_STRETCH_FACTOR = 1.5;

/** One deadline covers preparation, evidence, retries and dispatch. The scope
 * also fences continuations of a source which cannot cancel its own I/O. */
export class SeatTickWork {
  phase = "opening";
  readonly started: number;
  progressed: number;
  private closed = false;
  private readonly cancellation = new AbortController();
  private readonly deadline;
  private readonly sourceSpent = new Map<string, number>();
  readonly skippedSources = new Set<string>();
  readonly completedSources = new Set<string>();
  /** Sources the previous check cut; see {@link seatTickOwedSources}. */
  owedSources: ReadonlySet<string> = new Set();
  /** Set on a source's own scope when that source is owed from the previous check. */
  owedRead = false;
  intervalNote: string | null = null;
  readonly timings: SeatTickTimings;

  constructor(readonly project: string, readonly budgetMs: number,
    readonly clock: () => number = () => performance.now(), private readonly scheduler?: DeadlineScheduler) {
    this.started = this.progressed = clock();
    this.timings = currentWork.getStore()?.timings ?? new SeatTickTimings(clock);
    this.deadline = deadlineSignal(budgetMs, { scheduler, signal: this.cancellation.signal, reason: "seat project deadline exceeded" });
  }

  /** Each optional source gets at most an eighth of the check, capped at five
   * seconds, across ALL its calls. Repeated liveness reads cannot spend the
   * other sources' shares or the time reserved for dispatch. No stale liveness
   * verdict is reused as recovery authority.
   *
   * A source the previous check cut is owed: it gets a quarter of the check
   * with no five-second cap, and its worker read is not deferred behind
   * abandoned answers. So a cut source is read within two checks while a source
   * that never answers still costs at most a quarter of every other check.
   *
   * `limitMs` names the share outright, for work no later step waits on. */
  async source<T>(name: string, read: () => PromiseLike<T> | T, fallback: T, limitMs?: number): Promise<T> {
    this.assert();
    const owed = this.owedSources.has(name);
    const share = limitMs ?? (owed ? this.budgetMs / 4 : Math.min(5_000, this.budgetMs / 8));
    const remaining = Math.min(share - (this.sourceSpent.get(name) ?? 0), this.remainingMs / 2);
    if (remaining <= 0) {
      this.skippedSources.add(name);
      return fallback;
    }
    const child = new SeatTickWork(this.project, remaining, this.clock, this.scheduler);
    child.owedRead = owed;
    const cancel = () => child.close();
    this.signal.addEventListener("abort", cancel, { once: true });
    this.phase = `check.sources.${name}`;
    let exhausted = false;
    try {
      const value = await child.run(() => child.wait(this.phase, Promise.resolve().then(read)));
      this.completedSources.add(name);
      return value;
    } catch (error) {
      this.assert();
      if (!child.signal.aborted && child.remainingMs > 0 && !(error instanceof DeadlineExceededError)
        && !stateLockDeferral(error) && !(error instanceof FileTransactionBusyError)) throw error;
      exhausted = true;
      this.skippedSources.add(name);
      return fallback;
    } finally {
      this.sourceSpent.set(name, exhausted ? share : (this.sourceSpent.get(name) ?? 0) + Math.max(0, this.clock() - child.started));
      this.signal.removeEventListener("abort", cancel);
      child.close();
    }
  }

  /** Report a gap since the project's previous check longer than the interval
   * allows, so a stretched schedule shows on the check's own journal line. */
  noteInterval(previousCheckAt: string | null | undefined, intervalMs: number, now: number): void {
    const previous = previousCheckAt ? Date.parse(previousCheckAt) : Number.NaN;
    if (!Number.isFinite(previous) || !(intervalMs > 0)) return;
    const gap = now - previous;
    if (gap <= intervalMs * INTERVAL_STRETCH_FACTOR) return;
    this.intervalNote = `Check interval stretched: ${Math.round(gap / 1000)} s since this project's previous check, interval ${Math.round(intervalMs / 1000)} s`;
    console.error(`[seat tick] interval-stretched; project=${this.project}; gapMs=${Math.round(gap)}; intervalMs=${Math.round(intervalMs)}`);
  }

  get signal(): AbortSignal { return this.deadline.signal; }
  get remainingMs(): number { return Math.max(0, this.budgetMs - (this.clock() - this.started)); }

  assert(): void {
    this.deadline.signal.throwIfAborted();
    if (this.closed) throw new Error("seat project check ended");
    if (this.clock() - this.started >= this.budgetMs) throw new Error("seat project deadline exceeded");
  }

  async wait<T>(label: string, value: PromiseLike<T>, trace = true): Promise<T> {
    // The caller may have already started this work. Install a rejection
    // observer before checking the deadline so an expired opening scope
    // cannot abandon a later rejecting continuation.
    const observed = Promise.resolve(value);
    void observed.catch(() => {});
    this.assert();
    this.phase = label;
    this.progressed = this.clock();
    const end = trace ? this.timings.begin(label) : undefined;
    const signal = this.deadline.signal;
    let abort!: () => void;
    try {
      const result = await Promise.race([observed, new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      })]);
      this.assert();
      this.progressed = this.clock();
      return result;
    } finally { signal.removeEventListener("abort", abort); end?.(); }
  }

  /** Functions keep their receiver. Nested port objects (reports, recovery,
   * maintenance) are fenced too; returned domain values are left untouched. */
  ports<T extends object>(ports: T, label: string): T {
    const wrappers = new Map<PropertyKey, unknown>();
    return new Proxy(ports, { get: (target, key, receiver) => {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== "function" && (!value || typeof value !== "object")) return value;
      const cached = wrappers.get(key) as { value: unknown; wrapped: unknown } | undefined;
      if (cached?.value === value) return cached.wrapped;
      const wrapped = typeof value === "function" ? (...args: unknown[]) => {
        this.assert();
        this.phase = `${label}.${String(key)}`;
        this.progressed = this.clock();
        const end = this.timings.begin(this.phase);
        try {
          const result = Reflect.apply(value, target, args);
          if (result && typeof (result as PromiseLike<unknown>).then === "function") {
            return this.wait(this.phase, result as PromiseLike<unknown>, false).finally(end);
          }
          end();
          return result;
        } catch (error) { end(); throw error; }
      } : this.ports(value, `${label}.${String(key)}`);
      wrappers.set(key, { value, wrapped });
      return wrapped;
    } });
  }

  run<T>(work: () => Promise<T>): Promise<T> { return currentWork.run(this, work); }
  close(): void {
    this.closed = true;
    this.cancellation.abort(new Error("seat project check ended"));
    this.deadline.release();
  }
  detail(): string {
    const age = Math.max(0, Math.round(this.clock() - this.started));
    const quiet = Math.max(0, Math.round(this.clock() - this.progressed));
    return `project=${this.project}; ageMs=${age}; phase=${this.phase}; progressAgeMs=${quiet}; budgetMs=${this.budgetMs}; state=${age >= this.budgetMs || quiet >= this.budgetMs ? "stuck" : "running"}`;
  }
}

export function seatTickWorkDetail(): string | undefined { return currentWork.getStore()?.detail(); }
export function seatTickWorkSignal(): AbortSignal | undefined { return currentWork.getStore()?.signal; }
export function seatTickWorkRemainingMs(): number | undefined { return currentWork.getStore()?.remainingMs; }
export function seatTickQueueSpan(phase: string): () => void {
  return currentWork.getStore()?.timings.begin(phase) ?? (() => {});
}
export function seatTickSkippedSources(): string | null {
  const names = [...(currentWork.getStore()?.skippedSources ?? [])];
  return names.length ? `Skipped sources (budget): ${names.join(", ")}; retry next check.` : null;
}
export function noteSeatTickInterval(previousCheckAt: string | null | undefined, intervalMs: number, now: number): void {
  currentWork.getStore()?.noteInterval(previousCheckAt, intervalMs, now);
}
export function seatTickIntervalNote(): string | null { return currentWork.getStore()?.intervalNote ?? null; }
/** True inside the scope of a source owed from the previous check. */
export function seatTickSourceOwed(): boolean { return currentWork.getStore()?.owedRead === true; }
export function assertSeatTickWork(): void { currentWork.getStore()?.assert(); }
/** Run `read` as a source of the current check; see {@link SeatTickWork.source}. */
export async function seatTickBoundedSource<T>(name: string, read: () => PromiseLike<T> | T, fallback: T, limitMs?: number): Promise<T> {
  const work = currentWork.getStore();
  return work ? work.source(name, read, fallback, limitMs) : read();
}
export function guardedSeatTickPort<T extends object>(port: T, label: string): T {
  return currentWork.getStore()?.ports(port, label) ?? port;
}
export async function seatTickYield(): Promise<void> {
  assertSeatTickWork();
  await yieldToRuntime();
  assertSeatTickWork();
}
export async function forEachSeatTickRow<T>(rows: readonly T[], visit: (row: T, index: number) => void | Promise<void>, options?: CooperativeBatchOptions): Promise<void> {
  await forEachCooperatively(rows, async (row, index) => {
    assertSeatTickWork();
    await visit(row, index);
    assertSeatTickWork();
  }, options);
  assertSeatTickWork();
}

/** Only token-checked receipt bookkeeping may finish outside a canceled check. */
export function outsideSeatTickWork<T>(operation: () => T): T { return currentWork.exit(operation); }

/** Retry acquisition only; the state store removes the retry context before
 * entering a transaction callback. Every retry rechecks the check deadline. */
export function seatTickMutation<T>(label: string, operation: () => T): Promise<T> {
  return waitForStateLock(`seat-tick.${label}`, () => { assertSeatTickWork(); return operation(); },
    { waitMs: seatTickWorkRemainingMs(), signal: seatTickWorkSignal() });
}
