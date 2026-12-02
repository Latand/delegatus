/** Free space every large media write leaves on its filesystem. */
export const LARGE_MEDIA_DISK_RESERVE_BYTES = 2 * 1024 ** 3;

// Shared by every large media writer on this filesystem: the owner media fetch
// and relay request media. Entries live only while a probe or admitted write
// owns them. Committed bytes also fence a probe whose free-space snapshot
// predates another writer's completion and reservation release.
interface DiskBudget { users: number; reserved: number; committed: number }
const budgetKey = Symbol.for("delegatus.ownerMedia.diskBudgets");
const budgetOwner = globalThis as typeof globalThis & { [budgetKey]?: Map<number, DiskBudget> };
const diskBudgets = budgetOwner[budgetKey] ??= new Map<number, DiskBudget>();

export type DiskReservation =
  | { granted: true; release: (kept: boolean) => void }
  | { granted: false; freeBytes: number; neededBytes: number };

/**
 * Reserve `size` bytes plus the shared reserve on the filesystem `dev`.
 * `probe` reads free bytes; `afterProbe` re-checks the caller's own authority
 * after that await. Nothing awaits between testing and debiting the budget.
 * A granted reservation is released once: `kept` moves its bytes to the
 * committed fence (the file stays on disk), otherwise they are returned.
 */
export async function reserveDiskSpace(dev: number, size: number, probe: () => Promise<number>,
  afterProbe: () => Promise<void> | void = () => {}): Promise<DiskReservation> {
  const budget = diskBudgets.get(dev) ?? { users: 0, reserved: 0, committed: 0 };
  diskBudgets.set(dev, budget); budget.users++;
  const committedBeforeProbe = budget.committed;
  let owned = true;
  const leave = () => { if (owned) { owned = false; if (--budget.users === 0) diskBudgets.delete(dev); } };
  try {
    const free = await probe();
    await afterProbe();
    const needed = size + LARGE_MEDIA_DISK_RESERVE_BYTES + budget.reserved + budget.committed - committedBeforeProbe;
    if (!Number.isFinite(free) || free < needed) { leave(); return { granted: false, freeBytes: free, neededBytes: needed }; }
    budget.reserved += size;
    let released = false;
    return { granted: true, release: kept => {
      if (released) return; released = true;
      budget.reserved -= size;
      if (kept) budget.committed += size;
      leave();
    } };
  } catch (error) { leave(); throw error; }
}
