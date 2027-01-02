import { isRuntimeHostTransportFailure } from "@/lib/runtime/client";

export type SlowestStep = { name: string; durationMs: number };

/** A pass owns one runtime outage decision. The next pass probes again. */
export class ReconciliationPass {
  private readonly start: number;
  slowestStep?: SlowestStep;
  publicationFailure: string | null = null;

  constructor(readonly clock: () => number, readonly subjectMs = 5000) {
    this.start = clock();
  }

  get expired() { return this.clock() - this.start >= 30_000; }

  // Include checkpoint admission in the same overrun allowance as the
  // final subject. Writer admission uses wall time, elapsed work does not.
  get writeDeadlineAt() {
    return Date.now() + Math.max(0, Math.min(this.subjectMs, 30_000 + this.subjectMs - (this.clock() - this.start)));
  }

  note(name: string, since = this.start) {
    const durationMs = Math.max(0, Math.round(this.clock() - since));
    if (!this.slowestStep || durationMs > this.slowestStep.durationMs) this.slowestStep = { name, durationMs };
  }

  async run<T>(key: string, name: string, operation: (step: SubjectStep) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let since = this.clock();
    const deadline = since + this.subjectMs;
    const mark = (next: string) => {
      if (controller.signal.aborted) return;
      this.note(name, since);
      name = next;
      since = this.clock();
    };
    const step: SubjectStep = {
      signal: controller.signal, mark,
      current: () => !controller.signal.aborted && this.clock() < deadline,
      canPublish: () => this.publicationFailure === null,
    };
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      const error = new Error(`agent state deadline during ${name}`);
      mark(name);
      controller.abort(error);
      timeout.reject(error);
    }, this.subjectMs);
    try {
      return await Promise.race([operation(step), timeout.promise]);
    } catch (error) {
      // Only a failed transport speaks for other sessions. A revision
      // refusal or missing session is local to this one projection.
      if (["session-read", "session-append", "files-revision", "publish"].includes(name)
        && (controller.signal.aborted || isRuntimeHostTransportFailure(error))) {
        this.publicationFailure = key;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      mark(name);
      controller.abort();
    }
  }
}

export interface SubjectStep {
  signal: AbortSignal;
  mark: (name: string) => void;
  current: () => boolean;
  canPublish: () => boolean;
}
