import type { ViewerOperation } from "./viewerLoopMonitor";

type Frame = {
  operation: string;
  phase: string;
  request: string | undefined;
  start: number;
  end: number;
};

export type OpeningScope = { name: string; start: number; end?: number };

/** Reuse the caller's scope objects. A completion frees its live slot
 * immediately, but crossings survive independently until the next poll. */
export function createOpeningScopes<T extends OpeningScope>() {
  const active: T[] = [];
  const finished: T[] = [];
  let deadline = Infinity, overflow = 0, omitted = 0;
  return {
    active,
    reset(next: number) {
      deadline = next;
      finished.length = 0;
      // Every still-pending overflow started before the new deadline.
      omitted = overflow;
    },
    begin(scope: T) {
      if (active.length < 128) {
        active.push(scope);
        return true;
      }
      overflow++;
      if (scope.start <= deadline) omitted++;
      return false;
    },
    finish(scope: T, end: number) {
      scope.end = end;
      const index = active.indexOf(scope);
      if (index >= 0) {
        const last = active.pop()!;
        if (index < active.length) active[index] = last;
      } else {
        overflow--;
        if (scope.start <= deadline) omitted--;
      }
      if (scope.start <= deadline && end > deadline) {
        if (finished.length < 16) finished.push(scope);
        else omitted++;
      }
    },
    snapshot(at: number) {
      const open = finished.concat(active.filter(scope => scope.start <= deadline))
        .sort((a, b) => b.start - a.start);
      return {
        rows: open.slice(0, 16).map(scope => ({
          operation: scope.name, phase: "in-flight", durationMs: (scope.end ?? at) - scope.start,
          completed: scope.end !== undefined,
        })),
        omitted: omitted + Math.max(0, open.length - 16),
      };
    },
  };
}

/** A timer can't interrupt JS. Pin the synchronous stack when it unwinds,
 * before small reads coalesce or the detail buffers rotate. Every frame
 * crossing the same deadline is nested, so the innermost returns first. */
export function createLoopOpening(current: () => ViewerOperation | undefined, request: () => string | undefined, now: () => number) {
  const frames = Array.from({ length: 17 }, (): Frame => ({
    operation: "", phase: "", request: undefined, start: 0, end: 0,
  }));
  // Reserve one slot for the largest synchronous overlap, which can
  // start later than the missed deadline and have a different owner.
  const longest = frames.pop()!;
  const requests = createOpeningScopes<OpeningScope>();
  let count = 0;
  return {
    now,
    requests,
    deadline: Infinity,
    longestMs: 0,
    reset(deadline: number) {
      this.deadline = deadline;
      count = this.longestMs = 0;
      requests.reset(deadline);
    },
    capture(phase: string, owner: string, start: number, end: number) {
      const overlap = end - Math.max(start, this.deadline);
      const crossing = start <= this.deadline ? frames[count++] : undefined;
      const row = crossing ?? longest;
      if (!crossing && overlap <= this.longestMs) return;
      row.request = phase === "dispatch" ? owner : request();
      // The operation wrapper has just left its ALS scope. For inner
      // readers reject inherited contexts whose owner already settled.
      row.operation = phase === "operation" || phase === "dispatch" ? owner : current() ?? row.request ?? phase;
      row.phase = phase;
      row.start = start;
      row.end = end;
      if (overlap > this.longestMs) {
        this.longestMs = overlap;
        longest.operation = row.operation;
        longest.phase = row.phase;
        longest.request = row.request;
        longest.start = start;
        longest.end = end;
      }
    },
    snapshot(at: number) {
      const open = requests.snapshot(at);
      return {
        at: this.deadline,
        status: count ? "synchronous" : "no-synchronous-frame",
        requests: open.rows,
        requestsOmitted: open.omitted,
        longest: this.longestMs ? { operation: longest.operation, phase: longest.phase, request: longest.request,
          start: longest.start, durationMs: longest.end - longest.start, overlapMs: this.longestMs } : null,
        synchronous: frames.slice(0, count).map(row => ({
          operation: row.operation, phase: row.phase, request: row.request,
          start: row.start, durationMs: row.end - row.start, overlapMs: row.end - this.deadline,
        })),
        omitted: Math.max(0, count - frames.length),
      };
    },
  };
}

export type LoopOpening = ReturnType<typeof createLoopOpening>;
