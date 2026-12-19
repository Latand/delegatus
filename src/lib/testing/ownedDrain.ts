/** How long every owned-process check waits for recorded processes to finish
 * leaving before it reports them. The preload's cgroup check, the portable
 * guardians and the service runner share it, and the worker entry's subreaper
 * verdict (`scripts/check-worker-entry.py`) holds the same value in seconds,
 * so each judges a process that is
 * still acting on its teardown signal, or ending because it saw its owner go,
 * the same way. A process still running after it is a survivor. */
export const OWNED_PROCESS_DRAIN_MS = 3_000;

/** How long an owner waits for its guardian to finish: the drain, then a
 * one-second TERM and a one-second KILL, plus a second of slack. */
export const OWNED_GUARDIAN_FINISH_MS = OWNED_PROCESS_DRAIN_MS + 3_000;

/** Drain short lived owned processes before reporting an ownership leak.
 * Under load, process exit and cgroup membership updates can lag by a few
 * seconds; a persistent orphan still fails after the bounded drain window. */
export async function waitForOwnedScopeDrain<T>(input: {
  members: () => T[];
  wait: (milliseconds: number) => Promise<unknown>;
  now?: () => number;
  timeoutMs?: number;
}): Promise<T[]> {
  const now = input.now ?? Date.now;
  const deadline = now() + (input.timeoutMs ?? OWNED_PROCESS_DRAIN_MS);
  let remaining = input.members();
  while (remaining.length && now() < deadline) {
    await input.wait(20);
    remaining = input.members();
  }
  return remaining;
}
