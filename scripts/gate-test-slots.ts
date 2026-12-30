import { closeSync, openSync, unlinkSync } from "node:fs";
import path from "node:path";

export const TEST_RUNNER_CAP_ENV = "LLV_GATE_TEST_RUNNERS";
export const TEST_RUNNER_PROTOCOL = "delegatus-test-runner-cap-v1";
export const DESCENDANT_TEST_SLOTS_ENV = "LLV_GATE_DESCENDANT_TEST_SLOTS";
export const DESCENDANT_TEST_ROOT_ENV = "LLV_GATE_DESCENDANT_TEST_ROOT";
const MAX_TEST_RUNNERS = 4;

export function testRunnerCap(value: string | undefined): number {
  if (value === undefined) return MAX_TEST_RUNNERS;
  if (!/^[1-4]$/.test(value)) throw new Error(`${TEST_RUNNER_CAP_ENV} must be an integer from 1 to ${MAX_TEST_RUNNERS}`);
  return Number(value);
}

export const nestedReservation = (cap: number) => Math.min(3, cap);

export const nestedComparisonFile = (file: string): boolean => {
  const relative = file.split(path.sep).join("/");
  if (relative === "scripts/verify-native-codex-runtime.test.ts") return true;
  // These controller fixtures start another Bun test process for real
  // restarts or per-scenario isolation. Reserve its slot before the parent
  // starts spending the test's wall-clock budget.
  if (relative === "src/lib/pipelines/unconfirmedHosts.test.ts") return true;
  if (/^src\/lib\/pipelines\/engine\.(?:claudeLimit|cloud\.deadline|fencedMessage|launchLease|mechanicalRecovery(?:\.(?:authority|launch))?|recovery|rolePrivacy|rolePrivacyEffects(?:\.part\d+)?|routing|spawnSilence|terminalBudget)\.test\.ts$/.test(relative)) return true;
  return /^scripts\/(?:local-gate(?:-tests)?(?:\.|$)|cloud-checks\.|gate-slot\.|owned-runner\.|compiler-admission\.|check-worker-broker\.|merge-batch\.|privacy-)/.test(relative)
    || /^src\/lib\/pipelines\/(?:git|parkedPublication|publicationRecovery|stageAttemptPush|stageCommitRepair|stagePublicationRepair)\./.test(relative)
    || relative === "src/lib/git/agentHistoryGuard.test.ts";
};

/** The outer file runner holds one slot. Its descendants can only use the
 * remaining slots reserved for that file, even if a fixture requests more. */
export function descendantTestSlots(env: NodeJS.ProcessEnv): number {
  const value = env[DESCENDANT_TEST_SLOTS_ENV];
  if (value === undefined) return MAX_TEST_RUNNERS;
  if (!/^[0-3]$/.test(value)) throw new Error("invalid descendant test runner reservation");
  return Number(value);
}

export function effectiveTestRunnerCap(env: NodeJS.ProcessEnv): number {
  // An explicit child environment can further restrict an inherited lease.
  return Math.min(testRunnerCap(env[TEST_RUNNER_CAP_ENV]), descendantTestSlots(env), descendantTestSlots(process.env));
}

/** A reservation belongs to a single comparator at a time. An abandoned lock
 * fails closed until the owning file finishes and its private root is removed. */
export function claimDescendantTestSlots(env: NodeJS.ProcessEnv): () => void {
  const root = process.env[DESCENDANT_TEST_ROOT_ENV] ?? env[DESCENDANT_TEST_ROOT_ENV];
  if (!root) return () => {};
  const lock = path.join(root, "descendant-test-comparator");
  try { closeSync(openSync(lock, "wx", 0o600)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("another comparator is using this file's test runner reservation");
    throw error;
  }
  return () => unlinkSync(lock);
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

const NESTED_FILE_WORKERS = 2;

export const sharesPortableRunner = () => process.platform === "linux" && Number(process.env.LLV_PORTABLE_TEST_RUNNER_PID) > 0;

/** Limit fixtures that run their own test runners or repeatedly launch Git
 * and its hooks. Ordinary files can still use the remaining workers. */
export const nestedWorkerLimit = (cap: number) => Math.min(NESTED_FILE_WORKERS, Math.floor(cap / nestedReservation(cap)));
export function comparisonFileWorkers(files: readonly string[], ceiling: number, sharedPortable = false, runnerCap = ceiling): number {
  const nested = files.filter(nestedComparisonFile).length;
  if (nested && sharedPortable) return 1;
  return Math.min(ceiling, files.length - nested + Math.min(nested, nestedWorkerLimit(runnerCap)));
}

/** Replay the comparator's path order and FIFO slot reservations. At caps from
 * one to four only one worker can claim a nested file at a time. While it
 * waits or runs, other workers can already queue ordinary files behind it. */
export function comparisonWallTime(files: readonly string[], cap: number, duration: (file: string) => number, sharedPortable = false) {
  const workers = Array<number>(comparisonFileWorkers(files, cap, sharedPortable)).fill(0);
  const slots = Array<number>(cap).fill(0);
  const ordinary: string[] = [], nested: string[] = [];
  for (const file of [...files].sort()) (nestedComparisonFile(file) ? nested : ordinary).push(file);
  let i = 0, j = 0, nestedUntil = 0, start = 0;
  while (i < ordinary.length || j < nested.length) {
    const ready = workers[0]!;
    const useNested = i === ordinary.length
      || (j < nested.length && nestedUntil <= ready && nested[j]! < ordinary[i]!);
    const file = useNested ? nested[j++]! : ordinary[i++]!;
    const width = useNested ? nestedReservation(cap) : 1;
    // Reservations start in request order, once all requested slots are free.
    start = Math.max(start, ready, slots[width - 1]!, useNested ? nestedUntil : 0);
    const end = start + duration(file);
    if (useNested) nestedUntil = end;
    workers[0] = end;
    workers.sort((a, b) => a - b);
    slots.fill(end, 0, width).sort((a, b) => a - b);
  }
  return workers.at(-1) ?? 0;
}
