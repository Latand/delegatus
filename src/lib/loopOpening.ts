import type { ViewerOperation } from "./viewerLoopMonitor";

type Frame = {
  operation: string;
  phase: string;
  request: string | undefined;
  start: number;
  end: number;
};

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
  // An HTTP response or tool call can span many polls. A generation
  // guards late promise settlements after a slot has been recycled.
  const requests = Array.from({ length: 128 }, () => ({
    id: 0, name: "", start: 0, end: 0,
  }));
  let count = 0, sequence = 0, overwritten = 0;
  return {
    deadline: Infinity,
    longestMs: 0,
    reset(deadline: number) {
      this.deadline = deadline;
      count = overwritten = this.longestMs = 0;
    },
    beginRequest(name: string) {
      const id = ++sequence;
      const slot = requests[id % requests.length]!;
      if (slot.start <= this.deadline && slot.end > this.deadline) overwritten++;
      slot.id = id;
      slot.name = name;
      slot.start = now();
      slot.end = Infinity;
      return id;
    },
    endRequest(id: number) {
      const slot = requests[id % requests.length]!;
      if (slot.id === id) slot.end = now();
    },
    endDispatch(id: number) {
      const slot = requests[id % requests.length]!;
      if (slot.id !== id) return;
      const end = now();
      if (end > this.deadline) this.capture("dispatch", slot.name, slot.start, end);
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
      const open = requests.filter(slot => slot.start <= this.deadline && slot.end > this.deadline)
        .sort((a, b) => b.start - a.start);
      return {
        at: this.deadline,
        status: count ? "synchronous" : "no-synchronous-frame",
        requests: open.slice(0, 16).map(slot => ({
          operation: slot.name, phase: "in-flight", durationMs: Math.min(slot.end, at) - slot.start,
          completed: slot.end <= at,
        })),
        requestsOmitted: overwritten + Math.max(0, open.length - 16),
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
