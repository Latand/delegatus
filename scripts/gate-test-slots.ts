export const TEST_RUNNER_CAP_ENV = "LLV_GATE_TEST_RUNNERS";
const MAX_TEST_RUNNERS = 4;

export function testRunnerCap(value: string | undefined): number {
  if (value === undefined) return MAX_TEST_RUNNERS;
  if (!/^[1-4]$/.test(value)) throw new Error(`${TEST_RUNNER_CAP_ENV} must be an integer from 1 to ${MAX_TEST_RUNNERS}`);
  return Number(value);
}

/** Reserve the entire allowance for a comparator, or one slot for a single runner.
 * Queue whole reservations so competing comparators cannot each hold part of it. */
export class TestRunnerSlots {
  private available: number;
  private readonly waiting: Array<{ count: number; grant: () => void }> = [];

  constructor(cap: number) { this.available = cap; }

  acquire(count: number): Promise<() => void> {
    return new Promise(resolve => {
      this.waiting.push({ count, grant: () => resolve(() => {
        this.available += count;
        this.admit();
      }) });
      this.admit();
    });
  }

  private admit(): void {
    while (this.waiting[0] && this.waiting[0].count <= this.available) {
      const { count, grant } = this.waiting.shift()!;
      this.available -= count;
      grant();
    }
  }
}
